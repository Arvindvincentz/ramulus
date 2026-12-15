// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Outbound Host Relay WSS runtime (`ramulus-relay-v2`) with:
//! - 0-challenge-RTT Ed25519 fast-auth (`x-ramulus-host-auth`) with fallback to `challenge:`
//! - Zero-wake Cloudflare DO Hibernation keepalive (`ping`/`pong` every 28s, 8s pong deadline)
//! - Per-`sid` libp2p-compatible `Noise_XX_25519_ChaChaPoly_SHA256` termination
//! - 4-tier pre-encryption `RelayPriorityScheduler` with bounded WS writer backpressure
//! - Streaming local Node.js Hono loopback HTTP/SSE proxy with bidirectional `StreamCreditWindow`
//! - Zero-UDS-copy direct media stream injection from `ramulus-media-core` whenever Host authorizes
//!   a response with `X-Ramulus-Rust-Media-Stream: <streamId>`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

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
use tokio::task::AbortHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{client_async, WebSocketStream};

use crate::mux::{
    decode_inline_payload, decode_session_frame, encode_inline_payload, encode_mux_frame, encode_session_frame,
    MuxFrameDecoder, MuxFrameType, StreamCreditWindow, CREDIT_THRESHOLD_BYTES, INLINE_MAX_BODY_BYTES,
    MAX_MUX_PAYLOAD_BYTES, MAX_REQUEST_BYTES,
};
use crate::noise::{
    decode_relay_private_key, frame_noise_message, relay_public_key_b64url, sign_relay_host_challenge,
    sign_relay_host_fast_auth, NoiseFrameDecoder, NoiseTransport, NoiseXxHandshake,
};
use crate::scheduler::{PriorityTier, RelayPriorityScheduler, DEFAULT_BULK_CHUNK_BYTES};

pub const RELAY_PROTOCOL: &str = "ramulus-relay-v2";
pub const RELAY_TOKEN_PROTOCOL_PREFIX: &str = "ramulus-token.";
pub const RELAY_READY: &str = "ready";
pub const RELAY_PING: &str = "ping";
pub const RELAY_PONG: &str = "pong";
pub const RELAY_CHALLENGE_PREFIX: &str = "challenge:";
pub const RELAY_CTRL_PREFIX: &str = "ctrl:";
pub const RELAY_HOST_AUTH_HEADER: &str = "x-ramulus-host-auth";
pub const RELAY_ENTITLEMENTS_HEADER: &str = "x-ramulus-entitlements";
pub const RELAY_PING_INTERVAL: Duration = Duration::from_secs(28);
pub const RELAY_PONG_TIMEOUT: Duration = Duration::from_secs(8);
pub const RELAY_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
pub const RELAY_HEALTHY_RESET_AFTER: Duration = Duration::from_secs(15);
pub const RELAY_MAX_SESSIONS: usize = 32;
/// Bounded WS data queue so `RelayPriorityScheduler` preempts bulk before Noise encryption.
const WS_DATA_CHANNEL_CAP: usize = 8;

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

impl RelayHostConfig {
    fn same_connection_identity(&self, other: &Self) -> bool {
        self.enabled == other.enabled
            && self.relay_url == other.relay_url
            && self.host_id == other.host_id
            && self.registration_token == other.registration_token
            && self.private_key == other.private_key
            && self.local_http_origin == other.local_http_origin
            && self.entitlements_jwt == other.entitlements_jwt
    }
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

enum RuntimeCommand {
    SyncHooks(Vec<RelayPublicHook>),
    ProbeNow,
}

/// Host-side Rust RelayMux runtime manager (controlled via `media.relay.configure` / `media.relay.status`).
pub struct RelayHostRuntime {
    subscribe_media: RelayMediaSubscribeFn,
    status: Arc<Mutex<RelayHostStatus>>,
    stop_flag: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    active_config: Mutex<Option<RelayHostConfig>>,
    cmd_tx: Mutex<Option<mpsc::UnboundedSender<RuntimeCommand>>>,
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
                active_config: Mutex::new(None),
                cmd_tx: Mutex::new(None),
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

    /// Trigger an immediate keepalive ping or wake reconnect backoff (e.g. after system resume).
    pub fn probe_now(&self) {
        if let Some(tx) = self.cmd_tx.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
            let _ = tx.send(RuntimeCommand::ProbeNow);
        }
    }

