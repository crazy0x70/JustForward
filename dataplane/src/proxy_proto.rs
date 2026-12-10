use std::io::{self, Read};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

pub const V2_SIGNATURE: [u8; 12] = [
    0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a,
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProxyProtocolInfo {
    pub source_ip: String,
    pub dest_ip: String,
    pub source_port: u16,
    pub dest_port: u16,
}

impl ProxyProtocolInfo {
    pub fn from_stream(stream: &TcpStream) -> Self {
        let mut info = Self::default();
        if let Ok(peer) = stream.peer_addr() {
            info.source_ip = peer.ip().to_string();
            info.source_port = peer.port();
        }
        if let Ok(local) = stream.local_addr() {
            info.dest_ip = local.ip().to_string();
            info.dest_port = local.port();
        }
        info
    }
}

fn matches_prefix(buf: &[u8], sig: &[u8]) -> bool {
    buf.starts_with(sig) || sig.starts_with(buf)
}

pub fn consume_proxy_protocol_from_stream(
    stream: &mut TcpStream,
    initial: &[u8],
    timeout: Duration,
) -> Result<(ProxyProtocolInfo, Vec<u8>, bool), String> {
    let mut buf = initial.to_vec();
    if buf.is_empty() {
        return consume_proxy_protocol(&buf);
    }
    let deadline = Instant::now() + timeout;
    if matches_prefix(&buf, b"PROXY ") {
        while !buf.is_empty()
            && buf.len() < 108
            && matches_prefix(&buf, b"PROXY ")
            && !buf.windows(2).any(|w| w == b"\r\n")
        {
            let rem_timeout = remaining_timeout(deadline)?;
            let _ = stream.set_read_timeout(Some(rem_timeout));
            let mut tmp = vec![0u8; 108 - buf.len()];
            let res = stream.read(&mut tmp);
            let _ = stream.set_read_timeout(None);
            match res {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    if buf.starts_with(b"PROXY ") && buf.windows(2).any(|w| w == b"\r\n") {
                        break;
                    }
                    if matches_prefix(&buf, b"PROXY ") {
                        return Err(e.to_string());
                    }
                    break;
                }
            }
        }
        return consume_proxy_protocol_v1(&buf);
    }

    if matches_prefix(&buf, &V2_SIGNATURE) {
        while buf.len() < 16 && matches_prefix(&buf, &V2_SIGNATURE) {
            let need = 16 - buf.len();
            read_more(stream, deadline, need, &mut buf)?;
        }
        if buf.len() >= 16 && buf.starts_with(&V2_SIGNATURE) && (buf[12] >> 4) == 0x2 {
            let total_need = 16 + u16::from_be_bytes([buf[14], buf[15]]) as usize;
            while buf.len() < total_need {
                let need = total_need - buf.len();
                read_more(stream, deadline, need, &mut buf)?;
            }
        }
    }
    consume_proxy_protocol(&buf)
}

fn remaining_timeout(deadline: Instant) -> Result<Duration, String> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| "proxy protocol header read timed out".to_string())
}

