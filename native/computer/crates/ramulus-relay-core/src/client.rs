// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Outbound Host Relay WSS runtime (`ramulus-relay-v2`) with:
//! - Ed25519 challenge-response Host authentication
//! - Zero-wake Cloudflare DO Hibernation keepalive (`ping`/`pong` every 55s, 15s timeout)
//! - Per-`sid` libp2p-compatible `Noise_XX_25519_ChaChaPoly_SHA256` termination
//! - 4-tier pre-encryption `RelayPriorityScheduler`
//! - Local Node.js Hono loopback HTTP/SSE proxy (keeping Host sole authority for Auth/SQLite/Quotas)
//! - Zero-UDS-copy direct media stream injection from `ramulus-media-core` whenever Host authorizes
//!   a response with `X-Ramulus-Rust-Media-Stream: <streamId>`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use bytes::Bytes;
use ed25519_dalek::SigningKey;
use futures_util::{SinkExt, StreamExt};
use ramulus_media_core::{MediaSubscription, RenditionId, SubscriberCapabilities, TransportKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{client_async, WebSocketStream};

use crate::mux::{
    decode_inline_payload, decode_session_frame, encode_inline_payload, encode_mux_frame, encode_session_frame,
    MuxFrameDecoder, MuxFrameType, INLINE_MAX_BODY_BYTES,
};
use crate::noise::{
    decode_relay_private_key, frame_noise_message, relay_public_key_b64url, sign_relay_host_challenge,
    NoiseFrameDecoder, NoiseTransport, NoiseXxHandshake,
};
use crate::scheduler::{PriorityTier, RelayPriorityScheduler, DEFAULT_BULK_CHUNK_BYTES};

pub const RELAY_PROTOCOL: &str = "ramulus-relay-v2";
pub const RELAY_TOKEN_PROTOCOL_PREFIX: &str = "ramulus-token.";
pub const RELAY_READY: &str = "ready";
pub const RELAY_PING: &str = "ping";
pub const RELAY_PONG: &str = "pong";
pub const RELAY_CHALLENGE_PREFIX: &str = "challenge:";
pub const RELAY_CTRL_PREFIX: &str = "ctrl:";
pub const RELAY_PING_INTERVAL: Duration = Duration::from_secs(55);
pub const RELAY_PONG_TIMEOUT: Duration = Duration::from_secs(15);
pub const RELAY_MAX_SESSIONS: usize = 32;

pub type RelayMediaSubscribeFn = Arc<
    dyn Fn(
            String,
            SubscriberCapabilities,
            Option<String>,
            RenditionId,
        ) -> Pin<Box<dyn Future<Output = Result<MediaSubscription>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayPublicHook {
    pub public_hook_id: String,
    pub offline_policy: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayHostConfig {
    pub enabled: bool,
    pub relay_url: String,
    pub host_id: String,
    pub registration_token: String,
    pub private_key: String,
    /// Loopback HTTP origin of the local Node.js Host server (e.g. `http://127.0.0.1:4800`).
    pub local_http_origin: String,
    #[serde(default)]
    pub entitlements_jwt: Option<String>,
    #[serde(default)]
    pub public_hooks: Vec<RelayPublicHook>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayHostStatus {
    pub enabled: bool,
    pub state: String,
    pub connected: bool,
    pub error: Option<String>,
    pub host_public_key: Option<String>,
    pub edge_region: Option<String>,
    pub edge_rtt_ms: Option<u64>,
    pub tier: Option<String>,
    pub quota_state: Option<String>,
    pub quota_reset_at: Option<u64>,
    pub web_app_url: Option<String>,
    pub active_sessions: usize,
    pub active_streams: usize,
    pub direct_media_frames_forwarded: u64,
}

#[derive(Debug, Clone)]
pub enum RelayHostEvent {
    StatusChanged(RelayHostStatus),
    WebhookDeliver(Value),
}

/// Host-side Rust RelayMux runtime manager (controlled via `media.relay.configure` / `media.relay.status`).
pub struct RelayHostRuntime {
    subscribe_media: RelayMediaSubscribeFn,
    status: Arc<Mutex<RelayHostStatus>>,
    stop_flag: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    events_tx: mpsc::UnboundedSender<RelayHostEvent>,
    direct_media_frames: Arc<AtomicU64>,
}

impl RelayHostRuntime {
    pub fn new(subscribe_media: RelayMediaSubscribeFn) -> (Self, mpsc::UnboundedReceiver<RelayHostEvent>) {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        (
            Self {
                subscribe_media,
                status: Arc::new(Mutex::new(RelayHostStatus {
                    state: "idle".to_owned(),
                    ..RelayHostStatus::default()
                })),
                stop_flag: Arc::new(AtomicBool::new(false)),
                stop_notify: Arc::new(Notify::new()),
                task: Mutex::new(None),
                events_tx,
                direct_media_frames: Arc::new(AtomicU64::new(0)),
            },
            events_rx,
        )
    }

    pub fn status(&self) -> RelayHostStatus {
        let mut s = self.status.lock().unwrap_or_else(|p| p.into_inner()).clone();
        s.direct_media_frames_forwarded = self.direct_media_frames.load(Ordering::Relaxed);
        s
    }

    pub async fn configure(&self, cfg: RelayHostConfig) -> Result<RelayHostStatus> {
        self.stop().await;
        if !cfg.enabled {
            let mut s = self.status.lock().unwrap_or_else(|p| p.into_inner());
            *s = RelayHostStatus {
                enabled: false,
                state: "idle".to_owned(),
                connected: false,
                ..RelayHostStatus::default()
            };
            let snap = s.clone();
            let _ = self.events_tx.send(RelayHostEvent::StatusChanged(snap.clone()));
            return Ok(snap);
        }

        let signing = decode_relay_private_key(&cfg.private_key)?;
        let pub_b64 = relay_public_key_b64url(&signing);
        {
            let mut s = self.status.lock().unwrap_or_else(|p| p.into_inner());
            *s = RelayHostStatus {
                enabled: true,
                state: "connecting".to_owned(),
                connected: false,
                error: None,
                host_public_key: Some(pub_b64),
                ..RelayHostStatus::default()
            };
            let _ = self.events_tx.send(RelayHostEvent::StatusChanged(s.clone()));
        }

        self.stop_flag.store(false, Ordering::Release);
        let status_arc = Arc::clone(&self.status);
        let stop_flag = Arc::clone(&self.stop_flag);
        let stop_notify = Arc::clone(&self.stop_notify);
        let events_tx = self.events_tx.clone();
        let subscribe_media = Arc::clone(&self.subscribe_media);
        let direct_media_frames = Arc::clone(&self.direct_media_frames);

        let handle = tokio::spawn(async move {
            run_relay_loop(
                cfg,
                signing,
                status_arc,
                stop_flag,
                stop_notify,
                events_tx,
                subscribe_media,
                direct_media_frames,
            )
            .await;
        });
        *self.task.lock().unwrap_or_else(|p| p.into_inner()) = Some(handle);
        Ok(self.status())
    }

    pub async fn stop(&self) {
        self.stop_flag.store(true, Ordering::Release);
        self.stop_notify.notify_waiters();
        let handle = self.task.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(h) = handle {
            let _ = tokio::time::timeout(Duration::from_secs(2), h).await;
        }
    }
}

enum RelayTransportStream {
    Plain(TcpStream),
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
}

impl tokio::io::AsyncRead for RelayTransportStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_read(cx, buf),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl tokio::io::AsyncWrite for RelayTransportStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_write(cx, buf),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_flush(cx),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_shutdown(cx),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

async fn connect_relay_ws(
    endpoint: &str,
    req: tokio_tungstenite::tungstenite::http::Request<()>,
) -> Result<WebSocketStream<RelayTransportStream>> {
    let is_tls = endpoint.starts_with("wss://");
    let after_scheme = endpoint
        .strip_prefix("wss://")
        .or_else(|| endpoint.strip_prefix("ws://"))
        .ok_or_else(|| anyhow!("invalid Relay WebSocket URL scheme"))?;
    let authority = after_scheme.split('/').next().unwrap_or(after_scheme);
    let (host, port) = if let Some((h, p)) = authority.rsplit_once(':') {
        let port_num: u16 = p.parse().map_err(|_| anyhow!("invalid Relay port"))?;
        (h.trim_matches(|c| c == '[' || c == ']').to_owned(), port_num)
    } else {
        (authority.to_owned(), if is_tls { 443 } else { 80 })
    };
    let tcp = TcpStream::connect((host.as_str(), port)).await?;
    let _ = tcp.set_nodelay(true);
    let stream = if is_tls {
        let mut roots = rustls::RootCertStore::empty();
        let native = rustls_native_certs::load_native_certs();
        for cert in native.certs {
            let _ = roots.add(cert);
        }
        let tls_cfg =
            rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
                .with_safe_default_protocol_versions()
                .map_err(|e| anyhow!("rustls protocol versions error: {e}"))?
                .with_root_certificates(roots)
                .with_no_client_auth();
        let connector = tokio_rustls::TlsConnector::from(Arc::new(tls_cfg));
        let server_name = rustls::pki_types::ServerName::try_from(host.clone())
            .map_err(|_| anyhow!("invalid TLS server name: {host}"))?;
        let tls = connector.connect(server_name, tcp).await?;
        RelayTransportStream::Tls(Box::new(tls))
    } else {
        RelayTransportStream::Plain(tcp)
    };
    let (ws_stream, _) = client_async(req, stream).await?;
    Ok(ws_stream)
}

fn build_relay_endpoint_url(relay_url: &str, host_id: &str) -> String {
    let base = relay_url.trim_end_matches('/');
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        base.to_owned()
    };
    format!("{ws_base}/v1/relay?hostId={host_id}&role=host")
}

#[allow(clippy::too_many_arguments)]
async fn run_relay_loop(
    cfg: RelayHostConfig,
    signing: SigningKey,
    status: Arc<Mutex<RelayHostStatus>>,
    stop_flag: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    events_tx: mpsc::UnboundedSender<RelayHostEvent>,
    subscribe_media: RelayMediaSubscribeFn,
    direct_media_frames: Arc<AtomicU64>,
) {
    let mut backoff_ms = 500u64;
    while !stop_flag.load(Ordering::Acquire) {
        let res = run_single_relay_connection(
            &cfg,
            &signing,
            &status,
            &stop_flag,
            &stop_notify,
            &events_tx,
            &subscribe_media,
            &direct_media_frames,
        )
        .await;

        if stop_flag.load(Ordering::Acquire) {
            break;
        }

        let err_msg = res.err().map(|e| e.to_string());
        {
            let mut s = status.lock().unwrap_or_else(|p| p.into_inner());
            s.connected = false;
            s.state = "reconnecting".to_owned();
            s.active_sessions = 0;
            s.active_streams = 0;
            if let Some(ref e) = err_msg {
                s.error = Some(e.clone());
            }
            let _ = events_tx.send(RelayHostEvent::StatusChanged(s.clone()));
        }

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
            _ = stop_notify.notified() => break,
        }
        backoff_ms = (backoff_ms * 2).min(30_000);
    }

    let mut s = status.lock().unwrap_or_else(|p| p.into_inner());
    s.connected = false;
    s.state = "closed".to_owned();
    s.active_sessions = 0;
    s.active_streams = 0;
    let _ = events_tx.send(RelayHostEvent::StatusChanged(s.clone()));
}

#[allow(clippy::too_many_arguments)]
async fn run_single_relay_connection(
    cfg: &RelayHostConfig,
    signing: &SigningKey,
    status: &Arc<Mutex<RelayHostStatus>>,
    stop_flag: &Arc<AtomicBool>,
    stop_notify: &Arc<Notify>,
    events_tx: &mpsc::UnboundedSender<RelayHostEvent>,
    subscribe_media: &RelayMediaSubscribeFn,
    direct_media_frames: &Arc<AtomicU64>,
) -> Result<()> {
    let endpoint = build_relay_endpoint_url(&cfg.relay_url, &cfg.host_id);
    let mut req = endpoint.as_str().into_client_request()?;
    let protocols = format!(
        "{RELAY_PROTOCOL}, {RELAY_TOKEN_PROTOCOL_PREFIX}{}",
        cfg.registration_token
    );
    req.headers_mut()
        .insert("Sec-WebSocket-Protocol", HeaderValue::from_str(&protocols)?);
    if let Some(ref jwt) = cfg.entitlements_jwt {
        if !jwt.is_empty() {
            if let Ok(v) = HeaderValue::from_str(&format!("Bearer {jwt}")) {
                req.headers_mut().insert("Authorization", v);
            }
        }
    }

    let ws_stream = connect_relay_ws(&endpoint, req).await?;
    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    // Step 1: Wait for `challenge:<nonce>`, sign with Ed25519, wait for `ready`.
    let mut challenged = false;
    let handshake_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let next = tokio::time::timeout_at(handshake_deadline, ws_rx.next())
            .await
            .map_err(|_| anyhow!("Relay host auth handshake timed out"))?;
        let Some(Ok(msg)) = next else {
            bail!("Relay closed during host auth handshake");
        };
        if let Message::Text(txt) = msg {
            if let Some(nonce) = txt.strip_prefix(RELAY_CHALLENGE_PREFIX) {
                challenged = true;
                let reply = sign_relay_host_challenge(signing, &cfg.host_id, nonce);
                ws_tx.send(Message::Text(reply)).await?;
            } else if txt == RELAY_READY {
                if !challenged {
                    bail!("Relay skipped Host challenge");
                }
                break;
            }
        } else if let Message::Close(frame) = msg {
            bail!("Relay closed during handshake: {frame:?}");
        }
    }

    // Sync public hooks if configured
    if !cfg.public_hooks.is_empty() {
        let sync_msg = format!(
            "{RELAY_CTRL_PREFIX}{}",
            json!({ "type": "hook.sync", "hooks": cfg.public_hooks })
        );
        let _ = ws_tx.send(Message::Text(sync_msg)).await;
    }

    {
        let mut s = status.lock().unwrap_or_else(|p| p.into_inner());
        s.connected = true;
        s.state = "connected".to_owned();
        s.error = None;
        let _ = events_tx.send(RelayHostEvent::StatusChanged(s.clone()));
    }

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();
    let mut sessions: HashMap<u32, mpsc::UnboundedSender<Vec<u8>>> = HashMap::new();
    let mut ping_interval = tokio::time::interval(RELAY_PING_INTERVAL);
    ping_interval.tick().await;
    let mut ping_sent_at: Option<Instant> = None;

    loop {
        tokio::select! {
            _ = stop_notify.notified() => {
                if stop_flag.load(Ordering::Acquire) {
                    let _ = ws_tx.send(Message::Close(None)).await;
                    return Ok(());
                }
            }
            Some(outbound) = out_rx.recv() => {
                ws_tx.send(outbound).await?;
            }
            _ = ping_interval.tick() => {
                if let Some(sent) = ping_sent_at {
                    if sent.elapsed() >= RELAY_PONG_TIMEOUT {
                        bail!("Relay keepalive pong timed out");
                    }
                } else {
                    ping_sent_at = Some(Instant::now());
                    ws_tx.send(Message::Text(RELAY_PING.to_owned())).await?;
                }
            }
            incoming = ws_rx.next() => {
                let Some(frame) = incoming else {
                    bail!("Relay control WebSocket ended");
                };
                match frame? {
                    Message::Binary(bin) => {
                        let Some((sid, payload)) = decode_session_frame(&bin) else {
                            bail!("invalid Relay binary session frame");
                        };
                        if let Some(tx) = sessions.get(&sid) {
                            let _ = tx.send(payload.to_vec());
                        } else {
                            let close_ctrl = format!(
                                "{RELAY_CTRL_PREFIX}{}",
                                json!({ "type": "session.close", "sid": sid, "reason": "session_unknown" })
                            );
                            let _ = out_tx.send(Message::Text(close_ctrl));
                        }
                    }
                    Message::Text(text) => {
                        if text == RELAY_PONG {
                            if let Some(sent) = ping_sent_at.take() {
                                let rtt = sent.elapsed().as_millis() as u64;
                                let mut s = status.lock().unwrap_or_else(|p| p.into_inner());
                                s.edge_rtt_ms = Some(rtt);
                            }
                        } else if text == RELAY_PING {
                            let _ = out_tx.send(Message::Text(RELAY_PONG.to_owned()));
                        } else if let Some(ctrl_json) = text.strip_prefix(RELAY_CTRL_PREFIX) {
                            if let Ok(ctrl) = serde_json::from_str::<Value>(ctrl_json) {
                                match ctrl.get("type").and_then(Value::as_str) {
                                    Some("session.open") => {
                                        if let Some(sid) = ctrl.get("sid").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok()) {
                                            if sessions.len() >= RELAY_MAX_SESSIONS {
                                                let close_ctrl = format!(
                                                    "{RELAY_CTRL_PREFIX}{}",
                                                    json!({ "type": "session.close", "sid": sid, "reason": "host_session_limit" })
                                                );
                                                let _ = out_tx.send(Message::Text(close_ctrl));
                                            } else if let std::collections::hash_map::Entry::Vacant(entry) =
                                                sessions.entry(sid)
                                            {
                                                let (s_tx, s_rx) = mpsc::unbounded_channel();
                                                entry.insert(s_tx);
                                                status.lock().unwrap_or_else(|p| p.into_inner()).active_sessions = sessions.len();
                                                let signing_clone = signing.clone();
                                                let host_id = cfg.host_id.clone();
                                                let local_origin = cfg.local_http_origin.clone();
                                                let ws_out = out_tx.clone();
                                                let sub_media = Arc::clone(subscribe_media);
                                                let dm_frames = Arc::clone(direct_media_frames);
                                                tokio::spawn(async move {
                                                    let _ = run_device_session(
                                                        sid,
                                                        signing_clone,
                                                        host_id,
                                                        local_origin,
                                                        s_rx,
                                                        ws_out.clone(),
                                                        sub_media,
                                                        dm_frames,
                                                    )
                                                    .await;
                                                    let close_ctrl = format!(
                                                        "{RELAY_CTRL_PREFIX}{}",
                                                        json!({ "type": "session.close", "sid": sid })
                                                    );
                                                    let _ = ws_out.send(Message::Text(close_ctrl));
                                                });
                                            }
                                        }
                                    }
                                    Some("session.close") => {
                                        if let Some(sid) = ctrl.get("sid").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok()) {
                                            sessions.remove(&sid);
                                            status.lock().unwrap_or_else(|p| p.into_inner()).active_sessions = sessions.len();
                                        }
                                    }
                                    Some("session.meta") => {
                                        let mut s = status.lock().unwrap_or_else(|p| p.into_inner());
                                        if let Some(r) = ctrl.get("region").and_then(Value::as_str) {
                                            s.edge_region = Some(r.to_owned());
                                        }
                                        if let Some(t) = ctrl.get("tier").and_then(Value::as_str) {
                                            s.tier = Some(t.to_owned());
                                        }
                                        if let Some(q) = ctrl.get("quotaState").and_then(Value::as_str) {
                                            s.quota_state = Some(q.to_owned());
                                        }
                                        if let Some(qr) = ctrl.get("quotaResetAt").and_then(Value::as_u64) {
                                            s.quota_reset_at = Some(qr);
                                        }
                                        if let Some(url) = ctrl.get("webAppUrl").and_then(Value::as_str) {
                                            s.web_app_url = Some(url.to_owned());
                                        }
                                        let _ = events_tx.send(RelayHostEvent::StatusChanged(s.clone()));
                                    }
                                    Some("hook.deliver") => {
                                        let _ = events_tx.send(RelayHostEvent::WebhookDeliver(ctrl));
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    Message::Close(frame) => {
                        bail!("Relay control WebSocket closed: {frame:?}");
                    }
                    _ => {}
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_device_session(
    sid: u32,
    signing: SigningKey,
    host_id: String,
    local_http_origin: String,
    mut rx: mpsc::UnboundedReceiver<Vec<u8>>,
    ws_out: mpsc::UnboundedSender<Message>,
    subscribe_media: RelayMediaSubscribeFn,
    direct_media_frames: Arc<AtomicU64>,
) -> Result<()> {
    let mut handshake = NoiseXxHandshake::responder(signing, &host_id)?;
    let mut framer = NoiseFrameDecoder::new();

    // Read Message A
    let msg_a = read_next_noise_record(&mut rx, &mut framer).await?;
    handshake.read_message_a(&msg_a)?;

    // Send Message B
    let msg_b = handshake.write_message_b(None)?;
    let framed_b = frame_noise_message(&msg_b)?;
    ws_out.send(Message::Binary(encode_session_frame(sid, &framed_b)?))?;

    // Read Message C & complete Noise XX
    let msg_c = read_next_noise_record(&mut rx, &mut framer).await?;
    let mut transport: NoiseTransport = handshake.read_message_c_and_finish(&msg_c)?;
    let peer_pub_b64 = transport.remote_public_key_b64url();

    let mut mux_dec = MuxFrameDecoder::new();
    let scheduler = Arc::new(Mutex::new(RelayPriorityScheduler::new(DEFAULT_BULK_CHUNK_BYTES, 8)));
    let sched_notify = Arc::new(Notify::new());

    // Stream request body collectors for non-inline multi-frame requests
    struct PendingReq {
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }
    let mut pending_reqs: HashMap<u32, PendingReq> = HashMap::new();

    loop {
        tokio::select! {
            _ = sched_notify.notified() => {
                drain_scheduled_to_noise(sid, &scheduler, &mut transport, &ws_out)?;
            }
            incoming = rx.recv() => {
                let Some(chunk) = incoming else {
                    break;
                };
                framer.push(&chunk);
                while let Some(rec) = framer.next_record() {
                    let pt = transport.decrypt_record(&rec)?;
                    mux_dec.push(&pt);
                    while let Some(frame) = mux_dec.next_frame()? {
                        match frame.frame_type {
                            MuxFrameType::Inline => {
                                if let Ok((head, body)) = decode_inline_payload(&frame.payload) {
                                    spawn_loopback_http_handler(
                                        frame.stream_id,
                                        head,
                                        body.to_vec(),
                                        local_http_origin.clone(),
                                        peer_pub_b64.clone(),
                                        Arc::clone(&scheduler),
                                        Arc::clone(&sched_notify),
                                        Arc::clone(&subscribe_media),
                                        Arc::clone(&direct_media_frames),
                                    );
                                }
                            }
                            MuxFrameType::Head => {
                                if let Ok(head) = serde_json::from_slice::<Value>(&frame.payload) {
                                    let fin = head.get("fin").and_then(Value::as_bool).unwrap_or(false);
                                    if fin {
                                        spawn_loopback_http_handler(
                                            frame.stream_id,
                                            head,
                                            Vec::new(),
                                            local_http_origin.clone(),
                                            peer_pub_b64.clone(),
                                            Arc::clone(&scheduler),
                                            Arc::clone(&sched_notify),
                                            Arc::clone(&subscribe_media),
                                            Arc::clone(&direct_media_frames),
                                        );
                                    } else {
                                        let method = head.get("method").and_then(Value::as_str).unwrap_or("GET").to_owned();
                                        let path = head.get("path").and_then(Value::as_str).unwrap_or("/api/health").to_owned();
                                        let headers = parse_header_pairs(head.get("headers"));
                                        pending_reqs.insert(frame.stream_id, PendingReq { method, path, headers, body: Vec::new() });
                                    }
                                }
                            }
                            MuxFrameType::Data => {
                                if let Some(req) = pending_reqs.get_mut(&frame.stream_id) {
                                    req.body.extend_from_slice(&frame.payload);
                                }
                            }
                            MuxFrameType::End => {
                                if let Some(req) = pending_reqs.remove(&frame.stream_id) {
                                    let head = json!({
                                        "method": req.method,
                                        "path": req.path,
                                        "headers": req.headers.iter().map(|(k, v)| [k, v]).collect::<Vec<_>>(),
                                    });
                                    spawn_loopback_http_handler(
                                        frame.stream_id,
                                        head,
                                        req.body,
                                        local_http_origin.clone(),
                                        peer_pub_b64.clone(),
                                        Arc::clone(&scheduler),
                                        Arc::clone(&sched_notify),
                                        Arc::clone(&subscribe_media),
                                        Arc::clone(&direct_media_frames),
                                    );
                                }
                            }
                            MuxFrameType::Reset => {
                                pending_reqs.remove(&frame.stream_id);
                                scheduler.lock().unwrap_or_else(|p| p.into_inner()).cancel_stream(frame.stream_id);
                            }
                            MuxFrameType::Credit => {}
                        }
                    }
                }
                drain_scheduled_to_noise(sid, &scheduler, &mut transport, &ws_out)?;
            }
        }
    }
    Ok(())
}

fn drain_scheduled_to_noise(
    sid: u32,
    scheduler: &Arc<Mutex<RelayPriorityScheduler>>,
    transport: &mut NoiseTransport,
    ws_out: &mpsc::UnboundedSender<Message>,
) -> Result<()> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    loop {
        let next = scheduler
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .next_frame_at(now_ms);
        let Some(frame) = next else { break };
        let encrypted = transport.encrypt_framed(&frame.wire)?;
        if !encrypted.is_empty() {
            ws_out.send(Message::Binary(encode_session_frame(sid, &encrypted)?))?;
        }
    }
    Ok(())
}

async fn read_next_noise_record(
    rx: &mut mpsc::UnboundedReceiver<Vec<u8>>,
    framer: &mut NoiseFrameDecoder,
) -> Result<Vec<u8>> {
    loop {
        if let Some(rec) = framer.next_record() {
            return Ok(rec);
        }
        let Some(chunk) = rx.recv().await else {
            bail!("Relay session ended during Noise handshake");
        };
        framer.push(&chunk);
    }
}

fn parse_header_pairs(val: Option<&Value>) -> Vec<(String, String)> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|pair| {
                    let items = pair.as_array()?;
                    if items.len() == 2 {
                        Some((items[0].as_str()?.to_owned(), items[1].as_str()?.to_owned()))
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

#[allow(clippy::too_many_arguments)]
fn spawn_loopback_http_handler(
    stream_id: u32,
    head: Value,
    body: Vec<u8>,
    local_http_origin: String,
    peer_pub_b64: String,
    scheduler: Arc<Mutex<RelayPriorityScheduler>>,
    sched_notify: Arc<Notify>,
    subscribe_media: RelayMediaSubscribeFn,
    direct_media_frames: Arc<AtomicU64>,
) {
    tokio::spawn(async move {
        let method = head.get("method").and_then(Value::as_str).unwrap_or("GET").to_owned();
        let path = head
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("/api/health")
            .to_owned();
        let headers = parse_header_pairs(head.get("headers"));

        match proxy_loopback_http(&local_http_origin, &method, &path, &headers, &body, &peer_pub_b64).await {
            Ok((status, status_text, resp_headers, resp_body)) => {
                // Zero-UDS-copy media fast-path: if Node.js Host authorizes and returns
                // `x-ramulus-rust-media-stream: <streamId>`, stream directly from Rust media hub!
                let rust_media_stream = resp_headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("x-ramulus-rust-media-stream"))
                    .map(|(_, v)| v.clone());
                let content_type = resp_headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
                    .map(|(_, v)| v.as_str());
                let tier = PriorityTier::classify_http_path(&path, content_type, rust_media_stream.is_some());

                let resp_head = json!({
                    "status": status,
                    "statusText": status_text,
                    "headers": resp_headers.iter().map(|(k, v)| [k, v]).collect::<Vec<_>>(),
                });

                if let Some(media_stream_id) = rust_media_stream {
                    if let Ok(head_wire) = encode_mux_frame(
                        stream_id,
                        MuxFrameType::Head,
                        &serde_json::to_vec(&resp_head).unwrap_or_default(),
                    ) {
                        scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                            stream_id,
                            PriorityTier::P1Interactive,
                            head_wire,
                        );
                        sched_notify.notify_one();
                    }
                    let caps = SubscriberCapabilities {
                        transport: TransportKind::RelayHttp,
                        max_fps: 30,
                        max_bitrate_bps: 4_000_000,
                        ..SubscriberCapabilities::default()
                    };
                    if let Ok(mut sub) = (subscribe_media)(media_stream_id, caps, None, RenditionId::Primary).await {
                        loop {
                            let next_frame = tokio::select! {
                                f = sub.video_rx.recv() => f,
                                f = sub.detail_rx.recv() => f,
                            };
                            let Some(frame) = next_frame else { break };
                            let is_keyframe = frame.meta.is_keyframe() || !frame.meta.codec.is_video();
                            let Ok(encoded) = frame.to_wire_v2() else { continue };
                            let now_ms = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .unwrap_or_default()
                                .as_millis() as u64;
                            if scheduler
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .enqueue_media_data(stream_id, &encoded, now_ms, is_keyframe)
                                .is_ok()
                            {
                                direct_media_frames.fetch_add(1, Ordering::Relaxed);
                                sched_notify.notify_one();
                            }
                        }
                    }
                    if let Ok(end_wire) = encode_mux_frame(stream_id, MuxFrameType::End, &[]) {
                        scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                            stream_id,
                            PriorityTier::P1Interactive,
                            end_wire,
                        );
                        sched_notify.notify_one();
                    }
                    return;
                }

                // Inline single-frame response for <= 54 KiB responses
                if resp_body.len() <= INLINE_MAX_BODY_BYTES {
                    if let Some(inline) = encode_inline_payload(&resp_head, &resp_body) {
                        if let Ok(wire) = encode_mux_frame(stream_id, MuxFrameType::Inline, &inline) {
                            scheduler
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .enqueue_wire(stream_id, tier, wire);
                            sched_notify.notify_one();
                            return;
                        }
                    }
                }

                // Multi-frame streamed response with 4-tier priority + bulk 24 KiB slicing
                if let Ok(head_wire) = encode_mux_frame(
                    stream_id,
                    MuxFrameType::Head,
                    &serde_json::to_vec(&resp_head).unwrap_or_default(),
                ) {
                    scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                        stream_id,
                        PriorityTier::P1Interactive,
                        head_wire,
                    );
                }
                if !resp_body.is_empty() {
                    let _ = scheduler
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .enqueue_data(stream_id, tier, &resp_body);
                }
                if let Ok(end_wire) = encode_mux_frame(stream_id, MuxFrameType::End, &[]) {
                    scheduler
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .enqueue_wire(stream_id, tier, end_wire);
                }
                sched_notify.notify_one();
            }
            Err(err) => {
                if let Ok(wire) = encode_mux_frame(stream_id, MuxFrameType::Reset, err.to_string().as_bytes()) {
                    scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                        stream_id,
                        PriorityTier::P0Control,
                        wire,
                    );
                    sched_notify.notify_one();
                }
            }
        }
    });
}

/// Minimal HTTP/1.1 loopback proxy to the local Node.js Hono Host server (`127.0.0.1`).
async fn proxy_loopback_http(
    local_http_origin: &str,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: &[u8],
    peer_pub_b64: &str,
) -> Result<(u16, String, Vec<(String, String)>, Bytes)> {
    let host_port = local_http_origin
        .strip_prefix("http://")
        .or_else(|| local_http_origin.strip_prefix("https://"))
        .unwrap_or(local_http_origin)
        .trim_end_matches('/');
    let mut stream = TcpStream::connect(host_port).await?;
    let _ = stream.set_nodelay(true);
    let mut req_buf = format!("{method} {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n");
    req_buf.push_str(&format!("X-Ramulus-Relay-Peer-Key: {peer_pub_b64}\r\n"));
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("host")
            || k.eq_ignore_ascii_case("connection")
            || k.eq_ignore_ascii_case("content-length")
        {
            continue;
        }
        req_buf.push_str(&format!("{k}: {v}\r\n"));
    }
    if !body.is_empty() {
        req_buf.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    req_buf.push_str("\r\n");
    stream.write_all(req_buf.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await?;
    let mut parts = status_line.trim().splitn(3, ' ');
    let _http_ver = parts.next();
    let status: u16 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| anyhow!("invalid loopback HTTP status line"))?;
    let status_text = parts.next().unwrap_or("").to_owned();

    let mut resp_headers = Vec::new();
    let mut is_chunked = false;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.trim_end_matches(&['\r', '\n'][..]).split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            }
            if key != "connection" && key != "transfer-encoding" {
                resp_headers.push((key, val));
            }
        }
    }

    let mut raw_body = Vec::new();
    if is_chunked {
        loop {
            let mut size_line = String::new();
            if reader.read_line(&mut size_line).await? == 0 {
                break;
            }
            let hex = size_line.trim().split(';').next().unwrap_or("0");
            let chunk_len = usize::from_str_radix(hex, 16).unwrap_or(0);
            if chunk_len == 0 {
                break;
            }
            let mut chunk = vec![0u8; chunk_len];
            reader.read_exact(&mut chunk).await?;
            raw_body.extend_from_slice(&chunk);
            let mut crlf = [0u8; 2];
            let _ = reader.read_exact(&mut crlf).await;
        }
    } else {
        reader.read_to_end(&mut raw_body).await?;
    }

    Ok((status, status_text, resp_headers, Bytes::from(raw_body)))
}
