use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

impl JsonValue {
    pub fn as_object(&self) -> Option<&BTreeMap<String, JsonValue>> {
        match self {
            JsonValue::Object(m) => Some(m),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            JsonValue::Array(v) => Some(v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsonValue::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            JsonValue::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            JsonValue::Int(i) => Some(*i),
            JsonValue::Float(f) if f.is_finite() => Some(*f as i64),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        self.as_i64().and_then(|v| if v >= 0 { Some(v as u64) } else { None })
    }

    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        self.as_object()?.get(key)
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
    depth: usize,
}

const MAX_JSON_DEPTH: usize = 64;

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
            depth: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn next_byte(&mut self) -> Option<u8> {
        let b = self.peek()?;
        self.pos += 1;
        Some(b)
    }

    fn parse_value(&mut self) -> Result<JsonValue, String> {
        self.skip_ws();
        let b = self.peek().ok_or_else(|| "unexpected end of json".to_string())?;
        match b {
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b'"' => self.parse_string().map(JsonValue::Str),
            b't' => self.parse_literal(b"true", JsonValue::Bool(true)),
            b'f' => self.parse_literal(b"false", JsonValue::Bool(false)),
            b'n' => self.parse_literal(b"null", JsonValue::Null),
            b'-' | b'0'..=b'9' => self.parse_number(),
            _ => Err(format!("unexpected json byte 0x{:02x} at {}", b, self.pos)),
        }
    }

    fn parse_literal(&mut self, lit: &[u8], val: JsonValue) -> Result<JsonValue, String> {
        if self.bytes.len() - self.pos >= lit.len() && &self.bytes[self.pos..self.pos + lit.len()] == lit {
            self.pos += lit.len();
            Ok(val)
        } else {
            Err(format!("invalid json literal at {}", self.pos))
        }
    }

    fn parse_object(&mut self) -> Result<JsonValue, String> {
        if self.depth >= MAX_JSON_DEPTH {
            return Err("json nesting too deep".to_string());
        }
        self.depth += 1;
        self.pos += 1; // '{'
        let mut map = BTreeMap::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            self.depth -= 1;
            return Ok(JsonValue::Object(map));
        }
        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                return Err(format!("expected object key string at {}", self.pos));
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.next_byte() != Some(b':') {
                return Err(format!("expected ':' at {}", self.pos));
            }
            let val = self.parse_value()?;
            map.insert(key, val);
            self.skip_ws();
            match self.next_byte() {
                Some(b',') => continue,
                Some(b'}') => break,
                _ => return Err(format!("expected ',' or '}}' at {}", self.pos)),
            }
        }
        self.depth -= 1;
        Ok(JsonValue::Object(map))
    }

    fn parse_array(&mut self) -> Result<JsonValue, String> {
        if self.depth >= MAX_JSON_DEPTH {
            return Err("json nesting too deep".to_string());
        }
        self.depth += 1;
        self.pos += 1; // '['
        let mut arr = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            self.depth -= 1;
            return Ok(JsonValue::Array(arr));
        }
        loop {
            let val = self.parse_value()?;
            arr.push(val);
            self.skip_ws();
            match self.next_byte() {
                Some(b',') => continue,
                Some(b']') => break,
                _ => return Err(format!("expected ',' or ']' at {}", self.pos)),
            }
        }
        self.depth -= 1;
        Ok(JsonValue::Array(arr))
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.bytes.len() - self.pos < 4 {
            return Err("truncated unicode escape".to_string());
        }
        let s = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
            .map_err(|_| "invalid utf8 in unicode escape".to_string())?;
        self.pos += 4;
        u16::from_str_radix(s, 16).map_err(|_| "invalid hex in unicode escape".to_string())
    }

    fn parse_string(&mut self) -> Result<String, String> {
        self.pos += 1; // '"'
        let mut out = String::new();
        let mut chunk_start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                if self.pos > chunk_start {
                    let slice = std::str::from_utf8(&self.bytes[chunk_start..self.pos])
                        .map_err(|_| "invalid utf8 string".to_string())?;
                    out.push_str(slice);
                }
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                if self.pos > chunk_start {
                    let slice = std::str::from_utf8(&self.bytes[chunk_start..self.pos])
                        .map_err(|_| "invalid utf8 string".to_string())?;
                    out.push_str(slice);
                }
                self.pos += 1;
                let esc = self.next_byte().ok_or_else(|| "truncated escape".to_string())?;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000c}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.bytes.len() - self.pos >= 2
                                && self.bytes[self.pos] == b'\\'
                                && self.bytes[self.pos + 1] == b'u'
                            {
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&low) {
                                    let combined = 0x10000
                                        + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                    if let Some(ch) = char::from_u32(combined) {
                                        out.push(ch);
                                    }
                                }
                            }
                        } else if let Some(ch) = char::from_u32(code as u32) {
                            out.push(ch);
                        }
                    }
                    _ => return Err(format!("invalid escape \\{}", esc as char)),
                }
                chunk_start = self.pos;
                continue;
            }
            if b < 0x20 {
                return Err("unescaped control char in json string".to_string());
            }
            self.pos += 1;
        }
        Err("unterminated json string".to_string())
    }

    fn parse_number(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        let mut is_float = false;
        while let Some(b) = self.peek() {
            match b {
                b'0'..=b'9' => self.pos += 1,
                b'.' | b'e' | b'E' | b'+' | b'-' if self.pos > start => {
                    is_float = true;
                    self.pos += 1;
                }
                _ => break,
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "invalid number utf8".to_string())?;
        if !is_float {
            if let Ok(i) = s.parse::<i64>() {
                return Ok(JsonValue::Int(i));
            }
        }
        s.parse::<f64>()
            .map(JsonValue::Float)
            .map_err(|_| format!("invalid json number {}", s))
    }
}

