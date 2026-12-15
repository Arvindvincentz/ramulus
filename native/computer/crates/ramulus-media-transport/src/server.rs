// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Direct Rust Binary WebSocket media server (Loopback + LAN + Tailscale).
//!
//! Binds ONLY `127.0.0.1` + Host-authorized private RFC 1918 / Tailscale (`100.64.0.0/10`)
//! interfaces. Supports `ramulus-computer-flow-v2` (64B RMC2 v2 + dual `frame_ack`
//! with `presentedFrameSeq`), backwards-compatible `ramulus-computer-flow-v1`/`v2` (32B),
//! zero-Node 60–120 Hz cursor poses, and sub-millisecond device/session revocation.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use ramulus_media_core::{
    BweConfig, BweController, BweDecision, BweInput, EncodedCodec, MediaFrame, MediaSubscription, RenditionId,
    SubscriberCapabilities, TransportKind,
};
use serde::{Deserialize, Serialize};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

use crate::ticket::{classify_ip, DirectTicketRecord, PeerNetworkScope, TicketRegistry};

pub const WS_PROTOCOL_FLOW_V2: &str = "ramulus-computer-flow-v2";
pub const WS_PROTOCOL_FLOW_V1: &str = "ramulus-computer-flow-v1";
pub const WS_PROTOCOL_LEGACY_V2: &str = "ramulus-computer-v2";
pub const TICKET_PROTOCOL_PREFIX: &str = "ramulus-stream-ticket.";

pub const PACKET_TYPE_MEDIA: u8 = 0x01;
pub const PACKET_TYPE_CONTROL: u8 = 0x02;
pub const PACKET_TYPE_CURSOR_POSE: u8 = 0x03;
pub const PACKET_TYPE_AUDIO: u8 = 0x04;
pub const PACKET_HEADER_BYTES: usize = 5;

