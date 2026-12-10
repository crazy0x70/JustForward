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
use crate::sys::{bind_tcp_dual_stack, bind_udp_dual_stack, copy_fastpath, WakePipe};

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

#[derive(Clone)]
struct GuardRuntime {
    rule: Arc<GuardRuleSpec>,
    stop: Arc<AtomicBool>,
    rates: Arc<GuardRateHandle>,
    traffic_in: Arc<AtomicU64>,
    traffic_out: Arc<AtomicU64>,
    traffic_conns: Arc<AtomicU64>,
    emitter: EventEmitter,
    cooldown: Arc<BlockCooldown>,
}

impl GuardRuntime {
    fn emit_blocked(&self, proto: &'static str) {
        if self.cooldown.should_emit(self.rule.rule_id, proto) {
            (self.emitter)(format_blocked(
                self.rule.rule_id,
                self.rule.tunnel_id,
                self.rule.listen_port,
                proto,
            ));
        }
    }
}

pub struct GuardServer {
    rt: GuardRuntime,
    signature: String,
    tcp_ready: bool,
    udp_ready: bool,
    tcp_wake: Option<Arc<WakePipe>>,
    udp_wake: Option<Arc<WakePipe>>,
    tcp_handle: Option<thread::JoinHandle<()>>,
    udp_handle: Option<thread::JoinHandle<()>>,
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
        let clean_bind = rule.clean_bind_address();

        // Bind all sockets and wake pipes before acquiring rate-limiter refs or
        // spawning worker threads so a partial "both" bind failure cleans up cleanly.
        let tcp_parts = if rule.tcp_enabled() {
            let listener = bind_tcp_listener(&clean_bind, rule.listen_port)?;
            listener
                .set_nonblocking(true)
                .map_err(|e| format!("tcp nonblocking port {} failed: {}", rule.listen_port, e))?;
            Some((listener, Arc::new(WakePipe::new().map_err(|e| e.to_string())?)))
        } else {
            None
        };
        let udp_parts = if rule.udp_enabled() {
            let sock = bind_udp_socket(&clean_bind, rule.listen_port)?;
            sock.set_nonblocking(true)
                .map_err(|e| format!("udp nonblocking port {} failed: {}", rule.listen_port, e))?;
            Some((sock, Arc::new(WakePipe::new().map_err(|e| e.to_string())?)))
        } else {
            None
        };

        let signature = rule.routing_signature();
        let rates = Arc::new(GuardRateHandle::new(registry));
        rates.update(rule.normalized_rate_scope(), rule.limit_in, rule.limit_out);
        let rt = GuardRuntime {
            rule: Arc::new(rule),
            stop: Arc::new(AtomicBool::new(false)),
            rates,
            traffic_in: Arc::new(AtomicU64::new(0)),
            traffic_out: Arc::new(AtomicU64::new(0)),
            traffic_conns: Arc::new(AtomicU64::new(0)),
            emitter,
            cooldown,
        };

        let (mut tcp_wake, mut udp_wake, mut tcp_handle, mut udp_handle) = (None, None, None, None);
        let (tcp_ready, udp_ready) = (tcp_parts.is_some(), udp_parts.is_some());

        if let Some((listener, wake)) = tcp_parts {
            tcp_wake = Some(wake.clone());
            let rt_c = rt.clone();
            tcp_handle = Some(thread::Builder::new().spawn(move || serve_tcp(listener, wake, rt_c)).map_err(|e| {
                rt.stop.store(true, Ordering::Release);
                rt.rates.close();
                format!("spawn tcp worker failed: {}", e)
            })?);
        }
        if let Some((sock, wake)) = udp_parts {
            udp_wake = Some(wake.clone());
            let rt_c = rt.clone();
            udp_handle = Some(thread::Builder::new().spawn(move || serve_udp(sock, wake, rt_c)).map_err(|e| {
                rt.stop.store(true, Ordering::Release);
                rt.rates.close();
                if let Some(ref w) = tcp_wake {
                    w.wake();
                }
                if let Some(h) = tcp_handle.take() {
                    let _ = h.join();
                }
                format!("spawn udp worker failed: {}", e)
            })?);
        }

