//! The authoritative listeners: UDP on port 53 and TCP on port 53.
//!
//! Both transports share one `answer` function so a question cannot be answered
//! differently depending on how it arrived. Truncation follows the DNS rules:
//! a UDP response over the advertised limit is returned with the TC bit set and
//! an empty answer section so the client retries over TCP.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Instant;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};

use crate::metrics::Transport;
use crate::resolver::AuthoritativeResolver;
use crate::store::DnsStore;
use crate::wire::{self, Header, Message, RData, ResourceRecord, RCODE_FORMERR, RCODE_NOTIMP};

/// Largest client datagram we will read.
const MAX_UDP_REQUEST: usize = 4096;
/// Classic pre-EDNS UDP payload size.
const UDP_RESPONSE_LIMIT: usize = 512;
/// EDNS(0) UDP payload size we honour when the client asks for one.
const EDNS_UDP_RESPONSE_LIMIT: usize = 1232;

/// How many queries one client address may make per second.
const RATE_LIMIT_PER_SECOND: u32 = 120;
/// How many concurrent TCP connections the authority serves.
const MAX_TCP_CONNECTIONS: usize = 128;
/// How long a TCP connection may sit idle before it is closed.
const TCP_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum RateKey {
    V4(Ipv4Addr),
    /// Bucket IPv6 sources per /64 prefix so unrelated IPv6 clients do not
    /// share a single global bucket while /64 floods remain bounded.
    V6Prefix(u64),
}

impl From<IpAddr> for RateKey {
    fn from(ip: IpAddr) -> Self {
        match ip {
            IpAddr::V4(v4) => Self::V4(v4),
            IpAddr::V6(v6) => {
                let segments = v6.segments();
                let prefix = ((segments[0] as u64) << 48)
                    | ((segments[1] as u64) << 32)
                    | ((segments[2] as u64) << 16)
                    | (segments[3] as u64);
                Self::V6Prefix(prefix)
            }
        }
    }
}

/// A per-client-address rate limiter.
///
/// The authority is publicly reachable and answers without a credential, so
/// the number of queries it will take from one address has to be bounded.
/// The window is one second and the counter is dropped when the window
/// passes, so the map cannot grow without bound either.
#[derive(Debug, Default)]
struct RateLimiter {
    windows: std::sync::Mutex<std::collections::HashMap<RateKey, (Instant, u32)>>,
}

impl RateLimiter {
    fn new() -> Self {
        Self::default()
    }

    /// Whether the client peer IP may make one more query.
    fn allow_peer(&self, peer: IpAddr) -> bool {
        self.allow_key(RateKey::from(peer))
    }

    /// Whether the client may make one more query.
    #[allow(dead_code)]
    fn allow(&self, client: Option<Ipv4Addr>) -> bool {
        match client {
            Some(address) => self.allow_key(RateKey::V4(address)),
            None => self.allow_key(RateKey::V4(Ipv4Addr::UNSPECIFIED)),
        }
    }

    fn allow_key(&self, address: RateKey) -> bool {
        let mut windows = self.windows.lock().expect("rate limiter mutex poisoned");
        let now = Instant::now();
        let entry = windows.entry(address).or_insert((now, 0));
        if now.duration_since(entry.0) >= std::time::Duration::from_secs(1) {
            *entry = (now, 0);
        }
        if entry.1 >= RATE_LIMIT_PER_SECOND {
            return false;
        }
        entry.1 += 1;
        true
    }

    /// Drops the windows that have expired, so the map stays bounded.
    fn sweep(&self) {
        let mut windows = self.windows.lock().expect("rate limiter mutex poisoned");
        let now = Instant::now();
        windows.retain(|_, (started, _)| {
            now.duration_since(*started) < std::time::Duration::from_secs(10)
        });
    }
}