const WS_RECEIVE_WINDOW_BYTES: usize = 4 * 1024 * 1024;
const WS_RECEIVE_WINDOW_FRAMES: usize = 48;
const WS_LOSSLESS_SKIP_INFLIGHT_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectBindScope {
    #[serde(default = "default_true")]
    pub bind_loopback: bool,
    #[serde(default)]
    pub bind_lan: bool,
    #[serde(default)]
    pub bind_tailscale: bool,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    /// 0 = OS ephemeral port (default).
    #[serde(default)]
    pub port: u16,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectCandidate {
    pub scope: PeerNetworkScope,
    pub url: String,
    pub ip: String,
    pub port: u16,
    pub protocol: String,
}

#[derive(Debug, Clone)]
pub enum DirectWsEvent {
    Connected {
        conn_id: String,
        session_id: String,
        actor_id: String,
        device_grant_id: Option<String>,
        scope: PeerNetworkScope,
        protocol: String,
    },
    Disconnected {
        conn_id: String,
        session_id: String,
        actor_id: String,
        reason: String,
    },
    ControlJson {
        conn_id: String,
        session_id: String,
        actor_id: String,
        device_grant_id: Option<String>,
        text: String,
    },
    CursorPoseBinary {
        conn_id: String,
        session_id: String,
        actor_id: String,
        data: Bytes,
    },
    KeyframeRequested {
        session_id: String,
        stream_id: String,
    },
    BweUpdated {
        conn_id: String,
        session_id: String,
        decision: BweDecision,
    },
}

/// Callback used by `DirectWsServer` to attach a newly authenticated socket
/// directly into `StreamEngine`'s zero-copy `SubscriberHub`.
pub type StreamSubscribeFn = Arc<
    dyn Fn(
            String,
            SubscriberCapabilities,
            Option<String>,
            RenditionId,
        ) -> Pin<Box<dyn Future<Output = Result<MediaSubscription>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NegotiatedProtocol {
    FlowV2,
    FlowV1,
    LegacyV2,
}

impl NegotiatedProtocol {
    fn as_str(self) -> &'static str {
        match self {
            Self::FlowV2 => WS_PROTOCOL_FLOW_V2,
            Self::FlowV1 => WS_PROTOCOL_FLOW_V1,
            Self::LegacyV2 => WS_PROTOCOL_LEGACY_V2,
        }
    }

    fn uses_rmc2_v2(self) -> bool {
        matches!(self, Self::FlowV2)
    }

    fn uses_flow_ack(self) -> bool {
        matches!(self, Self::FlowV2 | Self::FlowV1)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FrameAckMsg {
    frame_seq: u32,
    #[serde(default)]
    presented_frame_seq: Option<u32>,
    #[serde(default)]
    decode_us: Option<u32>,
    #[serde(default)]
    playback_fps_limit: Option<u32>,
    #[serde(default)]
    display_hz: Option<u32>,
}

enum OutboundCmd {
    ControlJson(String),
    CursorPose(Bytes),
    Close { code: u16, reason: String },
}

struct ActiveConn {
    session_id: String,
    device_grant_id: Option<String>,
    tx: mpsc::Sender<OutboundCmd>,
}

struct ListenerSlot {
    scope: PeerNetworkScope,
    addr: SocketAddr,
    stop_tx: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

pub struct DirectWsServer {
    tickets: Arc<TicketRegistry>,
    subscribe_fn: StreamSubscribeFn,
    events_tx: mpsc::UnboundedSender<DirectWsEvent>,
    listeners: Mutex<Vec<ListenerSlot>>,
    allowed_origins: Arc<std::sync::RwLock<Vec<String>>>,
    conns: Arc<Mutex<HashMap<String, ActiveConn>>>,
}

impl DirectWsServer {
    pub fn new(subscribe_fn: StreamSubscribeFn) -> (Self, mpsc::UnboundedReceiver<DirectWsEvent>) {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        (
            Self {
                tickets: Arc::new(TicketRegistry::new()),
                subscribe_fn,
                events_tx,
                listeners: Mutex::new(Vec::new()),
                allowed_origins: Arc::new(std::sync::RwLock::new(Vec::new())),
                conns: Arc::new(Mutex::new(HashMap::new())),
            },
            events_rx,
        )
    }

    pub fn tickets(&self) -> &Arc<TicketRegistry> {
        &self.tickets
    }

    /// Reconfigure bound listeners dynamically to match Host `RemoteAccess` policy.
    /// NEVER binds `0.0.0.0` or public routed IPs; binds only Loopback (`127.0.0.1`)
    /// plus Host-authorized RFC 1918 LAN and/or Tailscale (`100.64.0.0/10`) IPv4s.
    pub async fn configure(&self, scope: DirectBindScope) -> Result<Vec<DirectCandidate>> {
        {
            let mut origins = self.allowed_origins.write().unwrap_or_else(|p| p.into_inner());
            *origins = scope.allowed_origins.clone();
        }

        // Stop previous listeners cleanly.
        {
            let mut guard = self.listeners.lock().await;
            for mut slot in guard.drain(..) {
                if let Some(tx) = slot.stop_tx.take() {
                    let _ = tx.send(());
                }
                slot.task.abort();
            }
        }

        let target_addrs = select_bind_addresses(&scope);
        let mut new_slots = Vec::new();
        let mut candidates = Vec::new();
        let mut chosen_port = scope.port;

        for (net_scope, ip) in target_addrs {
            let bind_addr = SocketAddr::new(ip, chosen_port);
            let listener = match TcpListener::bind(bind_addr).await {
                Ok(l) => l,
                Err(err) if chosen_port != 0 && scope.port == 0 => {
                    tracing::debug!(%bind_addr, %err, "retrying ephemeral port for direct WS");
                    match TcpListener::bind(SocketAddr::new(ip, 0)).await {
                        Ok(l) => l,
                        Err(e2) => {
                            tracing::warn!(%ip, error = %e2, "skipping unavailable direct WS interface");
                            continue;
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(%bind_addr, %err, "skipping unavailable direct WS interface");
                    continue;
                }
            };
            let local_addr = listener.local_addr()?;
            if chosen_port == 0 {
                chosen_port = local_addr.port();
            }
            candidates.push(DirectCandidate {
                scope: net_scope,
                url: format!("ws://{}:{}/media", local_addr.ip(), local_addr.port()),
                ip: local_addr.ip().to_string(),
                port: local_addr.port(),
                protocol: WS_PROTOCOL_FLOW_V2.to_owned(),
            });

            let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
            let tickets = Arc::clone(&self.tickets);
            let subscribe_fn = Arc::clone(&self.subscribe_fn);
            let events_tx = self.events_tx.clone();
            let allowed_origins = Arc::clone(&self.allowed_origins);
            let conns = Arc::clone(&self.conns);

            let task = tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = &mut stop_rx => break,
                        res = listener.accept() => {
                            let Ok((stream, peer_addr)) = res else { continue };
                            let _ = stream.set_nodelay(true);
                            let tickets_c = Arc::clone(&tickets);
                            let sub_c = Arc::clone(&subscribe_fn);
                            let ev_c = events_tx.clone();
                            let orig_c = Arc::clone(&allowed_origins);
                            let conns_c = Arc::clone(&conns);
                            tokio::spawn(async move {
                                handle_direct_ws_connection(
                                    stream,
                                    peer_addr,
                                    tickets_c,
                                    sub_c,
                                    ev_c,
                                    orig_c,
                                    conns_c,
                                )
                                .await;
                            });
                        }
                    }
                }
            });

            new_slots.push(ListenerSlot {
                scope: net_scope,
                addr: local_addr,
                stop_tx: Some(stop_tx),
                task,
            });
        }

        *self.listeners.lock().await = new_slots;
        Ok(candidates)
    }

    pub async fn candidates(&self) -> Vec<DirectCandidate> {
        self.listeners
            .lock()
            .await
            .iter()
            .map(|slot| DirectCandidate {
                scope: slot.scope,
                url: format!("ws://{}:{}/media", slot.addr.ip(), slot.addr.port()),
                ip: slot.addr.ip().to_string(),
                port: slot.addr.port(),
                protocol: WS_PROTOCOL_FLOW_V2.to_owned(),
            })
            .collect()
    }

    pub fn register_ticket(&self, record: DirectTicketRecord) -> Result<()> {
        let now_ms = now_epoch_ms();
        self.tickets
            .register(record, now_ms)
            .map_err(|e| anyhow!("ticket register rejected: {e}"))
    }

    pub fn revoke_ticket_hash(&self, ticket_hash: &str) -> bool {
        self.tickets.revoke_hash(ticket_hash)
    }

    pub async fn send_control_json(&self, conn_id: &str, json: String) -> bool {
        let tx = self.conns.lock().await.get(conn_id).map(|c| c.tx.clone());
        if let Some(tx) = tx {
            tx.try_send(OutboundCmd::ControlJson(json)).is_ok()
        } else {
            false
        }
    }

    pub async fn broadcast_cursor_pose(&self, session_id: &str, pose: Bytes) {
        let txs: Vec<mpsc::Sender<OutboundCmd>> = {
            let guard = self.conns.lock().await;
            guard
                .values()
                .filter(|c| c.session_id == session_id)
                .map(|c| c.tx.clone())
                .collect()
        };
        for tx in txs {
            let _ = tx.try_send(OutboundCmd::CursorPose(pose.clone()));
        }
    }

    pub async fn revoke_session(&self, session_id: &str, reason: &str) -> usize {
        self.tickets.revoke_session(session_id);
        let txs: Vec<mpsc::Sender<OutboundCmd>> = {
            let mut guard = self.conns.lock().await;
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, c)| c.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| guard.remove(&k).map(|c| c.tx))
                .collect()
        };
        let n = txs.len();
        for tx in txs {
            let _ = tx.try_send(OutboundCmd::Close {
                code: 1001,
                reason: reason.to_owned(),
            });
        }
        n
    }

    pub async fn revoke_device(&self, device_grant_id: &str, reason: &str) -> usize {
        self.tickets.revoke_device(device_grant_id);
        let txs: Vec<mpsc::Sender<OutboundCmd>> = {
            let mut guard = self.conns.lock().await;
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, c)| c.device_grant_id.as_deref() == Some(device_grant_id))
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| guard.remove(&k).map(|c| c.tx))
                .collect()
        };
        let n = txs.len();
        for tx in txs {
            let _ = tx.try_send(OutboundCmd::Close {
                code: 4403,
                reason: reason.to_owned(),
            });
        }
        n
    }

    pub async fn active_connection_count(&self) -> usize {
        self.conns.lock().await.len()
    }

    pub async fn shutdown(&self) {
        let mut guard = self.listeners.lock().await;
        for mut slot in guard.drain(..) {
            if let Some(tx) = slot.stop_tx.take() {
                let _ = tx.send(());
            }
            slot.task.abort();
        }
        let txs: Vec<mpsc::Sender<OutboundCmd>> = self.conns.lock().await.drain().map(|(_, c)| c.tx).collect();
        for tx in txs {
            let _ = tx.try_send(OutboundCmd::Close {
                code: 1001,
                reason: "daemon_shutdown".into(),
            });
        }
    }
}

