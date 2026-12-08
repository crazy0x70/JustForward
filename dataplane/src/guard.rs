use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs, UdpSocket};
use std::os::unix::io::AsRawFd;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::inspect::ProtocolInspection;
use crate::protocol::{format_blocked, GuardRuleSpec, GuardTrafficStat};
use crate::proxy_proto::{build_proxy_protocol, consume_proxy_protocol_from_stream, ProxyProtocolInfo};
use crate::ratelimit::{GuardRateHandle, RateDirection, RateLimiterRegistry};
use crate::sys::{copy_fastpath, WakePipe};

const UDP_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const UDP_MAX_SESSIONS: usize = 512;
const BLOCK_REPORT_COOLDOWN: Duration = Duration::from_secs(30);

static EPOCH_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_epoch() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = EPOCH_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("rs-{:x}-{:x}", nanos, seq)
}

pub type EventEmitter = Arc<dyn Fn(String) + Send + Sync>;

struct BlockCooldown {
    last: Mutex<HashMap<(i64, &'static str), Instant>>,
}

impl BlockCooldown {
    fn new() -> Self {
        Self {
            last: Mutex::new(HashMap::new()),
        }
    }

    fn should_emit(&self, rule_id: i64, proto: &'static str) -> bool {
        let now = Instant::now();
        let mut map = self.last.lock().unwrap();
        if map.len() > 2048 {
            map.retain(|_, ts| now.duration_since(*ts) < Duration::from_secs(3600));
        }
        if let Some(prev) = map.get(&(rule_id, proto)) {
            if now.duration_since(*prev) < BLOCK_REPORT_COOLDOWN {
                return false;
            }
        }
        map.insert((rule_id, proto), now);
        true
    }
}

pub struct GuardServer {
    rule: GuardRuleSpec,
    signature: String,
    tcp_ready: bool,
    udp_ready: bool,
    stop: Arc<AtomicBool>,
    tcp_wake: Option<Arc<WakePipe>>,
    udp_wake: Option<Arc<WakePipe>>,
    rates: Arc<GuardRateHandle>,
    traffic_in: Arc<AtomicU64>,
    traffic_out: Arc<AtomicU64>,
    traffic_conns: Arc<AtomicU64>,
    epoch: String,
}

impl GuardServer {
    fn start(
        rule: GuardRuleSpec,
        registry: Arc<RateLimiterRegistry>,
        emitter: EventEmitter,
        cooldown: Arc<BlockCooldown>,
    ) -> Result<Self, String> {
        if !rule.tcp_enabled() && !rule.udp_enabled() {
            return Err("no protocol enabled".to_string());
        }

        let bind_addr = format_listen_addr(&rule.clean_bind_address(), rule.listen_port);

        // Bind all sockets and wake pipes before acquiring rate-limiter refs or
        // spawning worker threads so a partial "both" bind failure cleans up cleanly.
        let tcp_parts = if rule.tcp_enabled() {
            let listener = TcpListener::bind(&bind_addr)
                .map_err(|e| format!("tcp listen {} failed: {}", bind_addr, e))?;
            listener
                .set_nonblocking(true)
                .map_err(|e| format!("tcp nonblocking {} failed: {}", bind_addr, e))?;
            let wake = Arc::new(WakePipe::new().map_err(|e| e.to_string())?);
            Some((listener, wake))
        } else {
            None
        };

        let udp_parts = if rule.udp_enabled() {
            let sock = UdpSocket::bind(&bind_addr)
                .map_err(|e| format!("udp listen {} failed: {}", bind_addr, e))?;
            sock.set_nonblocking(true)
                .map_err(|e| format!("udp nonblocking {} failed: {}", bind_addr, e))?;
            let wake = Arc::new(WakePipe::new().map_err(|e| e.to_string())?);
            Some((sock, wake))
        } else {
            None
        };

        let stop = Arc::new(AtomicBool::new(false));
        let rates = Arc::new(GuardRateHandle::new(registry));
        rates.update(rule.normalized_rate_scope(), rule.limit_in, rule.limit_out);
        let traffic_in = Arc::new(AtomicU64::new(0));
        let traffic_out = Arc::new(AtomicU64::new(0));
        let traffic_conns = Arc::new(AtomicU64::new(0));

        let mut tcp_wake: Option<Arc<WakePipe>> = None;
        let mut udp_wake: Option<Arc<WakePipe>> = None;
        let tcp_ready = tcp_parts.is_some();
        let udp_ready = udp_parts.is_some();

        if let Some((listener, wake)) = tcp_parts {
            tcp_wake = Some(wake.clone());
            let r_clone = rule.clone();
            let stop_c = stop.clone();
            let rates_c = rates.clone();
            let in_c = traffic_in.clone();
            let out_c = traffic_out.clone();
            let conns_c = traffic_conns.clone();
            let emit_c = emitter.clone();
            let cd_c = cooldown.clone();
            thread::spawn(move || {
                serve_tcp(listener, wake, r_clone, stop_c, rates_c, in_c, out_c, conns_c, emit_c, cd_c);
            });
        }

        if let Some((sock, wake)) = udp_parts {
            udp_wake = Some(wake.clone());
            let r_clone = rule.clone();
            let stop_c = stop.clone();
            let rates_c = rates.clone();
            let in_c = traffic_in.clone();
            let out_c = traffic_out.clone();
            let conns_c = traffic_conns.clone();
            thread::spawn(move || {
                serve_udp(sock, wake, r_clone, stop_c, rates_c, in_c, out_c, conns_c);
            });
        }

        let signature = rule.routing_signature();
        Ok(Self {
            rule,
            signature,
            tcp_ready,
            udp_ready,
            stop,
            tcp_wake,
            udp_wake,
            rates,
            traffic_in,
            traffic_out,
            traffic_conns,
            epoch: next_epoch(),
        })
    }

