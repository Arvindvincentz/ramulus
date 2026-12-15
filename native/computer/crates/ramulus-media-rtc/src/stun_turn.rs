// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Socket-level ICE Privacy Driver (`IceDriver`), RFC 5389 STUN Binding client
//! (with RTO retransmits & stray packet filtering), and RFC 8656 TURN Relay client
//! (UDP + split-half TCP/TLS with `rustls-native-certs`, periodic Refresh / CreatePermission,
//! 438 Stale Nonce recovery, and 4-byte ChannelBind / ChannelData framing).
//!
//! Privacy invariants enforced at the socket boundary:
//! - `IcePolicy::LanOnly`: enumerates only local private/loopback NICs, opens zero STUN/TURN sockets.
//! - `IcePolicy::PublicDirect`: adds public NICs + STUN `srflx` only when Host + Device consent is granted.
//! - `IcePolicy::ManagedTurnRelayOnly`: never enumerates local NICs or injects `host`/`srflx` candidates;
//!   all packets flow strictly through the authenticated TURN allocation until expiry.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use hmac::{Hmac, Mac};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use str0m::Candidate;
use tokio::io::{AsyncReadExt, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::{lookup_host, TcpStream, UdpSocket};
use tokio::sync::Mutex;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

const STUN_MAGIC_COOKIE: u32 = 0x2112_a442;
const STUN_HEADER_LEN: usize = 20;
/// 2 MiB kernel UDP buffer prevents packet drops during 120 FPS / 20 Mbps IDR bursts.
const UDP_MEDIA_SOCKET_BUF_BYTES: usize = 2 * 1024 * 1024;

fn tune_media_udp_socket(socket: &UdpSocket) {
    let sock_ref = socket2::SockRef::from(socket);
    let _ = sock_ref.set_send_buffer_size(UDP_MEDIA_SOCKET_BUF_BYTES);
    let _ = sock_ref.set_recv_buffer_size(UDP_MEDIA_SOCKET_BUF_BYTES);
}

// STUN / TURN message types
const MSG_BINDING_REQUEST: u16 = 0x0001;
const MSG_BINDING_SUCCESS: u16 = 0x0101;
const MSG_ALLOCATE_REQUEST: u16 = 0x0003;
const MSG_ALLOCATE_SUCCESS: u16 = 0x0103;
const MSG_ALLOCATE_ERROR: u16 = 0x0113;
const MSG_REFRESH_REQUEST: u16 = 0x0004;
const MSG_REFRESH_SUCCESS: u16 = 0x0104;
const MSG_REFRESH_ERROR: u16 = 0x0114;
const MSG_SEND_INDICATION: u16 = 0x0016;
const MSG_DATA_INDICATION: u16 = 0x0017;
const MSG_CREATE_PERMISSION_REQUEST: u16 = 0x0008;
const MSG_CREATE_PERMISSION_SUCCESS: u16 = 0x0108;
const MSG_CREATE_PERMISSION_ERROR: u16 = 0x0118;
const MSG_CHANNEL_BIND_REQUEST: u16 = 0x0009;
const MSG_CHANNEL_BIND_SUCCESS: u16 = 0x0109;
const MSG_CHANNEL_BIND_ERROR: u16 = 0x0119;

// STUN / TURN attributes
const ATTR_USERNAME: u16 = 0x0006;
const ATTR_MESSAGE_INTEGRITY: u16 = 0x0008;
const ATTR_ERROR_CODE: u16 = 0x0009;
const ATTR_CHANNEL_NUMBER: u16 = 0x000c;
const ATTR_LIFETIME: u16 = 0x000d;
const ATTR_XOR_PEER_ADDRESS: u16 = 0x0012;
const ATTR_DATA: u16 = 0x0013;
const ATTR_REALM: u16 = 0x0014;
const ATTR_NONCE: u16 = 0x0015;
const ATTR_XOR_RELAYED_ADDRESS: u16 = 0x0016;
const ATTR_REQUESTED_TRANSPORT: u16 = 0x0019;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;
const ATTR_FINGERPRINT: u16 = 0x8028;

const DEFAULT_STUN_TIMEOUT: Duration = Duration::from_millis(450);
const DEFAULT_TURN_TIMEOUT: Duration = Duration::from_secs(3);
/// Refresh TURN permissions before the RFC 8656 300s expiry.
const TURN_PERMISSION_REFRESH_INTERVAL: Duration = Duration::from_secs(240);
/// Refresh TURN allocation before the RFC 8656 600s default expiry.
const TURN_ALLOCATION_REFRESH_INTERVAL: Duration = Duration::from_secs(300);
/// First valid TURN ChannelData channel number (`0x4000..=0x7fff`).
const TURN_CHANNEL_BASE: u16 = 0x4000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IcePolicy {
    /// Local/LAN/Tailscale private interfaces only. Zero public STUN or TURN packets.
    LanOnly,
    /// Consented public direct ICE with STUN server-reflexive discovery.
    PublicDirect { stun_url: String },
    /// Consented managed TURN relay-only. Zero host/srflx candidates ever gathered or leaked.
    ManagedTurnRelayOnly {
        urls: Vec<String>,
        username: String,
        credential: String,
        expires_at_ms: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IceServerTransport {
    Udp,
    Tcp,
    Tls,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedIceUrl {
    pub is_turn: bool,
    pub transport: IceServerTransport,
    pub host: String,
    pub port: u16,
}

pub fn parse_ice_url(raw: &str) -> Result<ParsedIceUrl> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed
        .split_once(':')
        .ok_or_else(|| anyhow!("invalid ICE URL (missing scheme): {raw}"))?;
    let (is_turn, default_transport, default_port) = match scheme.to_ascii_lowercase().as_str() {
        "stun" => (false, IceServerTransport::Udp, 3478),
        "stuns" => (false, IceServerTransport::Tls, 5349),
        "turn" => (true, IceServerTransport::Udp, 3478),
        "turns" => (true, IceServerTransport::Tls, 5349),
        other => bail!("unsupported ICE URL scheme: {other}"),
    };

    let (hostport, query) = rest.split_once('?').unwrap_or((rest, ""));
    let mut transport = default_transport;
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        if let Some((k, v)) = pair.split_once('=') {
            if k.eq_ignore_ascii_case("transport") {
                transport = match v.to_ascii_lowercase().as_str() {
                    "udp" if default_transport != IceServerTransport::Tls => IceServerTransport::Udp,
                    "tcp" if default_transport == IceServerTransport::Tls => IceServerTransport::Tls,
                    "tcp" => IceServerTransport::Tcp,
                    "udp" => IceServerTransport::Udp,
                    other => bail!("unsupported ICE transport: {other}"),
                };
            }
        }
    }

    let (host, port) = if let Some(inner) = hostport.strip_prefix('[') {
        let (h, p) = inner
            .split_once(']')
            .ok_or_else(|| anyhow!("invalid IPv6 host in ICE URL: {raw}"))?;
        let port = p
            .strip_prefix(':')
            .map(|s| s.parse::<u16>())
            .transpose()?
            .unwrap_or(default_port);
        (h.to_owned(), port)
    } else if let Some((h, p)) = hostport.rsplit_once(':') {
        (h.to_owned(), p.parse::<u16>()?)
    } else {
        (hostport.to_owned(), default_port)
    };
    if host.is_empty() {
        bail!("empty host in ICE URL: {raw}");
    }
    Ok(ParsedIceUrl {
        is_turn,
        transport,
        host,
        port,
    })
}

/// Enumerate local private/Tailscale/loopback IPv4 addresses (preserves `LanOnly` privacy invariant).
pub fn enumerate_local_ipv4s() -> Vec<Ipv4Addr> {
    enumerate_local_ipv4s_filtered(false)
}

/// Enumerate local IPv4 addresses; when `include_public` is true (`PublicDirect`), also includes
/// directly-routable public unicast IPv4 interfaces (e.g. cloud VMs / dual-homed servers).
pub fn enumerate_local_ipv4s_filtered(include_public: bool) -> Vec<Ipv4Addr> {
    let mut private = Vec::new();
    let mut public = Vec::new();
    let mut loopback = Vec::new();
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            if let IpAddr::V4(v4) = iface.ip() {
                if v4.is_unspecified() || v4.is_link_local() || v4.is_multicast() || v4.is_broadcast() {
                    continue;
                }
                if v4.is_loopback() {
                    if !loopback.contains(&v4) {
                        loopback.push(v4);
                    }
                } else if is_private_or_tailscale_v4(v4) {
                    if !private.contains(&v4) {
                        private.push(v4);
                    }
                } else if include_public && !public.contains(&v4) {
                    public.push(v4);
                }
            }
        }
    }
    let mut out = Vec::with_capacity(private.len() + public.len());
    out.extend(private);
    out.extend(public);
    if out.is_empty() {
        if loopback.is_empty() {
            vec![Ipv4Addr::LOCALHOST]
        } else {
            loopback
        }
    } else {
        out
    }
}