    pub async fn configure(&self, cfg: RelayHostConfig) -> Result<RelayHostStatus> {
        // Hot-update public hooks over the existing live WebSocket without reconnecting!
        if cfg.enabled {
            let same_conn = self
                .active_config
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
                .is_some_and(|prev| prev.same_connection_identity(&cfg));
            let has_live_task = self
                .task
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
                .is_some_and(|h| !h.is_finished());
            if same_conn && has_live_task {
                if let Some(tx) = self.cmd_tx.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
                    if tx.send(RuntimeCommand::SyncHooks(cfg.public_hooks.clone())).is_ok() {
                        *self.active_config.lock().unwrap_or_else(|p| p.into_inner()) = Some(cfg);
                        return Ok(self.status());
                    }
                }
            }
        }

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

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        *self.cmd_tx.lock().unwrap_or_else(|p| p.into_inner()) = Some(cmd_tx);
        *self.active_config.lock().unwrap_or_else(|p| p.into_inner()) = Some(cfg.clone());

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
                cmd_rx,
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
        *self.cmd_tx.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.active_config.lock().unwrap_or_else(|p| p.into_inner()) = None;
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

fn shared_tls_client_config() -> Result<Arc<rustls::ClientConfig>> {
    static TLS_CFG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    if let Some(cached) = TLS_CFG.get() {
        return Ok(Arc::clone(cached));
    }
    let mut roots = rustls::RootCertStore::empty();
    let native = rustls_native_certs::load_native_certs();
    for cert in native.certs {
        let _ = roots.add(cert);
    }
    let tls_cfg = Arc::new(
        rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|e| anyhow!("rustls protocol versions error: {e}"))?
            .with_root_certificates(roots)
            .with_no_client_auth(),
    );
    let _ = TLS_CFG.set(Arc::clone(&tls_cfg));
    Ok(tls_cfg)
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
    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        let (h, p) = inner
            .split_once(']')
            .ok_or_else(|| anyhow!("invalid IPv6 Relay host"))?;
        let port_num = p
            .strip_prefix(':')
            .map(|s| s.parse::<u16>())
            .transpose()
            .map_err(|_| anyhow!("invalid Relay port"))?
            .unwrap_or(if is_tls { 443 } else { 80 });
        (h.to_owned(), port_num)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port_num: u16 = p.parse().map_err(|_| anyhow!("invalid Relay port"))?;
        (h.to_owned(), port_num)
    } else {
        (authority.to_owned(), if is_tls { 443 } else { 80 })
    };
    let tcp = tokio::time::timeout(RELAY_HANDSHAKE_TIMEOUT, TcpStream::connect((host.as_str(), port)))
        .await
        .map_err(|_| anyhow!("Relay TCP connect timed out"))??;
    let _ = tcp.set_nodelay(true);
    let stream = if is_tls {
        let tls_cfg = shared_tls_client_config()?;
        let connector = tokio_rustls::TlsConnector::from(tls_cfg);
        let server_name = rustls::pki_types::ServerName::try_from(host.clone())
            .map_err(|_| anyhow!("invalid TLS server name: {host}"))?;
        let tls = tokio::time::timeout(RELAY_HANDSHAKE_TIMEOUT, connector.connect(server_name, tcp))
            .await
            .map_err(|_| anyhow!("Relay TLS handshake timed out"))??;
        RelayTransportStream::Tls(Box::new(tls))
    } else {
        RelayTransportStream::Plain(tcp)
    };
    let (ws_stream, resp) = tokio::time::timeout(RELAY_HANDSHAKE_TIMEOUT, client_async(req, stream))
        .await
        .map_err(|_| anyhow!("Relay WebSocket upgrade timed out"))??;
    if let Some(proto) = resp.headers().get("sec-websocket-protocol") {
        if proto.to_str().ok() != Some(RELAY_PROTOCOL) {
            bail!("unexpected Relay WebSocket subprotocol: {proto:?}");
        }
    }
    Ok(ws_stream)
}

pub fn build_relay_endpoint_url(relay_url: &str, host_id: &str) -> String {
    let base = relay_url.trim_end_matches('/');
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        base.to_owned()
    };
    let clean = ws_base.strip_suffix("/v1/relay").unwrap_or(&ws_base);
    format!("{clean}/v1/relay?host={host_id}&role=host")
}

#[derive(Debug)]
struct ConnectionOutcome {
    connected_for: Option<Duration>,
    close_code: Option<u16>,
    error: Option<String>,
}

fn jittered_delay_ms(base_ms: u64, attempt: u64) -> u64 {
    // Deterministic ±20% spread keyed by clock nanos + attempt so fleets don't stampede.
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as u64;
    let mixed = nanos
        .wrapping_mul(6364136223846793005)
        .wrapping_add(attempt.wrapping_mul(1442695040888963407));
    let pct = 80 + (mixed % 41); // 80..=120%
    base_ms.saturating_mul(pct) / 100
}

