use std::io::{self, Read};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::time::Duration;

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

pub fn consume_proxy_protocol_from_stream(
    stream: &mut TcpStream,
    initial: &[u8],
    timeout: Duration,
) -> Result<(ProxyProtocolInfo, Vec<u8>, bool), String> {
    let mut buf = initial.to_vec();
    if buf.is_empty() {
        return consume_proxy_protocol(&buf);
    }
    if buf.starts_with(b"PROXY ") || b"PROXY ".starts_with(&buf) {
        while !buf.is_empty()
            && buf.len() < 108
            && (buf.starts_with(b"PROXY ") || b"PROXY ".starts_with(&buf))
            && !buf.windows(2).any(|w| w == b"\r\n")
        {
            let _ = stream.set_read_timeout(Some(timeout));
            let mut tmp = vec![0u8; 108 - buf.len()];
            let res = stream.read(&mut tmp);
            let _ = stream.set_read_timeout(None);
            match res {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
                Err(e) => {
                    if buf.starts_with(b"PROXY ") && buf.windows(2).any(|w| w == b"\r\n") {
                        break;
                    }
                    if buf.starts_with(b"PROXY ") || b"PROXY ".starts_with(&buf) {
                        return Err(e.to_string());
                    }
                    break;
                }
            }
        }
        return consume_proxy_protocol_v1(&buf);
    }

    if buf.starts_with(&V2_SIGNATURE) || V2_SIGNATURE.starts_with(&buf) {
        while buf.len() < 16 {
            let need = 16 - buf.len();
            read_more(stream, timeout, need, &mut buf)?;
        }
        let payload_len = u16::from_be_bytes([buf[14], buf[15]]) as usize;
        let total_need = 16 + payload_len;
        while buf.len() < total_need {
            let need = total_need - buf.len();
            read_more(stream, timeout, need, &mut buf)?;
        }
    }
    consume_proxy_protocol(&buf)
}