pub fn encode_stream_packet(packet_type: u8, payload: &[u8]) -> Bytes {
    let mut out = BytesMut::with_capacity(PACKET_HEADER_BYTES + payload.len());
    out.put_u8(packet_type);
    out.put_u32_le(payload.len() as u32);
    out.put_slice(payload);
    out.freeze()
}

pub fn decode_stream_packet(raw: &[u8]) -> Option<(u8, &[u8])> {
    if raw.len() < PACKET_HEADER_BYTES {
        return None;
    }
    let kind = raw[0];
    let len = u32::from_le_bytes([raw[1], raw[2], raw[3], raw[4]]) as usize;
    if raw.len() < PACKET_HEADER_BYTES + len {
        return None;
    }
    Some((kind, &raw[PACKET_HEADER_BYTES..PACKET_HEADER_BYTES + len]))
}

fn select_bind_addresses(scope: &DirectBindScope) -> Vec<(PeerNetworkScope, IpAddr)> {
    let mut addrs = Vec::new();
    if scope.bind_loopback {
        addrs.push((PeerNetworkScope::Loopback, IpAddr::V4(Ipv4Addr::LOCALHOST)));
    }
    if scope.bind_lan || scope.bind_tailscale {
        if let Ok(ifaces) = if_addrs::get_if_addrs() {
            for iface in ifaces {
                let ip = iface.ip();
                if !ip.is_ipv4() || ip.is_loopback() {
                    continue;
                }
                match classify_ip(ip) {
                    PeerNetworkScope::Lan if scope.bind_lan && !addrs.iter().any(|(_, existing)| *existing == ip) => {
                        addrs.push((PeerNetworkScope::Lan, ip));
                    }
                    PeerNetworkScope::Tailscale
                        if scope.bind_tailscale && !addrs.iter().any(|(_, existing)| *existing == ip) =>
                    {
                        addrs.push((PeerNetworkScope::Tailscale, ip));
                    }
                    _ => {}
                }
            }
        }
    }
    addrs
}