/// Turn one parsed query into the response message we will send.
pub async fn answer<S: DnsStore + 'static>(
    resolver: &AuthoritativeResolver<S>,
    query: &Message,
    client: Option<Ipv4Addr>,
) -> Message {
    let mut header = Header::new_query(query.header.id, query.header.recursion_desired());
    header.set_response();

    let mut response = Message {
        header,
        questions: query.questions.clone(),
        answers: Vec::new(),
        authorities: Vec::new(),
        additionals: Vec::new(),
    };

    // RFC 6891 §6.1.1: a responder that understands EDNS must include an OPT in
    // its reply whenever the request carried one. We advertise our own UDP
    // payload size and echo no options.
    if query
        .additionals
        .iter()
        .any(|rr| rr.rtype == wire::TYPE_OPT)
    {
        response.additionals.push(edns_response_opt());
    }

    // Someone sent us a response. Refusing to reflect it is the safe default.
    if query.header.qr() {
        response.questions.clear();
        response.header.set_rcode(RCODE_FORMERR);
        return response;
    }
    if query.header.opcode() != wire::OPCODE_QUERY {
        response.header.set_rcode(RCODE_NOTIMP);
        return response;
    }
    if query.questions.len() != 1 {
        response.header.set_rcode(RCODE_FORMERR);
        return response;
    }

    let outcome = resolver.resolve(&query.questions[0], client).await;
    response.header.set_rcode(outcome.rcode);
    // The authoritative bit is earned, not assumed: only a name inside one of
    // our zones gets it. FORMERR, NOTIMP and REFUSED are answered without it.
    if outcome.zone.is_some() {
        response.header.set_authoritative();
    }
    response.answers = outcome.answers;
    response.authorities = outcome.authorities;
    response
}

/// The OPT pseudo-record echoed when the request carried one. Its CLASS field
/// is our advertised UDP payload size; the TTL is zero (extended rcode 0,
/// EDNS version 0, no flags).
fn edns_response_opt() -> ResourceRecord {
    ResourceRecord {
        name: String::new(),
        rtype: wire::TYPE_OPT,
        class: EDNS_UDP_RESPONSE_LIMIT as u16,
        ttl: 0,
        rdata: RData::Raw(Vec::new()),
    }
}

/// Encode a response within `limit` octets, setting TC and dropping the answer
/// sections when it does not fit. Returns the bytes and whether it truncated.
pub fn encode_limited(response: &Message, limit: usize) -> (Vec<u8>, bool) {
    if let Ok(bytes) = response.encode() {
        if bytes.len() <= limit {
            return (bytes, false);
        }
    }
    let mut truncated = response.clone();
    truncated.answers.clear();
    truncated.authorities.clear();
    // RFC 6891 §6.1.1: a responder that understands EDNS must include an OPT
    // in its reply whenever the request carried one — including in the
    // truncated reply, which is the one the client acts on.
    truncated
        .additionals
        .retain(|rr| rr.rtype == wire::TYPE_OPT);
    truncated.header.flags |= 0x0200; // TC
    (truncated.encode().unwrap_or_default(), true)
}

/// The largest UDP response this client is willing to receive.
fn udp_limit(query: &Message) -> usize {
    if query
        .additionals
        .iter()
        .any(|rr| rr.rtype == wire::TYPE_OPT)
    {
        EDNS_UDP_RESPONSE_LIMIT
    } else {
        UDP_RESPONSE_LIMIT
    }
}

fn client_of(peer: SocketAddr) -> Option<Ipv4Addr> {
    match peer.ip() {
        IpAddr::V4(ip) => Some(ip),
        IpAddr::V6(_) => None,
    }
}

/// Serve DNS over UDP until the task is cancelled.
pub async fn serve_udp<S: DnsStore + 'static>(
    resolver: Arc<AuthoritativeResolver<S>>,
    socket: UdpSocket,
) {
    let metrics = resolver.metrics().clone();
    let limiter = RateLimiter::new();
    let mut buf = vec![0u8; MAX_UDP_REQUEST];
    let mut swept = Instant::now();
    loop {
        let (len, peer) = match socket.recv_from(&mut buf).await {
            Ok(received) => received,
            Err(error) => {
                tracing::warn!(%error, "udp receive failed");
                continue;
            }
        };
        // A client that exceeds its budget is dropped rather than answered:
        // an unanswered query costs the client, a SERVFAIL costs the server.
        if !limiter.allow_peer(peer.ip()) {
            tracing::debug!(%peer, "dropping a query over the rate limit");
            continue;
        }
        if swept.elapsed() >= std::time::Duration::from_secs(10) {
            limiter.sweep();
            swept = Instant::now();
        }
        let query = match Message::parse(&buf[..len]) {
            Ok(query) => query,
            Err(error) => {
                tracing::debug!(%error, %peer, "dropping unparseable udp datagram");
                metrics.record_malformed();
                continue;
            }
        };
        metrics.record_transport(Transport::Udp);
        let response = answer(&resolver, &query, client_of(peer)).await;
        let (bytes, was_truncated) = encode_limited(&response, udp_limit(&query));
        if was_truncated {
            metrics.record_truncated();
        }
        if let Err(error) = socket.send_to(&bytes, peer).await {
            tracing::warn!(%error, %peer, "udp send failed");
        }
    }
}

