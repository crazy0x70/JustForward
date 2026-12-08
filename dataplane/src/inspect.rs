use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use crate::protocol::ProtocolPolicy;

pub const SAMPLE_MAX_BYTES: usize = 512;
pub const TLS_MIN_RECORD_SIZE: usize = 64;
pub const SOCKS5_MAX_METHODS: usize = 16;

struct InspectionInner {
    client_sample: Vec<u8>,
    server_sample: Vec<u8>,
    socks_version: u8,
    socks5_methods: [bool; 256],
    client_done: bool,
    blocked: bool,
}

pub struct ProtocolInspection {
    policy: ProtocolPolicy,
    socks_candidate: AtomicBool,
    client_done_fast: AtomicBool,
    inner: Mutex<InspectionInner>,
}

impl ProtocolInspection {
    pub fn new(policy: ProtocolPolicy) -> Self {
        let initially_done = !policy.enabled();
        Self {
            policy,
            socks_candidate: AtomicBool::new(false),
            client_done_fast: AtomicBool::new(initially_done),
            inner: Mutex::new(InspectionInner {
                client_sample: Vec::new(),
                server_sample: Vec::new(),
                socks_version: 0,
                socks5_methods: [false; 256],
                client_done: initially_done,
                blocked: false,
            }),
        }
    }

    pub fn can_promote_client_fastpath(&self) -> bool {
        !self.policy.enabled() || self.client_done_fast.load(Ordering::Acquire)
    }

    pub fn can_promote_server_fastpath(&self) -> bool {
        !self.policy.block_socks || (self.client_done_fast.load(Ordering::Acquire) && !self.socks_candidate.load(Ordering::Acquire))
    }

    pub fn inspect_client(&self, chunk: &[u8]) -> Option<&'static str> {
        if chunk.is_empty() || !self.policy.enabled() || self.client_done_fast.load(Ordering::Acquire) {
            return None;
        }
        let mut inner = self.inner.lock().unwrap();
        if inner.blocked || inner.client_done {
            return None;
        }
        if inner.client_sample.len() < SAMPLE_MAX_BYTES {
            let take = (SAMPLE_MAX_BYTES - inner.client_sample.len()).min(chunk.len());
            inner.client_sample.extend_from_slice(&chunk[..take]);
        }
        if self.policy.block_http && detect_http_protocol(&inner.client_sample) {
            inner.blocked = true;
            inner.client_done = true;
            self.socks_candidate.store(false, Ordering::Release);
            self.client_done_fast.store(true, Ordering::Release);
            return Some("http");
        }
        if self.policy.block_tls && detect_tls_protocol(&inner.client_sample) {
            inner.blocked = true;
            inner.client_done = true;
            self.socks_candidate.store(false, Ordering::Release);
            self.client_done_fast.store(true, Ordering::Release);
            return Some("tls");
        }
        if !self.policy.block_socks {
            if inner.client_sample.len() >= SAMPLE_MAX_BYTES {
                inner.client_done = true;
                self.client_done_fast.store(true, Ordering::Release);
            }
            return None;
        }
        match detect_socks_client_handshake(&inner.client_sample) {
            None => {
                inner.socks_version = 0;
                inner.socks5_methods = [false; 256];
                inner.server_sample.clear();
                self.socks_candidate.store(false, Ordering::Release);
                if inner.client_sample.len() >= SAMPLE_MAX_BYTES {
                    inner.client_done = true;
                    self.client_done_fast.store(true, Ordering::Release);
                }
            }
            Some((version, methods)) => {
                inner.socks_version = version;
                inner.socks5_methods = methods;
                inner.server_sample.clear();
                self.socks_candidate.store(true, Ordering::Release);
            }
        }
        None
    }

    pub fn inspect_server(&self, chunk: &[u8]) -> Option<&'static str> {
        if chunk.is_empty() || !self.socks_candidate.load(Ordering::Acquire) {
            return None;
        }
        let mut inner = self.inner.lock().unwrap();
        if inner.blocked || inner.socks_version == 0 {
            return None;
        }
        if inner.server_sample.len() < 16 {
            let take = (16 - inner.server_sample.len()).min(chunk.len());
            inner.server_sample.extend_from_slice(&chunk[..take]);
        }
        match inner.socks_version {
            0x05 => {
                if inner.server_sample.len() < 2 {
                    return None;
                }
                let method = inner.server_sample[1];
                if inner.server_sample[0] == 0x05 && (method == 0xff || inner.socks5_methods[method as usize]) {
                    inner.blocked = true;
                    inner.client_done = true;
                    self.socks_candidate.store(false, Ordering::Release);
                    self.client_done_fast.store(true, Ordering::Release);
                    return Some("socks");
                }
            }
            0x04 => {
                if inner.server_sample.len() < 8 {
                    return None;
                }
                let status = inner.server_sample[1];
                if (inner.server_sample[0] == 0x00 || inner.server_sample[0] == 0x04)
                    && (0x5a..=0x5d).contains(&status)
                {
                    inner.blocked = true;
                    inner.client_done = true;
                    self.socks_candidate.store(false, Ordering::Release);
                    self.client_done_fast.store(true, Ordering::Release);
                    return Some("socks");
                }
            }
            _ => {}
        }
        inner.socks_version = 0;
        inner.socks5_methods = [false; 256];
        inner.server_sample.clear();
        self.socks_candidate.store(false, Ordering::Release);
        None
    }
}