#[allow(clippy::too_many_arguments)]
async fn run_relay_loop(
    mut cfg: RelayHostConfig,
    signing: SigningKey,
    status: Arc<Mutex<RelayHostStatus>>,
    stop_flag: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    mut cmd_rx: mpsc::UnboundedReceiver<RuntimeCommand>,
    events_tx: mpsc::UnboundedSender<RelayHostEvent>,
    subscribe_media: RelayMediaSubscribeFn,
    direct_media_frames: Arc<AtomicU64>,
) {
    let mut backoff_ms = 500u64;
    let mut attempt = 0u64;
    let mut superseded_streak = 0u32;

    while !stop_flag.load(Ordering::Acquire) {
        attempt = attempt.wrapping_add(1);
        let outcome = run_single_relay_connection(
            &mut cfg,
            &signing,
            &status,
            &stop_flag,
            &stop_notify,
            &mut cmd_rx,
            &events_tx,
            &subscribe_media,
            &direct_media_frames,
        )
        .await;

        if stop_flag.load(Ordering::Acquire) {
            break;
        }

        if outcome
            .connected_for
            .is_some_and(|dur| dur >= RELAY_HEALTHY_RESET_AFTER)
        {
            backoff_ms = 500;
            superseded_streak = 0;
        }

        let wait_ms = match outcome.close_code {
            Some(4029) => {
                // Quota/rate limit pause — honor >= 30s cooldown to avoid hammering Relay DO.
                backoff_ms = backoff_ms.max(30_000);
                jittered_delay_ms(backoff_ms, attempt)
            }
            Some(4001) => {
                superseded_streak = superseded_streak.saturating_add(1);
                if superseded_streak >= 2 {
                    backoff_ms = (backoff_ms * 2).clamp(2_000, 30_000);
                    jittered_delay_ms(backoff_ms, attempt)
                } else {
                    250
                }
            }
            _ => {
                superseded_streak = 0;
                let d = jittered_delay_ms(backoff_ms, attempt);
                backoff_ms = (backoff_ms * 2).min(30_000);
                d
            }
        };

        {
            let mut s = status.lock().unwrap_or_else(|p| p.into_inner());
            s.connected = false;
            s.state = "reconnecting".to_owned();
            s.active_sessions = 0;
            s.active_streams = 0;
            if let Some(ref e) = outcome.error {
                s.error = Some(e.clone());
            }
            let _ = events_tx.send(RelayHostEvent::StatusChanged(s.clone()));
        }

        let sleep = tokio::time::sleep(Duration::from_millis(wait_ms));
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                _ = &mut sleep => break,
                _ = stop_notify.notified() => break,
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(RuntimeCommand::SyncHooks(hooks)) => {
                            cfg.public_hooks = hooks;
                        }
                        Some(RuntimeCommand::ProbeNow) => {
                            backoff_ms = 500;
                            break;
                        }
                        None => break,
                    }
                }
            }
        }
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
    cfg: &mut RelayHostConfig,
    signing: &SigningKey,
    status: &Arc<Mutex<RelayHostStatus>>,
    stop_flag: &Arc<AtomicBool>,
    stop_notify: &Arc<Notify>,
    cmd_rx: &mut mpsc::UnboundedReceiver<RuntimeCommand>,
    events_tx: &mpsc::UnboundedSender<RelayHostEvent>,
    subscribe_media: &RelayMediaSubscribeFn,
    direct_media_frames: &Arc<AtomicU64>,
) -> ConnectionOutcome {
    let mut connected_at: Option<Instant> = None;
    let mut close_code: Option<u16> = None;
    let res = run_single_relay_connection_inner(
        cfg,
        signing,
        status,
        stop_flag,
        stop_notify,
        cmd_rx,
        events_tx,
        subscribe_media,
        direct_media_frames,
        &mut connected_at,
        &mut close_code,
    )
    .await;

    ConnectionOutcome {
        connected_for: connected_at.map(|t| t.elapsed()),
        close_code,
        error: res.err().map(|e| e.to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_single_relay_connection_inner(
    cfg: &mut RelayHostConfig,
    signing: &SigningKey,
    status: &Arc<Mutex<RelayHostStatus>>,
    stop_flag: &Arc<AtomicBool>,
    stop_notify: &Arc<Notify>,
    cmd_rx: &mut mpsc::UnboundedReceiver<RuntimeCommand>,
    events_tx: &mpsc::UnboundedSender<RelayHostEvent>,
    subscribe_media: &RelayMediaSubscribeFn,
    direct_media_frames: &Arc<AtomicU64>,
    connected_at: &mut Option<Instant>,
    close_code: &mut Option<u16>,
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
            if let Ok(v) = HeaderValue::from_str(jwt) {
                req.headers_mut().insert(RELAY_ENTITLEMENTS_HEADER, v);
            }
        }
    }
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let fast_auth = sign_relay_host_fast_auth(signing, &cfg.host_id, now_ms);
    if let Ok(v) = HeaderValue::from_str(&fast_auth) {
        req.headers_mut().insert(RELAY_HOST_AUTH_HEADER, v);
    }

    let ws_stream = connect_relay_ws(&endpoint, req).await?;
    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    // Step 1: Accept fast-auth immediate `ready`, or reply to `challenge:<nonce>` on older Relays.
    let mut challenged = false;
    let handshake_deadline = tokio::time::Instant::now() + RELAY_HANDSHAKE_TIMEOUT;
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
                let _ = challenged; // Allowed with fast-auth header or challenge-response
                break;
            }
        } else if let Message::Close(frame) = msg {
            if let Some(ref f) = frame {
                *close_code = Some(close_code_u16(f.code));
            }
            bail!("Relay closed during handshake: {frame:?}");
        }
    }

    *connected_at = Some(Instant::now());

    // Dedicated WS writer task with strict priority for control/keepalive messages over bounded data frames.
    let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel::<Message>();
    let (data_tx, mut data_rx) = mpsc::channel::<Message>(WS_DATA_CHANNEL_CAP);
    let (writer_err_tx, mut writer_err_rx) = mpsc::unbounded_channel::<String>();

    let writer_handle = tokio::spawn(async move {
        loop {
            let msg = tokio::select! {
                biased;
                m = ctrl_rx.recv() => match m {
                    Some(msg) => msg,
                    None => break,
                },
                m = data_rx.recv() => match m {
                    Some(msg) => msg,
                    None => break,
                },
            };
            let is_close = matches!(msg, Message::Close(_));
            if let Err(err) = ws_tx.send(msg).await {
                let _ = writer_err_tx.send(err.to_string());
                break;
            }
            if is_close {
                break;
            }
        }
    });

    // Sync public hooks immediately if configured
    if !cfg.public_hooks.is_empty() {
        let sync_msg = format!(
            "{RELAY_CTRL_PREFIX}{}",
            json!({ "type": "hook.sync", "hooks": cfg.public_hooks })
        );
        let _ = ctrl_tx.send(Message::Text(sync_msg));
    }

    {
        let mut s = status.lock().unwrap_or_else(|p| p.into_inner());
        s.connected = true;
        s.state = "connected".to_owned();
        s.error = None;
        let _ = events_tx.send(RelayHostEvent::StatusChanged(s.clone()));
    }

    let mut sessions: HashMap<u32, mpsc::UnboundedSender<Vec<u8>>> = HashMap::new();
    let (session_done_tx, mut session_done_rx) = mpsc::unbounded_channel::<u32>();

    let mut ping_interval = tokio::time::interval(RELAY_PING_INTERVAL);
    ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_interval.tick().await; // consume immediate tick

    // Send immediate initial ping right after ready so `edge_rtt_ms` populates in 1 RTT!
    let mut ping_sent_at: Option<Instant> = Some(Instant::now());
    let mut pong_deadline: Option<tokio::time::Instant> = Some(tokio::time::Instant::now() + RELAY_PONG_TIMEOUT);
    let _ = ctrl_tx.send(Message::Text(RELAY_PING.to_owned()));

    let loop_result: Result<()> = loop {
        let pong_sleep = async {
            if let Some(deadline) = pong_deadline {
                tokio::time::sleep_until(deadline).await;
            } else {
                std::future::pending::<()>().await;
            }
        };

        tokio::select! {
            _ = stop_notify.notified() => {
                if stop_flag.load(Ordering::Acquire) {
                    let _ = ctrl_tx.send(Message::Close(None));
                    break Ok(());
                }
            }
            Some(err) = writer_err_rx.recv() => {
                break Err(anyhow!("Relay WebSocket write failed: {err}"));
            }
            Some(done_sid) = session_done_rx.recv() => {
                if sessions.remove(&done_sid).is_some() {
                    status.lock().unwrap_or_else(|p| p.into_inner()).active_sessions = sessions.len();
                }
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(RuntimeCommand::SyncHooks(hooks)) => {
                        cfg.public_hooks = hooks;
                        let sync_msg = format!(
                            "{RELAY_CTRL_PREFIX}{}",
                            json!({ "type": "hook.sync", "hooks": cfg.public_hooks })
                        );
                        let _ = ctrl_tx.send(Message::Text(sync_msg));
                    }
                    Some(RuntimeCommand::ProbeNow) if ping_sent_at.is_none() => {
                        ping_sent_at = Some(Instant::now());
                        pong_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(3));
                        let _ = ctrl_tx.send(Message::Text(RELAY_PING.to_owned()));
                    }
                    Some(RuntimeCommand::ProbeNow) | None => {}
                }
            }
            _ = pong_sleep => {
                break Err(anyhow!("Relay keepalive pong timed out"));
            }
            _ = ping_interval.tick() => {
                if ping_sent_at.is_none() {
                    ping_sent_at = Some(Instant::now());
                    pong_deadline = Some(tokio::time::Instant::now() + RELAY_PONG_TIMEOUT);
                    let _ = ctrl_tx.send(Message::Text(RELAY_PING.to_owned()));
                }
            }
            incoming = ws_rx.next() => {
                let Some(frame) = incoming else {
                    break Err(anyhow!("Relay control WebSocket ended"));
                };
                match frame {
                    Ok(Message::Binary(bin)) => {
                        let Some((sid, payload)) = decode_session_frame(&bin) else {
                            break Err(anyhow!("invalid Relay binary session frame"));
                        };
                        if let Some(tx) = sessions.get(&sid) {
                            let _ = tx.send(payload.to_vec());
                        } else {
                            let close_ctrl = format!(
                                "{RELAY_CTRL_PREFIX}{}",
                                json!({ "type": "session.close", "sid": sid, "reason": "session_unknown" })
                            );
                            let _ = ctrl_tx.send(Message::Text(close_ctrl));
                        }
                    }
                    Ok(Message::Text(text)) => {
                        if text == RELAY_PONG {
                            pong_deadline = None;
                            if let Some(sent) = ping_sent_at.take() {
                                let rtt = sent.elapsed().as_millis() as u64;
                                let mut s = status.lock().unwrap_or_else(|p| p.into_inner());
                                s.edge_rtt_ms = Some(rtt);
                            }
                        } else if text == RELAY_PING {
                            let _ = ctrl_tx.send(Message::Text(RELAY_PONG.to_owned()));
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
                                                let _ = ctrl_tx.send(Message::Text(close_ctrl));
                                            } else if let std::collections::hash_map::Entry::Vacant(entry) =
                                                sessions.entry(sid)
                                            {
                                                let (s_tx, s_rx) = mpsc::unbounded_channel();
                                                entry.insert(s_tx);
                                                status.lock().unwrap_or_else(|p| p.into_inner()).active_sessions = sessions.len();
                                                let signing_clone = signing.clone();
                                                let host_id = cfg.host_id.clone();
                                                let local_origin = cfg.local_http_origin.clone();
                                                let ws_data = data_tx.clone();
                                                let ws_ctrl = ctrl_tx.clone();
                                                let done_tx = session_done_tx.clone();
                                                let sub_media = Arc::clone(subscribe_media);
                                                let dm_frames = Arc::clone(direct_media_frames);
                                                tokio::spawn(async move {
                                                    let _ = run_device_session(
                                                        sid,
                                                        signing_clone,
                                                        host_id,
                                                        local_origin,
                                                        s_rx,
                                                        ws_data,
                                                        sub_media,
                                                        dm_frames,
                                                    )
                                                    .await;
                                                    let _ = done_tx.send(sid);
                                                    let close_ctrl = format!(
                                                        "{RELAY_CTRL_PREFIX}{}",
                                                        json!({ "type": "session.close", "sid": sid })
                                                    );
                                                    let _ = ws_ctrl.send(Message::Text(close_ctrl));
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
                    Ok(Message::Close(frame)) => {
                        if let Some(ref f) = frame {
                            *close_code = Some(close_code_u16(f.code));
                        }
                        break Err(anyhow!("Relay control WebSocket closed: {frame:?}"));
                    }
                    Err(err) => {
                        break Err(anyhow!("Relay WebSocket read failed: {err}"));
                    }
                    _ => {}
                }
            }
        }
    };

    drop(sessions);
    drop(ctrl_tx);
    drop(data_tx);
    let _ = tokio::time::timeout(Duration::from_millis(250), writer_handle).await;
    loop_result
}

fn close_code_u16(code: CloseCode) -> u16 {
    u16::from(code)
}

/// Async flow-control credit gate for outbound streaming responses.
struct OutboundCredit {
    window: Mutex<StreamCreditWindow>,
    notify: Notify,
    closed: AtomicBool,
}

impl OutboundCredit {
    fn new() -> Self {
        Self {
            window: Mutex::new(StreamCreditWindow::new()),
            notify: Notify::new(),
            closed: AtomicBool::new(false),
        }
    }

    async fn acquire(&self, bytes: usize) -> bool {
        loop {
            if self.closed.load(Ordering::Acquire) {
                return false;
            }
            let notified = self.notify.notified();
            {
                let mut w = self.window.lock().unwrap_or_else(|p| p.into_inner());
                if w.can_send(bytes) || (w.available() == crate::mux::BODY_WINDOW_BYTES && bytes > 0) {
                    w.record_sent(bytes);
                    return true;
                }
            }
            notified.await;
        }
    }

    fn grant(&self, bytes: usize) {
        let mut w = self.window.lock().unwrap_or_else(|p| p.into_inner());
        let _ = w.grant_credit(bytes);
        drop(w);
        self.notify.notify_waiters();
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }
}

struct ActiveStreamHandle {
    abort: AbortHandle,
    credit: Arc<OutboundCredit>,
}

#[allow(clippy::too_many_arguments)]
async fn run_device_session(
    sid: u32,
    signing: SigningKey,
    host_id: String,
    local_http_origin: String,
    mut rx: mpsc::UnboundedReceiver<Vec<u8>>,
    ws_data: mpsc::Sender<Message>,
    subscribe_media: RelayMediaSubscribeFn,
    direct_media_frames: Arc<AtomicU64>,
) -> Result<()> {
    let mut handshake = NoiseXxHandshake::responder(signing, &host_id)?;
    let mut framer = NoiseFrameDecoder::new();

    // Bounded 10s Noise XX handshake so stalled/malicious peers never leak session slots.
    let mut transport: NoiseTransport = tokio::time::timeout(RELAY_HANDSHAKE_TIMEOUT, async {
        let msg_a = read_next_noise_record(&mut rx, &mut framer).await?;
        handshake.read_message_a(&msg_a)?;

        let msg_b = handshake.write_message_b(None)?;
        let framed_b = frame_noise_message(&msg_b)?;
        ws_data
            .send(Message::Binary(encode_session_frame(sid, &framed_b)?))
            .await
            .map_err(|_| anyhow!("Relay WS writer closed during Noise handshake"))?;

        let msg_c = read_next_noise_record(&mut rx, &mut framer).await?;
        handshake.read_message_c_and_finish(&msg_c)
    })
    .await
    .map_err(|_| anyhow!("Noise XX handshake timed out"))??;

    let peer_pub_b64 = transport.remote_public_key_b64url();

    let mut mux_dec = MuxFrameDecoder::new();
    let scheduler = Arc::new(Mutex::new(RelayPriorityScheduler::new(DEFAULT_BULK_CHUNK_BYTES, 8)));
    let sched_notify = Arc::new(Notify::new());

    struct PendingReq {
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
        uncredited_bytes: usize,
    }
    let mut pending_reqs: HashMap<u32, PendingReq> = HashMap::new();
    let active_streams: Arc<Mutex<HashMap<u32, ActiveStreamHandle>>> = Arc::new(Mutex::new(HashMap::new()));

    let result: Result<()> = loop {
        let has_pending_out = !scheduler.lock().unwrap_or_else(|p| p.into_inner()).is_empty();

        // Only reserve a bounded WS slot when scheduler actually has frames ready —
        // this ensures P0/P1 frames preempt queued P3Bulk BEFORE Noise encryption!
        let reserve_fut = async {
            if has_pending_out {
                ws_data.reserve().await.ok()
            } else {
                std::future::pending().await
            }
        };

        tokio::select! {
            biased;
            permit_opt = reserve_fut => {
                let Some(permit) = permit_opt else {
                    break Err(anyhow!("Relay WS writer channel closed"));
                };
                if let Err(err) = encrypt_and_send_one(sid, &scheduler, &mut transport, permit) {
                    break Err(err);
                }
            }
            _ = sched_notify.notified(), if !has_pending_out => {
                // Loop iterates and enters `reserve_fut` immediately on next tick.
            }
            incoming = rx.recv() => {
                let Some(chunk) = incoming else {
                    break Ok(());
                };
                framer.push(&chunk);
                while let Some(rec) = framer.next_record() {
                    let pt = match transport.decrypt_record(&rec) {
                        Ok(pt) => pt,
                        Err(err) => return Err(err),
                    };
                    mux_dec.push(&pt);
                    while let Some(frame) = mux_dec.next_frame()? {
                        match frame.frame_type {
                            MuxFrameType::Ping => {
                                // On-demand end-to-end Host liveness ping (stream_id = 0).
                                if let Ok(pong_wire) = encode_mux_frame(0, MuxFrameType::Pong, &frame.payload) {
                                    scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                                        0,
                                        PriorityTier::P0Control,
                                        pong_wire,
                                    );
                                    sched_notify.notify_one();
                                }
                            }
                            MuxFrameType::Pong => {}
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
                                        Arc::clone(&active_streams),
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
                                            Arc::clone(&active_streams),
                                            Arc::clone(&subscribe_media),
                                            Arc::clone(&direct_media_frames),
                                        );
                                    } else {
                                        let method = head.get("method").and_then(Value::as_str).unwrap_or("GET").to_owned();
                                        let path = head.get("path").and_then(Value::as_str).unwrap_or("/api/health").to_owned();
                                        let headers = parse_header_pairs(head.get("headers"));
                                        pending_reqs.insert(
                                            frame.stream_id,
                                            PendingReq {
                                                method,
                                                path,
                                                headers,
                                                body: Vec::new(),
                                                uncredited_bytes: 0,
                                            },
                                        );
                                    }
                                }
                            }
                            MuxFrameType::Data => {
                                if let Some(req) = pending_reqs.get_mut(&frame.stream_id) {
                                    if req.body.len().saturating_add(frame.payload.len()) > MAX_REQUEST_BYTES {
                                        pending_reqs.remove(&frame.stream_id);
                                        if let Ok(reset_wire) = encode_mux_frame(
                                            frame.stream_id,
                                            MuxFrameType::Reset,
                                            b"Request body too large",
                                        ) {
                                            scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                                                frame.stream_id,
                                                PriorityTier::P0Control,
                                                reset_wire,
                                            );
                                            sched_notify.notify_one();
                                        }
                                    } else {
                                        req.body.extend_from_slice(&frame.payload);
                                        req.uncredited_bytes += frame.payload.len();
                                        if req.uncredited_bytes >= CREDIT_THRESHOLD_BYTES {
                                            let grant = req.uncredited_bytes as u32;
                                            req.uncredited_bytes = 0;
                                            if let Ok(credit_wire) = encode_mux_frame(
                                                frame.stream_id,
                                                MuxFrameType::Credit,
                                                &grant.to_be_bytes(),
                                            ) {
                                                scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                                                    frame.stream_id,
                                                    PriorityTier::P0Control,
                                                    credit_wire,
                                                );
                                                sched_notify.notify_one();
                                            }
                                        }
                                    }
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
                                        Arc::clone(&active_streams),
                                        Arc::clone(&subscribe_media),
                                        Arc::clone(&direct_media_frames),
                                    );
                                }
                            }
                            MuxFrameType::Reset => {
                                pending_reqs.remove(&frame.stream_id);
                                if let Some(handle) = active_streams
                                    .lock()
                                    .unwrap_or_else(|p| p.into_inner())
                                    .remove(&frame.stream_id)
                                {
                                    handle.credit.close();
                                    handle.abort.abort();
                                }
                                scheduler.lock().unwrap_or_else(|p| p.into_inner()).cancel_stream(frame.stream_id);
                            }
                            MuxFrameType::Credit => {
                                if frame.payload.len() == 4 {
                                    let bytes = u32::from_be_bytes([
                                        frame.payload[0],
                                        frame.payload[1],
                                        frame.payload[2],
                                        frame.payload[3],
                                    ]) as usize;
                                    if let Some(handle) = active_streams
                                        .lock()
                                        .unwrap_or_else(|p| p.into_inner())
                                        .get(&frame.stream_id)
                                    {
                                        handle.credit.grant(bytes);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    };

    // Abort all live loopback/SSE tasks owned by this session so Host frees SSE slots immediately.
    let drained: Vec<ActiveStreamHandle> = active_streams
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .drain()
        .map(|(_, h)| h)
        .collect();
    for h in drained {
        h.credit.close();
        h.abort.abort();
    }

    result
}

fn encrypt_and_send_one(
    sid: u32,
    scheduler: &Arc<Mutex<RelayPriorityScheduler>>,
    transport: &mut NoiseTransport,
    permit: mpsc::Permit<'_, Message>,
) -> Result<()> {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let next = scheduler
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .next_frame_at(now_ms);
    let Some(frame) = next else { return Ok(()) };
    let encrypted = transport.encrypt_framed(&frame.wire)?;
    if !encrypted.is_empty() {
        permit.send(Message::Binary(encode_session_frame(sid, &encrypted)?));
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
    active_streams: Arc<Mutex<HashMap<u32, ActiveStreamHandle>>>,
    subscribe_media: RelayMediaSubscribeFn,
    direct_media_frames: Arc<AtomicU64>,
) {
    let credit = Arc::new(OutboundCredit::new());
    let credit_task = Arc::clone(&credit);
    let streams_cleanup = Arc::clone(&active_streams);

    let join = tokio::spawn(async move {
        let method = head.get("method").and_then(Value::as_str).unwrap_or("GET").to_owned();
        let path = head
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("/api/health")
            .to_owned();
        let headers = parse_header_pairs(head.get("headers"));

        match open_loopback_http(&local_http_origin, &method, &path, &headers, &body, &peer_pub_b64).await {
            Ok((status, status_text, resp_headers, mut body_reader)) => {
                let rust_media_stream = resp_headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("x-ramulus-rust-media-stream"))
                    .map(|(_, v)| v.clone());
                let content_type = resp_headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
                    .map(|(_, v)| v.as_str());
                let content_length = resp_headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, v)| v.parse::<usize>().ok());
                let is_sse = content_type.is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));
                let tier = PriorityTier::classify_http_path(&path, content_type, rust_media_stream.is_some());

                let resp_head = json!({
                    "status": status,
                    "statusText": status_text,
                    "headers": resp_headers.iter().map(|(k, v)| [k, v]).collect::<Vec<_>>(),
                });

                // Zero-UDS-copy media fast-path
                if let Some(media_stream_id) = rust_media_stream {
                    drop(body_reader);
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
                            if !credit_task.acquire(encoded.len()).await {
                                break;
                            }
                            let now_ms = SystemTime::now()
                                .duration_since(UNIX_EPOCH)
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
                    // Enqueue End in P2Media (NOT P1Interactive) so End never overtakes queued media frames!
                    if let Ok(end_wire) = encode_mux_frame(stream_id, MuxFrameType::End, &[]) {
                        scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                            stream_id,
                            PriorityTier::P2Media,
                            end_wire,
                        );
                        sched_notify.notify_one();
                    }
                    streams_cleanup
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&stream_id);
                    return;
                }

                // Inline single-frame fast-path ONLY when known non-streaming small body (never block SSE!).
                let can_try_inline = !is_sse
                    && (content_length.is_some_and(|len| len <= INLINE_MAX_BODY_BYTES)
                        || status == 204
                        || status == 304);
                if can_try_inline {
                    let mut small_body = Vec::with_capacity(content_length.unwrap_or(0));
                    let mut read_ok = true;
                    while let Ok(Some(chunk)) = body_reader.next_chunk(INLINE_MAX_BODY_BYTES + 1).await {
                        small_body.extend_from_slice(&chunk);
                        if small_body.len() > INLINE_MAX_BODY_BYTES {
                            read_ok = false;
                            break;
                        }
                    }
                    if read_ok && small_body.len() <= INLINE_MAX_BODY_BYTES {
                        if let Some(inline) = encode_inline_payload(&resp_head, &small_body) {
                            if let Ok(wire) = encode_mux_frame(stream_id, MuxFrameType::Inline, &inline) {
                                scheduler
                                    .lock()
                                    .unwrap_or_else(|p| p.into_inner())
                                    .enqueue_wire(stream_id, tier, wire);
                                sched_notify.notify_one();
                                streams_cleanup
                                    .lock()
                                    .unwrap_or_else(|p| p.into_inner())
                                    .remove(&stream_id);
                                return;
                            }
                        }
                    }
                }

                // Streaming multi-frame response (SSE, chunked, or large files) with incremental chunks + credit flow control!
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

                let chunk_limit = if tier == PriorityTier::P3Bulk {
                    DEFAULT_BULK_CHUNK_BYTES
                } else {
                    MAX_MUX_PAYLOAD_BYTES
                };
                loop {
                    match body_reader.next_chunk(chunk_limit).await {
                        Ok(Some(chunk)) if !chunk.is_empty() => {
                            if !credit_task.acquire(chunk.len()).await {
                                break;
                            }
                            let _ = scheduler
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .enqueue_data(stream_id, tier, &chunk);
                            sched_notify.notify_one();
                        }
                        Ok(Some(_)) => continue,
                        Ok(None) => {
                            if let Ok(end_wire) = encode_mux_frame(stream_id, MuxFrameType::End, &[]) {
                                scheduler
                                    .lock()
                                    .unwrap_or_else(|p| p.into_inner())
                                    .enqueue_wire(stream_id, tier, end_wire);
                                sched_notify.notify_one();
                            }
                            break;
                        }
                        Err(err) => {
                            if let Ok(wire) =
                                encode_mux_frame(stream_id, MuxFrameType::Reset, err.to_string().as_bytes())
                            {
                                scheduler.lock().unwrap_or_else(|p| p.into_inner()).enqueue_wire(
                                    stream_id,
                                    PriorityTier::P0Control,
                                    wire,
                                );
                                sched_notify.notify_one();
                            }
                            break;
                        }
                    }
                }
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
        streams_cleanup
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&stream_id);
    });

    active_streams.lock().unwrap_or_else(|p| p.into_inner()).insert(
        stream_id,
        ActiveStreamHandle {
            abort: join.abort_handle(),
            credit,
        },
    );
}