pub fn parse_json(input: &str) -> Result<JsonValue, String> {
    let mut p = JsonParser::new(input);
    let val = p.parse_value()?;
    p.skip_ws();
    if p.pos != p.bytes.len() {
        return Err(format!("trailing characters at {}", p.pos));
    }
    Ok(val)
}

pub fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProtocolPolicy {
    pub block_http: bool,
    pub block_socks: bool,
    pub block_tls: bool,
}

impl ProtocolPolicy {
    pub fn enabled(self) -> bool {
        self.block_http || self.block_socks || self.block_tls
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardRuleSpec {
    pub rule_id: i64,
    pub tunnel_id: i64,
    pub listen_port: u16,
    pub bind_address: String,
    pub target_ip: String,
    pub target_port: u16,
    pub backend_port: u16,
    pub backend_forward_type: String,
    pub protocol: String,
    pub policy: ProtocolPolicy,
    pub proxy_protocol_receive: bool,
    pub proxy_protocol_send: bool,
    pub proxy_protocol_version: u8,
    pub limit_in: i64,
    pub limit_out: i64,
    pub rate_limit_scope: String,
}

impl GuardRuleSpec {
    pub fn guard_id(&self) -> String {
        format!("{}:{}", self.rule_id, self.listen_port)
    }

    pub fn normalized_protocol(&self) -> &'static str {
        match self.protocol.trim().to_ascii_lowercase().as_str() {
            "tcp" => "tcp",
            "udp" => "udp",
            _ => "both",
        }
    }

    pub fn tcp_enabled(&self) -> bool {
        self.normalized_protocol() != "udp"
    }

    pub fn udp_enabled(&self) -> bool {
        self.normalized_protocol() != "tcp"
    }

    pub fn clean_bind_address(&self) -> String {
        self.bind_address
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_string()
    }

    pub fn normalized_proxy_version(&self) -> u8 {
        if self.proxy_protocol_version == 2 {
            2
        } else {
            1
        }
    }

    pub fn normalized_rate_scope(&self) -> String {
        let s = self.rate_limit_scope.trim().to_ascii_lowercase();
        if !s.is_empty() {
            s
        } else {
            format!("guard:{}:{}", self.rule_id, self.listen_port)
        }
    }

    pub fn routing_signature(&self) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
            self.rule_id,
            self.tunnel_id,
            self.listen_port,
            self.clean_bind_address(),
            self.target_ip,
            self.target_port,
            self.backend_port,
            self.backend_forward_type.trim(),
            self.normalized_protocol(),
            self.policy.block_http,
            self.policy.block_socks,
            self.policy.block_tls,
            self.proxy_protocol_receive,
            self.proxy_protocol_send,
            self.normalized_proxy_version()
        )
    }

    pub fn from_json(val: &JsonValue) -> Result<Self, String> {
        let rule_id = val.get("ruleId").and_then(JsonValue::as_i64).unwrap_or(0);
        let tunnel_id = val.get("tunnelId").and_then(JsonValue::as_i64).unwrap_or(0);
        let raw_listen = val
            .get("listenPort")
            .and_then(JsonValue::as_i64)
            .filter(|&v| v > 0)
            .or_else(|| val.get("sourcePort").and_then(JsonValue::as_i64))
            .unwrap_or(0);
        let listen_port = u16::try_from(raw_listen).unwrap_or(0);
        let bind_address = val
            .get("bindAddress")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_string();
        let target_ip = val
            .get("targetIp")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let target_port = u16::try_from(val.get("targetPort").and_then(JsonValue::as_i64).unwrap_or(0)).unwrap_or(0);
        let backend_port = u16::try_from(val.get("backendPort").and_then(JsonValue::as_i64).unwrap_or(0)).unwrap_or(0);
        let backend_forward_type = val
            .get("backendForwardType")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_string();
        let protocol = val
            .get("protocol")
            .and_then(JsonValue::as_str)
            .unwrap_or("both")
            .to_string();

        let policy_obj = val.get("policy");
        let policy = ProtocolPolicy {
            block_http: policy_obj
                .and_then(|p| p.get("blockHttp"))
                .and_then(JsonValue::as_bool)
                .unwrap_or(false)
                || val.get("blockHttp").and_then(JsonValue::as_bool).unwrap_or(false),
            block_socks: policy_obj
                .and_then(|p| p.get("blockSocks"))
                .and_then(JsonValue::as_bool)
                .unwrap_or(false)
                || val.get("blockSocks").and_then(JsonValue::as_bool).unwrap_or(false),
            block_tls: policy_obj
                .and_then(|p| p.get("blockTls"))
                .and_then(JsonValue::as_bool)
                .unwrap_or(false)
                || val.get("blockTls").and_then(JsonValue::as_bool).unwrap_or(false),
        };

        let proxy_protocol_receive = val
            .get("proxyProtocolReceive")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false);
        let proxy_protocol_send = val
            .get("proxyProtocolSend")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false);
        let proxy_protocol_version = val
            .get("proxyProtocolVersion")
            .and_then(JsonValue::as_i64)
            .map(|v| if v == 2 { 2 } else { 1 })
            .unwrap_or(1);
        let limit_in = val.get("limitIn").and_then(JsonValue::as_i64).unwrap_or(0).max(0);
        let limit_out = val.get("limitOut").and_then(JsonValue::as_i64).unwrap_or(0).max(0);
        let rate_limit_scope = val
            .get("rateLimitScope")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_string();

        Ok(Self {
            rule_id,
            tunnel_id,
            listen_port,
            bind_address,
            target_ip,
            target_port,
            backend_port,
            backend_forward_type,
            protocol,
            policy,
            proxy_protocol_receive,
            proxy_protocol_send,
            proxy_protocol_version,
            limit_in,
            limit_out,
            rate_limit_scope,
        })
    }
}