    fn update_rates(&mut self, rule: &GuardRuleSpec) {
        self.rule.limit_in = rule.limit_in;
        self.rule.limit_out = rule.limit_out;
        self.rule.rate_limit_scope = rule.rate_limit_scope.clone();
        self.rates
            .update(rule.normalized_rate_scope(), rule.limit_in, rule.limit_out);
    }

    fn stats(&self) -> GuardTrafficStat {
        GuardTrafficStat {
            rule_id: self.rule.rule_id,
            listen_port: self.rule.listen_port,
            protocol: self.rule.normalized_protocol().to_string(),
            tcp_ready: self.tcp_ready && !self.stop.load(Ordering::Acquire),
            udp_ready: self.udp_ready && !self.stop.load(Ordering::Acquire),
            bytes_in: self.traffic_in.load(Ordering::Relaxed),
            bytes_out: self.traffic_out.load(Ordering::Relaxed),
            connections: self.traffic_conns.load(Ordering::Relaxed),
            epoch: self.epoch.clone(),
        }
    }

    fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        self.rates.close();
        if let Some(ref w) = self.tcp_wake {
            w.wake();
        }
        if let Some(ref w) = self.udp_wake {
            w.wake();
        }
    }
}

impl Drop for GuardServer {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct GuardManager {
    registry: Arc<RateLimiterRegistry>,
    emitter: EventEmitter,
    cooldown: Arc<BlockCooldown>,
    servers: HashMap<String, GuardServer>,
}

impl GuardManager {
    pub fn new(emitter: EventEmitter) -> Self {
        Self {
            registry: Arc::new(RateLimiterRegistry::new()),
            emitter,
            cooldown: Arc::new(BlockCooldown::new()),
            servers: HashMap::new(),
        }
    }

