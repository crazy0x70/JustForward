mod guard;
mod inspect;
mod protocol;
mod proxy_proto;
mod ratelimit;
mod sys;

use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex};

use guard::GuardManager;
use protocol::{format_ack, format_stats, parse_command, Command};

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version" || a == "-v") {
        println!("justforward-dataplane {}", VERSION);
        return;
    }
    if !args.iter().any(|a| a == "--stdio") {
        eprintln!("Usage: justforward-dataplane [--stdio | --version]");
        std::process::exit(2);
    }

    let stdout_lock = Arc::new(Mutex::new(io::stdout()));
    let emit_line = {
        let out = stdout_lock.clone();
        Arc::new(move |line: String| {
            let mut guard = out.lock().unwrap();
            let _ = writeln!(guard, "{}", line);
            let _ = guard.flush();
        })
    };

    let mut guards = GuardManager::new(emit_line.clone());
    let mut active_guards: Vec<String> = Vec::new();

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match parse_command(trimmed) {
            Ok(Command::Apply {
                id,
                guards: guard_specs,
            }) => {
                let (active, err) = guards.apply(guard_specs);
                active_guards = active;
                (emit_line)(format_ack(
                    id,
                    err.is_none(),
                    &active_guards,
                    err.as_deref(),
                ));
            }
            Ok(Command::Snapshot { id }) => {
                let stats = guards.snapshot();
                (emit_line)(format_stats(id, &stats));
            }
            Ok(Command::Shutdown { id }) => {
                guards.stop_all();
                (emit_line)(format_ack(id, true, &[], None));
                break;
            }
            Err(e) => {
                (emit_line)(format_ack(0, false, &active_guards, Some(&e)));
            }
        }
    }

    guards.stop_all();
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream, UdpSocket};
    use std::sync::Mutex;
    use std::thread;
    use std::time::Duration;

    use protocol::{GuardRuleSpec, ProtocolPolicy};

    fn free_tcp_port() -> u16 {
        TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
    }

    fn free_udp_port() -> u16 {
        UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
    }

    #[test]
    fn guard_forwards_tcp_counts_traffic_and_blocks_http() {
        let echo_ln = TcpListener::bind("127.0.0.1:0").unwrap();
        let echo_port = echo_ln.local_addr().unwrap().port();
        thread::spawn(move || {
            for stream in echo_ln.incoming().flatten() {
                thread::spawn(move || {
                    let mut s = stream;
                    let mut buf = [0u8; 4096];
                    while let Ok(n) = s.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        if s.write_all(&buf[..n]).is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let ev_c = events.clone();
        let mut mgr = GuardManager::new(Arc::new(move |msg| {
            ev_c.lock().unwrap().push(msg);
        }));

        let listen_port = free_tcp_port();
        let rule = GuardRuleSpec {
            rule_id: 101,
            tunnel_id: 0,
            listen_port,
            bind_address: "127.0.0.1".to_string(),
            target_ip: "127.0.0.1".to_string(),
            target_port: echo_port,
            backend_port: echo_port,
            backend_forward_type: "realm".to_string(),
            protocol: "tcp".to_string(),
            policy: ProtocolPolicy {
                block_http: true,
                block_socks: false,
                block_tls: false,
            },
            proxy_protocol_receive: false,
            proxy_protocol_send: false,
            proxy_protocol_version: 2,
            limit_in: 0,
            limit_out: 0,
            rate_limit_scope: String::new(),
        };
        let (active, err) = mgr.apply(vec![rule]);
        assert!(err.is_none(), "apply error: {:?}", err);
        assert_eq!(active, vec![format!("101:{}", listen_port)]);

        // 1. Non-HTTP payload passes through and promotes to fastpath.
        let mut client = TcpStream::connect(("127.0.0.1", listen_port)).unwrap();
        let payload = vec![0x42u8; 2048];
        client.write_all(&payload).unwrap();
        let mut echoed = vec![0u8; payload.len()];
        client.read_exact(&mut echoed).unwrap();
        assert_eq!(echoed, payload);
        drop(client);

        // 2. HTTP payload is blocked and emits blocked event.
        let mut http_client = TcpStream::connect(("127.0.0.1", listen_port)).unwrap();
        let _ = http_client.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = http_client.write_all(b"GET /secret HTTP/1.1\r\nHost: x\r\n\r\n");
        let mut resp = [0u8; 64];
        let n = http_client.read(&mut resp).unwrap_or(0);
        assert_eq!(n, 0, "HTTP traffic must be blocked");

        thread::sleep(Duration::from_millis(50));
        let stats = mgr.snapshot();
        assert_eq!(stats.len(), 1);
        assert!(stats[0].bytes_in >= 2048);
        assert!(stats[0].bytes_out >= 2048);
        assert!(stats[0].connections >= 2);
        let evs = events.lock().unwrap();
        assert!(evs.iter().any(|e| e.contains("\"type\":\"blocked\"") && e.contains("\"protocol\":\"http\"")));

        mgr.stop_all();
    }

    #[test]
    fn guard_forwards_udp_sessions() {
        let udp_echo = UdpSocket::bind("127.0.0.1:0").unwrap();
        let echo_port = udp_echo.local_addr().unwrap().port();
        thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while let Ok((n, peer)) = udp_echo.recv_from(&mut buf) {
                let _ = udp_echo.send_to(&buf[..n], peer);
            }
        });

        let mut mgr = GuardManager::new(Arc::new(|_| {}));
        let listen_port = free_udp_port();
        let (active, err) = mgr.apply(vec![GuardRuleSpec {
            rule_id: 202,
            tunnel_id: 0,
            listen_port,
            bind_address: "127.0.0.1".to_string(),
            target_ip: "127.0.0.1".to_string(),
            target_port: echo_port,
            backend_port: echo_port,
            backend_forward_type: "realm".to_string(),
            protocol: "udp".to_string(),
            policy: ProtocolPolicy::default(),
            proxy_protocol_receive: false,
            proxy_protocol_send: false,
            proxy_protocol_version: 2,
            limit_in: 0,
            limit_out: 0,
            rate_limit_scope: String::new(),
        }]);
        assert!(err.is_none());
        assert_eq!(active.len(), 1);

        let cli = UdpSocket::bind("127.0.0.1:0").unwrap();
        cli.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        cli.send_to(b"ping-udp", ("127.0.0.1", listen_port)).unwrap();
        let mut buf = [0u8; 64];
        let (n, _) = cli.recv_from(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"ping-udp");
        mgr.stop_all();
    }

    #[test]
    fn guard_forwards_udp_hostname_target() {
        let udp_echo = UdpSocket::bind("localhost:0").unwrap();
        let echo_port = udp_echo.local_addr().unwrap().port();
        thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while let Ok((n, peer)) = udp_echo.recv_from(&mut buf) {
                let _ = udp_echo.send_to(&buf[..n], peer);
            }
        });

        let mut mgr = GuardManager::new(Arc::new(|_| {}));
        let listen_port = free_udp_port();
        let (active, err) = mgr.apply(vec![GuardRuleSpec {
            rule_id: 203,
            tunnel_id: 0,
            listen_port,
            bind_address: "127.0.0.1".to_string(),
            target_ip: "localhost".to_string(),
            target_port: echo_port,
            backend_port: echo_port,
            backend_forward_type: "realm".to_string(),
            protocol: "udp".to_string(),
            policy: ProtocolPolicy::default(),
            proxy_protocol_receive: false,
            proxy_protocol_send: false,
            proxy_protocol_version: 2,
            limit_in: 0,
            limit_out: 0,
            rate_limit_scope: String::new(),
        }]);
        assert!(err.is_none());
        assert_eq!(active.len(), 1);

        let cli = UdpSocket::bind("127.0.0.1:0").unwrap();
        cli.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        cli.send_to(b"ping-localhost", ("127.0.0.1", listen_port)).unwrap();
        let mut buf = [0u8; 64];
        let (n, _) = cli.recv_from(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"ping-localhost");
        mgr.stop_all();
    }

    #[test]
    fn both_protocol_partial_udp_bind_failure_releases_tcp_and_rates() {
        // Reserve a port where UDP is occupied on 127.0.0.1 while TCP is still free.
        let udp_blocker = UdpSocket::bind("127.0.0.1:0").unwrap();
        let conflict_port = udp_blocker.local_addr().unwrap().port();
        let target_port = free_tcp_port();

        let mut mgr = GuardManager::new(Arc::new(|_| {}));
        let (active, err) = mgr.apply(vec![GuardRuleSpec {
            rule_id: 204,
            tunnel_id: 0,
            listen_port: conflict_port,
            bind_address: "127.0.0.1".to_string(),
            target_ip: "127.0.0.1".to_string(),
            target_port,
            backend_port: target_port,
            backend_forward_type: "realm".to_string(),
            protocol: "both".to_string(),
            policy: ProtocolPolicy::default(),
            proxy_protocol_receive: false,
            proxy_protocol_send: false,
            proxy_protocol_version: 2,
            limit_in: 1024 * 1024,
            limit_out: 1024 * 1024,
            rate_limit_scope: "user:partial-leak-check".to_string(),
        }]);
        assert!(err.is_some(), "expected UDP bind conflict error");
        assert!(active.is_empty(), "failed guard must not become active");

        // TCP listener on conflict_port must have been released instead of leaked.
        let tcp_rebind = TcpListener::bind(("127.0.0.1", conflict_port));
        assert!(tcp_rebind.is_ok(), "TCP port leaked after UDP bind failure: {:?}", tcp_rebind.err());
        drop(tcp_rebind);
        drop(udp_blocker);
        mgr.stop_all();
    }
}
