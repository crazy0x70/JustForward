use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::os::unix::io::{FromRawFd, RawFd};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

const POLLIN: i16 = 0x0001;
const POLLERR: i16 = 0x0008;
const POLLHUP: i16 = 0x0010;
const POLLNVAL: i16 = 0x0020;

#[cfg(target_os = "macos")]
type NfdsT = u32;
#[cfg(not(target_os = "macos"))]
type NfdsT = usize;

#[cfg(target_os = "linux")]
const AF_INET6: i32 = 10;
#[cfg(target_os = "macos")]
const AF_INET6: i32 = 30;
#[cfg(target_os = "freebsd")]
const AF_INET6: i32 = 28;
#[cfg(any(target_os = "openbsd", target_os = "netbsd"))]
const AF_INET6: i32 = 24;

const SOCK_STREAM: i32 = 1;
const SOCK_DGRAM: i32 = 2;
const IPPROTO_IPV6: i32 = 41;

#[cfg(target_os = "linux")]
const SOL_SOCKET: i32 = 1;
#[cfg(target_os = "linux")]
const SO_REUSEADDR: i32 = 2;
#[cfg(target_os = "linux")]
const IPV6_V6ONLY: i32 = 26;

#[cfg(not(target_os = "linux"))]
const SOL_SOCKET: i32 = 0xffff;
#[cfg(not(target_os = "linux"))]
const SO_REUSEADDR: i32 = 0x0004;
#[cfg(not(target_os = "linux"))]
const IPV6_V6ONLY: i32 = 27;

#[cfg(target_os = "linux")]
#[repr(C)]
struct SockAddrIn6 {
    sin6_family: u16,
    sin6_port: u16,
    sin6_flowinfo: u32,
    sin6_addr: [u8; 16],
    sin6_scope_id: u32,
}

#[cfg(not(target_os = "linux"))]
#[repr(C)]
struct SockAddrIn6 {
    sin6_len: u8,
    sin6_family: u8,
    sin6_port: u16,
    sin6_flowinfo: u32,
    sin6_addr: [u8; 16],
    sin6_scope_id: u32,
}

extern "C" {
    fn poll(fds: *mut PollFd, nfds: NfdsT, timeout: i32) -> i32;
    fn write(fd: i32, buf: *const std::ffi::c_void, count: usize) -> isize;
    fn close(fd: i32) -> i32;
    fn socket(domain: i32, ty: i32, protocol: i32) -> i32;
    fn setsockopt(
        fd: i32,
        level: i32,
        optname: i32,
        optval: *const std::ffi::c_void,
        optlen: u32,
    ) -> i32;
    fn bind(fd: i32, addr: *const std::ffi::c_void, addrlen: u32) -> i32;
    fn listen(fd: i32, backlog: i32) -> i32;
}

struct OwnedFd(RawFd);

impl OwnedFd {
    fn into_raw(self) -> RawFd {
        let fd = self.0;
        std::mem::forget(self);
        fd
    }
}

impl Drop for OwnedFd {
    fn drop(&mut self) {
        unsafe {
            let _ = close(self.0);
        }
    }
}