#[derive(Debug)]
pub enum Command {
    Apply {
        id: u64,
        guards: Vec<GuardRuleSpec>,
    },
    Snapshot {
        id: u64,
    },
    Shutdown {
        id: u64,
    },
}

pub fn parse_command(line: &str) -> Result<Command, String> {
    let val = parse_json(line)?;
    let op = val
        .get("op")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "missing op".to_string())?;
    let id = val.get("id").and_then(JsonValue::as_u64).unwrap_or(0);
    match op {
        "apply" => {
            let mut guards = Vec::new();
            if let Some(arr) = val.get("guards").and_then(JsonValue::as_array) {
                for item in arr {
                    guards.push(GuardRuleSpec::from_json(item)?);
                }
            }
            Ok(Command::Apply { id, guards })
        }
        "snapshot" => Ok(Command::Snapshot { id }),
        "shutdown" => Ok(Command::Shutdown { id }),
        other => Err(format!("unknown op {}", other)),
    }
}

#[derive(Debug, Clone)]
pub struct GuardTrafficStat {
    pub rule_id: i64,
    pub listen_port: u16,
    pub protocol: String,
    pub tcp_ready: bool,
    pub udp_ready: bool,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub connections: u64,
    pub epoch: String,
}

pub fn format_ack(
    id: u64,
    ok: bool,
    active_guards: &[String],
    error: Option<&str>,
) -> String {
    let mut out = format!(
        "{{\"type\":\"ack\",\"id\":{},\"ok\":{},\"activeGuards\":[",
        id, ok
    );
    for (i, g) in active_guards.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&json_escape(g));
    }
    out.push(']');
    if let Some(e) = error {
        out.push_str(",\"error\":");
        out.push_str(&json_escape(e));
    }
    out.push('}');
    out
}