pub fn is_private_or_tailscale_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    // RFC 1918 (10/8, 172.16/12, 192.168/16) or Tailscale CGNAT (100.64/10)
    o[0] == 10
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 100 && (64..=127).contains(&o[1]))
}

pub enum BoundIceTransport {
    DirectUdp {
        socket: Arc<UdpSocket>,
        local_addr: SocketAddr,
        candidates: Vec<Candidate>,
    },
    TurnRelay {
        client: Arc<TurnClient>,
        relay_addr: SocketAddr,
        candidates: Vec<Candidate>,
    },
}

impl BoundIceTransport {
    pub fn candidates(&self) -> &[Candidate] {
        match self {
            Self::DirectUdp { candidates, .. } | Self::TurnRelay { candidates, .. } => candidates,
        }
    }

    pub fn local_send_addr(&self) -> SocketAddr {
        match self {
            Self::DirectUdp { local_addr, .. } => *local_addr,
            Self::TurnRelay { relay_addr, .. } => *relay_addr,
        }
    }

    pub async fn send_to(&self, payload: &[u8], destination: SocketAddr) -> Result<()> {
        match self {
            Self::DirectUdp { socket, .. } => {
                socket.send_to(payload, destination).await?;
                Ok(())
            }
            Self::TurnRelay { client, .. } => client.send_to_peer(destination, payload).await,
        }
    }

    pub async fn recv_from(&self, buf: &mut [u8]) -> Result<(usize, SocketAddr)> {
        match self {
            Self::DirectUdp { socket, .. } => {
                let (n, src) = socket.recv_from(buf).await?;
                Ok((n, src))
            }
            Self::TurnRelay { client, .. } => client.recv_from_peer(buf).await,
        }
    }

    pub async fn shutdown(&self) {
        if let Self::TurnRelay { client, .. } = self {
            let _ = client.deallocate().await;
        }
    }
}

pub struct IceDriver;

impl IceDriver {
    /// Bind socket(s) and gather ICE candidates strictly enforcing `IcePolicy`.
    pub async fn gather_and_bind(policy: &IcePolicy) -> Result<BoundIceTransport> {
        match policy {
            IcePolicy::LanOnly => {
                let socket = Arc::new(UdpSocket::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))).await?);
                tune_media_udp_socket(&socket);
                let port = socket.local_addr()?.port();
                let addrs = enumerate_local_ipv4s();
                let mut candidates = Vec::new();
                for ip in &addrs {
                    let addr = SocketAddr::new(IpAddr::V4(*ip), port);
                    if let Ok(cand) = Candidate::host(addr, "udp") {
                        candidates.push(cand);
                    }
                }
                let primary_addr = SocketAddr::new(IpAddr::V4(addrs[0]), port);
                Ok(BoundIceTransport::DirectUdp {
                    socket,
                    local_addr: primary_addr,
                    candidates,
                })
            }
            IcePolicy::PublicDirect { stun_url } => {
                let socket = Arc::new(UdpSocket::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))).await?);
                tune_media_udp_socket(&socket);
                let port = socket.local_addr()?.port();
                let addrs = enumerate_local_ipv4s_filtered(true);
                let mut candidates = Vec::new();
                for ip in &addrs {
                    let addr = SocketAddr::new(IpAddr::V4(*ip), port);
                    if let Ok(cand) = Candidate::host(addr, "udp") {
                        candidates.push(cand);
                    }
                }
                let primary_addr = SocketAddr::new(IpAddr::V4(addrs[0]), port);

                // Best-effort RFC 5389 STUN discovery with RTO retransmits within tight timeout.
                if let Ok(parsed) = parse_ice_url(stun_url) {
                    if let Ok(mapped) =
                        stun_binding_discover(&socket, &parsed.host, parsed.port, DEFAULT_STUN_TIMEOUT).await
                    {
                        if let Ok(srflx) = Candidate::server_reflexive(mapped, primary_addr, "udp") {
                            candidates.push(srflx);
                        }
                    }
                }

                Ok(BoundIceTransport::DirectUdp {
                    socket,
                    local_addr: primary_addr,
                    candidates,
                })
            }
            IcePolicy::ManagedTurnRelayOnly {
                urls,
                username,
                credential,
                ..
            } => {
                if urls.is_empty() {
                    bail!("ManagedTurnRelayOnly requires at least one TURN URL");
                }
                let mut last_err = anyhow!("no TURN URLs attempted");
                for raw_url in urls {
                    let parsed = match parse_ice_url(raw_url) {
                        Ok(p) if p.is_turn => p,
                        Ok(_) => continue,
                        Err(err) => {
                            last_err = err;
                            continue;
                        }
                    };
                    match TurnClient::allocate(&parsed, username, credential, DEFAULT_TURN_TIMEOUT).await {
                        Ok(client) => {
                            let relay_addr = client.relayed_addr();
                            let base_addr = client.local_addr();
                            let cand = Candidate::relayed(relay_addr, base_addr, "udp")
                                .map_err(|e| anyhow!("invalid relayed candidate: {e}"))?;
                            return Ok(BoundIceTransport::TurnRelay {
                                client: Arc::new(client),
                                relay_addr,
                                candidates: vec![cand],
                            });
                        }
                        Err(err) => last_err = err,
                    }
                }
                Err(last_err.context("all managed TURN relay allocations failed"))
            }
        }
    }
}