enum LoopbackBodyMode {
    Empty,
    FixedRemaining(usize),
    Chunked { remaining_in_chunk: usize, eof: bool },
    UntilEof,
}

struct LoopbackBodyReader {
    reader: BufReader<TcpStream>,
    mode: LoopbackBodyMode,
}

impl LoopbackBodyReader {
    async fn next_chunk(&mut self, max_bytes: usize) -> Result<Option<Bytes>> {
        let cap = max_bytes.max(1);
        match &mut self.mode {
            LoopbackBodyMode::Empty => Ok(None),
            LoopbackBodyMode::FixedRemaining(rem) => {
                if *rem == 0 {
                    return Ok(None);
                }
                let to_read = (*rem).min(cap);
                let mut buf = vec![0u8; to_read];
                let n = self.reader.read(&mut buf).await?;
                if n == 0 {
                    *rem = 0;
                    return Ok(None);
                }
                *rem = rem.saturating_sub(n);
                buf.truncate(n);
                Ok(Some(Bytes::from(buf)))
            }
            LoopbackBodyMode::UntilEof => {
                let mut buf = vec![0u8; cap];
                let n = self.reader.read(&mut buf).await?;
                if n == 0 {
                    return Ok(None);
                }
                buf.truncate(n);
                Ok(Some(Bytes::from(buf)))
            }
            LoopbackBodyMode::Chunked {
                remaining_in_chunk,
                eof,
            } => {
                if *eof {
                    return Ok(None);
                }
                if *remaining_in_chunk == 0 {
                    let mut size_line = String::new();
                    if self.reader.read_line(&mut size_line).await? == 0 {
                        *eof = true;
                        return Ok(None);
                    }
                    let hex = size_line.trim().split(';').next().unwrap_or("0");
                    let chunk_len = usize::from_str_radix(hex, 16)
                        .map_err(|_| anyhow!("invalid HTTP chunk size line: {size_line:?}"))?;
                    if chunk_len == 0 {
                        *eof = true;
                        // Consume trailing CRLF/trailers best-effort
                        let mut trailer = String::new();
                        let _ = self.reader.read_line(&mut trailer).await;
                        return Ok(None);
                    }
                    *remaining_in_chunk = chunk_len;
                }
                let to_read = (*remaining_in_chunk).min(cap);
                let mut buf = vec![0u8; to_read];
                let n = self.reader.read(&mut buf).await?;
                if n == 0 {
                    *eof = true;
                    return Ok(None);
                }
                *remaining_in_chunk -= n;
                if *remaining_in_chunk == 0 {
                    let mut crlf = [0u8; 2];
                    let _ = self.reader.read_exact(&mut crlf).await;
                }
                buf.truncate(n);
                Ok(Some(Bytes::from(buf)))
            }
        }
    }
}