fn is_trusted_origin(origin: Option<&str>, host_header: Option<&str>, allowed: &[String]) -> bool {
    let Some(origin) = origin else {
        return true; // Non-browser native/CLI clients
    };
    if matches!(
        origin,
        "null" | "file://" | "capacitor://localhost" | "ionic://localhost"
    ) {
        return true;
    }
    if allowed.iter().any(|a| a == origin) {
        return true;
    }
    let rest = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"));
    let Some(authority) = rest.map(|r| r.split('/').next().unwrap_or("")) else {
        return false;
    };
    if host_header.is_some_and(|h| h == authority) {
        return true;
    }
    let host_only = authority
        .strip_prefix('[')
        .and_then(|s| s.split(']').next())
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(""));
    if matches!(host_only, "127.0.0.1" | "localhost" | "::1") {
        return true;
    }
    if let Ok(ip) = host_only.parse::<IpAddr>() {
        return matches!(
            classify_ip(ip),
            PeerNetworkScope::Loopback | PeerNetworkScope::Lan | PeerNetworkScope::Tailscale
        );
    }
    false
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn handle_direct_ws_connection(
    stream: TcpStream,
    peer_addr: SocketAddr,
    tickets: Arc<TicketRegistry>,
    subscribe_fn: StreamSubscribeFn,
    events_tx: mpsc::UnboundedSender<DirectWsEvent>,
    allowed_origins: Arc<std::sync::RwLock<Vec<String>>>,
    conns: Arc<Mutex<HashMap<String, ActiveConn>>>,
) {
    let mut auth_result: Option<(DirectTicketRecord, PeerNetworkScope, NegotiatedProtocol)> = None;

    #[allow(clippy::result_large_err)]
    let ws_stream = match tokio_tungstenite::accept_hdr_async(stream, |req: &Request, mut resp: Response| {
        let origin = req.headers().get("origin").and_then(|v| v.to_str().ok());
        let host = req.headers().get("host").and_then(|v| v.to_str().ok());
        let allowed = allowed_origins.read().unwrap_or_else(|p| p.into_inner()).clone();
        if !is_trusted_origin(origin, host, &allowed) {
            return Err(reject_http(StatusCode::FORBIDDEN, "untrusted_origin"));
        }

        let mut negotiated: Option<NegotiatedProtocol> = None;
        let mut raw_ticket: Option<String> = None;
        for hv in req.headers().get_all("sec-websocket-protocol") {
            if let Ok(s) = hv.to_str() {
                for part in s.split(',').map(str::trim) {
                    if let Some(tok) = part.strip_prefix(TICKET_PROTOCOL_PREFIX) {
                        raw_ticket = Some(tok.to_owned());
                    } else if part == WS_PROTOCOL_FLOW_V2 {
                        negotiated = Some(NegotiatedProtocol::FlowV2);
                    } else if part == WS_PROTOCOL_FLOW_V1 && negotiated != Some(NegotiatedProtocol::FlowV2) {
                        negotiated = Some(NegotiatedProtocol::FlowV1);
                    } else if part == WS_PROTOCOL_LEGACY_V2 && negotiated.is_none() {
                        negotiated = Some(NegotiatedProtocol::LegacyV2);
                    }
                }
            }
        }
        let Some(proto) = negotiated else {
            return Err(reject_http(StatusCode::BAD_REQUEST, "unsupported_subprotocol"));
        };
        let Some(tok) = raw_ticket else {
            return Err(reject_http(StatusCode::UNAUTHORIZED, "missing_ticket"));
        };

        match tickets.consume_atomic(&tok, peer_addr.ip(), now_epoch_ms()) {
            Ok((rec, scope)) => {
                if let Ok(val) = proto.as_str().parse() {
                    resp.headers_mut().insert("sec-websocket-protocol", val);
                }
                auth_result = Some((rec, scope, proto));
                Ok(resp)
            }
            Err(code) => Err(reject_http(StatusCode::FORBIDDEN, code)),
        }
    })
    .await
    {
        Ok(ws) => ws,
        Err(err) => {
            tracing::debug!(%peer_addr, %err, "direct WS handshake rejected");
            return;
        }
    };

    let Some((ticket, scope, proto)) = auth_result else {
        return;
    };

    let conn_id = uuid::Uuid::new_v4().to_string();
    let mut caps = ticket.capabilities.clone();
    caps.transport = TransportKind::DirectWs;
    caps.supports_rmc2_v2 = proto.uses_rmc2_v2();

    let mut media_sub = match (subscribe_fn)(
        ticket.stream_id.clone(),
        caps,
        ticket.device_grant_id.clone(),
        RenditionId::Primary,
    )
    .await
    {
        Ok(sub) => sub,
        Err(err) => {
            tracing::warn!(stream_id = %ticket.stream_id, %err, "direct WS failed to subscribe stream");
            return;
        }
    };

    let (cmd_tx, mut cmd_rx) = mpsc::channel::<OutboundCmd>(64);
    conns.lock().await.insert(
        conn_id.clone(),
        ActiveConn {
            session_id: ticket.session_id.clone(),
            device_grant_id: ticket.device_grant_id.clone(),
            tx: cmd_tx,
        },
    );

    let _ = events_tx.send(DirectWsEvent::Connected {
        conn_id: conn_id.clone(),
        session_id: ticket.session_id.clone(),
        actor_id: ticket.actor_id.clone(),
        device_grant_id: ticket.device_grant_id.clone(),
        scope,
        protocol: proto.as_str().to_owned(),
    });

    let (mut ws_tx, mut ws_rx) = ws_stream.split();
    let mut bwe = BweController::new(BweConfig::default());
    let mut last_bwe = bwe.current_decision();
    let mut in_flight: std::collections::VecDeque<(u32, usize)> = std::collections::VecDeque::new();
    let mut in_flight_bytes: usize = 0;
    let mut waiting_for_keyframe = false;
    let mut close_reason = "peer_closed".to_owned();

    loop {
        tokio::select! {
            biased;
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(OutboundCmd::ControlJson(json)) => {
                        let pkt = encode_stream_packet_vec(PACKET_TYPE_CONTROL, json.as_bytes());
                        if ws_tx.send(Message::Binary(pkt)).await.is_err() {
                            close_reason = "write_failed".into();
                            break;
                        }
                    }
                    Some(OutboundCmd::CursorPose(mut latest_pose)) => {
                        // Coalesce bursty queued cursor poses while preserving any interleaved control/close order.
                        let mut deferred: Option<OutboundCmd> = None;
                        while let Ok(next_cmd) = cmd_rx.try_recv() {
                            match next_cmd {
                                OutboundCmd::CursorPose(newer) => latest_pose = newer,
                                other => {
                                    deferred = Some(other);
                                    break;
                                }
                            }
                        }
                        let pkt = encode_stream_packet_vec(PACKET_TYPE_CURSOR_POSE, &latest_pose);
                        if ws_tx.send(Message::Binary(pkt)).await.is_err() {
                            close_reason = "write_failed".into();
                            break;
                        }
                        if let Some(other) = deferred {
                            match other {
                                OutboundCmd::ControlJson(json) => {
                                    let pkt = encode_stream_packet_vec(PACKET_TYPE_CONTROL, json.as_bytes());
                                    if ws_tx.send(Message::Binary(pkt)).await.is_err() {
                                        close_reason = "write_failed".into();
                                        break;
                                    }
                                }
                                OutboundCmd::Close { code, reason } => {
                                    let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                                        code: CloseCode::from(code),
                                        reason: reason.clone().into(),
                                    }))).await;
                                    close_reason = reason;
                                    break;
                                }
                                OutboundCmd::CursorPose(_) => {}
                            }
                        }
                    }
                    Some(OutboundCmd::Close { code, reason }) => {
                        let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                            code: CloseCode::from(code),
                            reason: reason.clone().into(),
                        }))).await;
                        close_reason = reason;
                        break;
                    }
                    None => break,
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        handle_client_control_text(
                            &text,
                            &conn_id,
                            &ticket,
                            &events_tx,
                            &mut in_flight,
                            &mut in_flight_bytes,
                            &mut bwe,
                            &mut last_bwe,
                        );
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Some((kind, payload)) = decode_stream_packet(&bin) {
                            if kind == PACKET_TYPE_CONTROL {
                                if let Ok(text) = std::str::from_utf8(payload) {
                                    handle_client_control_text(
                                        text,
                                        &conn_id,
                                        &ticket,
                                        &events_tx,
                                        &mut in_flight,
                                        &mut in_flight_bytes,
                                        &mut bwe,
                                        &mut last_bwe,
                                    );
                                }
                            } else if kind == PACKET_TYPE_CURSOR_POSE {
                                let _ = events_tx.send(DirectWsEvent::CursorPoseBinary {
                                    conn_id: conn_id.clone(),
                                    session_id: ticket.session_id.clone(),
                                    actor_id: ticket.actor_id.clone(),
                                    data: Bytes::copy_from_slice(payload),
                                });
                            }
                        } else {
                            // Raw binary cursor pose frame
                            let _ = events_tx.send(DirectWsEvent::CursorPoseBinary {
                                conn_id: conn_id.clone(),
                                session_id: ticket.session_id.clone(),
                                actor_id: ticket.actor_id.clone(),
                                data: Bytes::from(bin),
                            });
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = ws_tx.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => {
                        close_reason = "socket_error".into();
                        break;
                    }
                    _ => {}
                }
            }
            frame = media_sub.recv() => {
                let Some(frame) = frame else {
                    close_reason = "stream_closed".into();
                    break;
                };
                if let Some(bytes) = encode_outbound_media_frame(
                    &frame,
                    proto,
                    &mut in_flight,
                    &mut in_flight_bytes,
                    &mut waiting_for_keyframe,
                    &ticket,
                    &events_tx,
                ) {
                    if ws_tx.send(Message::Binary(bytes)).await.is_err() {
                        close_reason = "write_failed".into();
                        break;
                    }
                }
            }
        }
    }

    conns.lock().await.remove(&conn_id);
    let _ = events_tx.send(DirectWsEvent::Disconnected {
        conn_id,
        session_id: ticket.session_id,
        actor_id: ticket.actor_id,
        reason: close_reason,
    });
}