pub fn format_stats(id: u64, guards: &[GuardTrafficStat]) -> String {
    let mut out = format!("{{\"type\":\"stats\",\"id\":{},\"guards\":[", id);
    for (i, g) in guards.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&format!(
            "{{\"ruleId\":{},\"port\":{},\"protocol\":{},\"tcpReady\":{},\"udpReady\":{},\"in\":{},\"out\":{},\"conns\":{},\"epoch\":{}}}",
            g.rule_id,
            g.listen_port,
            json_escape(&g.protocol),
            g.tcp_ready,
            g.udp_ready,
            g.bytes_in,
            g.bytes_out,
            g.connections,
            json_escape(&g.epoch)
        ));
    }
    out.push_str("]}");
    out
}

pub fn format_blocked(rule_id: i64, tunnel_id: i64, listen_port: u16, proto: &str) -> String {
    format!(
        "{{\"type\":\"blocked\",\"ruleId\":{},\"tunnelId\":{},\"listenPort\":{},\"protocol\":{}}}",
        rule_id,
        tunnel_id,
        listen_port,
        json_escape(proto)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_apply_command_and_nested_policy() {
        let line = r#"{"op":"apply","id":7,"guards":[{"ruleId":42,"tunnelId":3,"listenPort":18080,"targetIp":"127.0.0.1","targetPort":40001,"protocol":"both","policy":{"blockHttp":true,"blockTls":true},"proxyProtocolReceive":true,"proxyProtocolSend":true,"proxyProtocolVersion":2,"limitIn":1048576,"limitOut":2097152,"rateLimitScope":"user:7"}]}"#;
        let cmd = parse_command(line).expect("parse apply");
        match cmd {
            Command::Apply { id, guards } => {
                assert_eq!(id, 7);
                assert_eq!(guards.len(), 1);
                let g = &guards[0];
                assert_eq!(g.rule_id, 42);
                assert_eq!(g.listen_port, 18080);
                assert!(g.policy.block_http);
                assert!(g.policy.block_tls);
                assert!(!g.policy.block_socks);
                assert_eq!(g.proxy_protocol_version, 2);
                assert_eq!(g.limit_in, 1048576);
                assert_eq!(g.rate_limit_scope, "user:7");
            }
            _ => panic!("expected apply"),
        }
    }

    #[test]
    fn parses_escaped_json_strings() {
        let val = parse_json(r#"{"msg":"hello \"world\"\n\u4e2d\u6587"}"#).unwrap();
        assert_eq!(val.get("msg").and_then(JsonValue::as_str), Some("hello \"world\"\n中文"));
    }
}
