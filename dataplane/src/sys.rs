use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::os::unix::io::RawFd;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

const POLLIN: i16 = 0x0001;

#[cfg(target_os = "macos")]
type NfdsT = u32;
#[cfg(not(target_os = "macos"))]
type NfdsT = usize;

extern "C" {
    fn poll(fds: *mut PollFd, nfds: NfdsT, timeout: i32) -> i32;
    fn write(fd: i32, buf: *const std::ffi::c_void, count: usize) -> isize;
    fn close(fd: i32) -> i32;
}

pub struct WakePipe {
    read_fd: RawFd,
    write_fd: RawFd,
    woken: AtomicBool,
}

impl WakePipe {
    pub fn new() -> io::Result<Self> {
        let fds = platform::create_nonblocking_cloexec_pipe()?;
        Ok(Self {
            read_fd: fds[0],
            write_fd: fds[1],
            woken: AtomicBool::new(false),
        })
    }

    pub fn wake(&self) {
        if !self.woken.swap(true, Ordering::AcqRel) {
            let b = [1u8; 1];
            unsafe {
                let _ = write(self.write_fd, b.as_ptr().cast::<std::ffi::c_void>(), 1);
            }
        }
    }

    pub fn wait_readable(&self, target_fd: RawFd, timeout_ms: i32) -> io::Result<bool> {
        if self.woken.load(Ordering::Acquire) {
            return Ok(false);
        }
        let mut fds = [
            PollFd {
                fd: target_fd,
                events: POLLIN,
                revents: 0,
            },
            PollFd {
                fd: self.read_fd,
                events: POLLIN,
                revents: 0,
            },
        ];
        loop {
            let rc = unsafe { poll(fds.as_mut_ptr(), 2 as NfdsT, timeout_ms) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            if rc == 0 {
                return Ok(false);
            }
            // Leave the shutdown byte in read_fd so WakePipe remains a permanent
            // level-triggered latch without a drain race across wakeups.
            if (fds[1].revents & POLLIN) != 0 {
                return Ok(false);
            }
            return Ok((fds[0].revents & POLLIN) != 0);
        }
    }
}

impl Drop for WakePipe {
    fn drop(&mut self) {
        unsafe {
            let _ = close(self.read_fd);
            let _ = close(self.write_fd);
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use std::os::unix::io::AsRawFd;

    const O_NONBLOCK: i32 = 0o4000;
    const O_CLOEXEC: i32 = 0o2000000;
    const SPLICE_F_MOVE: u32 = 1;
    const SPLICE_CHUNK: usize = 64 * 1024;

    extern "C" {
        fn pipe2(fds: *mut i32, flags: i32) -> i32;
        fn splice(
            fd_in: i32,
            off_in: *mut i64,
            fd_out: i32,
            off_out: *mut i64,
            len: usize,
            flags: u32,
        ) -> isize;
    }

    pub fn create_nonblocking_cloexec_pipe() -> io::Result<[RawFd; 2]> {
        let mut fds = [0i32; 2];
        if unsafe { pipe2(fds.as_mut_ptr(), O_CLOEXEC | O_NONBLOCK) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(fds)
    }

    struct PipeGuard([i32; 2]);
    impl Drop for PipeGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = close(self.0[0]);
                let _ = close(self.0[1]);
            }
        }
    }