fn read_more(stream: &mut TcpStream, timeout: Duration, limit: usize, buf: &mut Vec<u8>) -> Result<(), String> {
    let _ = stream.set_read_timeout(Some(timeout));
    let mut tmp = vec![0u8; limit];
    let res = stream.read(&mut tmp);
    let _ = stream.set_read_timeout(None);
    match res {
        Ok(0) => Err("incomplete proxy protocol v2 header".to_string()),
        Ok(n) => {
            buf.extend_from_slice(&tmp[..n]);
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => Err("incomplete proxy protocol v2 header".to_string()),
        Err(e) => Err(e.to_string()),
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

fn endpoint_values(
    info: &ProxyProtocolInfo,
    fallback_source: Option<SocketAddr>,
    target_local: Option<SocketAddr>,
    target_remote: Option<SocketAddr>,
) -> (String, String, u16, u16) {
    let mut source_ip = info.source_ip.trim().to_string();
    let mut dest_ip = info.dest_ip.trim().to_string();
    let mut source_port = info.source_port;
    let mut dest_port = info.dest_port;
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
        if let Some(a) = target_remote {
            dest_port = a.port();
        }
    }
    if source_port == 0 {
        if let Some(a) = fallback_source {
            source_port = a.port();
        }
    }
    if dest_ip.is_empty() {
        if let Some(a) = target_local {
            dest_ip = a.ip().to_string();
        }
    }
    (source_ip, dest_ip, source_port, dest_port)
}

pub fn build_proxy_protocol(
    version: u8,
    info: &ProxyProtocolInfo,
    fallback_source: Option<SocketAddr>,
    target_local: Option<SocketAddr>,
    target_remote: Option<SocketAddr>,
) -> Vec<u8> {
    if version == 2 {
        build_v2(info, fallback_source, target_local, target_remote)
    } else {
        build_v1(info, fallback_source, target_local, target_remote).into_bytes()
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

fn build_v2_local() -> Vec<u8> {
    let mut buf = vec![0u8; 16];
    buf[..12].copy_from_slice(&V2_SIGNATURE);
    buf[12] = 0x20;
    buf[13] = 0x00;
    buf
}

fn build_v2(
    info: &ProxyProtocolInfo,
    fallback_source: Option<SocketAddr>,
    target_local: Option<SocketAddr>,
    target_remote: Option<SocketAddr>,
) -> Vec<u8> {
    let (source_ip, dest_ip, source_port, dest_port) =
        endpoint_values(info, fallback_source, target_local, target_remote);
    let src: IpAddr = match source_ip.parse() {
        Ok(ip) => ip,
        Err(_) => return build_v2_local(),
    };
    let dst: Option<IpAddr> = if dest_ip.is_empty() {
        None
    } else {
        match dest_ip.parse() {
            Ok(ip) => Some(ip),
            Err(_) => return build_v2_local(),
        }
    };
    if source_port == 0 || dest_port == 0 {
        return build_v2_local();
    }
    if let Some(src4) = to_v4(src) {
        let dst4 = dst.and_then(to_v4).unwrap_or(Ipv4Addr::LOCALHOST);
        let mut buf = vec![0u8; 28];
        buf[..12].copy_from_slice(&V2_SIGNATURE);
        buf[12] = 0x21;
        buf[13] = 0x11;
        buf[14..16].copy_from_slice(&12u16.to_be_bytes());
        buf[16..20].copy_from_slice(&src4.octets());
        buf[20..24].copy_from_slice(&dst4.octets());
        buf[24..26].copy_from_slice(&source_port.to_be_bytes());
        buf[26..28].copy_from_slice(&dest_port.to_be_bytes());
        return buf;
    }
    let src16 = to_v6(src);
    let dst16 = dst.map(to_v6).unwrap_or(Ipv6Addr::LOCALHOST);
    let mut buf = vec![0u8; 52];
    buf[..12].copy_from_slice(&V2_SIGNATURE);
    buf[12] = 0x21;
    buf[13] = 0x21;
    buf[14..16].copy_from_slice(&36u16.to_be_bytes());
    buf[16..32].copy_from_slice(&src16.octets());
    buf[32..48].copy_from_slice(&dst16.octets());
    buf[48..50].copy_from_slice(&source_port.to_be_bytes());
    buf[50..52].copy_from_slice(&dest_port.to_be_bytes());
    buf
}

fn build_v1(
    info: &ProxyProtocolInfo,
    fallback_source: Option<SocketAddr>,
    target_local: Option<SocketAddr>,
    target_remote: Option<SocketAddr>,
) -> String {
    let (source_ip, dest_ip, source_port, dest_port) =
        endpoint_values(info, fallback_source, target_local, target_remote);
    let src: IpAddr = match source_ip.parse() {
        Ok(ip) => ip,
        Err(_) => return "PROXY UNKNOWN\r\n".to_string(),
    };
    let dst: Option<IpAddr> = if dest_ip.is_empty() {
        None
    } else {
        match dest_ip.parse() {
            Ok(ip) => Some(ip),
            Err(_) => return "PROXY UNKNOWN\r\n".to_string(),
        }
    };
    if source_port == 0 || dest_port == 0 {
        return "PROXY UNKNOWN\r\n".to_string();
    }
    if let Some(src4) = to_v4(src) {
        let dst4 = dst.and_then(to_v4).unwrap_or(Ipv4Addr::LOCALHOST);
        return format!("PROXY TCP4 {} {} {} {}\r\n", src4, dst4, source_port, dest_port);
    }
    let src16 = to_v6(src);
    let dst_str = match dst {
        Some(ip) => match to_v4(ip) {
            Some(v4) => format!("::ffff:{}", v4),
            None => to_v6(ip).to_string(),
        },
        None => "::1".to_string(),
    };
    format!("PROXY TCP6 {} {} {} {}\r\n", src16, dst_str, source_port, dest_port)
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
}