fn read_more(stream: &mut TcpStream, deadline: Instant, limit: usize, buf: &mut Vec<u8>) -> Result<(), String> {
    loop {
        let rem_timeout = remaining_timeout(deadline)?;
        let _ = stream.set_read_timeout(Some(rem_timeout));
        let mut tmp = vec![0u8; limit];
        let res = stream.read(&mut tmp);
        let _ = stream.set_read_timeout(None);
        match res {
            Ok(0) => return Err("incomplete proxy protocol v2 header".to_string()),
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                return Ok(());
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                return Err("incomplete proxy protocol v2 header".to_string());
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

pub fn consume_proxy_protocol(data: &[u8]) -> Result<(ProxyProtocolInfo, Vec<u8>, bool), String> {
    if data.starts_with(b"PROXY ") {
        return consume_proxy_protocol_v1(data);
    }
    if data.starts_with(&V2_SIGNATURE) {
        return consume_proxy_protocol_v2(data);
    }
    if !data.is_empty() && data.len() < V2_SIGNATURE.len() && V2_SIGNATURE.starts_with(data) {
        return Err("incomplete proxy protocol v2 header".to_string());
    }
    Ok((ProxyProtocolInfo::default(), data.to_vec(), false))
}

fn consume_proxy_protocol_v1(data: &[u8]) -> Result<(ProxyProtocolInfo, Vec<u8>, bool), String> {
    if !data.starts_with(b"PROXY ") {
        return Ok((ProxyProtocolInfo::default(), data.to_vec(), false));
    }
    let end = data
        .windows(2)
        .position(|w| w == b"\r\n")
        .ok_or_else(|| "incomplete proxy protocol header".to_string())?;
    let line = std::str::from_utf8(&data[..end]).map_err(|_| "invalid proxy protocol header".to_string())?;
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 2 || parts[0] != "PROXY" {
        return Err("invalid proxy protocol header".to_string());
    }
    let rem = data[end + 2..].to_vec();
    if parts[1] == "UNKNOWN" {
        return Ok((ProxyProtocolInfo::default(), rem, true));
    }
    if parts.len() != 6 || (parts[1] != "TCP4" && parts[1] != "TCP6") {
        return Err("unsupported proxy protocol header".to_string());
    }
    let source_port: u16 = parts[4]
        .parse()
        .map_err(|_| "invalid proxy protocol source port".to_string())?;
    let dest_port: u16 = parts[5]
        .parse()
        .map_err(|_| "invalid proxy protocol destination port".to_string())?;
    Ok((
        ProxyProtocolInfo {
            source_ip: parts[2].to_string(),
            dest_ip: parts[3].to_string(),
            source_port,
            dest_port,
        },
        rem,
        true,
    ))
}

fn consume_proxy_protocol_v2(data: &[u8]) -> Result<(ProxyProtocolInfo, Vec<u8>, bool), String> {
    if !data.starts_with(&V2_SIGNATURE) {
        return Ok((ProxyProtocolInfo::default(), data.to_vec(), false));
    }
    if data.len() < 16 {
        return Err("incomplete proxy protocol v2 header".to_string());
    }
    let ver_cmd = data[12];
    if ver_cmd >> 4 != 0x2 {
        return Err("invalid proxy protocol v2 version".to_string());
    }
    let cmd = ver_cmd & 0x0f;
    let fam_proto = data[13];
    let length = u16::from_be_bytes([data[14], data[15]]) as usize;
    if data.len() < 16 + length {
        return Err("incomplete proxy protocol v2 payload".to_string());
    }
    let payload = &data[16..16 + length];
    let rem = data[16 + length..].to_vec();
    if cmd == 0x0 {
        return Ok((ProxyProtocolInfo::default(), rem, true));
    }
    if cmd != 0x1 {
        return Err("unsupported proxy protocol v2 command".to_string());
    }
    match fam_proto {
        0x11 => {
            if payload.len() < 12 {
                return Err("invalid proxy protocol v2 tcp4 payload".to_string());
            }
            let src = Ipv4Addr::new(payload[0], payload[1], payload[2], payload[3]);
            let dst = Ipv4Addr::new(payload[4], payload[5], payload[6], payload[7]);
            let sport = u16::from_be_bytes([payload[8], payload[9]]);
            let dport = u16::from_be_bytes([payload[10], payload[11]]);
            Ok((
                ProxyProtocolInfo {
                    source_ip: src.to_string(),
                    dest_ip: dst.to_string(),
                    source_port: sport,
                    dest_port: dport,
                },
                rem,
                true,
            ))
        }
        0x21 => {
            if payload.len() < 36 {
                return Err("invalid proxy protocol v2 tcp6 payload".to_string());
            }
            let mut s16 = [0u8; 16];
            let mut d16 = [0u8; 16];
            s16.copy_from_slice(&payload[0..16]);
            d16.copy_from_slice(&payload[16..32]);
            let src = Ipv6Addr::from(s16);
            let dst = Ipv6Addr::from(d16);
            let sport = u16::from_be_bytes([payload[32], payload[33]]);
            let dport = u16::from_be_bytes([payload[34], payload[35]]);
            Ok((
                ProxyProtocolInfo {
                    source_ip: src.to_string(),
                    dest_ip: dst.to_string(),
                    source_port: sport,
                    dest_port: dport,
                },
                rem,
                true,
            ))
        }
        0x00 => Ok((ProxyProtocolInfo::default(), rem, true)),
        _ => Err("unsupported proxy protocol v2 address family".to_string()),
    }
}

fn resolve_endpoints(
    info: &ProxyProtocolInfo,
    fallback_source: Option<SocketAddr>,
    target_local: Option<SocketAddr>,
    target_remote: Option<SocketAddr>,
) -> Option<(IpAddr, Option<IpAddr>, u16, u16)> {
    let mut source_ip = info.source_ip.trim().to_string();
    let mut dest_ip = info.dest_ip.trim().to_string();
    let (mut source_port, mut dest_port) = (info.source_port, info.dest_port);
    if source_ip.is_empty() {
        if let Some(a) = fallback_source {
            source_ip = a.ip().to_string();
            source_port = a.port();
        }
    }
    if dest_ip.is_empty() {
        if let Some(a) = target_remote {
            dest_ip = a.ip().to_string();
            dest_port = a.port();
        }
    }
    if dest_port == 0 {
        dest_port = target_remote.map_or(0, |a| a.port());
    }
    if source_port == 0 {
        source_port = fallback_source.map_or(0, |a| a.port());
    }
    if dest_ip.is_empty() {
        if let Some(a) = target_local {
            dest_ip = a.ip().to_string();
        }
    }
    if source_port == 0 || dest_port == 0 {
        return None;
    }
    let src: IpAddr = source_ip.parse().ok()?;
    let dst = if dest_ip.is_empty() { None } else { Some(dest_ip.parse().ok()?) };
    Some((src, dst, source_port, dest_port))
}

pub fn build_proxy_protocol(
    version: u8,
    info: &ProxyProtocolInfo,
    fallback_source: Option<SocketAddr>,
    target_local: Option<SocketAddr>,
    target_remote: Option<SocketAddr>,
) -> Vec<u8> {
    let resolved = resolve_endpoints(info, fallback_source, target_local, target_remote);
    if version == 2 {
        build_v2(resolved)
    } else {
        build_v1(resolved).into_bytes()
    }
}

fn to_v4(ip: IpAddr) -> Option<Ipv4Addr> {
    match ip {
        IpAddr::V4(v4) => Some(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped(),
    }
}

fn to_v6(ip: IpAddr) -> Ipv6Addr {
    match ip {
        IpAddr::V4(v4) => v4.to_ipv6_mapped(),
        IpAddr::V6(v6) => v6,
    }
}

fn v2_packet(ver_cmd: u8, fam_proto: u8, parts: &[&[u8]]) -> Vec<u8> {
    let payload_len: usize = parts.iter().map(|p| p.len()).sum();
    let mut buf = Vec::with_capacity(16 + payload_len);
    buf.extend_from_slice(&V2_SIGNATURE);
    buf.extend_from_slice(&[ver_cmd, fam_proto]);
    buf.extend_from_slice(&(payload_len as u16).to_be_bytes());
    for part in parts {
        buf.extend_from_slice(part);
    }
    buf
}

fn build_v2(resolved: Option<(IpAddr, Option<IpAddr>, u16, u16)>) -> Vec<u8> {
    let Some((src, dst, source_port, dest_port)) = resolved else {
        return v2_packet(0x20, 0x00, &[]);
    };
    let (sp, dp) = (source_port.to_be_bytes(), dest_port.to_be_bytes());
    if let (Some(src4), Some(dst4)) = (to_v4(src), dst.map_or(Some(Ipv4Addr::LOCALHOST), to_v4)) {
        return v2_packet(0x21, 0x11, &[&src4.octets(), &dst4.octets(), &sp, &dp]);
    }
    let (src16, dst16) = (to_v6(src), dst.map_or(Ipv6Addr::LOCALHOST, to_v6));
    v2_packet(0x21, 0x21, &[&src16.octets(), &dst16.octets(), &sp, &dp])
}

fn build_v1(resolved: Option<(IpAddr, Option<IpAddr>, u16, u16)>) -> String {
    let Some((src, dst, source_port, dest_port)) = resolved else {
        return "PROXY UNKNOWN\r\n".to_string();
    };
    if let (Some(src4), Some(dst4)) = (to_v4(src), dst.map_or(Some(Ipv4Addr::LOCALHOST), to_v4)) {
        return format!("PROXY TCP4 {} {} {} {}\r\n", src4, dst4, source_port, dest_port);
    }
    let dst_str = match dst {
        Some(ip) => to_v4(ip).map_or_else(|| to_v6(ip).to_string(), |v4| format!("::ffff:{}", v4)),
        None => "::1".to_string(),
    };
    format!("PROXY TCP6 {} {} {} {}\r\n", to_v6(src), dst_str, source_port, dest_port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_v1_and_v2() {
        let info = ProxyProtocolInfo {
            source_ip: "203.0.113.5".to_string(),
            dest_ip: "198.51.100.1".to_string(),
            source_port: 51234,
            dest_port: 443,
        };
        let mut v1 = build_proxy_protocol(1, &info, None, None, None);
        v1.extend_from_slice(b"hello");
        let (parsed1, rem1, ok1) = consume_proxy_protocol(&v1).unwrap();
        assert!(ok1);
        assert_eq!(parsed1, info);
        assert_eq!(rem1, b"hello");

        let mut v2 = build_proxy_protocol(2, &info, None, None, None);
        v2.extend_from_slice(b"world");
        let (parsed2, rem2, ok2) = consume_proxy_protocol(&v2).unwrap();
        assert!(ok2);
        assert_eq!(parsed2, info);
        assert_eq!(rem2, b"world");
    }

    #[test]
    fn v2_prefix_non_proxy_payload_does_not_misparse_length() {
        use std::io::Write;
        use std::net::TcpListener;
        use std::thread;

        // Case 1: initial "\r\n" followed by 14 non-signature bytes whose bytes 14..16 are 0xFF 0xFF.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let client_t = thread::spawn(move || {
            let mut c = TcpStream::connect(addr).unwrap();
            let mut rest = b"NOT_V2_SIG!!".to_vec();
            rest.extend_from_slice(&[0xff, 0xff]);
            c.write_all(&rest).unwrap();
            // Keep connection open briefly to ensure server does not block reading 65535 bytes.
            thread::sleep(Duration::from_millis(200));
        });
        let (mut srv, _) = listener.accept().unwrap();
        let start = Instant::now();
        let (info, rem, consumed) =
            consume_proxy_protocol_from_stream(&mut srv, b"\r\n", Duration::from_secs(2)).unwrap();
        assert!(!consumed);
        assert_eq!(info, ProxyProtocolInfo::default());
        assert_eq!(rem, b"\r\nNOT_V2_SIG!!\xff\xff");
        assert!(start.elapsed() < Duration::from_secs(1));
        client_t.join().unwrap();

        // Case 2: initial "\r" followed by single non-matching byte "X" while peer stays open.
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let client_t2 = thread::spawn(move || {
            let mut c = TcpStream::connect(addr2).unwrap();
            c.write_all(b"X").unwrap();
            thread::sleep(Duration::from_millis(300));
        });
        let (mut srv2, _) = listener2.accept().unwrap();
        let start2 = Instant::now();
        let (_info2, rem2, consumed2) =
            consume_proxy_protocol_from_stream(&mut srv2, b"\r", Duration::from_secs(2)).unwrap();
        assert!(!consumed2);
        assert_eq!(rem2, b"\rX");
        assert!(start2.elapsed() < Duration::from_millis(250));
        client_t2.join().unwrap();

        // Case 3: valid V2 signature with invalid version nibble and huge length fails immediately.
        let listener3 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr3 = listener3.local_addr().unwrap();
        let client_t3 = thread::spawn(move || {
            let mut c = TcpStream::connect(addr3).unwrap();
            let mut hdr = Vec::from(V2_SIGNATURE);
            hdr.extend_from_slice(&[0x11, 0x11, 0xff, 0xff]);
            c.write_all(&hdr[2..]).unwrap();
            thread::sleep(Duration::from_millis(200));
        });
        let (mut srv3, _) = listener3.accept().unwrap();
        let start3 = Instant::now();
        let err = consume_proxy_protocol_from_stream(&mut srv3, &V2_SIGNATURE[..2], Duration::from_secs(2))
            .unwrap_err();
        assert!(err.contains("version"), "unexpected error: {}", err);
        assert!(start3.elapsed() < Duration::from_millis(200));
        client_t3.join().unwrap();
    }

    #[test]
    fn mixed_ipv4_src_ipv6_dst_uses_ipv6_proxy_encoding() {
        let info = ProxyProtocolInfo {
            source_ip: "203.0.113.5".to_string(),
            dest_ip: "2001:db8::1".to_string(),
            source_port: 40000,
            dest_port: 443,
        };

        let v2 = build_proxy_protocol(2, &info, None, None, None);
        assert_eq!(v2.len(), 52);
        assert_eq!(v2[13], 0x21); // AF_INET6 + STREAM
        let (parsed2, rem2, ok2) = consume_proxy_protocol(&v2).unwrap();
        assert!(ok2);
        assert!(rem2.is_empty());
        assert_eq!(parsed2.source_ip, "::ffff:203.0.113.5");
        assert_eq!(parsed2.dest_ip, "2001:db8::1");
        assert_eq!(parsed2.source_port, 40000);
        assert_eq!(parsed2.dest_port, 443);

        let v1 = build_proxy_protocol(1, &info, None, None, None);
        let v1_str = std::str::from_utf8(&v1).unwrap();
        assert!(v1_str.starts_with("PROXY TCP6 "), "got {}", v1_str);
        let (parsed1, rem1, ok1) = consume_proxy_protocol(&v1).unwrap();
        assert!(ok1);
        assert!(rem1.is_empty());
        assert_eq!(parsed1.source_ip, "::ffff:203.0.113.5");
        assert_eq!(parsed1.dest_ip, "2001:db8::1");
    }
}