// ── RFC 5389 STUN Binding Discovery (with RTO retransmit + stray packet skip) ─

pub async fn stun_binding_discover(socket: &UdpSocket, host: &str, port: u16, timeout: Duration) -> Result<SocketAddr> {
    let deadline = tokio::time::Instant::now() + timeout;
    let prefer_v6 = socket.local_addr().is_ok_and(|a| a.is_ipv6());

    let resolved = tokio::time::timeout_at(deadline, lookup_host((host, port)))
        .await
        .context("STUN DNS lookup timed out")??;
    let server = resolved
        .into_iter()
        .find(|a| a.is_ipv6() == prefer_v6)
        .ok_or_else(|| anyhow!("no matching IP address resolved for STUN {host}:{port}"))?;

    let tx_id = random_tx_id();
    let req = encode_stun_message(MSG_BINDING_REQUEST, tx_id, &[], None, false);
    let mut rto = Duration::from_millis(100);
    let mut buf = [0u8; 1500];

    loop {
        socket.send_to(&req, server).await?;
        let now = tokio::time::Instant::now();
        if now >= deadline {
            bail!("STUN binding discovery timed out");
        }
        let step_deadline = (now + rto).min(deadline);
        loop {
            match tokio::time::timeout_at(step_deadline, socket.recv_from(&mut buf)).await {
                Ok(Ok((n, _))) => {
                    if let Ok(parsed) = decode_stun_message(&buf[..n]) {
                        if parsed.msg_type == MSG_BINDING_SUCCESS && parsed.tx_id == tx_id {
                            return parsed
                                .xor_mapped_addr
                                .ok_or_else(|| anyhow!("STUN binding success missing XOR-MAPPED-ADDRESS"));
                        }
                    }
                    // Ignore stray UDP packets or mismatched transaction IDs and keep listening!
                }
                Ok(Err(err)) => return Err(err.into()),
                Err(_) => break, // RTO expired -> retransmit until overall deadline
            }
        }
        if tokio::time::Instant::now() >= deadline {
            bail!("STUN binding discovery timed out");
        }
        rto = (rto * 2).min(Duration::from_millis(400));
    }
}

// ── RFC 8656 TURN Client (UDP / split-half TCP & TLS + ChannelBind/ChannelData) ─

enum TurnTransport {
    Udp {
        socket: UdpSocket,
        server: SocketAddr,
    },
    Tcp {
        reader: Mutex<ReadHalf<TcpStream>>,
        writer: Mutex<WriteHalf<TcpStream>>,
    },
    Tls {
        reader: Mutex<ReadHalf<TlsStream<TcpStream>>>,
        writer: Mutex<WriteHalf<TlsStream<TcpStream>>>,
    },
}

#[derive(Default)]
struct TurnChannelState {
    next_channel: u16,
    /// Pending ChannelBind requests keyed by STUN transaction ID -> (channel_num, peer).
    pending_binds: HashMap<[u8; 12], (u16, SocketAddr)>,
    /// Peers with an active confirmed ChannelBind -> channel number.
    peer_to_channel: HashMap<SocketAddr, (u16, Instant)>,
    /// Confirmed channel number -> peer address for inbound ChannelData demux.
    channel_to_peer: HashMap<u16, SocketAddr>,
    /// Peers for which a ChannelBind has already been initiated (prevents bind storms).
    bind_requested: HashMap<SocketAddr, Instant>,
}

impl TurnChannelState {
    fn new() -> Self {
        Self {
            next_channel: TURN_CHANNEL_BASE,
            ..Self::default()
        }
    }
}

pub struct TurnClient {
    transport: TurnTransport,
    local_addr: SocketAddr,
    relayed_addr: SocketAddr,
    username: String,
    realm: String,
    nonce: Mutex<String>,
    integrity_key: [u8; 16],
    permitted_peers: Mutex<HashMap<IpAddr, Instant>>,
    allocation_refreshed_at: Mutex<Instant>,
    channels: Mutex<TurnChannelState>,
}