        Ok(Self {
            rt,
            signature,
            tcp_ready,
            udp_ready,
            tcp_wake,
            udp_wake,
            tcp_handle,
            udp_handle,
            epoch: next_epoch(),
        })
    }

    fn update_rates(&mut self, rule: &GuardRuleSpec) {
        self.rt
            .rates
            .update(rule.normalized_rate_scope(), rule.limit_in, rule.limit_out);
    }

    fn stats(&self) -> GuardTrafficStat {
        let running = !self.rt.stop.load(Ordering::Acquire);
        GuardTrafficStat {
            rule_id: self.rt.rule.rule_id,
            listen_port: self.rt.rule.listen_port,
            protocol: self.rt.rule.normalized_protocol().to_string(),
            tcp_ready: self.tcp_ready && running,
            udp_ready: self.udp_ready && running,
            bytes_in: self.rt.traffic_in.load(Ordering::Relaxed),
            bytes_out: self.rt.traffic_out.load(Ordering::Relaxed),
            connections: self.rt.traffic_conns.load(Ordering::Relaxed),
            epoch: self.epoch.clone(),
        }
    }

    fn stop(&mut self) {
        self.rt.stop.store(true, Ordering::Release);
        self.rt.rates.close();
        for w in [&self.tcp_wake, &self.udp_wake].into_iter().flatten() {
            w.wake();
        }
        for h in [self.tcp_handle.take(), self.udp_handle.take()].into_iter().flatten() {
            let _ = h.join();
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
            if let Some(mut srv) = self.servers.remove(&id) {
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
        for (_, mut srv) in self.servers.drain() {
            srv.stop();
        }
    }
}

fn should_fallback_ipv4(err: &std::io::Error) -> bool {
    !matches!(
        err.kind(),
        std::io::ErrorKind::AddrInUse | std::io::ErrorKind::PermissionDenied
    )
}

fn bind_dual_stack_or_addr<T>(
    proto: &str,
    bind: &str,
    port: u16,
    bind_dual: fn(u16) -> std::io::Result<T>,
    bind_single: fn(&str) -> std::io::Result<T>,
) -> Result<T, String> {
    if !bind.is_empty() {
        let bind_addr = format_host_port(bind, port);
        return bind_single(&bind_addr).map_err(|e| format!("{} listen {} failed: {}", proto, bind_addr, e));
    }
    match bind_dual(port) {
        Ok(s) => Ok(s),
        Err(e) if should_fallback_ipv4(&e) => {
            let fallback = format!("0.0.0.0:{}", port);
            bind_single(&fallback).map_err(|fe| {
                format!("{} listen [::]:{} failed ({}); fallback {} failed: {}", proto, port, e, fallback, fe)
            })
        }
        Err(e) => Err(format!("{} listen [::]:{} failed: {}", proto, port, e)),
    }
}

fn bind_tcp_listener(bind: &str, port: u16) -> Result<TcpListener, String> {
    bind_dual_stack_or_addr("tcp", bind, port, bind_tcp_dual_stack, |a| TcpListener::bind(a))
}

fn bind_udp_socket(bind: &str, port: u16) -> Result<UdpSocket, String> {
    bind_dual_stack_or_addr("udp", bind, port, bind_udp_dual_stack, |a| UdpSocket::bind(a))
}

fn format_host_port(host: &str, port: u16) -> String {
    if host.is_empty() {
        format!("[::]:{}", port)
    } else if host.contains(':') {
        format!("[{}]:{}", host, port)
    } else {
        format!("{}:{}", host, port)
    }
}

fn dial_tcp(host: &str, port: u16, timeout: Duration) -> std::io::Result<TcpStream> {
    let addrs: Vec<SocketAddr> = format_host_port(host, port).to_socket_addrs()?.collect();
    let mut last_err = std::io::Error::new(std::io::ErrorKind::AddrNotAvailable, "no resolved address");
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(s) => return Ok(s),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

fn serve_tcp(listener: TcpListener, wake: Arc<WakePipe>, rt: GuardRuntime) {
    let fd = listener.as_raw_fd();
    while !rt.stop.load(Ordering::Acquire) {
        match wake.wait_readable(fd, 500) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(_) => break,
        }
        loop {
            if rt.stop.load(Ordering::Acquire) {
                return;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_nodelay(true);
                    let rt_c = rt.clone();
                    if thread::Builder::new().spawn(move || handle_tcp_conn(stream, rt_c)).is_err() {
                        // Thread exhaustion: drop this connection instead of aborting the dataplane.
                        if wake.wait_timeout(25) {
                            return;
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::Interrupted
                            | std::io::ErrorKind::ConnectionAborted
                            | std::io::ErrorKind::ConnectionReset
                    ) =>
                {
                    if rt.stop.load(Ordering::Acquire) {
                        return;
                    }
                }
                Err(_) => {
                    if rt.stop.load(Ordering::Acquire) || wake.wait_timeout(25) {
                        return;
                    }
                    break;
                }
            }
        }
    }
}

fn handle_tcp_conn(mut client: TcpStream, rt: GuardRuntime) {
    rt.traffic_conns.fetch_add(1, Ordering::Relaxed);
    let mut proxy_info = ProxyProtocolInfo::from_stream(&client);
    let mut first = Vec::new();

    if rt.rule.proxy_protocol_receive {
        let _ = client.set_read_timeout(Some(Duration::from_secs(5)));
        let mut head = [0u8; 4096];
        let res = client.read(&mut head);
        let _ = client.set_read_timeout(None);
        match res {
            Ok(n) if n > 0 => first.extend_from_slice(&head[..n]),
            _ => return,
        }
        match consume_proxy_protocol_from_stream(&mut client, &first, Duration::from_secs(5)) {
            Ok((parsed, rem, consumed)) => {
                if consumed && !parsed.source_ip.is_empty() {
                    proxy_info = parsed;
                }
                first = rem;
            }
            Err(_) => return,
        }
    }

    let inspection = Arc::new(ProtocolInspection::new(rt.rule.policy));
    if !first.is_empty() {
        if let Some(proto) = inspection.inspect_client(&first) {
            rt.emit_blocked(proto);
            return;
        }
    }

    let Ok(mut target) = dial_tcp(&rt.rule.target_ip, rt.rule.target_port, Duration::from_secs(10)) else {
        return;
    };
    let _ = target.set_nodelay(true);

    if rt.rule.proxy_protocol_send {
        let hdr = build_proxy_protocol(
            rt.rule.normalized_proxy_version(),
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
        if !rt.rates.wait(RateDirection::In, first.len(), &conn_stop) || target.write_all(&first).is_err() {
            return;
        }
        rt.traffic_in.fetch_add(first.len() as u64, Ordering::Relaxed);
    }

    let (Ok(mut client_r), Ok(mut target_w)) = (client.try_clone(), target.try_clone()) else {
        return;
    };

    let ctx_out = TcpCopyCtx { rt, inspection, conn_stop };
    let ctx_in = ctx_out.clone();

    let Ok(t1) = thread::Builder::new().spawn(move || {
        run_tcp_direction(&mut client_r, &mut target_w, RateDirection::In, &ctx_in);
    }) else {
        return;
    };
    run_tcp_direction(&mut target, &mut client, RateDirection::Out, &ctx_out);
    let _ = t1.join();
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CopyExit {
    Eof,
    Abort,
}

#[derive(Clone)]
struct TcpCopyCtx {
    rt: GuardRuntime,
    inspection: Arc<ProtocolInspection>,
    conn_stop: Arc<AtomicBool>,
}

fn run_tcp_direction(src: &mut TcpStream, dst: &mut TcpStream, dir: RateDirection, ctx: &TcpCopyCtx) {
    let traffic = match dir {
        RateDirection::In => &ctx.rt.traffic_in,
        RateDirection::Out => &ctx.rt.traffic_out,
    };
    match copy_tcp_direction(src, dst, dir, traffic, ctx) {
        CopyExit::Eof => {
            let _ = dst.shutdown(Shutdown::Write);
        }
        CopyExit::Abort => {
            ctx.conn_stop.store(true, Ordering::Release);
            let _ = src.shutdown(Shutdown::Both);
            let _ = dst.shutdown(Shutdown::Both);
        }
    }
}

fn copy_tcp_direction(
    src: &mut TcpStream,
    dst: &mut TcpStream,
    dir: RateDirection,
    traffic: &AtomicU64,
    ctx: &TcpCopyCtx,
) -> CopyExit {
    let mut buf = [0u8; 32 * 1024];
    let stopped = || ctx.conn_stop.load(Ordering::Acquire) || ctx.rt.stop.load(Ordering::Acquire);
    let eof_or_abort = || if stopped() { CopyExit::Abort } else { CopyExit::Eof };
    loop {
        if stopped() {
            return CopyExit::Abort;
        }
        let can_fastpath = match dir {
            RateDirection::In => ctx.inspection.can_promote_client_fastpath(),
            RateDirection::Out => ctx.inspection.can_promote_server_fastpath(),
        };
        if can_fastpath && !ctx.rt.rates.has_limit(dir) {
            match copy_fastpath(src, dst, traffic, &ctx.conn_stop, || {
                ctx.rt.stop.load(Ordering::Acquire) || ctx.rt.rates.has_limit(dir)
            }) {
                Ok(true) => return eof_or_abort(),
                Ok(false) => continue,
                Err(_) => return CopyExit::Abort,
            }
        }
        let n = match src.read(&mut buf) {
            Ok(0) => return eof_or_abort(),
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return CopyExit::Abort,
        };
        let blocked = match dir {
            RateDirection::In => ctx.inspection.inspect_client(&buf[..n]),
            RateDirection::Out => ctx.inspection.inspect_server(&buf[..n]),
        };
        if let Some(proto) = blocked {
            ctx.rt.emit_blocked(proto);
            return CopyExit::Abort;
        }
        if !ctx.rt.rates.wait(dir, n, &ctx.conn_stop) || dst.write_all(&buf[..n]).is_err() {
            return CopyExit::Abort;
        }
        traffic.fetch_add(n as u64, Ordering::Relaxed);
    }
}

fn remove_udp_session_if_same(
    sessions: &Mutex<HashMap<SocketAddr, UdpSession>>,
    client_addr: &SocketAddr,
    upstream: &Arc<UdpSocket>,
) {
    let mut guard = sessions.lock().unwrap();
    if guard.get(client_addr).is_some_and(|s| Arc::ptr_eq(&s.upstream, upstream)) {
        guard.remove(client_addr);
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
        match UdpSocket::bind(bind_local).and_then(|up| up.connect(resolved).map(|()| up)) {
            Ok(up) => return Ok(up),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

fn reap_finished_handles(handles: &mut Vec<thread::JoinHandle<()>>) {
    let mut i = 0;
    while i < handles.len() {
        if handles[i].is_finished() {
            let _ = handles.swap_remove(i).join();
        } else {
            i += 1;
        }
    }
}

enum UdpSendResult {
    SentOrDropped,
    Stopped,
    Failed,
}

fn send_udp_retry(
    send: impl Fn() -> std::io::Result<usize>,
    counter: &AtomicU64,
    stopped: impl Fn() -> bool,
) -> UdpSendResult {
    loop {
        match send() {
            Ok(w) => {
                counter.fetch_add(w as u64, Ordering::Relaxed);
                return UdpSendResult::SentOrDropped;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {
                if stopped() {
                    return UdpSendResult::Stopped;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return UdpSendResult::SentOrDropped,
            Err(_) => return UdpSendResult::Failed,
        }
    }
}

fn serve_udp(sock: UdpSocket, wake: Arc<WakePipe>, rt: GuardRuntime) {
    let sock = Arc::new(sock);
    let sessions: Arc<Mutex<HashMap<SocketAddr, UdpSession>>> = Arc::new(Mutex::new(HashMap::new()));
    let mut reply_handles: Vec<thread::JoinHandle<()>> = Vec::new();
    let target_addr = format_host_port(&rt.rule.target_ip, rt.rule.target_port);
    let fd = sock.as_raw_fd();
    let mut buf = vec![0u8; 65535];
    let mut last_prune = Instant::now();

    'outer: while !rt.stop.load(Ordering::Acquire) {
        if last_prune.elapsed() >= Duration::from_secs(30) {
            let now = Instant::now();
            sessions.lock().unwrap().retain(|_, s| now.duration_since(s.last) <= UDP_IDLE_TIMEOUT);
            reap_finished_handles(&mut reply_handles);
            last_prune = now;
        }
        match wake.wait_readable(fd, 500) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(_) => break,
        }
        for _ in 0..64 {
            if rt.stop.load(Ordering::Acquire) {
                break;
            }
            let (n, client_addr) = match sock.recv_from(&mut buf) {
                Ok(v) if v.0 > 0 => v,
                Ok(_) => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    if rt.stop.load(Ordering::Acquire) || wake.wait_timeout(25) {
                        break 'outer;
                    }
                    break;
                }
            };
            if !rt.rates.wait(RateDirection::In, n, &rt.stop) {
                continue;
            }
            let existing_upstream = {
                let mut guard = sessions.lock().unwrap();
                if let Some(existing) = guard.get_mut(&client_addr) {
                    existing.last = Instant::now();
                    Some(existing.upstream.clone())
                } else if guard.len() >= UDP_MAX_SESSIONS {
                    continue;
                } else {
                    None
                }
            };
            let upstream = if let Some(up) = existing_upstream {
                up
            } else {
                // Perform DNS resolution and socket connect outside the sessions mutex.
                let Ok(up) = connect_udp_target(&target_addr) else { continue };
                if up.set_nonblocking(true).is_err() {
                    continue;
                }
                let up = Arc::new(up);
                let (chosen, spawned) = {
                    let mut guard = sessions.lock().unwrap();
                    if let Some(existing) = guard.get_mut(&client_addr) {
                        existing.last = Instant::now();
                        (existing.upstream.clone(), false)
                    } else if guard.len() >= UDP_MAX_SESSIONS {
                        continue;
                    } else {
                        rt.traffic_conns.fetch_add(1, Ordering::Relaxed);
                        guard.insert(client_addr, UdpSession { upstream: up.clone(), last: Instant::now() });
                        (up, true)
                    }
                };
                if spawned {
                    reap_finished_handles(&mut reply_handles);
                    match spawn_udp_reply_loop(
                        client_addr,
                        sock.clone(),
                        chosen.clone(),
                        wake.clone(),
                        sessions.clone(),
                        rt.clone(),
                    ) {
                        Ok(handle) => reply_handles.push(handle),
                        Err(_) => {
                            remove_udp_session_if_same(&sessions, &client_addr, &chosen);
                            continue;
                        }
                    }
                }
                chosen
            };
            if matches!(
                send_udp_retry(
                    || upstream.send(&buf[..n]),
                    &rt.traffic_in,
                    || rt.stop.load(Ordering::Acquire),
                ),
                UdpSendResult::Failed
            ) {
                remove_udp_session_if_same(&sessions, &client_addr, &upstream);
            }
        }
    }
    wake.wake();
    sessions.lock().unwrap().clear();
    for handle in reply_handles {
        let _ = handle.join();
    }
}

fn spawn_udp_reply_loop(
    client_addr: SocketAddr,
    listener: Arc<UdpSocket>,
    upstream: Arc<UdpSocket>,
    wake: Arc<WakePipe>,
    sessions: Arc<Mutex<HashMap<SocketAddr, UdpSession>>>,
    rt: GuardRuntime,
) -> std::io::Result<thread::JoinHandle<()>> {
    thread::Builder::new().spawn(move || {
        let up_fd = upstream.as_raw_fd();
        let mut buf = vec![0u8; 65535];
        let is_stopped = || rt.stop.load(Ordering::Acquire) || wake.is_woken();
        'outer: while !is_stopped() {
            match wake.wait_readable(up_fd, 5000) {
                Ok(true) => loop {
                    if is_stopped() {
                        break 'outer;
                    }
                    match upstream.recv(&mut buf) {
                        Ok(n) if n > 0 => {
                            if !rt.rates.wait(RateDirection::Out, n, &rt.stop) {
                                break 'outer;
                            }
                            if !matches!(
                                send_udp_retry(
                                    || listener.send_to(&buf[..n], client_addr),
                                    &rt.traffic_out,
                                    is_stopped,
                                ),
                                UdpSendResult::SentOrDropped
                            ) {
                                break 'outer;
                            }
                            if let Some(s) = sessions.lock().unwrap().get_mut(&client_addr) {
                                if Arc::ptr_eq(&s.upstream, &upstream) {
                                    s.last = Instant::now();
                                }
                            }
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break 'outer,
                    }
                },
                Ok(false) => {
                    let keep_alive = !is_stopped()
                        && sessions
                            .lock()
                            .unwrap()
                            .get(&client_addr)
                            .is_some_and(|s| Arc::ptr_eq(&s.upstream, &upstream) && s.last.elapsed() <= UDP_IDLE_TIMEOUT);
                    if !keep_alive {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        remove_udp_session_if_same(&sessions, &client_addr, &upstream);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ProtocolPolicy;
    use std::net::{Ipv4Addr, Ipv6Addr};

    fn free_tcp_udp_port() -> u16 {
        let tcp = TcpListener::bind("127.0.0.1:0").unwrap();
        tcp.local_addr().unwrap().port()
    }

    fn base_rule(listen_port: u16, target_port: u16, protocol: &str, bind_address: &str) -> GuardRuleSpec {
        GuardRuleSpec {
            rule_id: 1,
            tunnel_id: 0,
            listen_port,
            bind_address: bind_address.to_string(),
            target_ip: "127.0.0.1".to_string(),
            target_port,
            backend_port: 0,
            backend_forward_type: String::new(),
            protocol: protocol.to_string(),
            policy: ProtocolPolicy::default(),
            proxy_protocol_receive: false,
            proxy_protocol_send: false,
            proxy_protocol_version: 2,
            limit_in: 0,
            limit_out: 0,
            rate_limit_scope: String::new(),
        }
    }

    #[test]
    fn stop_joins_udp_reply_threads_for_immediate_rebind() {
        let echo1 = UdpSocket::bind("127.0.0.1:0").unwrap();
        let echo1_port = echo1.local_addr().unwrap().port();
        let echo1_stop = Arc::new(AtomicBool::new(false));
        let e1_s = echo1_stop.clone();
        echo1.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
        let t_echo1 = thread::spawn(move || {
            let mut buf = [0u8; 1024];
            while !e1_s.load(Ordering::Acquire) {
                if let Ok((n, peer)) = echo1.recv_from(&mut buf) {
                    let _ = echo1.send_to(&buf[..n], peer);
                }
            }
        });

        let echo2 = UdpSocket::bind("127.0.0.1:0").unwrap();
        let echo2_port = echo2.local_addr().unwrap().port();
        let echo2_stop = Arc::new(AtomicBool::new(false));
        let e2_s = echo2_stop.clone();
        echo2.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
        let t_echo2 = thread::spawn(move || {
            let mut buf = [0u8; 1024];
            while !e2_s.load(Ordering::Acquire) {
                if let Ok((n, peer)) = echo2.recv_from(&mut buf) {
                    let mut out = b"v2:".to_vec();
                    out.extend_from_slice(&buf[..n]);
                    let _ = echo2.send_to(&out, peer);
                }
            }
        });

        let listen_port = free_tcp_udp_port();
        let mut mgr = GuardManager::new(Arc::new(|_| {}));
        let (_active, err) = mgr.apply(vec![base_rule(listen_port, echo1_port, "both", "127.0.0.1")]);
        assert!(err.is_none(), "initial apply failed: {:?}", err);

        // Send a UDP datagram so a UDP reply thread is actively running and holding Arc<UdpSocket>.
        let client = UdpSocket::bind("127.0.0.1:0").unwrap();
        client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        client
            .send_to(b"ping", SocketAddr::from((Ipv4Addr::LOCALHOST, listen_port)))
            .unwrap();
        let mut resp = [0u8; 64];
        let (n, _) = client.recv_from(&mut resp).unwrap();
        assert_eq!(&resp[..n], b"ping");

        // Immediately update target_port on the exact same listen_port -> must stop, join UDP reply
        // threads without 5s delay, and rebind with zero EADDRINUSE.
        let start = Instant::now();
        let (_active2, err2) = mgr.apply(vec![base_rule(listen_port, echo2_port, "both", "127.0.0.1")]);
        assert!(err2.is_none(), "rebind apply failed: {:?}", err2);
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "rebind stalled waiting for UDP reply thread: {:?}",
            start.elapsed()
        );

        client
            .send_to(b"pong", SocketAddr::from((Ipv4Addr::LOCALHOST, listen_port)))
            .unwrap();
        let (n2, _) = client.recv_from(&mut resp).unwrap();
        assert_eq!(&resp[..n2], b"v2:pong");

        mgr.stop_all();
        echo1_stop.store(true, Ordering::Release);
        echo2_stop.store(true, Ordering::Release);
        let _ = t_echo1.join();
        let _ = t_echo2.join();
    }

    #[test]
    fn tcp_half_close_drains_peer_response() {
        let target_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let target_port = target_listener.local_addr().unwrap().port();
        let target_t = thread::spawn(move || {
            let (mut srv, _) = target_listener.accept().unwrap();
            let mut req = Vec::new();
            srv.read_to_end(&mut req).unwrap();
            assert_eq!(req, b"hello-half-close");
            thread::sleep(Duration::from_millis(50));
            srv.write_all(b"response-after-fin").unwrap();
            let _ = srv.shutdown(Shutdown::Write);
        });

        let listen_port = free_tcp_udp_port();
        let mut mgr = GuardManager::new(Arc::new(|_| {}));
        let (_active, err) = mgr.apply(vec![base_rule(listen_port, target_port, "tcp", "127.0.0.1")]);
        assert!(err.is_none(), "apply failed: {:?}", err);

        let mut client = TcpStream::connect(SocketAddr::from((Ipv4Addr::LOCALHOST, listen_port))).unwrap();
        client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        client.write_all(b"hello-half-close").unwrap();
        client.shutdown(Shutdown::Write).unwrap();

        let mut resp = Vec::new();
        client.read_to_end(&mut resp).unwrap();
        assert_eq!(resp, b"response-after-fin");

        target_t.join().unwrap();
        mgr.stop_all();
    }

    #[test]
    fn empty_bind_address_accepts_ipv4_and_ipv6() {
        let target_tcp = TcpListener::bind("127.0.0.1:0").unwrap();
        let target_port = target_tcp.local_addr().unwrap().port();
        let t_srv = thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut s, _)) = target_tcp.accept() {
                    let mut buf = [0u8; 16];
                    if let Ok(n) = s.read(&mut buf) {
                        let _ = s.write_all(&buf[..n]);
                    }
                }
            }
        });

        let listen_port = free_tcp_udp_port();
        let mut mgr = GuardManager::new(Arc::new(|_| {}));
        let (_active, err) = mgr.apply(vec![base_rule(listen_port, target_port, "tcp", "")]);
        assert!(err.is_none(), "dual-stack apply failed: {:?}", err);

        // IPv4 client
        let mut c4 = TcpStream::connect(SocketAddr::from((Ipv4Addr::LOCALHOST, listen_port))).unwrap();
        c4.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        c4.write_all(b"ipv4").unwrap();
        let mut buf = [0u8; 16];
        let n4 = c4.read(&mut buf).unwrap();
        assert_eq!(&buf[..n4], b"ipv4");

        // IPv6 client (when IPv6 loopback is supported on this host)
        if let Ok(mut c6) = TcpStream::connect_timeout(
            &SocketAddr::from((Ipv6Addr::LOCALHOST, listen_port)),
            Duration::from_secs(2),
        ) {
            c6.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            c6.write_all(b"ipv6").unwrap();
            let n6 = c6.read(&mut buf).unwrap();
            assert_eq!(&buf[..n6], b"ipv6");
        } else {
            // Wake target thread's second accept if IPv6 loopback is unavailable.
            let _ = TcpStream::connect(SocketAddr::from((Ipv4Addr::LOCALHOST, listen_port)));
        }

        mgr.stop_all();
        let _ = t_srv.join();
    }
}