#[allow(clippy::too_many_arguments)]
fn handle_client_control_text(
    text: &str,
    conn_id: &str,
    ticket: &DirectTicketRecord,
    events_tx: &mpsc::UnboundedSender<DirectWsEvent>,
    in_flight: &mut std::collections::VecDeque<(u32, usize)>,
    in_flight_bytes: &mut usize,
    bwe: &mut BweController,
    last_bwe: &mut BweDecision,
) {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
        if val.get("type").and_then(|v| v.as_str()) == Some("frame_ack") {
            if let Ok(ack) = serde_json::from_value::<FrameAckMsg>(val) {
                while let Some(&(seq, sz)) = in_flight.front() {
                    if seq.wrapping_sub(ack.frame_seq) == 0 || ack.frame_seq.wrapping_sub(seq) < 0x8000_0000 {
                        in_flight.pop_front();
                        *in_flight_bytes = in_flight_bytes.saturating_sub(sz);
                    } else {
                        break;
                    }
                }
                let backlog = ack
                    .presented_frame_seq
                    .map(|p| ack.frame_seq.saturating_sub(p))
                    .unwrap_or(0);
                let decision = bwe.observe(&BweInput {
                    now_ms: now_epoch_ms(),
                    decode_ms: ack.decode_us.map(|us| f64::from(us) / 1000.0),
                    decode_queue_size: Some(backlog),
                    display_hz: ack.display_hz,
                    had_video_since_last: true,
                    ..Default::default()
                });
                if decision != *last_bwe {
                    *last_bwe = decision;
                    let _ = events_tx.send(DirectWsEvent::BweUpdated {
                        conn_id: conn_id.to_owned(),
                        session_id: ticket.session_id.clone(),
                        decision,
                    });
                }
                let _ = ack.playback_fps_limit;
                return;
            }
        }
    }
    let _ = events_tx.send(DirectWsEvent::ControlJson {
        conn_id: conn_id.to_owned(),
        session_id: ticket.session_id.clone(),
        actor_id: ticket.actor_id.clone(),
        device_grant_id: ticket.device_grant_id.clone(),
        text: text.to_owned(),
    });
}