/// Accept TCP connections and serve them concurrently.
///
/// The number of concurrent connections is bounded: the listener needs no
/// credential, so an unbounded number of held-open connections is a resource
/// lever with nothing behind it.
pub async fn serve_tcp<S: DnsStore + 'static>(
    resolver: Arc<AuthoritativeResolver<S>>,
    listener: TcpListener,
) {
    let slots = Arc::new(tokio::sync::Semaphore::new(MAX_TCP_CONNECTIONS));
    // One limiter for every connection, so the budget is per client address
    // and not per connection.
    let limiter = Arc::new(RateLimiter::new());
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(error) => {
                tracing::warn!(%error, "tcp accept failed");
                continue;
            }
        };
        let Ok(permit) = slots.clone().try_acquire_owned() else {
            tracing::warn!(%peer, "refusing a tcp connection: the connection ceiling is reached");
            continue;
        };
        let resolver = resolver.clone();
        let limiter = limiter.clone();
        tokio::spawn(async move {
            let _permit = permit;
            if let Err(error) = handle_tcp(resolver, stream, peer, limiter).await {
                tracing::debug!(%error, %peer, "tcp session closed");
            }
        });
    }
}

async fn handle_tcp<S: DnsStore + 'static>(
    resolver: Arc<AuthoritativeResolver<S>>,
    mut stream: TcpStream,
    peer: SocketAddr,
    limiter: Arc<RateLimiter>,
) -> std::io::Result<()> {
    let metrics = resolver.metrics().clone();
    let client = client_of(peer);
    loop {
        let mut length = [0u8; 2];
        // A connection that stops talking is closed: it costs a task and a
        // socket for as long as the client holds it.
        match tokio::time::timeout(TCP_IDLE_TIMEOUT, stream.read_exact(&mut length)).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Ok(Err(error)) => return Err(error),
            Err(_) => {
                tracing::debug!(%peer, "closing an idle tcp connection");
                return Ok(());
            }
        }
        let length = u16::from_be_bytes(length) as usize;
        if length == 0 {
            return Ok(());
        }
        let mut frame = vec![0u8; length];
        match tokio::time::timeout(TCP_IDLE_TIMEOUT, stream.read_exact(&mut frame)).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => return Err(error),
            Err(_) => {
                tracing::debug!(%peer, "closing an idle tcp connection");
                return Ok(());
            }
        }
        if !limiter.allow_peer(peer.ip()) {
            // Over the budget: the connection is dropped rather than answered.
            tracing::debug!(%peer, "dropping a tcp query over the rate limit");
            return Ok(());
        }
        limiter.sweep();
        let query = match Message::parse(&frame) {
            Ok(query) => query,
            Err(error) => {
                tracing::debug!(%error, %peer, "dropping unparseable tcp message");
                metrics.record_malformed();
                continue;
            }
        };
        metrics.record_transport(Transport::Tcp);
        let response = answer(&resolver, &query, client).await;
        // A TCP message carries a 16-bit length, so that is the hard ceiling.
        let (bytes, was_truncated) = encode_limited(&response, u16::MAX as usize);
        if was_truncated {
            metrics.record_truncated();
        }
        stream
            .write_all(&(bytes.len() as u16).to_be_bytes())
            .await?;
        stream.write_all(&bytes).await?;
    }
}