fn make_in6_any(port: u16) -> SockAddrIn6 {
    #[cfg(target_os = "linux")]
    {
        SockAddrIn6 {
            sin6_family: AF_INET6 as u16,
            sin6_port: port.to_be(),
            sin6_flowinfo: 0,
            sin6_addr: [0u8; 16],
            sin6_scope_id: 0,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        SockAddrIn6 {
            sin6_len: std::mem::size_of::<SockAddrIn6>() as u8,
            sin6_family: AF_INET6 as u8,
            sin6_port: port.to_be(),
            sin6_flowinfo: 0,
            sin6_addr: [0u8; 16],
            sin6_scope_id: 0,
        }
    }
}

fn set_sockopt_int(fd: RawFd, level: i32, optname: i32, val: i32) -> io::Result<()> {
    let rc = unsafe {
        setsockopt(
            fd,
            level,
            optname,
            (&val as *const i32).cast::<std::ffi::c_void>(),
            std::mem::size_of::<i32>() as u32,
        )
    };
    if rc != 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

fn create_dual_stack_ipv6_socket(sock_type: i32, port: u16, reuse_addr: bool) -> io::Result<OwnedFd> {
    let guard = OwnedFd(platform::create_cloexec_ipv6_socket(sock_type)?);
    if reuse_addr {
        set_sockopt_int(guard.0, SOL_SOCKET, SO_REUSEADDR, 1)?;
    }
    set_sockopt_int(guard.0, IPPROTO_IPV6, IPV6_V6ONLY, 0)?;

    let addr = make_in6_any(port);
    let rc = unsafe {
        bind(
            guard.0,
            (&addr as *const SockAddrIn6).cast::<std::ffi::c_void>(),
            std::mem::size_of::<SockAddrIn6>() as u32,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(guard)
}

pub fn bind_tcp_dual_stack(port: u16) -> io::Result<TcpListener> {
    let guard = create_dual_stack_ipv6_socket(SOCK_STREAM, port, true)?;
    if unsafe { listen(guard.0, 128) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { TcpListener::from_raw_fd(guard.into_raw()) })
}

pub fn bind_udp_dual_stack(port: u16) -> io::Result<UdpSocket> {
    let guard = create_dual_stack_ipv6_socket(SOCK_DGRAM, port, false)?;
    Ok(unsafe { UdpSocket::from_raw_fd(guard.into_raw()) })
}

fn poll_retry(fds: &mut [PollFd], timeout_ms: i32) -> io::Result<i32> {
    loop {
        let rc = unsafe { poll(fds.as_mut_ptr(), fds.len() as NfdsT, timeout_ms) };
        if rc >= 0 {
            return Ok(rc);
        }
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

pub struct WakePipe {
    read_fd: RawFd,
    write_fd: RawFd,
    woken: AtomicBool,
}

impl WakePipe {
    pub fn new() -> io::Result<Self> {
        let [read_fd, write_fd] = platform::create_nonblocking_cloexec_pipe()?;
        Ok(Self {
            read_fd,
            write_fd,
            woken: AtomicBool::new(false),
        })
    }

    pub fn is_woken(&self) -> bool {
        self.woken.load(Ordering::Acquire)
    }

    pub fn wait_timeout(&self, timeout_ms: i32) -> bool {
        if self.is_woken() {
            return true;
        }
        let mut fds = [PollFd { fd: self.read_fd, events: POLLIN, revents: 0 }];
        match poll_retry(&mut fds, timeout_ms) {
            Err(_) => true,
            Ok(0) => false,
            Ok(_) => (fds[0].revents & (POLLIN | POLLERR | POLLHUP | POLLNVAL)) != 0,
        }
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
        if self.is_woken() {
            return Ok(false);
        }
        let mut fds = [
            PollFd { fd: target_fd, events: POLLIN, revents: 0 },
            PollFd { fd: self.read_fd, events: POLLIN, revents: 0 },
        ];
        if poll_retry(&mut fds, timeout_ms)? == 0 {
            return Ok(false);
        }
        // Leave the shutdown byte in read_fd so WakePipe remains a permanent
        // level-triggered latch without a drain race across wakeups.
        if (fds[1].revents & (POLLIN | POLLERR | POLLHUP | POLLNVAL)) != 0 {
            return Ok(false);
        }
        if (fds[0].revents & POLLNVAL) != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "poll target fd invalid (POLLNVAL)",
            ));
        }
        Ok((fds[0].revents & (POLLIN | POLLERR | POLLHUP)) != 0)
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
    const SOCK_CLOEXEC: i32 = 0o2000000;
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

    pub fn create_cloexec_ipv6_socket(sock_type: i32) -> io::Result<RawFd> {
        let fd = unsafe { super::socket(super::AF_INET6, sock_type | SOCK_CLOEXEC, 0) };
        if fd < 0 { Err(io::Error::last_os_error()) } else { Ok(fd) }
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

    fn splice_retry(fd_in: i32, fd_out: i32, len: usize) -> io::Result<usize> {
        loop {
            let n = unsafe { splice(fd_in, std::ptr::null_mut(), fd_out, std::ptr::null_mut(), len, SPLICE_F_MOVE) };
            if n >= 0 {
                return Ok(n as usize);
            }
            let err = io::Error::last_os_error();
            if err.kind() != io::ErrorKind::Interrupted {
                return Err(err);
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
        let (src_fd, dst_fd) = (src.as_raw_fd(), dst.as_raw_fd());

        loop {
            if stop.load(Ordering::Acquire) {
                return Ok(true);
            }
            if should_pause() {
                return Ok(false);
            }
            let mut rem = match splice_retry(src_fd, fds[1], SPLICE_CHUNK) {
                Ok(0) => return Ok(true),
                Ok(n) => n,
                Err(e) if matches!(e.raw_os_error(), Some(22 | 38)) => {
                    return super::copy_buffered_fallback(src, dst, counter, stop, should_pause);
                }
                Err(e) => return Err(e),
            };
            while rem > 0 {
                let written = splice_retry(fds[0], dst_fd, rem)?;
                if written == 0 {
                    return Err(io::Error::new(io::ErrorKind::WriteZero, "splice write zero"));
                }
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

    pub fn create_cloexec_ipv6_socket(sock_type: i32) -> io::Result<RawFd> {
        let fd = unsafe { super::socket(super::AF_INET6, sock_type, 0) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        if unsafe { fcntl(fd, F_SETFD, FD_CLOEXEC) } < 0 {
            let err = io::Error::last_os_error();
            unsafe {
                let _ = close(fd);
            }
            return Err(err);
        }
        Ok(fd)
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, UdpSocket};
    use std::time::Duration;

    #[test]
    fn wake_pipe_reports_pollhup_as_readable_and_pollnval_as_err() {
        let wake = WakePipe::new().unwrap();
        let pipe_fds = platform::create_nonblocking_cloexec_pipe().unwrap();
        // Close write end so read end immediately gets POLLHUP.
        unsafe {
            let _ = close(pipe_fds[1]);
        }
        let readable = wake.wait_readable(pipe_fds[0], 200).unwrap();
        assert!(readable, "POLLHUP must return Ok(true) to prevent busy-spin");
        unsafe {
            let _ = close(pipe_fds[0]);
        }

        // Poll a closed/invalid fd (find an unused high fd to avoid colliding with parallel tests).
        let mut invalid_fd: RawFd = 4096;
        let mut pfd = PollFd {
            fd: invalid_fd,
            events: POLLIN,
            revents: 0,
        };
        while invalid_fd < 8192 {
            pfd.fd = invalid_fd;
            pfd.revents = 0;
            let rc = unsafe { poll(&mut pfd as *mut PollFd, 1 as NfdsT, 0) };
            if rc > 0 && (pfd.revents & POLLNVAL) != 0 {
                break;
            }
            invalid_fd += 1;
        }
        assert!(
            (pfd.revents & POLLNVAL) != 0,
            "could not locate an unused fd for POLLNVAL test"
        );
        let err = wake.wait_readable(invalid_fd, 200).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn wake_pipe_wait_timeout_blocks_until_timeout_or_wake() {
        let wake = WakePipe::new().unwrap();
        let start = std::time::Instant::now();
        assert!(!wake.wait_timeout(25));
        assert!(start.elapsed() >= Duration::from_millis(15));

        wake.wake();
        let start2 = std::time::Instant::now();
        assert!(wake.wait_timeout(5000));
        assert!(start2.elapsed() < Duration::from_millis(200));
    }

    #[test]
    fn dual_stack_sockets_accept_ipv4_and_ipv6() {
        let tcp = match bind_tcp_dual_stack(0) {
            Ok(l) => l,
            Err(_) => return, // Skip on IPv6-disabled hosts
        };
        let port = tcp.local_addr().unwrap().port();
        tcp.set_nonblocking(false).unwrap();

        let c4 = TcpStream::connect_timeout(
            &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            Duration::from_secs(2),
        )
        .unwrap();
        let (_s4, _) = tcp.accept().unwrap();
        drop(c4);

        if let Ok(c6) = TcpStream::connect_timeout(
            &SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
            Duration::from_secs(2),
        ) {
            let (_s6, _) = tcp.accept().unwrap();
            drop(c6);
        }

        let udp = bind_udp_dual_stack(0).unwrap();
        let uport = udp.local_addr().unwrap().port();
        udp.set_read_timeout(Some(Duration::from_secs(2))).unwrap();

        let u4 = UdpSocket::bind("127.0.0.1:0").unwrap();
        u4.send_to(b"v4", SocketAddr::from((Ipv4Addr::LOCALHOST, uport))).unwrap();
        let mut buf = [0u8; 16];
        let (n, peer) = udp.recv_from(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"v4");
        udp.send_to(b"ok4", peer).unwrap();
        u4.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let (rn, _) = u4.recv_from(&mut buf).unwrap();
        assert_eq!(&buf[..rn], b"ok4");
    }
}
