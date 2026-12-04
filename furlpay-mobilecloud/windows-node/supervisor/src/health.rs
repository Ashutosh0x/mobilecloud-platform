//! Health probes.
//!
//! Every supervised component declares how it should be judged healthy. The
//! supervisor treats "process alive" as the weakest possible signal and
//! prefers an explicit protocol probe (HTTP, TCP, docker health state, SCM
//! service state) so that a hung process is detected rather than merely
//! surviving.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use crate::config::HealthSpec;
use crate::proc::run_capture;

/// Run the probe described by `spec`.
///
/// `Ok(())` means healthy. `Err(detail)` carries a short, log-safe reason.
pub fn probe(spec: &HealthSpec, timeout: Duration) -> Result<(), String> {
    match spec {
        HealthSpec::None => Ok(()),
        HealthSpec::Process => Ok(()),
        HealthSpec::Http { url, expect_status } => probe_http(url, *expect_status, timeout),
        HealthSpec::Tcp { address } => probe_tcp(address, timeout),
        HealthSpec::DockerContainer { container } => probe_docker(container, timeout),
        HealthSpec::WindowsService { service } => probe_service(service, timeout),
    }
}

/// Perform an HTTP GET and compare the status code.
fn probe_http(url: &str, expect_status: u16, timeout: Duration) -> Result<(), String> {
    let target = Url::parse(url)?;
    let port = target.port.unwrap_or(if target.scheme == "https" { 443 } else { 80 });
    let mut stream = connect(&target.host, port, timeout)?;
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(timeout)).ok();

    let path = if target.path.is_empty() {
        "/".to_string()
    } else {
        target.path.clone()
    };
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {}\r\nUser-Agent: mobilecloud-supervisor\r\nAccept: */*\r\nConnection: close\r\n\r\n",
        target.host
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|err| format!("http write failed: {err}"))?;

    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    // Read only the header block: the body is irrelevant for a health probe.
    loop {
        let n = stream
            .read(&mut chunk)
            .map_err(|err| format!("http read failed: {err}"))?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if buf.len() > 64 * 1024 {
            break;
        }
    }

    let head = String::from_utf8_lossy(&buf);
    let status_line = head
        .lines()
        .next()
        .ok_or_else(|| "empty http response".to_string())?;
    let mut parts = status_line.split_whitespace();
    let _version = parts.next();
    let code: u16 = parts
        .next()
        .ok_or_else(|| format!("malformed status line: {status_line}"))?
        .parse()
        .map_err(|_| format!("malformed status code: {status_line}"))?;

    if code == expect_status {
        Ok(())
    } else {
        Err(format!("http status {code} (expected {expect_status})"))
    }
}

/// Open a TCP connection to `host:port`.
fn probe_tcp(address: &str, timeout: Duration) -> Result<(), String> {
    connect_str(address, timeout).map(|_| ())
}

/// Ask docker for the container health state.
fn probe_docker(container: &str, timeout: Duration) -> Result<(), String> {
    let args = vec![
        "inspect".to_string(),
        "--format={{.State.Health.Status}}".to_string(),
        container.to_string(),
    ];
    let out = run_capture("docker", &args, timeout)?;
    match out.trim() {
        "healthy" => Ok(()),
        "starting" => Err("container health is still starting".to_string()),
        "unhealthy" => Err("container reported unhealthy".to_string()),
        "" => Err("container has no healthcheck configured".to_string()),
        other => Err(format!("unexpected container health '{other}'")),
    }
}

/// Ask the Service Control Manager whether a service is running.
fn probe_service(service: &str, timeout: Duration) -> Result<(), String> {
    let args = vec!["query".to_string(), service.to_string()];
    let out = run_capture("sc.exe", &args, timeout)?;
    if out.contains("RUNNING") {
        Ok(())
    } else if out.contains("STOPPED") {
        Err("service is stopped".to_string())
    } else {
        Err("service is not running".to_string())
    }
}

/// Connect to a host and port with a timeout.
fn connect(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let addr = format!("{host}:{port}");
    let mut last_err = String::from("no address resolved");
    let addrs = addr
        .to_socket_addrs()
        .map_err(|err| format!("dns resolution failed for {addr}: {err}"))?;
    for socket_addr in addrs {
        match TcpStream::connect_timeout(&socket_addr, timeout) {
            Ok(stream) => return Ok(stream),
            Err(err) => last_err = err.to_string(),
        }
    }
    Err(format!("connect to {addr} failed: {last_err}"))
}

/// Connect to a `host:port` string.
fn connect_str(address: &str, timeout: Duration) -> Result<TcpStream, String> {
    let (host, port) = address
        .rsplit_once(':')
        .ok_or_else(|| format!("invalid address '{address}', expected host:port"))?;
    let port: u16 = port
        .parse()
        .map_err(|_| format!("invalid port in '{address}'"))?;
    connect(host, port, timeout)
}

/// Minimal URL parser — avoids pulling a heavyweight HTTP stack into the
/// supervisor for what is only a status-code check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Url {
    pub scheme: String,
    pub host: String,
    pub port: Option<u16>,
    pub path: String,
}

impl Url {
    /// Parse an `http://host[:port][/path]` URL.
    pub fn parse(raw: &str) -> Result<Url, String> {
        let raw = raw.trim();
        let (scheme, rest) = raw
            .split_once("://")
            .ok_or_else(|| format!("invalid url '{raw}': missing scheme"))?;
        let scheme = scheme.to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            return Err(format!("unsupported url scheme '{scheme}'"));
        }
        let (authority, path) = match rest.find('/') {
            Some(idx) => (&rest[..idx], rest[idx..].to_string()),
            None => (rest, String::new()),
        };
        let authority = authority.split('@').next_back().unwrap_or(authority);
        let (host, port) = match authority.rsplit_once(':') {
            Some((h, p)) if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => (
                h.to_string(),
                Some(p.parse::<u16>().map_err(|_| format!("invalid port in '{raw}'"))?),
            ),
            _ => (authority.to_string(), None),
        };
        if host.is_empty() {
            return Err(format!("invalid url '{raw}': missing host"));
        }
        Ok(Url {
            scheme,
            host,
            port,
            path,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_parsing_extracts_host_port_and_path() {
        let u = Url::parse("http://127.0.0.1:8080/healthz").unwrap();
        assert_eq!(u.scheme, "http");
        assert_eq!(u.host, "127.0.0.1");
        assert_eq!(u.port, Some(8080));
        assert_eq!(u.path, "/healthz");
    }

    #[test]
    fn url_parsing_defaults_port_and_path() {
        let u = Url::parse("https://example.com").unwrap();
        assert_eq!(u.port, None);
        assert_eq!(u.path, "");
        assert!(Url::parse("not-a-url").is_err());
        assert!(Url::parse("ftp://example.com").is_err());
    }

    #[test]
    fn http_probe_against_a_local_listener() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                use std::io::Read as _;
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
            }
        });
        let spec = HealthSpec::Http {
            url: format!("http://127.0.0.1:{port}/healthz"),
            expect_status: 200,
        };
        assert!(probe(&spec, Duration::from_secs(5)).is_ok());
    }

    #[test]
    fn http_probe_rejects_unexpected_status() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                use std::io::Read as _;
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
            }
        });
        let spec = HealthSpec::Http {
            url: format!("http://127.0.0.1:{port}/healthz"),
            expect_status: 200,
        };
        let err = probe(&spec, Duration::from_secs(5)).unwrap_err();
        assert!(err.contains("503"), "got {err}");
    }

    #[test]
    fn tcp_probe_fails_on_a_closed_port() {
        // Bind then drop the listener so the port is almost certainly closed.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let spec = HealthSpec::Tcp {
            address: format!("127.0.0.1:{port}"),
        };
        assert!(probe(&spec, Duration::from_secs(2)).is_err());
    }

    #[test]
    fn tcp_probe_succeeds_against_a_listener() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let spec = HealthSpec::Tcp {
            address: format!("127.0.0.1:{port}"),
        };
        assert!(probe(&spec, Duration::from_secs(2)).is_ok());
    }

    #[test]
    fn malformed_address_is_reported() {
        let spec = HealthSpec::Tcp {
            address: "no-port-here".to_string(),
        };
        let err = probe(&spec, Duration::from_secs(1)).unwrap_err();
        assert!(err.contains("expected host:port"), "got {err}");
    }
}