/// Streaming HTTP/1.1 loopback proxy to the local Node.js Hono Host relay bridge (`127.0.0.1`).
/// Returns response headers immediately and streams chunks incrementally (required for SSE & large bodies).
async fn open_loopback_http(
    local_http_origin: &str,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: &[u8],
    peer_pub_b64: &str,
) -> Result<(u16, String, Vec<(String, String)>, LoopbackBodyReader)> {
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
    let mut content_length: Option<usize> = None;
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
            if key == "content-length" {
                content_length = val.parse::<usize>().ok();
            }
            if key != "connection" && key != "transfer-encoding" {
                resp_headers.push((key, val));
            }
        }
    }

    let mode = if method.eq_ignore_ascii_case("HEAD") || status == 204 || status == 304 {
        LoopbackBodyMode::Empty
    } else if is_chunked {
        LoopbackBodyMode::Chunked {
            remaining_in_chunk: 0,
            eof: false,
        }
    } else if let Some(len) = content_length {
        LoopbackBodyMode::FixedRemaining(len)
    } else {
        LoopbackBodyMode::UntilEof
    };

    Ok((status, status_text, resp_headers, LoopbackBodyReader { reader, mode }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn reconnect_jitter_stays_bounded_after_repeated_attempts() {
        for attempt in [1, 13, u64::MAX] {
            assert!((800..=1200).contains(&jittered_delay_ms(1000, attempt)));
        }
    }

    #[test]
    fn relay_endpoint_url_uses_host_query_param() {
        assert_eq!(
            build_relay_endpoint_url("https://relay.ramulus.dev/", "h-123"),
            "wss://relay.ramulus.dev/v1/relay?host=h-123&role=host"
        );
        assert_eq!(
            build_relay_endpoint_url("http://127.0.0.1:8787/v1/relay", "h-local"),
            "ws://127.0.0.1:8787/v1/relay?host=h-local&role=host"
        );
    }

    #[tokio::test]
    async fn open_loopback_http_streams_sse_chunks_before_eof() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();

        let srv = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            let first_chunk = b"event: connected\ndata: {\"ok\":true}\n\n";
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
                first_chunk.len()
            );
            sock.write_all(hdr.as_bytes()).await.unwrap();
            sock.write_all(first_chunk).await.unwrap();
            sock.write_all(b"\r\n").await.unwrap();
            sock.flush().await.unwrap();
            // Hold stream open until client proves it already received chunk 1!
            let _ = release_rx.await;
            sock.write_all(b"0\r\n\r\n").await.unwrap();
        });

        let (status, _, headers, mut reader) = open_loopback_http(
            &format!("http://{addr}"),
            "GET",
            "/api/events",
            &[("accept".into(), "text/event-stream".into())],
            &[],
            "peer-pub",
        )
        .await
        .unwrap();
        assert_eq!(status, 200);
        assert!(headers
            .iter()
            .any(|(k, v)| k == "content-type" && v.contains("text/event-stream")));

        let chunk = tokio::time::timeout(Duration::from_secs(2), reader.next_chunk(4096))
            .await
            .expect("SSE chunk arrived without blocking on EOF")
            .unwrap()
            .unwrap();
        assert!(std::str::from_utf8(&chunk).unwrap().contains("event: connected"));
        let _ = release_tx.send(());
        assert!(reader.next_chunk(4096).await.unwrap().is_none());
        let _ = srv.await;
    }

    #[tokio::test]
    async fn relay_runtime_uses_fast_auth_entitlements_header_and_hot_syncs_hooks() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let captured_path = Arc::new(Mutex::new(String::new()));
        let captured_entitlements = Arc::new(Mutex::new(Option::<String>::None));
        let captured_fast_auth = Arc::new(Mutex::new(Option::<String>::None));
        let captured_hooks = Arc::new(Mutex::new(Vec::<String>::new()));

        let path_c = Arc::clone(&captured_path);
        let ent_c = Arc::clone(&captured_entitlements);
        let fa_c = Arc::clone(&captured_fast_auth);
        let hooks_c = Arc::clone(&captured_hooks);

        let srv = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_hdr_async(
                tcp,
                move |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                      mut resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    *path_c.lock().unwrap() = req.uri().to_string();
                    *ent_c.lock().unwrap() = req
                        .headers()
                        .get(RELAY_ENTITLEMENTS_HEADER)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    *fa_c.lock().unwrap() = req
                        .headers()
                        .get(RELAY_HOST_AUTH_HEADER)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    resp.headers_mut()
                        .insert("Sec-WebSocket-Protocol", HeaderValue::from_static(RELAY_PROTOCOL));
                    Ok(resp)
                },
            )
            .await
            .unwrap();
            let (mut tx, mut rx) = ws.split();
            // Fast-auth accepted -> send `ready` immediately without challenge!
            tx.send(Message::Text(RELAY_READY.to_owned())).await.unwrap();
            while let Some(Ok(msg)) = rx.next().await {
                match msg {
                    Message::Text(t) if t == RELAY_PING => {
                        let _ = tx.send(Message::Text(RELAY_PONG.to_owned())).await;
                    }
                    Message::Text(t) if t.starts_with(RELAY_CTRL_PREFIX) => {
                        hooks_c.lock().unwrap().push(t);
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        });

        // Generate valid 64-byte raw Ed25519 key matching `decode_relay_private_key`.
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let mut raw64 = [0u8; 64];
        raw64[..32].copy_from_slice(&signing.to_bytes());
        raw64[32..64].copy_from_slice(signing.verifying_key().as_bytes());
        let priv_b64 = crate::noise::encode_base64url(&raw64);

        let sub_fn: RelayMediaSubscribeFn = Arc::new(|_, _, _, _| Box::pin(async { Err(anyhow!("unused in test")) }));
        let (runtime, mut events_rx) = RelayHostRuntime::new(sub_fn);

        let mut cfg = RelayHostConfig {
            enabled: true,
            relay_url: format!("http://{addr}"),
            host_id: "host-test-1".into(),
            registration_token: "reg-tok-123".into(),
            private_key: priv_b64,
            local_http_origin: "http://127.0.0.1:1".into(),
            entitlements_jwt: Some("jwt-ent-1".into()),
            public_hooks: vec![],
        };
        runtime.configure(cfg.clone()).await.unwrap();

        // Wait until connected status event arrives
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(ev) = events_rx.recv().await {
                if let RelayHostEvent::StatusChanged(s) = ev {
                    if s.connected {
                        break;
                    }
                }
            }
        })
        .await
        .expect("runtime connected");

        assert_eq!(*captured_path.lock().unwrap(), "/v1/relay?host=host-test-1&role=host");
        assert_eq!(*captured_entitlements.lock().unwrap(), Some("jwt-ent-1".to_owned()));
        assert!(captured_fast_auth.lock().unwrap().is_some());

        // Hot-update public_hooks without tearing down WebSocket!
        cfg.public_hooks = vec![RelayPublicHook {
            public_hook_id: "hk_1".into(),
            offline_policy: "queue".into(),
        }];
        runtime.configure(cfg).await.unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !captured_hooks.lock().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("hook.sync sent over existing WS");

        runtime.stop().await;
        let _ = tokio::time::timeout(Duration::from_secs(1), srv).await;
    }
}