pub fn detect_http_protocol(data: &[u8]) -> bool {
    if data.starts_with(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n") {
        return true;
    }
    let limit = data.len().min(256);
    if limit < b"GET / HTTP/1.0\r\n".len() {
        return false;
    }
    let line_end = match data[..limit].windows(2).position(|w| w == b"\r\n") {
        Some(pos) => pos,
        None => return false,
    };
    let line = &data[..line_end];
    let mut parts = line.split(|&b| b == b' ');
    let method = match parts.next() {
        Some(m) => m,
        None => return false,
    };
    let target = match parts.next() {
        Some(t) => t,
        None => return false,
    };
    let version = match parts.next() {
        Some(v) => v,
        None => return false,
    };
    if parts.next().is_some() {
        return false;
    }
    let method_ok = matches!(
        method,
        b"GET"
            | b"POST"
            | b"PUT"
            | b"DELETE"
            | b"HEAD"
            | b"OPTIONS"
            | b"PATCH"
            | b"CONNECT"
            | b"TRACE"
    );
    if !method_ok {
        return false;
    }
    if version != b"HTTP/1.0" && version != b"HTTP/1.1" {
        return false;
    }
    valid_http_request_target(method, target)
}

fn valid_http_request_target(method: &[u8], target: &[u8]) -> bool {
    if target.is_empty() {
        return false;
    }
    for &b in target {
        if !(0x21..=0x7e).contains(&b) {
            return false;
        }
    }
    if method == b"CONNECT" {
        return target.contains(&b':');
    }
    if target == b"*" {
        return method == b"OPTIONS";
    }
    if target[0] == b'/' {
        return true;
    }
    if target.len() >= 7 && target[..7].eq_ignore_ascii_case(b"http://") {
        return true;
    }
    target.len() >= 8 && target[..8].eq_ignore_ascii_case(b"https://")
}

pub fn detect_tls_protocol(data: &[u8]) -> bool {
    if data.len() < 9 {
        return false;
    }
    if data[0] != 0x16 || data[1] != 0x03 || !(0x01..=0x04).contains(&data[2]) {
        return false;
    }
    let record_len = u16::from_be_bytes([data[3], data[4]]) as usize;
    if !(TLS_MIN_RECORD_SIZE..=18432).contains(&record_len) {
        return false;
    }
    if data[5] != 0x01 {
        return false;
    }
    let handshake_len = ((data[6] as usize) << 16) | ((data[7] as usize) << 8) | (data[8] as usize);
    handshake_len > 0 && handshake_len + 4 <= record_len
}

pub fn detect_socks_client_handshake(data: &[u8]) -> Option<(u8, [bool; 256])> {
    if data.len() < 2 {
        return None;
    }
    if data[0] == 0x04 {
        return if detect_socks4_request(data) {
            Some((0x04, [false; 256]))
        } else {
            None
        };
    }
    if data[0] != 0x05 {
        return None;
    }
    let n_methods = data[1] as usize;
    if n_methods == 0 || n_methods > SOCKS5_MAX_METHODS || data.len() != 2 + n_methods {
        return None;
    }
    let mut methods = [false; 256];
    for &m in &data[2..] {
        if m == 0xff || methods[m as usize] {
            return None;
        }
        methods[m as usize] = true;
    }
    Some((0x05, methods))
}

fn detect_socks4_request(data: &[u8]) -> bool {
    if data.len() < 9 || data[0] != 0x04 || (data[1] != 0x01 && data[1] != 0x02) {
        return false;
    }
    let user_end = match data[8..].iter().position(|&b| b == 0) {
        Some(pos) => pos,
        None => return false,
    };
    let mut end = 8 + user_end + 1;
    let is_socks4a = data[4] == 0 && data[5] == 0 && data[6] == 0 && data[7] != 0;
    if is_socks4a {
        let domain_end = match data[end..].iter().position(|&b| b == 0) {
            Some(pos) if pos > 0 => pos,
            _ => return false,
        };
        end += domain_end + 1;
    }
    end == data.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_http1_and_http2_and_rejects_noise() {
        assert!(detect_http_protocol(b"GET /health HTTP/1.1\r\nHost: a\r\n\r\n"));
        assert!(detect_http_protocol(b"CONNECT example.com:443 HTTP/1.1\r\n\r\n"));
        assert!(detect_http_protocol(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"));
        assert!(!detect_http_protocol(b"SSH-2.0-OpenSSH_9.6\r\n"));
    }

    #[test]
    fn detects_tls_client_hello() {
        let mut hello = vec![0x16, 0x03, 0x01, 0x00, 0x60, 0x01, 0x00, 0x00, 0x5c];
        hello.resize(101, 0);
        assert!(detect_tls_protocol(&hello));
        assert!(!detect_tls_protocol(&[0x16, 0x03, 0x01, 0x00, 0x10, 0x01, 0x00, 0x00, 0x0c]));
    }

    #[test]
    fn confirms_socks5_only_after_server_reply() {
        let insp = ProtocolInspection::new(ProtocolPolicy {
            block_http: false,
            block_tls: false,
            block_socks: true,
        });
        assert_eq!(insp.inspect_client(&[0x05, 0x02, 0x00, 0x02]), None);
        assert_eq!(insp.inspect_server(&[0x05, 0x00]), Some("socks"));
    }

    #[test]
    fn promotes_to_fastpath_after_sample_window() {
        let insp = ProtocolInspection::new(ProtocolPolicy {
            block_http: true,
            block_tls: true,
            block_socks: false,
        });
        assert!(!insp.can_promote_client_fastpath());
        assert_eq!(insp.inspect_client(&vec![0xaa; SAMPLE_MAX_BYTES]), None);
        assert!(insp.can_promote_client_fastpath());
    }
}