/// Bind both transports and serve until the process exits.
pub async fn run<S: DnsStore + 'static>(
    resolver: Arc<AuthoritativeResolver<S>>,
    udp: SocketAddr,
    tcp: SocketAddr,
) -> std::io::Result<()> {
    let udp_socket = UdpSocket::bind(udp).await?;
    let tcp_listener = TcpListener::bind(tcp).await?;
    let udp_task = tokio::spawn(serve_udp(resolver.clone(), udp_socket));
    let tcp_task = tokio::spawn(serve_tcp(resolver, tcp_listener));
    let _ = tokio::join!(udp_task, tcp_task);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geo::GeoRouter;
    use crate::metrics::Metrics;
    use crate::record::{Record, RecordType};
    use crate::store::{MemoryStore, Zone};
    use crate::wire::{Question, RData, ResourceRecord, TYPE_A, TYPE_TXT};

    async fn resolver() -> Arc<AuthoritativeResolver<MemoryStore>> {
        let store = Arc::new(MemoryStore::new());
        store
            .create_zone(Zone::new("furlpay.com", "owner"))
            .await
            .unwrap();
        store
            .put_record(
                Record::new(
                    "furlpay.com",
                    "@",
                    RecordType::A,
                    "203.0.113.10",
                    300,
                    None,
                    false,
                )
                .unwrap(),
            )
            .await
            .unwrap();
        Arc::new(AuthoritativeResolver::new(
            store,
            Arc::new(GeoRouter::default()),
            Arc::new(Metrics::new()),
        ))
    }

    #[tokio::test]
    async fn builds_an_authoritative_response() {
        let resolver = resolver().await;
        let mut query = Message::new(0x1234);
        query.header = Header::new_query(0x1234, true);
        query.questions.push(Question::new("furlpay.com", TYPE_A));

        let response = answer(&resolver, &query, None).await;
        assert_eq!(response.header.id, 0x1234);
        assert!(response.header.qr());
        assert!(response.header.authoritative());
        assert!(response.header.recursion_desired());
        assert_eq!(response.header.rcode(), wire::RCODE_NOERROR);
        assert_eq!(response.answers.len(), 1);
    }

    #[tokio::test]
    async fn recognises_an_answer_as_our_own_response() {
        let resolver = resolver().await;
        let mut query = Message::new(1);
        query.header.set_response();
        query.questions.push(Question::new("furlpay.com", TYPE_A));
        let response = answer(&resolver, &query, None).await;
        assert_eq!(response.header.rcode(), RCODE_FORMERR);
        assert!(response.questions.is_empty());
    }

    #[tokio::test]
    async fn formerr_for_multiple_questions() {
        let resolver = resolver().await;
        let mut query = Message::new(1);
        query.questions.push(Question::new("furlpay.com", TYPE_A));
        query.questions.push(Question::new("furlpay.com", TYPE_TXT));
        let response = answer(&resolver, &query, None).await;
        assert_eq!(response.header.rcode(), RCODE_FORMERR);
    }

    #[tokio::test]
    async fn notimp_for_a_non_query_opcode() {
        let resolver = resolver().await;
        let mut query = Message::new(1);
        query.header.flags = 0x2800; // opcode 5
        let response = answer(&resolver, &query, None).await;
        assert_eq!(response.header.rcode(), RCODE_NOTIMP);
        assert!(
            !response.header.authoritative(),
            "NOTIMP must not claim authority"
        );
    }

    #[tokio::test]
    async fn refused_responses_do_not_claim_authority() {
        let resolver = resolver().await;
        let mut query = Message::new(7);
        query.questions.push(Question::new("example.org", TYPE_A));
        let response = answer(&resolver, &query, None).await;
        assert_eq!(response.header.rcode(), wire::RCODE_REFUSED);
        assert!(
            !response.header.authoritative(),
            "we are not authoritative for example.org"
        );
    }

    #[tokio::test]
    async fn echoes_the_edns_opt_record() {
        let resolver = resolver().await;
        let mut query = Message::new(9);
        query.questions.push(Question::new("furlpay.com", TYPE_A));
        query.additionals.push(ResourceRecord {
            name: String::new(),
            rtype: wire::TYPE_OPT,
            class: 4096,
            ttl: 0,
            rdata: RData::Raw(Vec::new()),
        });
        let response = answer(&resolver, &query, None).await;
        assert_eq!(
            response.additionals.len(),
            1,
            "an EDNS reply must carry an OPT"
        );
        assert_eq!(response.additionals[0].rtype, wire::TYPE_OPT);
        assert_eq!(
            response.additionals[0].class,
            EDNS_UDP_RESPONSE_LIMIT as u16
        );
        // It survives a re-encode/parse round trip.
        let parsed = Message::parse(&response.encode().unwrap()).unwrap();
        assert_eq!(parsed.additionals.len(), 1);

        // A plain query gets no OPT back.
        let mut plain = Message::new(10);
        plain.questions.push(Question::new("furlpay.com", TYPE_A));
        let response = answer(&resolver, &plain, None).await;
        assert!(
            response.additionals.is_empty(),
            "a non-EDNS query gets no OPT"
        );
    }

    #[test]
    fn a_truncated_edns_reply_keeps_its_opt_record() {
        // RFC 6891 §6.1.1: a responder that understands EDNS must include an
        // OPT whenever the request carried one — including in the truncated
        // reply, which is the one the client acts on.
        let mut response = Message::new(1);
        response.header.set_response();
        response
            .questions
            .push(Question::new("furlpay.com", TYPE_A));
        response.additionals.push(ResourceRecord {
            name: String::new(),
            rtype: wire::TYPE_OPT,
            class: 4096,
            ttl: 0,
            rdata: RData::Raw(Vec::new()),
        });
        for octet in 1..=40u8 {
            response.answers.push(ResourceRecord::new(
                &format!("n{octet}.furlpay.com"),
                300,
                RData::A(format!("203.0.113.{octet}").parse().unwrap()),
            ));
        }

        let (bytes, truncated) = encode_limited(&response, 512);
        assert!(truncated);
        let parsed = Message::parse(&bytes).unwrap();
        assert!(parsed.header.truncated());
        assert!(parsed.answers.is_empty());
        assert_eq!(
            parsed.additionals.len(),
            1,
            "the OPT must survive the truncation"
        );
        assert_eq!(parsed.additionals[0].rtype, wire::TYPE_OPT);
    }

    #[test]
    fn a_client_over_the_rate_limit_is_refused() {
        let limiter = RateLimiter::new();
        let client: std::net::Ipv4Addr = "203.0.113.7".parse().unwrap();
        for _ in 0..RATE_LIMIT_PER_SECOND {
            assert!(
                limiter.allow(Some(client)),
                "the budget allows its first requests"
            );
        }
        assert!(!limiter.allow(Some(client)), "the budget is exhausted");
        // Another client is unaffected: the budget is per address.
        assert!(limiter.allow(Some("203.0.113.8".parse().unwrap())));

        // Unrelated IPv6 prefixes must also receive isolated rate buckets.
        let v6_a: IpAddr = "2001:db8:1::10".parse().unwrap();
        let v6_b: IpAddr = "2001:db8:2::10".parse().unwrap();
        for _ in 0..RATE_LIMIT_PER_SECOND {
            assert!(limiter.allow_peer(v6_a));
        }
        assert!(!limiter.allow_peer(v6_a));
        assert!(limiter.allow_peer(v6_b));
    }

    #[tokio::test]
    async fn truncates_only_when_over_the_limit() {
        let mut response = Message::new(1);
        response.header.set_response();
        response
            .questions
            .push(Question::new("furlpay.com", TYPE_A));
        for octet in 1..=40u8 {
            response.answers.push(ResourceRecord::new(
                &format!("n{octet}.furlpay.com"),
                300,
                RData::A(format!("203.0.113.{octet}").parse().unwrap()),
            ));
        }

        let (fits, truncated) = encode_limited(&response, 4096);
        assert!(!truncated);
        assert!(!fits.is_empty());

        let (small, truncated) = encode_limited(&response, 512);
        assert!(truncated);
        assert!(small.len() <= 512);
        let parsed = Message::parse(&small).unwrap();
        assert!(parsed.header.truncated());
        assert!(parsed.answers.is_empty());
        assert_eq!(parsed.questions.len(), 1);
    }

    #[test]
    fn edns_raises_the_udp_limit() {
        let mut plain = Message::new(1);
        plain.questions.push(Question::new("furlpay.com", TYPE_A));
        assert_eq!(udp_limit(&plain), UDP_RESPONSE_LIMIT);

        let mut edns = Message::new(2);
        edns.additionals.push(ResourceRecord {
            name: String::new(),
            rtype: wire::TYPE_OPT,
            class: 4096,
            ttl: 0,
            rdata: RData::Raw(Vec::new()),
        });
        assert_eq!(udp_limit(&edns), EDNS_UDP_RESPONSE_LIMIT);
    }

    #[tokio::test]
    async fn round_trips_a_query_over_a_real_udp_socket() {
        let resolver = resolver().await;
        let socket = UdpSocket::bind("127.0.0.1:0").await.expect("bind");
        let server_addr = socket.local_addr().expect("addr");
        let server = tokio::spawn(serve_udp(resolver, socket));

        let client = UdpSocket::bind("127.0.0.1:0").await.expect("bind client");
        let mut query = Message::new(0xBEEF);
        query.header = Header::new_query(0xBEEF, true);
        query.questions.push(Question::new("furlpay.com", TYPE_A));
        let wire_bytes = query.encode().expect("encode");
        client
            .send_to(&wire_bytes, server_addr)
            .await
            .expect("send");

        let mut buf = [0u8; 512];
        let (len, _) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.recv_from(&mut buf),
        )
        .await
        .expect("server answered in time")
        .expect("recv");
        let response = Message::parse(&buf[..len]).expect("parse response");
        assert_eq!(response.header.id, 0xBEEF);
        assert_eq!(response.header.rcode(), wire::RCODE_NOERROR);
        assert_eq!(response.answers.len(), 1);

        server.abort();
    }
}