    /// Zero-copy TCP stream copy via Linux splice(2), falling back to stack buffer on EINVAL/ENOSYS.
    /// Returns Ok(true) on EOF, Ok(false) if paused because rate limit was dynamically enabled.
    pub fn copy_fastpath<F: Fn() -> bool>(
        src: &mut TcpStream,
        dst: &mut TcpStream,
        counter: &AtomicU64,
        stop: &AtomicBool,
        should_pause: F,
    ) -> io::Result<bool> {
        let mut fds = [0i32; 2];
        if unsafe { pipe2(fds.as_mut_ptr(), O_CLOEXEC) } != 0 {
            return super::copy_buffered_fallback(src, dst, counter, stop, should_pause);
        }
        let _pipe = PipeGuard(fds);
        let src_fd = src.as_raw_fd();
        let dst_fd = dst.as_raw_fd();

        loop {
            if stop.load(Ordering::Acquire) {
                return Ok(true);
            }
            if should_pause() {
                return Ok(false);
            }
            let n = unsafe {
                splice(
                    src_fd,
                    std::ptr::null_mut(),
                    fds[1],
                    std::ptr::null_mut(),
                    SPLICE_CHUNK,
                    SPLICE_F_MOVE,
                )
            };
            if n == 0 {
                return Ok(true);
            }
            if n < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                if err.raw_os_error() == Some(22) || err.raw_os_error() == Some(38) {
                    return super::copy_buffered_fallback(src, dst, counter, stop, should_pause);
                }
                return Err(err);
            }
            let mut rem = n as usize;
            while rem > 0 {
                let w = unsafe {
                    splice(
                        fds[0],
                        std::ptr::null_mut(),
                        dst_fd,
                        std::ptr::null_mut(),
                        rem,
                        SPLICE_F_MOVE,
                    )
                };
                if w < 0 {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(err);
                }
                if w == 0 {
                    return Err(io::Error::new(io::ErrorKind::WriteZero, "splice write zero"));
                }
                let written = w as usize;
                counter.fetch_add(written as u64, Ordering::Relaxed);
                rem -= written;
            }
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use super::*;

    const F_SETFD: i32 = 2;
    const F_GETFL: i32 = 3;
    const F_SETFL: i32 = 4;
    const FD_CLOEXEC: i32 = 1;
    #[cfg(any(target_os = "macos", target_os = "freebsd", target_os = "openbsd", target_os = "netbsd"))]
    const O_NONBLOCK: i32 = 0x0004;
    #[cfg(not(any(target_os = "macos", target_os = "freebsd", target_os = "openbsd", target_os = "netbsd")))]
    const O_NONBLOCK: i32 = 0o4000;

    extern "C" {
        fn pipe(fds: *mut i32) -> i32;
        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    }

    pub fn create_nonblocking_cloexec_pipe() -> io::Result<[RawFd; 2]> {
        let mut fds = [0i32; 2];
        if unsafe { pipe(fds.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        for fd in fds {
            let cloexec_rc = unsafe { fcntl(fd, F_SETFD, FD_CLOEXEC) };
            let flags = unsafe { fcntl(fd, F_GETFL) };
            let nonblock_rc = if flags >= 0 {
                unsafe { fcntl(fd, F_SETFL, flags | O_NONBLOCK) }
            } else {
                -1
            };
            if cloexec_rc < 0 || nonblock_rc < 0 {
                let err = io::Error::last_os_error();
                unsafe {
                    let _ = close(fds[0]);
                    let _ = close(fds[1]);
                }
                return Err(err);
            }
        }
        Ok(fds)
    }

    pub fn copy_fastpath<F: Fn() -> bool>(
        src: &mut TcpStream,
        dst: &mut TcpStream,
        counter: &AtomicU64,
        stop: &AtomicBool,
        should_pause: F,
    ) -> io::Result<bool> {
        super::copy_buffered_fallback(src, dst, counter, stop, should_pause)
    }
}

pub fn copy_buffered_fallback<F: Fn() -> bool>(
    src: &mut TcpStream,
    dst: &mut TcpStream,
    counter: &AtomicU64,
    stop: &AtomicBool,
    should_pause: F,
) -> io::Result<bool> {
    let mut buf = [0u8; 32 * 1024];
    loop {
        if stop.load(Ordering::Acquire) {
            return Ok(true);
        }
        if should_pause() {
            return Ok(false);
        }
        let n = match src.read(&mut buf) {
            Ok(0) => return Ok(true),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        dst.write_all(&buf[..n])?;
        counter.fetch_add(n as u64, Ordering::Relaxed);
    }
}

pub use platform::copy_fastpath;