    pub fn apply(&mut self, rules: Vec<GuardRuleSpec>) -> (Vec<String>, Option<String>) {
        let mut wanted = HashMap::with_capacity(rules.len());
        let mut first_err: Option<String> = None;

        for rule in rules {
            if rule.rule_id <= 0 || rule.listen_port == 0 || rule.target_ip.is_empty() || rule.target_port == 0 {
                continue;
            }
            let id = rule.guard_id();
            let sig = rule.routing_signature();
            wanted.insert(id.clone(), (sig, rule));
        }

        // Remove stale or changed listeners first to free their listen ports.
        let to_remove: Vec<String> = self
            .servers
            .iter()
            .filter_map(|(id, srv)| match wanted.get(id) {
                Some((sig, _)) if &srv.signature == sig => None,
                _ => Some(id.clone()),
            })
            .collect();
        for id in to_remove {
            if let Some(srv) = self.servers.remove(&id) {
                srv.stop();
            }
        }

        // Update rates in-place or start new listeners.
        for (id, (_sig, rule)) in wanted {
            if let Some(existing) = self.servers.get_mut(&id) {
                existing.update_rates(&rule);
                continue;
            }
            match GuardServer::start(
                rule,
                self.registry.clone(),
                self.emitter.clone(),
                self.cooldown.clone(),
            ) {
                Ok(srv) => {
                    self.servers.insert(id, srv);
                }
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
            }
        }

        let mut active: Vec<String> = self.servers.keys().cloned().collect();
        active.sort();
        (active, first_err)
    }

    pub fn snapshot(&self) -> Vec<GuardTrafficStat> {
        self.servers.values().map(GuardServer::stats).collect()
    }

