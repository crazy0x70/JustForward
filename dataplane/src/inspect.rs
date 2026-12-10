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

fn append_capped(dst: &mut Vec<u8>, src: &[u8], max_len: usize) {
    if dst.len() < max_len {
        let take = (max_len - dst.len()).min(src.len());
        dst.extend_from_slice(&src[..take]);
    }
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

    fn mark_blocked(&self, inner: &mut InspectionInner, proto: &'static str) -> Option<&'static str> {
        inner.blocked = true;
        inner.client_done = true;
        self.socks_candidate.store(false, Ordering::Release);
        self.client_done_fast.store(true, Ordering::Release);
        Some(proto)
    }

    fn clear_socks(&self, inner: &mut InspectionInner) {
        inner.socks_version = 0;
        inner.socks5_methods = [false; 256];
        inner.server_sample.clear();
        self.socks_candidate.store(false, Ordering::Release);
    }

    pub fn can_promote_client_fastpath(&self) -> bool {
        !self.policy.enabled() || self.client_done_fast.load(Ordering::Acquire)
    }

    pub fn can_promote_server_fastpath(&self) -> bool {
        !self.policy.block_socks
            || (self.client_done_fast.load(Ordering::Acquire) && !self.socks_candidate.load(Ordering::Acquire))
    }

    pub fn inspect_client(&self, chunk: &[u8]) -> Option<&'static str> {
        if chunk.is_empty() || !self.policy.enabled() || self.client_done_fast.load(Ordering::Acquire) {
            return None;
        }
        let mut inner = self.inner.lock().unwrap();
        if inner.blocked || inner.client_done {
            return None;
        }
        append_capped(&mut inner.client_sample, chunk, SAMPLE_MAX_BYTES);
        if self.policy.block_http && detect_http_protocol(&inner.client_sample) {
            return self.mark_blocked(&mut inner, "http");
        }
        if self.policy.block_tls && detect_tls_protocol(&inner.client_sample) {
            return self.mark_blocked(&mut inner, "tls");
        }
        if self.policy.block_socks {
            if let Some((version, methods)) = detect_socks_client_handshake(&inner.client_sample) {
                inner.socks_version = version;
                inner.socks5_methods = methods;
                inner.server_sample.clear();
                self.socks_candidate.store(true, Ordering::Release);
                return None;
            }
            self.clear_socks(&mut inner);
        }
        if inner.client_sample.len() >= SAMPLE_MAX_BYTES {
            inner.client_done = true;
            self.client_done_fast.store(true, Ordering::Release);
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
        append_capped(&mut inner.server_sample, chunk, 16);
        let matched = match inner.socks_version {
            0x05 => {
                if inner.server_sample.len() < 2 {
                    return None;
                }
                let method = inner.server_sample[1];
                inner.server_sample[0] == 0x05 && (method == 0xff || inner.socks5_methods[method as usize])
            }
            0x04 => {
                if inner.server_sample.len() < 8 {
                    return None;
                }
                matches!(inner.server_sample[0], 0x00 | 0x04) && (0x5a..=0x5d).contains(&inner.server_sample[1])
            }
            _ => false,
        };
        if matched {
            return self.mark_blocked(&mut inner, "socks");
        }
        self.clear_socks(&mut inner);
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
    let Some(line_end) = data[..limit].windows(2).position(|w| w == b"\r\n") else {
        return false;
    };
    let mut parts = data[..line_end].split(|&b| b == b' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    matches!(
        method,
        b"GET" | b"POST" | b"PUT" | b"DELETE" | b"HEAD" | b"OPTIONS" | b"PATCH" | b"CONNECT" | b"TRACE"
    ) && matches!(version, b"HTTP/1.0" | b"HTTP/1.1")
        && valid_http_request_target(method, target)
}

fn valid_http_request_target(method: &[u8], target: &[u8]) -> bool {
    if target.is_empty() || !target.iter().all(|b| (0x21..=0x7e).contains(b)) {
        return false;
    }
    if method == b"CONNECT" {
        return target.contains(&b':');
    }
    if target == b"*" {
        return method == b"OPTIONS";
    }
    target[0] == b'/'
        || target.get(..7).is_some_and(|p| p.eq_ignore_ascii_case(b"http://"))
        || target.get(..8).is_some_and(|p| p.eq_ignore_ascii_case(b"https://"))
}

pub fn detect_tls_protocol(data: &[u8]) -> bool {
    if data.len() < 9 || data[0] != 0x16 || data[1] != 0x03 || !(0x01..=0x04).contains(&data[2]) || data[5] != 0x01 {
        return false;
    }
    let record_len = u16::from_be_bytes([data[3], data[4]]) as usize;
    let handshake_len = ((data[6] as usize) << 16) | ((data[7] as usize) << 8) | (data[8] as usize);
    (TLS_MIN_RECORD_SIZE..=18432).contains(&record_len) && handshake_len > 0 && handshake_len + 4 <= record_len
}

pub fn detect_socks_client_handshake(data: &[u8]) -> Option<(u8, [bool; 256])> {
    if data.len() < 2 {
        return None;
    }
    if data[0] == 0x04 {
        return detect_socks4_request(data).then_some((0x04, [false; 256]));
    }
    let n_methods = data[1] as usize;
    if data[0] != 0x05 || n_methods == 0 || n_methods > SOCKS5_MAX_METHODS || data.len() != 2 + n_methods {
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
    if data.len() < 9 || data[0] != 0x04 || !matches!(data[1], 0x01 | 0x02) {
        return false;
    }
    let Some(user_end) = data[8..].iter().position(|&b| b == 0) else {
        return false;
    };
    let mut end = 8 + user_end + 1;
    if data[4..7] == [0, 0, 0] && data[7] != 0 {
        let Some(domain_end) = data[end..].iter().position(|&b| b == 0).filter(|&p| p > 0) else {
            return false;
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