impl TurnClient {
    pub async fn allocate(url: &ParsedIceUrl, username: &str, credential: &str, timeout: Duration) -> Result<Self> {
        let deadline = tokio::time::Instant::now() + timeout;
        let server = tokio::time::timeout_at(deadline, lookup_host((url.host.as_str(), url.port)))
            .await
            .context("TURN DNS lookup timed out")??
            .find(|a| a.is_ipv4())
            .ok_or_else(|| anyhow!("no IPv4 resolved for TURN {}:{}", url.host, url.port))?;

        let (transport, local_addr) = match url.transport {
            IceServerTransport::Udp => {
                let socket = UdpSocket::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))).await?;
                tune_media_udp_socket(&socket);
                let local = socket.local_addr()?;
                (TurnTransport::Udp { socket, server }, local)
            }
            IceServerTransport::Tcp => {
                let stream = tokio::time::timeout_at(deadline, TcpStream::connect(server)).await??;
                let _ = stream.set_nodelay(true);
                let local = stream.local_addr()?;
                let (reader, writer) = tokio::io::split(stream);
                (
                    TurnTransport::Tcp {
                        reader: Mutex::new(reader),
                        writer: Mutex::new(writer),
                    },
                    local,
                )
            }
            IceServerTransport::Tls => {
                let stream = tokio::time::timeout_at(deadline, TcpStream::connect(server)).await??;
                let _ = stream.set_nodelay(true);
                let local = stream.local_addr()?;
                let tls_cfg = shared_turn_tls_config()?;
                let connector = TlsConnector::from(tls_cfg);
                let server_name = ServerName::try_from(url.host.clone())
                    .map_err(|_| anyhow!("invalid TLS SNI host: {}", url.host))?;
                let tls_stream = tokio::time::timeout_at(deadline, connector.connect(server_name, stream)).await??;
                let (reader, writer) = tokio::io::split(tls_stream);
                (
                    TurnTransport::Tls {
                        reader: Mutex::new(reader),
                        writer: Mutex::new(writer),
                    },
                    local,
                )
            }
        };

        // 1. Initial unauthenticated Allocate to obtain REALM + NONCE challenge.
        let tx1 = random_tx_id();
        let req1 = encode_stun_message(
            MSG_ALLOCATE_REQUEST,
            tx1,
            &[(ATTR_REQUESTED_TRANSPORT, &[17, 0, 0, 0])],
            None,
            true,
        );
        Self::raw_send(&transport, &req1).await?;
        let resp1 = tokio::time::timeout_at(deadline, Self::raw_recv(&transport)).await??;
        let msg1 = decode_stun_message(&resp1)?;
        if msg1.msg_type == MSG_ALLOCATE_SUCCESS {
            let relayed = msg1
                .xor_relayed_addr
                .ok_or_else(|| anyhow!("TURN Allocate missing XOR-RELAYED-ADDRESS"))?;
            return Ok(Self {
                transport,
                local_addr,
                relayed_addr: relayed,
                username: username.to_owned(),
                realm: String::new(),
                nonce: Mutex::new(String::new()),
                integrity_key: [0u8; 16],
                permitted_peers: Mutex::new(HashMap::new()),
                allocation_refreshed_at: Mutex::new(Instant::now()),
                channels: Mutex::new(TurnChannelState::new()),
            });
        }
        if msg1.msg_type != MSG_ALLOCATE_ERROR || msg1.error_code != Some(401) {
            bail!(
                "TURN initial Allocate failed: type=0x{:04x} code={:?}",
                msg1.msg_type,
                msg1.error_code
            );
        }
        let realm = msg1.realm.ok_or_else(|| anyhow!("TURN 401 missing REALM"))?;
        let mut nonce = msg1.nonce.ok_or_else(|| anyhow!("TURN 401 missing NONCE"))?;
        let key = md5_digest(format!("{username}:{realm}:{credential}").as_bytes());

        // 2. Authenticated Allocate (with 1 automatic 438 Stale Nonce retry).
        for attempt in 0..2 {
            let tx2 = random_tx_id();
            let req2 = encode_stun_message(
                MSG_ALLOCATE_REQUEST,
                tx2,
                &[
                    (ATTR_REQUESTED_TRANSPORT, &[17, 0, 0, 0]),
                    (ATTR_USERNAME, username.as_bytes()),
                    (ATTR_REALM, realm.as_bytes()),
                    (ATTR_NONCE, nonce.as_bytes()),
                ],
                Some(&key),
                true,
            );
            Self::raw_send(&transport, &req2).await?;
            let resp2 = tokio::time::timeout_at(deadline, Self::raw_recv(&transport)).await??;
            let msg2 = decode_stun_message(&resp2)?;
            if msg2.msg_type == MSG_ALLOCATE_SUCCESS {
                let relayed_addr = msg2
                    .xor_relayed_addr
                    .ok_or_else(|| anyhow!("TURN Allocate success missing XOR-RELAYED-ADDRESS"))?;
                return Ok(Self {
                    transport,
                    local_addr,
                    relayed_addr,
                    username: username.to_owned(),
                    realm,
                    nonce: Mutex::new(nonce),
                    integrity_key: key,
                    permitted_peers: Mutex::new(HashMap::new()),
                    allocation_refreshed_at: Mutex::new(Instant::now()),
                    channels: Mutex::new(TurnChannelState::new()),
                });
            }
            if attempt == 0 && msg2.error_code == Some(438) {
                if let Some(fresh_nonce) = msg2.nonce {
                    nonce = fresh_nonce;
                    continue;
                }
            }
            bail!(
                "TURN authenticated Allocate rejected: type=0x{:04x} code={:?}",
                msg2.msg_type,
                msg2.error_code
            );
        }
        unreachable!()
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn relayed_addr(&self) -> SocketAddr {
        self.relayed_addr
    }

    /// Refresh allocation lifetime if `TURN_ALLOCATION_REFRESH_INTERVAL` has elapsed.
    async fn maybe_refresh_allocation(&self) -> Result<()> {
        let should_refresh = {
            let mut last = self.allocation_refreshed_at.lock().await;
            if last.elapsed() >= TURN_ALLOCATION_REFRESH_INTERVAL {
                *last = Instant::now();
                true
            } else {
                false
            }
        };
        if !should_refresh {
            return Ok(());
        }
        let tx = random_tx_id();
        let nonce = self.nonce.lock().await.clone();
        let lifetime = 600u32.to_be_bytes();
        let req = encode_stun_message(
            MSG_REFRESH_REQUEST,
            tx,
            &[
                (ATTR_LIFETIME, &lifetime),
                (ATTR_USERNAME, self.username.as_bytes()),
                (ATTR_REALM, self.realm.as_bytes()),
                (ATTR_NONCE, nonce.as_bytes()),
            ],
            Some(&self.integrity_key),
            true,
        );
        Self::raw_send(&self.transport, &req).await
    }

    pub async fn ensure_permission(&self, peer_ip: IpAddr) -> Result<()> {
        {
            let guard = self.permitted_peers.lock().await;
            if guard
                .get(&peer_ip)
                .is_some_and(|at| at.elapsed() < TURN_PERMISSION_REFRESH_INTERVAL)
            {
                return Ok(());
            }
        }
        let tx = random_tx_id();
        let peer_attr = encode_xor_addr(SocketAddr::new(peer_ip, 0), tx);
        let nonce = self.nonce.lock().await.clone();
        let req = encode_stun_message(
            MSG_CREATE_PERMISSION_REQUEST,
            tx,
            &[
                (ATTR_XOR_PEER_ADDRESS, &peer_attr),
                (ATTR_USERNAME, self.username.as_bytes()),
                (ATTR_REALM, self.realm.as_bytes()),
                (ATTR_NONCE, nonce.as_bytes()),
            ],
            Some(&self.integrity_key),
            true,
        );
        Self::raw_send(&self.transport, &req).await?;
        self.permitted_peers.lock().await.insert(peer_ip, Instant::now());
        Ok(())
    }

    /// Initiate or refresh a ChannelBind for `peer` so subsequent packets use 4-byte ChannelData framing.
    async fn maybe_request_channel_bind(&self, peer: SocketAddr) -> Option<u16> {
        let mut ch_to_bind: Option<(u16, [u8; 12])> = None;
        let confirmed_channel = {
            let mut state = self.channels.lock().await;
            if let Some(&(ch, bound_at)) = state.peer_to_channel.get(&peer) {
                if bound_at.elapsed() >= TURN_PERMISSION_REFRESH_INTERVAL
                    && state
                        .bind_requested
                        .get(&peer)
                        .is_none_or(|t| t.elapsed() >= Duration::from_secs(10))
                {
                    let tx = random_tx_id();
                    state.pending_binds.insert(tx, (ch, peer));
                    state.bind_requested.insert(peer, Instant::now());
                    ch_to_bind = Some((ch, tx));
                }
                Some(ch)
            } else {
                if state
                    .bind_requested
                    .get(&peer)
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(30))
                    && state.next_channel <= 0x7ffe
                {
                    let ch = state.next_channel;
                    state.next_channel += 1;
                    let tx = random_tx_id();
                    state.pending_binds.insert(tx, (ch, peer));
                    state.bind_requested.insert(peer, Instant::now());
                    ch_to_bind = Some((ch, tx));
                }
                None
            }
        };

        if let Some((ch, tx)) = ch_to_bind {
            let ch_attr = [(ch >> 8) as u8, (ch & 0xff) as u8, 0, 0];
            let peer_attr = encode_xor_addr(peer, tx);
            let nonce = self.nonce.lock().await.clone();
            let req = encode_stun_message(
                MSG_CHANNEL_BIND_REQUEST,
                tx,
                &[
                    (ATTR_CHANNEL_NUMBER, &ch_attr),
                    (ATTR_XOR_PEER_ADDRESS, &peer_attr),
                    (ATTR_USERNAME, self.username.as_bytes()),
                    (ATTR_REALM, self.realm.as_bytes()),
                    (ATTR_NONCE, nonce.as_bytes()),
                ],
                Some(&self.integrity_key),
                true,
            );
            let _ = Self::raw_send(&self.transport, &req).await;
        }
        confirmed_channel
    }

    pub async fn send_to_peer(&self, peer: SocketAddr, payload: &[u8]) -> Result<()> {
        let _ = self.maybe_refresh_allocation().await;
        self.ensure_permission(peer.ip()).await?;
        // Use 4-byte ChannelData once ChannelBind is confirmed; fall back to SendIndication immediately before.
        if let Some(channel) = self.maybe_request_channel_bind(peer).await {
            if payload.len() <= u16::MAX as usize {
                let pad_to_4 = !matches!(self.transport, TurnTransport::Udp { .. });
                let pkt = encode_channel_data(channel, payload, pad_to_4);
                return Self::raw_send(&self.transport, &pkt).await;
            }
        }
        let tx = random_tx_id();
        let peer_attr = encode_xor_addr(peer, tx);
        let msg = encode_stun_message(
            MSG_SEND_INDICATION,
            tx,
            &[(ATTR_XOR_PEER_ADDRESS, &peer_attr), (ATTR_DATA, payload)],
            None,
            false,
        );
        Self::raw_send(&self.transport, &msg).await
    }

    pub async fn recv_from_peer(&self, out_buf: &mut [u8]) -> Result<(usize, SocketAddr)> {
        loop {
            let raw = Self::raw_recv(&self.transport).await?;
            // Fast-path 4-byte RFC 8656 ChannelData (`01` in top two bits)
            if raw.len() >= 4 && (raw[0] & 0xc0) == 0x40 {
                let channel = u16::from_be_bytes([raw[0], raw[1]]);
                let data_len = u16::from_be_bytes([raw[2], raw[3]]) as usize;
                if 4 + data_len <= raw.len() {
                    let peer = { self.channels.lock().await.channel_to_peer.get(&channel).copied() };
                    if let Some(peer) = peer {
                        let n = data_len.min(out_buf.len());
                        out_buf[..n].copy_from_slice(&raw[4..4 + n]);
                        return Ok((n, peer));
                    }
                }
                continue;
            }

            let Ok(msg) = decode_stun_message(&raw) else {
                continue;
            };
            match msg.msg_type {
                MSG_DATA_INDICATION => {
                    if let (Some(peer), Some(data)) = (msg.xor_peer_addr, msg.data) {
                        let n = data.len().min(out_buf.len());
                        out_buf[..n].copy_from_slice(&data[..n]);
                        return Ok((n, peer));
                    }
                }
                MSG_CHANNEL_BIND_SUCCESS => {
                    let mut state = self.channels.lock().await;
                    if let Some((ch, peer)) = state.pending_binds.remove(&msg.tx_id) {
                        state.peer_to_channel.insert(peer, (ch, Instant::now()));
                        state.channel_to_peer.insert(ch, peer);
                    }
                }
                MSG_CREATE_PERMISSION_SUCCESS | MSG_REFRESH_SUCCESS => {}
                MSG_CREATE_PERMISSION_ERROR | MSG_REFRESH_ERROR | MSG_CHANNEL_BIND_ERROR => {
                    // Capture refreshed nonce on 438 Stale Nonce so next Refresh/Permission/Bind succeeds!
                    if msg.error_code == Some(438) {
                        if let Some(fresh_nonce) = msg.nonce {
                            *self.nonce.lock().await = fresh_nonce;
                        }
                        if msg.msg_type == MSG_CREATE_PERMISSION_ERROR {
                            self.permitted_peers.lock().await.clear();
                        }
                        if msg.msg_type == MSG_CHANNEL_BIND_ERROR {
                            let mut state = self.channels.lock().await;
                            if let Some((_, peer)) = state.pending_binds.remove(&msg.tx_id) {
                                state.bind_requested.remove(&peer);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    pub async fn deallocate(&self) -> Result<()> {
        let tx = random_tx_id();
        let nonce = self.nonce.lock().await.clone();
        let lifetime_zero = 0u32.to_be_bytes();
        let req = encode_stun_message(
            MSG_REFRESH_REQUEST,
            tx,
            &[
                (ATTR_LIFETIME, &lifetime_zero),
                (ATTR_USERNAME, self.username.as_bytes()),
                (ATTR_REALM, self.realm.as_bytes()),
                (ATTR_NONCE, nonce.as_bytes()),
            ],
            Some(&self.integrity_key),
            true,
        );
        Self::raw_send(&self.transport, &req).await
    }

    async fn raw_send(transport: &TurnTransport, packet: &[u8]) -> Result<()> {
        match transport {
            TurnTransport::Udp { socket, server } => {
                socket.send_to(packet, server).await?;
                Ok(())
            }
            TurnTransport::Tcp { writer, .. } => {
                let mut s = writer.lock().await;
                s.write_all(packet).await?;
                s.flush().await?;
                Ok(())
            }
            TurnTransport::Tls { writer, .. } => {
                let mut s = writer.lock().await;
                s.write_all(packet).await?;
                s.flush().await?;
                Ok(())
            }
        }
    }

    async fn raw_recv(transport: &TurnTransport) -> Result<Vec<u8>> {
        match transport {
            TurnTransport::Udp { socket, .. } => {
                let mut buf = vec![0u8; 4096];
                let (n, _) = socket.recv_from(&mut buf).await?;
                buf.truncate(n);
                Ok(buf)
            }
            TurnTransport::Tcp { reader, .. } => {
                let mut s = reader.lock().await;
                read_framed_turn_stream(&mut *s).await
            }
            TurnTransport::Tls { reader, .. } => {
                let mut s = reader.lock().await;
                read_framed_turn_stream(&mut *s).await
            }
        }
    }
}

fn encode_channel_data(channel: u16, payload: &[u8], pad_to_4: bool) -> Vec<u8> {
    let padded_len = if pad_to_4 {
        (payload.len() + 3) & !3
    } else {
        payload.len()
    };
    let mut out = Vec::with_capacity(4 + padded_len);
    out.extend_from_slice(&channel.to_be_bytes());
    out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    out.extend_from_slice(payload);
    if pad_to_4 {
        out.resize(4 + padded_len, 0);
    }
    out
}

/// Reads either an RFC 5389 STUN/TURN message (`00` prefix) or an RFC 8656 ChannelData frame (`01` prefix)
/// over a framed TCP/TLS stream.
async fn read_framed_turn_stream<S: AsyncReadExt + Unpin>(stream: &mut S) -> Result<Vec<u8>> {
    let mut prefix = [0u8; 4];
    stream.read_exact(&mut prefix).await?;
    if (prefix[0] & 0xc0) == 0x40 {
        let body_len = u16::from_be_bytes([prefix[2], prefix[3]]) as usize;
        let padded = (body_len + 3) & !3;
        let mut out = Vec::with_capacity(4 + padded);
        out.extend_from_slice(&prefix);
        out.resize(4 + padded, 0);
        stream.read_exact(&mut out[4..]).await?;
        out.truncate(4 + body_len);
        return Ok(out);
    }
    let body_len = u16::from_be_bytes([prefix[2], prefix[3]]) as usize;
    let padded = (body_len + 3) & !3;
    let mut out = Vec::with_capacity(STUN_HEADER_LEN + padded);
    out.extend_from_slice(&prefix);
    out.resize(STUN_HEADER_LEN + padded, 0);
    stream.read_exact(&mut out[4..]).await?;
    Ok(out)
}

fn shared_turn_tls_config() -> Result<Arc<ClientConfig>> {
    static TLS_CFG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    if let Some(cached) = TLS_CFG.get() {
        return Ok(Arc::clone(cached));
    }
    let mut roots = RootCertStore::empty();
    let native = rustls_native_certs::load_native_certs();
    for cert in native.certs {
        let _ = roots.add(cert);
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let cfg = Arc::new(
        ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| anyhow!("rustls protocol versions failed: {e}"))?
            .with_root_certificates(roots)
            .with_no_client_auth(),
    );
    let _ = TLS_CFG.set(Arc::clone(&cfg));
    Ok(cfg)
}

// ── STUN / TURN Wire Codec (Pure Rust) ────────────────────────────────────────

struct DecodedStunMessage {
    msg_type: u16,
    tx_id: [u8; 12],
    xor_mapped_addr: Option<SocketAddr>,
    xor_relayed_addr: Option<SocketAddr>,
    xor_peer_addr: Option<SocketAddr>,
    realm: Option<String>,
    nonce: Option<String>,
    error_code: Option<u16>,
    data: Option<Vec<u8>>,
}

fn random_tx_id() -> [u8; 12] {
    let u = uuid::Uuid::new_v4();
    let mut out = [0u8; 12];
    out.copy_from_slice(&u.as_bytes()[..12]);
    out
}

fn encode_stun_message(
    msg_type: u16,
    tx_id: [u8; 12],
    attrs: &[(u16, &[u8])],
    integrity_key: Option<&[u8; 16]>,
    with_fingerprint: bool,
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(128);
    buf.extend_from_slice(&msg_type.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes()); // placeholder length
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tx_id);

    for &(attr_type, value) in attrs {
        append_stun_attr(&mut buf, attr_type, value);
    }

    if let Some(key) = integrity_key {
        // Length during HMAC-SHA1 calculation includes the 24-byte MESSAGE-INTEGRITY attribute.
        let len_with_mi = (buf.len() - STUN_HEADER_LEN + 24) as u16;
        buf[2..4].copy_from_slice(&len_with_mi.to_be_bytes());
        let mut mac = Hmac::<Sha1>::new_from_slice(key).expect("HMAC key valid");
        mac.update(&buf);
        let tag = mac.finalize().into_bytes();
        append_stun_attr(&mut buf, ATTR_MESSAGE_INTEGRITY, &tag);
    }

    if with_fingerprint {
        let len_with_fp = (buf.len() - STUN_HEADER_LEN + 8) as u16;
        buf[2..4].copy_from_slice(&len_with_fp.to_be_bytes());
        let crc = crc32_ieee(&buf) ^ 0x5354_554e;
        append_stun_attr(&mut buf, ATTR_FINGERPRINT, &crc.to_be_bytes());
    } else {
        let final_len = (buf.len() - STUN_HEADER_LEN) as u16;
        buf[2..4].copy_from_slice(&final_len.to_be_bytes());
    }
    buf
}

fn append_stun_attr(buf: &mut Vec<u8>, attr_type: u16, value: &[u8]) {
    buf.extend_from_slice(&attr_type.to_be_bytes());
    buf.extend_from_slice(&(value.len() as u16).to_be_bytes());
    buf.extend_from_slice(value);
    let pad = (4 - (value.len() % 4)) % 4;
    buf.resize(buf.len() + pad, 0);
}

fn decode_stun_message(raw: &[u8]) -> Result<DecodedStunMessage> {
    if raw.len() < STUN_HEADER_LEN {
        bail!("STUN packet too short");
    }
    let cookie = u32::from_be_bytes(raw[4..8].try_into()?);
    if cookie != STUN_MAGIC_COOKIE {
        bail!("invalid STUN magic cookie");
    }
    let msg_type = u16::from_be_bytes([raw[0], raw[1]]);
    let msg_len = u16::from_be_bytes([raw[2], raw[3]]) as usize;
    let end = (STUN_HEADER_LEN + msg_len).min(raw.len());
    let mut tx_id = [0u8; 12];
    tx_id.copy_from_slice(&raw[8..20]);

    let mut out = DecodedStunMessage {
        msg_type,
        tx_id,
        xor_mapped_addr: None,
        xor_relayed_addr: None,
        xor_peer_addr: None,
        realm: None,
        nonce: None,
        error_code: None,
        data: None,
    };

    let mut pos = STUN_HEADER_LEN;
    while pos + 4 <= end {
        let attr_type = u16::from_be_bytes([raw[pos], raw[pos + 1]]);
        let attr_len = u16::from_be_bytes([raw[pos + 2], raw[pos + 3]]) as usize;
        pos += 4;
        if pos + attr_len > end {
            break;
        }
        let val = &raw[pos..pos + attr_len];
        match attr_type {
            ATTR_XOR_MAPPED_ADDRESS => out.xor_mapped_addr = decode_xor_addr(val, tx_id),
            ATTR_XOR_RELAYED_ADDRESS => out.xor_relayed_addr = decode_xor_addr(val, tx_id),
            ATTR_XOR_PEER_ADDRESS => out.xor_peer_addr = decode_xor_addr(val, tx_id),
            ATTR_REALM => out.realm = String::from_utf8(val.to_vec()).ok(),
            ATTR_NONCE => out.nonce = String::from_utf8(val.to_vec()).ok(),
            ATTR_ERROR_CODE if val.len() >= 4 => {
                let class = u16::from(val[2] & 0x07);
                let number = u16::from(val[3]);
                out.error_code = Some(class * 100 + number);
            }
            ATTR_DATA => out.data = Some(val.to_vec()),
            _ => {}
        }
        pos += (attr_len + 3) & !3;
    }

    Ok(out)
}

fn encode_xor_addr(addr: SocketAddr, tx_id: [u8; 12]) -> Vec<u8> {
    let xport = addr.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    match addr.ip() {
        IpAddr::V4(v4) => {
            let mut out = Vec::with_capacity(8);
            out.push(0);
            out.push(0x01); // IPv4
            out.extend_from_slice(&xport.to_be_bytes());
            let xip = u32::from(v4) ^ STUN_MAGIC_COOKIE;
            out.extend_from_slice(&xip.to_be_bytes());
            out
        }
        IpAddr::V6(v6) => {
            let mut out = Vec::with_capacity(20);
            out.push(0);
            out.push(0x02); // IPv6
            out.extend_from_slice(&xport.to_be_bytes());
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
            mask[4..16].copy_from_slice(&tx_id);
            let octets = v6.octets();
            for i in 0..16 {
                out.push(octets[i] ^ mask[i]);
            }
            out
        }
    }
}

fn decode_xor_addr(val: &[u8], tx_id: [u8; 12]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let family = val[1];
    let xport = u16::from_be_bytes([val[2], val[3]]);
    let port = xport ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    match family {
        0x01 => {
            let xip = u32::from_be_bytes([val[4], val[5], val[6], val[7]]);
            Some(SocketAddr::new(
                IpAddr::V4(Ipv4Addr::from(xip ^ STUN_MAGIC_COOKIE)),
                port,
            ))
        }
        0x02 if val.len() >= 20 => {
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
            mask[4..16].copy_from_slice(&tx_id);
            let mut octets = [0u8; 16];
            for i in 0..16 {
                octets[i] = val[4 + i] ^ mask[i];
            }
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port))
        }
        _ => None,
    }
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

/// Pure-Rust RFC 1321 MD5 strictly for RFC 5389/8656 TURN long-term credential key derivation
/// (`MD5(username:realm:password)`). Not used for general cryptography.
fn md5_digest(input: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
        20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6,
        10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501, 0x698098d8,
        0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
        0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87,
        0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
        0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039,
        0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
        0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];

    let mut msg = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());

    let (mut a0, mut b0, mut c0, mut d0) = (0x6745_2301u32, 0xefcd_ab89u32, 0x98ba_dcfe_u32, 0x1032_5476u32);
    for chunk in msg.as_chunks::<64>().0 {
        let mut m = [0u32; 16];
        for (i, w) in m.iter_mut().enumerate() {
            *w = u32::from_le_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | ((!b) & d), i),
                16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            b = b.wrapping_add(
                a.wrapping_add(f)
                    .wrapping_add(K[i])
                    .wrapping_add(m[g])
                    .rotate_left(S[i]),
            );
            a = temp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cloudflare_stun_and_turn_urls() {
        let s = parse_ice_url("stun:stun.cloudflare.com:3478").unwrap();
        assert!(!s.is_turn);
        assert_eq!(s.transport, IceServerTransport::Udp);
        assert_eq!(s.port, 3478);

        let u = parse_ice_url("turn:turn.cloudflare.com:3478?transport=udp").unwrap();
        assert!(u.is_turn);
        assert_eq!(u.transport, IceServerTransport::Udp);

        let t = parse_ice_url("turns:turn.cloudflare.com:5349?transport=tcp").unwrap();
        assert!(t.is_turn);
        assert_eq!(t.transport, IceServerTransport::Tls);
        assert_eq!(t.port, 5349);
    }

    #[test]
    fn rfc1321_md5_matches_standard_vector() {
        let d = md5_digest(b"user:realm:pass");
        let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "8493fbc53ba582fb4c044c456bdc40eb");
    }

    #[tokio::test]
    async fn lan_only_policy_emits_only_host_candidates_and_zero_external_probes() {
        let bound = IceDriver::gather_and_bind(&IcePolicy::LanOnly).await.expect("lan bind");
        assert!(!bound.candidates().is_empty());
        for cand in bound.candidates() {
            let sdp = cand.to_sdp_string();
            assert!(sdp.contains(" typ host"), "expected only host candidate, got {sdp}");
            assert!(!sdp.contains("srflx") && !sdp.contains("relay"));
        }
    }

    #[tokio::test]
    async fn stun_binding_retransmits_on_loss_and_ignores_stray_packets() {
        let srv = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let srv_addr = srv.local_addr().unwrap();
        let expected_mapped: SocketAddr = "203.0.113.42:54321".parse().unwrap();

        let srv_task = tokio::spawn(async move {
            let mut buf = [0u8; 1500];
            // 1. Receive first request, drop it, and send a stray garbage packet to test resilience!
            let (_, from1) = srv.recv_from(&mut buf).await.unwrap();
            srv.send_to(b"not-a-stun-packet", from1).await.unwrap();
            // 2. Receive RTO retransmit and reply with valid Binding Success!
            let (n2, from2) = srv.recv_from(&mut buf).await.unwrap();
            let req = decode_stun_message(&buf[..n2]).unwrap();
            let mapped = encode_xor_addr(expected_mapped, req.tx_id);
            let resp = encode_stun_message(
                MSG_BINDING_SUCCESS,
                req.tx_id,
                &[(ATTR_XOR_MAPPED_ADDRESS, &mapped)],
                None,
                false,
            );
            srv.send_to(&resp, from2).await.unwrap();
        });

        let client_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let got = stun_binding_discover(&client_sock, "127.0.0.1", srv_addr.port(), Duration::from_millis(800))
            .await
            .expect("STUN recovered via RTO retransmit");
        assert_eq!(got, expected_mapped);
        let _ = srv_task.await;
    }

    #[tokio::test]
    async fn managed_turn_relay_only_allocates_and_relays_with_zero_host_or_srflx_candidates() {
        // Local mock RFC 8656 TURN UDP server supporting both Send/Data Indication AND ChannelBind/ChannelData
        let mock_srv = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let srv_addr = mock_srv.local_addr().unwrap();
        let relay_ip: SocketAddr = "127.0.0.1:45555".parse().unwrap();

        let srv_task = tokio::spawn(async move {
            let mut buf = [0u8; 2048];
            let mut authed = false;
            for _ in 0..8 {
                let Ok(Ok((n, from))) =
                    tokio::time::timeout(Duration::from_secs(2), mock_srv.recv_from(&mut buf)).await
                else {
                    break;
                };
                if n >= 4 && (buf[0] & 0xc0) == 0x40 {
                    // Echo ChannelData back directly!
                    mock_srv.send_to(&buf[..n], from).await.unwrap();
                    break;
                }
                let msg = decode_stun_message(&buf[..n]).unwrap();
                match msg.msg_type {
                    MSG_ALLOCATE_REQUEST if !authed => {
                        authed = true;
                        let err_val = [0u8, 0, 4, 1]; // 401
                        let resp = encode_stun_message(
                            MSG_ALLOCATE_ERROR,
                            msg.tx_id,
                            &[
                                (ATTR_ERROR_CODE, &err_val),
                                (ATTR_REALM, b"ramulus.test"),
                                (ATTR_NONCE, b"nonce-1"),
                            ],
                            None,
                            false,
                        );
                        mock_srv.send_to(&resp, from).await.unwrap();
                    }
                    MSG_ALLOCATE_REQUEST => {
                        let rel = encode_xor_addr(relay_ip, msg.tx_id);
                        let resp = encode_stun_message(
                            MSG_ALLOCATE_SUCCESS,
                            msg.tx_id,
                            &[(ATTR_XOR_RELAYED_ADDRESS, &rel)],
                            None,
                            false,
                        );
                        mock_srv.send_to(&resp, from).await.unwrap();
                    }
                    MSG_CREATE_PERMISSION_REQUEST => {
                        let resp = encode_stun_message(MSG_CREATE_PERMISSION_SUCCESS, msg.tx_id, &[], None, false);
                        mock_srv.send_to(&resp, from).await.unwrap();
                    }
                    MSG_CHANNEL_BIND_REQUEST => {
                        let resp = encode_stun_message(MSG_CHANNEL_BIND_SUCCESS, msg.tx_id, &[], None, false);
                        mock_srv.send_to(&resp, from).await.unwrap();
                    }
                    MSG_SEND_INDICATION => {
                        let peer = msg.xor_peer_addr.unwrap();
                        let data = msg.data.unwrap();
                        let peer_attr = encode_xor_addr(peer, msg.tx_id);
                        let ind = encode_stun_message(
                            MSG_DATA_INDICATION,
                            msg.tx_id,
                            &[(ATTR_XOR_PEER_ADDRESS, &peer_attr), (ATTR_DATA, &data)],
                            None,
                            false,
                        );
                        mock_srv.send_to(&ind, from).await.unwrap();
                    }
                    _ => {}
                }
            }
        });

        let policy = IcePolicy::ManagedTurnRelayOnly {
            urls: vec![format!("turn:{srv_addr}?transport=udp")],
            username: "u1".into(),
            credential: "p1".into(),
            expires_at_ms: u64::MAX,
        };
        let bound = IceDriver::gather_and_bind(&policy).await.expect("turn allocate");
        assert_eq!(bound.candidates().len(), 1);
        let sdp = bound.candidates()[0].to_sdp_string();
        assert!(sdp.contains(" typ relay"), "expected relay candidate, got {sdp}");
        assert!(!sdp.contains(" typ host") && !sdp.contains(" typ srflx"));

        let peer: SocketAddr = "198.51.100.7:9999".parse().unwrap();
        // 1st send triggers CreatePermission + ChannelBind + SendIndication
        bound.send_to(b"hello-turn", peer).await.expect("send via turn");
        let mut rx = [0u8; 64];
        let (n, from) = bound.recv_from(&mut rx).await.expect("recv via turn");
        assert_eq!(from, peer);
        assert_eq!(&rx[..n], b"hello-turn");

        // 2nd send uses 4-byte ChannelData framing once ChannelBind confirmation is received!
        bound
            .send_to(b"fast-channel-data", peer)
            .await
            .expect("send via channeldata");
        let (n2, from2) = bound.recv_from(&mut rx).await.expect("recv via channeldata");
        assert_eq!(from2, peer);
        assert_eq!(&rx[..n2], b"fast-channel-data");
        let _ = srv_task.await;
    }
}