    pub fn stop_all(&mut self) {
        for (_, srv) in self.servers.drain() {
            srv.stop();
        }
    }
}

fn format_listen_addr(bind: &str, port: u16) -> String {
    if bind.is_empty() {
        format!("0.0.0.0:{}", port)
    } else if bind.contains(':') {
        format!("[{}]:{}", bind, port)
    } else {
        format!("{}:{}", bind, port)
    }
}

fn dial_tcp(host: &str, port: u16, timeout: Duration) -> std::io::Result<TcpStream> {
    let addr_str = if host.contains(':') {
        format!("[{}]:{}", host, port)
    } else {
        format!("{}:{}", host, port)
    };
    let addrs: Vec<SocketAddr> = addr_str.to_socket_addrs()?.collect();
    let mut last_err = std::io::Error::new(std::io::ErrorKind::AddrNotAvailable, "no resolved address");
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(s) => return Ok(s),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

#[allow(clippy::too_many_arguments)]
fn serve_tcp(
    listener: TcpListener,
    wake: Arc<WakePipe>,
    rule: GuardRuleSpec,
    stop: Arc<AtomicBool>,
    rates: Arc<GuardRateHandle>,
    traffic_in: Arc<AtomicU64>,
    traffic_out: Arc<AtomicU64>,
    traffic_conns: Arc<AtomicU64>,
    emitter: EventEmitter,
    cooldown: Arc<BlockCooldown>,
) {
    let fd = listener.as_raw_fd();
    while !stop.load(Ordering::Acquire) {
        match wake.wait_readable(fd, 500) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(_) => break,
        }
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_nodelay(true);
                    let r_c = rule.clone();
                    let s_c = stop.clone();
                    let rates_c = rates.clone();
                    let in_c = traffic_in.clone();
                    let out_c = traffic_out.clone();
                    let conns_c = traffic_conns.clone();
                    let emit_c = emitter.clone();
                    let cd_c = cooldown.clone();
                    thread::spawn(move || {
                        handle_tcp_conn(stream, r_c, s_c, rates_c, in_c, out_c, conns_c, emit_c, cd_c);
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(_) => {
                    if stop.load(Ordering::Acquire) {
                        return;
                    }
                    break;
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_tcp_conn(
    mut client: TcpStream,
    rule: GuardRuleSpec,
    server_stop: Arc<AtomicBool>,
    rates: Arc<GuardRateHandle>,
    traffic_in: Arc<AtomicU64>,
    traffic_out: Arc<AtomicU64>,
    traffic_conns: Arc<AtomicU64>,
    emitter: EventEmitter,
    cooldown: Arc<BlockCooldown>,
) {
    traffic_conns.fetch_add(1, Ordering::Relaxed);
    let mut proxy_info = ProxyProtocolInfo::from_stream(&client);
    let mut first = Vec::new();

    if rule.proxy_protocol_receive {
        let _ = client.set_read_timeout(Some(Duration::from_secs(5)));
        let mut head = [0u8; 4096];
        let res = client.read(&mut head);
        let _ = client.set_read_timeout(None);
        match res {
            Ok(0) => return,
            Ok(n) => first.extend_from_slice(&head[..n]),
            Err(_) => return,
        }
        match consume_proxy_protocol_from_stream(&mut client, &first, Duration::from_secs(5)) {
            Ok((parsed, rem, true)) => {
                if !parsed.source_ip.is_empty() {
                    proxy_info = parsed;
                }
                first = rem;
            }
            Ok((_, rem, false)) => {
                first = rem;
            }
            Err(_) => return,
        }
    }

    let inspection = Arc::new(ProtocolInspection::new(rule.policy));
    if !first.is_empty() {
        if let Some(proto) = inspection.inspect_client(&first) {
            if cooldown.should_emit(rule.rule_id, proto) {
                (emitter)(format_blocked(rule.rule_id, rule.tunnel_id, rule.listen_port, proto));
            }
            return;
        }
    }

    let mut target = match dial_tcp(&rule.target_ip, rule.target_port, Duration::from_secs(10)) {
        Ok(t) => t,
        Err(_) => return,
    };
    let _ = target.set_nodelay(true);

    if rule.proxy_protocol_send {
        let hdr = build_proxy_protocol(
            rule.normalized_proxy_version(),
            &proxy_info,
            client.peer_addr().ok(),
            target.local_addr().ok(),
            target.peer_addr().ok(),
        );
        if !hdr.is_empty() && target.write_all(&hdr).is_err() {
            return;
        }
    }

    let conn_stop = Arc::new(AtomicBool::new(false));
    if !first.is_empty() {
        if !rates.wait(RateDirection::In, first.len(), &conn_stop) {
            return;
        }
        if target.write_all(&first).is_err() {
            return;
        }
        traffic_in.fetch_add(first.len() as u64, Ordering::Relaxed);
    }

    let Ok(mut client_r) = client.try_clone() else { return };
    let Ok(mut target_w) = target.try_clone() else { return };
    let Ok(mut target_r) = target.try_clone() else { return };
    let Ok(mut client_w) = client.try_clone() else { return };

    let conn_stop_c2t = conn_stop.clone();
    let srv_stop_c2t = server_stop.clone();
    let insp_c2t = inspection.clone();
    let rates_c2t = rates.clone();
    let in_c2t = traffic_in.clone();
    let emit_c2t = emitter.clone();
    let cd_c2t = cooldown.clone();
    let rule_id = rule.rule_id;
    let tunnel_id = rule.tunnel_id;
    let listen_port = rule.listen_port;

    let t1 = thread::spawn(move || {
        copy_tcp_client_to_target(
            &mut client_r,
            &mut target_w,
            &insp_c2t,
            &rates_c2t,
            &in_c2t,
            &conn_stop_c2t,
            &srv_stop_c2t,
            &emit_c2t,
            &cd_c2t,
            rule_id,
            tunnel_id,
            listen_port,
        );
        conn_stop_c2t.store(true, Ordering::Release);
        let _ = client_r.shutdown(Shutdown::Both);
        let _ = target_w.shutdown(Shutdown::Both);
    });

    copy_tcp_target_to_client(
        &mut target_r,
        &mut client_w,
        &inspection,
        &rates,
        &traffic_out,
        &conn_stop,
        &server_stop,
        &emitter,
        &cooldown,
        rule_id,
        tunnel_id,
        listen_port,
    );
    conn_stop.store(true, Ordering::Release);
    let _ = client.shutdown(Shutdown::Both);
    let _ = target.shutdown(Shutdown::Both);
    let _ = t1.join();
}

#[allow(clippy::too_many_arguments)]
fn copy_tcp_client_to_target(
    client: &mut TcpStream,
    target: &mut TcpStream,
    inspection: &ProtocolInspection,
    rates: &GuardRateHandle,
    traffic_in: &AtomicU64,
    conn_stop: &AtomicBool,
    server_stop: &AtomicBool,
    emitter: &EventEmitter,
    cooldown: &BlockCooldown,
    rule_id: i64,
    tunnel_id: i64,
    listen_port: u16,
) {
    let mut buf = [0u8; 32 * 1024];
    loop {
        if conn_stop.load(Ordering::Acquire) || server_stop.load(Ordering::Acquire) {
            return;
        }
        if inspection.can_promote_client_fastpath() && !rates.has_limit(RateDirection::In) {
            match copy_fastpath(client, target, traffic_in, conn_stop, || {
                server_stop.load(Ordering::Acquire) || rates.has_limit(RateDirection::In)
            }) {
                Ok(true) => return,
                Ok(false) => continue,
                Err(_) => return,
            }
        }
        let n = match client.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        };
        if let Some(proto) = inspection.inspect_client(&buf[..n]) {
            if cooldown.should_emit(rule_id, proto) {
                (emitter)(format_blocked(rule_id, tunnel_id, listen_port, proto));
            }
            return;
        }
        if !rates.wait(RateDirection::In, n, conn_stop) {
            return;
        }
        if target.write_all(&buf[..n]).is_err() {
            return;
        }
        traffic_in.fetch_add(n as u64, Ordering::Relaxed);
    }
}

#[allow(clippy::too_many_arguments)]
fn copy_tcp_target_to_client(
    target: &mut TcpStream,
    client: &mut TcpStream,
    inspection: &ProtocolInspection,
    rates: &GuardRateHandle,
    traffic_out: &AtomicU64,
    conn_stop: &AtomicBool,
    server_stop: &AtomicBool,
    emitter: &EventEmitter,
    cooldown: &BlockCooldown,
    rule_id: i64,
    tunnel_id: i64,
    listen_port: u16,
) {
    let mut buf = [0u8; 32 * 1024];
    loop {
        if conn_stop.load(Ordering::Acquire) || server_stop.load(Ordering::Acquire) {
            return;
        }
        if inspection.can_promote_server_fastpath() && !rates.has_limit(RateDirection::Out) {
            match copy_fastpath(target, client, traffic_out, conn_stop, || {
                server_stop.load(Ordering::Acquire) || rates.has_limit(RateDirection::Out)
            }) {
                Ok(true) => return,
                Ok(false) => continue,
                Err(_) => return,
            }
        }
        let n = match target.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        };
        if let Some(proto) = inspection.inspect_server(&buf[..n]) {
            if cooldown.should_emit(rule_id, proto) {
                (emitter)(format_blocked(rule_id, tunnel_id, listen_port, proto));
            }
            return;
        }
        if !rates.wait(RateDirection::Out, n, conn_stop) {
            return;
        }
        if client.write_all(&buf[..n]).is_err() {
            return;
        }
        traffic_out.fetch_add(n as u64, Ordering::Relaxed);
    }
}

struct UdpSession {
    upstream: Arc<UdpSocket>,
    last: Instant,
}

fn connect_udp_target(target_addr: &str) -> std::io::Result<UdpSocket> {
    let mut last_err = std::io::Error::new(std::io::ErrorKind::AddrNotAvailable, "no resolved address");
    for resolved in target_addr.to_socket_addrs()? {
        let bind_local = if resolved.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
        match UdpSocket::bind(bind_local) {
            Ok(up) => match up.connect(resolved) {
                Ok(()) => return Ok(up),
                Err(e) => last_err = e,
            },
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

#[allow(clippy::too_many_arguments)]
fn serve_udp(
    sock: UdpSocket,
    wake: Arc<WakePipe>,
    rule: GuardRuleSpec,
    stop: Arc<AtomicBool>,
    rates: Arc<GuardRateHandle>,
    traffic_in: Arc<AtomicU64>,
    traffic_out: Arc<AtomicU64>,
    traffic_conns: Arc<AtomicU64>,
) {
    let sock = Arc::new(sock);
    let sessions: Arc<Mutex<HashMap<SocketAddr, UdpSession>>> = Arc::new(Mutex::new(HashMap::new()));
    let target_addr = if rule.target_ip.contains(':') {
        format!("[{}]:{}", rule.target_ip, rule.target_port)
    } else {
        format!("{}:{}", rule.target_ip, rule.target_port)
    };
    let fd = sock.as_raw_fd();
    let mut buf = vec![0u8; 65535];
    let mut last_prune = Instant::now();

    while !stop.load(Ordering::Acquire) {
        if last_prune.elapsed() >= Duration::from_secs(30) {
            let now = Instant::now();
            let mut guard = sessions.lock().unwrap();
            guard.retain(|_, s| now.duration_since(s.last) <= UDP_IDLE_TIMEOUT);
            last_prune = now;
        }
        match wake.wait_readable(fd, 500) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(_) => break,
        }
        for _ in 0..64 {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let (n, client_addr) = match sock.recv_from(&mut buf) {
                Ok(v) if v.0 > 0 => v,
                Ok(_) => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            if !rates.wait(RateDirection::In, n, &stop) {
                continue;
            }
            let upstream = {
                let mut guard = sessions.lock().unwrap();
                if let Some(existing) = guard.get_mut(&client_addr) {
                    existing.last = Instant::now();
                    existing.upstream.clone()
                } else {
                    if guard.len() >= UDP_MAX_SESSIONS {
                        continue;
                    }
                    let Ok(up) = connect_udp_target(&target_addr) else { continue };
                    let _ = up.set_read_timeout(Some(Duration::from_secs(5)));
                    let up = Arc::new(up);
                    traffic_conns.fetch_add(1, Ordering::Relaxed);
                    guard.insert(
                        client_addr,
                        UdpSession {
                            upstream: up.clone(),
                            last: Instant::now(),
                        },
                    );
                    spawn_udp_reply_loop(
                        client_addr,
                        sock.clone(),
                        up.clone(),
                        sessions.clone(),
                        stop.clone(),
                        rates.clone(),
                        traffic_out.clone(),
                    );
                    up
                }
            };
            match upstream.send(&buf[..n]) {
                Ok(w) => {
                    traffic_in.fetch_add(w as u64, Ordering::Relaxed);
                }
                Err(_) => {
                    sessions.lock().unwrap().remove(&client_addr);
                }
            }
        }
    }
    sessions.lock().unwrap().clear();
}

#[allow(clippy::too_many_arguments)]
fn spawn_udp_reply_loop(
    client_addr: SocketAddr,
    listener: Arc<UdpSocket>,
    upstream: Arc<UdpSocket>,
    sessions: Arc<Mutex<HashMap<SocketAddr, UdpSession>>>,
    stop: Arc<AtomicBool>,
    rates: Arc<GuardRateHandle>,
    traffic_out: Arc<AtomicU64>,
) {
    thread::spawn(move || {
        let mut buf = vec![0u8; 65535];
        while !stop.load(Ordering::Acquire) {
            match upstream.recv(&mut buf) {
                Ok(n) if n > 0 => {
                    if !rates.wait(RateDirection::Out, n, &stop) {
                        break;
                    }
                    match listener.send_to(&buf[..n], client_addr) {
                        Ok(w) => {
                            traffic_out.fetch_add(w as u64, Ordering::Relaxed);
                        }
                        Err(_) => break,
                    }
                    if let Some(s) = sessions.lock().unwrap().get_mut(&client_addr) {
                        if Arc::ptr_eq(&s.upstream, &upstream) {
                            s.last = Instant::now();
                        }
                    }
                }
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                    let keep_alive = sessions
                        .lock()
                        .unwrap()
                        .get(&client_addr)
                        .map(|s| Arc::ptr_eq(&s.upstream, &upstream) && s.last.elapsed() <= UDP_IDLE_TIMEOUT)
                        .unwrap_or(false);
                    if !keep_alive {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let mut guard = sessions.lock().unwrap();
        if let Some(s) = guard.get(&client_addr) {
            if Arc::ptr_eq(&s.upstream, &upstream) {
                guard.remove(&client_addr);
            }
        }
    });
}