fn encode_stream_packet_vec(packet_type: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(PACKET_HEADER_BYTES + payload.len());
    out.push(packet_type);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

fn encode_outbound_media_frame(
    frame: &MediaFrame,
    proto: NegotiatedProtocol,
    in_flight: &mut std::collections::VecDeque<(u32, usize)>,
    in_flight_bytes: &mut usize,
    waiting_for_keyframe: &mut bool,
    ticket: &DirectTicketRecord,
    events_tx: &mpsc::UnboundedSender<DirectWsEvent>,
) -> Option<Vec<u8>> {
    if frame.meta.codec.is_audio() {
        if frame.meta.codec == EncodedCodec::AudioOpus {
            return frame
                .to_framed_stream_packet(PACKET_TYPE_MEDIA, proto.uses_rmc2_v2())
                .ok();
        }
        return Some(encode_stream_packet_vec(PACKET_TYPE_AUDIO, &frame.payload));
    }

    let is_video = frame.meta.codec.is_video();
    let is_kf = frame.meta.is_keyframe();
    let is_lossless = frame.meta.is_lossless_refresh() || frame.meta.is_roi_refresh();

    if proto.uses_flow_ack() {
        if is_lossless && *in_flight_bytes > WS_LOSSLESS_SKIP_INFLIGHT_BYTES {
            return None;
        }
        let overloaded = in_flight.len() >= WS_RECEIVE_WINDOW_FRAMES || *in_flight_bytes >= WS_RECEIVE_WINDOW_BYTES;
        if overloaded && is_video && !is_kf {
            *waiting_for_keyframe = true;
            let _ = events_tx.send(DirectWsEvent::KeyframeRequested {
                session_id: ticket.session_id.clone(),
                stream_id: ticket.stream_id.clone(),
            });
            return None;
        }
        if *waiting_for_keyframe && is_video && !is_kf {
            return None;
        }
        if is_kf {
            *waiting_for_keyframe = false;
        }
    }

    // Single-allocation wire packet ([1B type][4B len][32B/64B RMC2][payload]): eliminates 2 full frame memcpys.
    let wire = frame
        .to_framed_stream_packet(PACKET_TYPE_MEDIA, proto.uses_rmc2_v2())
        .ok()?;
    if proto.uses_flow_ack() && is_video {
        let len = wire.len();
        in_flight.push_back((frame.meta.frame_seq, len));
        *in_flight_bytes += len;
    }
    Some(wire)
}

fn reject_http(status: StatusCode, body: &'static str) -> ErrorResponse {
    let mut resp = ErrorResponse::new(Some(body.to_owned()));
    *resp.status_mut() = status;
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ticket::sha256_hex;
    use ramulus_media_core::{decode_frame_header_v2, MediaFrameMeta, SubscriberHub, COMPUTER_FRAME_FLAG_KEYFRAME};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    #[tokio::test]
    async fn direct_ws_delivers_rmc2_v2_frames_handles_flow_v2_ack_and_revokes_instantly() {
        let hub = Arc::new(SubscriberHub::new());
        let hub_clone = Arc::clone(&hub);
        let sub_fn: StreamSubscribeFn = Arc::new(move |_stream_id, caps, grant_id, rendition| {
            let h = Arc::clone(&hub_clone);
            Box::pin(async move { Ok(h.subscribe(caps, grant_id, rendition)) })
        });

        let (server, mut events) = DirectWsServer::new(sub_fn);
        let candidates = server
            .configure(DirectBindScope {
                bind_loopback: true,
                bind_lan: false,
                bind_tailscale: false,
                allowed_origins: vec![],
                port: 0,
            })
            .await
            .expect("configure loopback");
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].scope, PeerNetworkScope::Loopback);

        let raw_ticket = "one-time-direct-ws-secret";
        server
            .register_ticket(DirectTicketRecord {
                ticket_hash: sha256_hex(raw_ticket),
                session_id: "sess-direct-1".into(),
                stream_id: "stream-1".into(),
                actor_id: "device-ipad".into(),
                device_grant_id: Some("grant-ipad-1".into()),
                expires_at_ms: now_epoch_ms() + 30_000,
                allow_lan: false,
                allow_tailscale: false,
                capabilities: SubscriberCapabilities::default(),
            })
            .unwrap();

        let mut req = candidates[0].url.clone().into_client_request().unwrap();
        req.headers_mut().insert(
            "sec-websocket-protocol",
            format!("{WS_PROTOCOL_FLOW_V2}, {TICKET_PROTOCOL_PREFIX}{raw_ticket}")
                .parse()
                .unwrap(),
        );
        let (mut ws, resp) = tokio_tungstenite::connect_async(req).await.expect("connect direct WS");
        assert_eq!(
            resp.headers()
                .get("sec-websocket-protocol")
                .and_then(|v| v.to_str().ok()),
            Some(WS_PROTOCOL_FLOW_V2)
        );

        // Wait for Connected event
        let conn_id = match tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap()
        {
            DirectWsEvent::Connected { conn_id, scope, .. } => {
                assert_eq!(scope, PeerNetworkScope::Loopback);
                conn_id
            }
            other => panic!("unexpected event: {other:?}"),
        };

        // Replay of the same single-use ticket must be rejected!
        let mut replay_req = candidates[0].url.clone().into_client_request().unwrap();
        replay_req.headers_mut().insert(
            "sec-websocket-protocol",
            format!("{WS_PROTOCOL_FLOW_V2}, {TICKET_PROTOCOL_PREFIX}{raw_ticket}")
                .parse()
                .unwrap(),
        );
        assert!(
            tokio_tungstenite::connect_async(replay_req).await.is_err(),
            "replayed ticket must fail"
        );

        // Dispatch zero-copy RMC2 v2 keyframe through SubscriberHub -> client receives it
        let mut meta = MediaFrameMeta::new_v2(
            EncodedCodec::H264AnnexB,
            COMPUTER_FRAME_FLAG_KEYFRAME,
            7,
            2,
            1728,
            1080,
            64,
            123_456,
        );
        meta.generation = 3;
        meta.base_frame_seq = 7;
        let frame = MediaFrame::new(meta, Bytes::from(vec![0xAB; 64])).unwrap();
        hub.dispatch(&frame);

        let msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let bin = msg.into_data();
        let (pkt_type, payload) = decode_stream_packet(&bin).expect("valid stream packet");
        assert_eq!(pkt_type, PACKET_TYPE_MEDIA);
        let decoded = decode_frame_header_v2(payload).expect("valid RMC2 v2 header");
        assert_eq!(decoded.frame_seq, 7);
        assert_eq!(decoded.generation, 3);
        assert_eq!(decoded.width, 1728);

        // Client sends dual frame_ack + control ping; server replies over control packet
        ws.send(Message::Text(
            r#"{"type":"frame_ack","frameSeq":7,"presentedFrameSeq":7,"decodeUs":1800,"displayHz":120}"#.into(),
        ))
        .await
        .unwrap();
        ws.send(Message::Text(r#"{"type":"stream.ping","id":9}"#.into()))
            .await
            .unwrap();

        match tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap()
        {
            DirectWsEvent::ControlJson { text, .. } => {
                assert!(text.contains("\"stream.ping\""));
            }
            other => panic!("expected ControlJson, got {other:?}"),
        }

        assert!(
            server
                .send_control_json(&conn_id, r#"{"type":"stream.pong","id":9}"#.into())
                .await
        );
        let pong = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let pong_data = pong.into_data();
        let (kind, body) = decode_stream_packet(&pong_data).unwrap();
        assert_eq!(kind, PACKET_TYPE_CONTROL);
        assert_eq!(body, br#"{"type":"stream.pong","id":9}"#);

        // Revoking device disconnects socket immediately with Close 4403
        let closed = server.revoke_device("grant-ipad-1", "device_revoked").await;
        assert_eq!(closed, 1);
        let close_msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(close_msg, Message::Close(Some(cf)) if u16::from(cf.code) == 4403));

        server.shutdown().await;
    }
}
