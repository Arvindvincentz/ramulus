// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! V2 Persistent Dual-Channel IPC:
//! - Full-duplex Control JSON-RPC 2.0 (`u32_be length`, max 16 MiB) with
//!   concurrent out-of-order request IDs, `$/cancel`, and server `notify`.
//! - Dedicated Binary Media Pipe (`u32_le streamIdLen + utf8 streamId` handshake
//!   followed by raw `[32B RMC2 Header + payload]` frames).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

use anyhow::{anyhow, bail, Result};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{broadcast, mpsc, oneshot, Mutex, Notify, Semaphore};

use crate::cursor_shape::{ResizeAxis, SystemCursorShape};
use crate::pointer_shape::{pointer_shape_backend, ScreenRect};
use crate::stream_engine::{StreamConfigUpdate, StreamEngine, StreamEngineEvent, StreamOpenInfo, StreamOpenParams};

pub const CONTROL_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const MEDIA_HANDSHAKE_MAX_ID_BYTES: usize = 512;

// ── Runtime Tuning Configuration (Host-authoritative via `daemon.configure`) ──

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeTuningConfig {
    pub key_gap_ms: u64,
    pub mouse_primer_ms: u64,
    pub click_gap_ms: u64,
    pub type_batch_units: usize,
    pub idle_encoder_release_s: u64,
    pub capture_exclusion: bool,
    pub accent_rgb: Option<[u8; 3]>,
}

impl Default for RuntimeTuningConfig {
    fn default() -> Self {
        Self {
            key_gap_ms: 8,
            mouse_primer_ms: 6,
            click_gap_ms: 16,
            type_batch_units: 16,
            idle_encoder_release_s: crate::stream_engine::DEFAULT_IDLE_ENCODER_RELEASE_S,
            capture_exclusion: true,
            accent_rgb: None,
        }
    }
}

static RUNTIME_TUNING: OnceLock<RwLock<RuntimeTuningConfig>> = OnceLock::new();

pub fn runtime_tuning() -> RuntimeTuningConfig {
    RUNTIME_TUNING
        .get_or_init(|| RwLock::new(RuntimeTuningConfig::default()))
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

pub fn set_runtime_tuning(cfg: RuntimeTuningConfig) {
    *RUNTIME_TUNING
        .get_or_init(|| RwLock::new(RuntimeTuningConfig::default()))
        .write()
        .unwrap_or_else(|p| p.into_inner()) = cfg;
}

// ── Shared Wire Types ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonMediaCapabilities {
    pub rust_webrtc: bool,
    pub hevc_webrtc: bool,
    pub opus_audio: bool,
    pub direct_ws: bool,
    pub browser_media: bool,
    pub input_fast_path: bool,
    pub relay_mux: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonCapabilities {
    #[serde(default)]
    pub targeted_recording: bool,
    #[serde(default)]
    pub studio_recording: bool,
    #[serde(default)]
    pub studio_cursor_events: bool,
    #[serde(default)]
    pub studio_application_audio: bool,
    /// Targeted video passes through the same privacy policy as preview.
    #[serde(default)]
    pub protected_recording: bool,
    #[serde(default)]
    pub pointer_shape: bool,
    #[serde(default)]
    pub background_input: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<DaemonMediaCapabilities>,
    #[serde(default)]
    pub blackout_zones: bool,
    #[serde(default)]
    pub live_annotations: bool,
    #[serde(default)]
    pub global_kill_switch: bool,
    #[serde(default)]
    pub ai_vision_tap: bool,
    #[serde(default)]
    pub scoped_vision_frames: bool,
    #[serde(default)]
    pub ax_prune_v2: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonHelloResult {
    pub version: String,
    pub protocol_version: u32,
    pub platform: String,
    pub arch: String,
    pub encoders: Vec<String>,
    pub capabilities: DaemonCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsStatusResult {
    pub accessibility: bool,
    #[serde(rename = "screen_recording")]
    pub screen_recording: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub restart_required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetSummary {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub detail: Option<String>,
    pub app_name: Option<String>,
    pub pid: Option<i64>,
    pub window_id: Option<u64>,
    pub display_id: Option<u32>,
    pub bounds: TargetBounds,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pixel_scale: Option<f64>,
    pub space_id: Option<u64>,
    pub on_current_space: Option<bool>,
    pub background_capable: bool,
    pub geometry_epoch: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputPointerParams {
    pub target_id: String,
    #[serde(default)]
    pub preserve_host_pointer: bool,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub actor_id: Option<String>,
    #[serde(default)]
    pub actor_kind: Option<String>,
    pub geometry_epoch: u32,
    #[serde(default)]
    pub expected_pid: Option<i64>,
    #[serde(default)]
    pub expected_width: Option<f64>,
    #[serde(default)]
    pub expected_height: Option<f64>,
    pub action: String,
    pub nx: f64,
    pub ny: f64,
    #[serde(default)]
    pub button: Option<String>,
    #[serde(default)]
    pub click_count: Option<u8>,
    #[serde(default)]
    pub dx: Option<f64>,
    #[serde(default)]
    pub dy: Option<f64>,
    #[serde(default)]
    pub to_nx: Option<f64>,
    #[serde(default)]
    pub to_ny: Option<f64>,
    #[serde(default)]
    pub smooth: Option<bool>,
    #[serde(default)]
    pub modifiers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputKeyParams {
    pub target_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub actor_kind: Option<String>,
    pub op: String,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub repeat: Option<bool>,
    #[serde(default)]
    pub keys: Option<Vec<String>>,
    #[serde(default)]
    pub modifiers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputTextParams {
    pub target_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub actor_kind: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorHitTestParams {
    #[serde(default)]
    pub target_id: Option<String>,
    pub nx: f64,
    pub ny: f64,
    #[serde(default)]
    pub geometry_epoch: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedRect {
    pub nx: f64,
    pub ny: f64,
    pub nw: f64,
    pub nh: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorHitTestResult {
    pub shape: String,
    pub role: String,
    pub element_rect: Option<NormalizedRect>,
    pub interactive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolParams {
    pub name: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetsChangedPayload {
    pub targets: Vec<TargetSummary>,
    pub geometry_epoch: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorPoseNotifyPayload {
    pub session_id: String,
    pub actor_id: String,
    pub actor_kind: String,
    pub nx: f64,
    pub ny: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen_y: Option<f64>,
    pub rotation_rad: f64,
    pub action: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcNotification {
    pub method: String,
    pub params: Value,
}

#[derive(Debug, Clone)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn invalid_params(msg: impl Into<String>) -> Self {
        Self {
            code: -32602,
            message: msg.into(),
            data: None,
        }
    }

    pub fn method_not_found(method: &str) -> Self {
        Self {
            code: -32601,
            message: format!("Method not found: {method}"),
            data: None,
        }
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            code: -32603,
            message: msg.into(),
            data: None,
        }
    }

    pub fn stale_geometry_epoch(expected: u32, received: u32) -> Self {
        Self {
            code: -32001,
            message: format!("stale_geometry_epoch: expected {expected}, received {received}"),
            data: Some(json!({
                "code": "stale_geometry_epoch",
                "expectedEpoch": expected,
                "receivedEpoch": received,
            })),
        }
    }

    pub fn stale_frame_nack(nack: &crate::ai_vision::StaleFrameNack) -> Self {
        Self {
            code: -32009,
            message: nack.to_string(),
            data: Some(json!({
                "code": "stale_frame_nack",
                "observedFrameSeq": nack.observed_frame_seq,
                "latestFrameSeq": nack.latest_frame_seq,
                "expectedGeometryEpoch": nack.expected_geometry_epoch,
                "currentGeometryEpoch": nack.current_geometry_epoch,
                "reason": nack.reason,
            })),
        }
    }

    pub fn password_field_blocked(reason: impl Into<String>) -> Self {
        let reason_str = reason.into();
        Self {
            code: -32010,
            message: format!("password_field_blocked: {reason_str}"),
            data: Some(json!({
                "code": "password_field_blocked",
                "reason": reason_str,
            })),
        }
    }
}

// ── Backend Trait (implemented by `ramulus-computer` daemon) ─────────────────

#[async_trait]
pub trait IpcV2Backend: Send + Sync {
    fn configure_cursor(&self, _session: &str, _settings: Option<crate::cursor_events::CursorPresentation>) {}
    async fn hello(&self) -> DaemonHelloResult;
    async fn configure(&self, params: Value) -> Result<Value, RpcError>;
    async fn permissions_status(&self) -> PermissionsStatusResult;
    async fn permissions_request(&self) -> Result<PermissionsStatusResult, RpcError>;
    async fn targets_list(&self) -> Result<Vec<TargetSummary>, RpcError>;
    async fn resolve_target_bounds(&self, target_id: Option<&str>) -> Result<(TargetBounds, u32), RpcError>;
    async fn display_windows(&self, _display_id: u32) -> Result<Value, RpcError> {
        Ok(serde_json::json!({ "windows": [] }))
    }
    async fn display_move_window(&self, _display_id: u32, _pid: i32, _window_id: u32) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("display.move_window"))
    }
    async fn display_launch(
        &self,
        _display_id: u32,
        _app: Option<&str>,
        _url: Option<&str>,
    ) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("display.launch"))
    }
    async fn display_curtain(&self, display_id: u32, _active: bool) -> Result<Value, RpcError> {
        Ok(serde_json::json!({ "displayId": display_id, "active": false, "supported": false }))
    }
    async fn clipboard_read_rich(&self, _include_image: bool) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("clipboard.read"))
    }
    async fn clipboard_write_rich(
        &self,
        _text: Option<String>,
        _image_base64: Option<String>,
        _file_path: Option<String>,
    ) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("clipboard.write"))
    }
    async fn input_pointer(&self, params: InputPointerParams) -> Result<Value, RpcError>;
    async fn input_key(&self, params: InputKeyParams) -> Result<Value, RpcError>;
    async fn input_text(&self, params: InputTextParams) -> Result<Value, RpcError>;
    async fn call_agent_tool(&self, params: AgentToolParams) -> Result<Value, RpcError>;

    // ── Rust Media Engine Control Plane RPCs ──

    async fn media_rtc_offer(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.rtc.offer"))
    }
    async fn media_rtc_ice(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.rtc.ice"))
    }
    async fn media_rtc_close(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.rtc.close"))
    }
    async fn media_rtc_send_control(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.rtc.send_control"))
    }
    async fn media_session_revoke(&self, _params: Value) -> Result<Value, RpcError> {
        Ok(serde_json::json!({ "closedPeers": 0 }))
    }
    async fn media_device_revoke(&self, _params: Value) -> Result<Value, RpcError> {
        Ok(serde_json::json!({ "closedPeers": 0 }))
    }
    async fn media_direct_configure(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.direct.configure"))
    }
    async fn media_ticket_register(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.ticket.register"))
    }
    async fn media_ticket_revoke(&self, _params: Value) -> Result<Value, RpcError> {
        Ok(serde_json::json!({ "revoked": false }))
    }
    async fn media_direct_send_control(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.direct.send_control"))
    }
    async fn media_browser_open(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.browser.open"))
    }
    async fn media_browser_reconfigure(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.browser.reconfigure"))
    }
    async fn media_browser_close(&self, _params: Value) -> Result<Value, RpcError> {
        Ok(serde_json::json!({ "closed": false }))
    }
    async fn media_lease_sync(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.lease.sync"))
    }
    async fn media_lease_revoke(&self, _params: Value) -> Result<Value, RpcError> {
        Ok(serde_json::json!({ "revoked": false }))
    }
    async fn media_relay_configure(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.relay.configure"))
    }
    async fn media_relay_status(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("media.relay.status"))
    }

    // ── Dual-Mode Live Privacy, Overlay Annotations, AI Vision & Atomic Observe ──

    async fn privacy_blackout_sync(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("privacy.blackout.sync"))
    }
    async fn overlay_annotations_upsert(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("overlay.annotations.upsert"))
    }
    async fn overlay_annotations_clear(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("overlay.annotations.clear"))
    }
    async fn ai_vision_frame(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("ai.vision.frame"))
    }
    async fn live_act_and_observe(&self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("live.act_and_observe"))
    }
}

// ── Server Hub ────────────────────────────────────────────────────────────────

const POSE_THROTTLE_INTERVAL: std::time::Duration = std::time::Duration::from_micros(16_666);
const SESSION_INPUT_QUEUE_CAPACITY: usize = 128;
const SESSION_INPUT_IDLE_TTL: std::time::Duration = std::time::Duration::from_secs(30);
const MAX_CONCURRENT_HIT_TESTS: usize = 2;

struct PendingPose {
    session_id: String,
    actor_id: String,
    actor_kind: String,
    nx: f64,
    ny: f64,
    screen_x: Option<f64>,
    screen_y: Option<f64>,
    rotation_rad: f64,
    action: String,
    generation: u64,
}

#[derive(Debug)]
pub enum SessionInputKind {
    Pointer(InputPointerParams),
    Key(InputKeyParams),
    Text(InputTextParams),
}

struct SessionInputOp {
    kind: SessionInputKind,
    reply_tx: oneshot::Sender<Result<Value, RpcError>>,
}

struct SessionInputQueue {
    items: std::sync::Mutex<VecDeque<SessionInputOp>>,
    notify: Notify,
}

impl SessionInputQueue {
    fn new() -> Self {
        Self {
            items: std::sync::Mutex::new(VecDeque::new()),
            notify: Notify::new(),
        }
    }

    fn enqueue(&self, op: SessionInputOp) -> Result<(), RpcError> {
        let mut q = self.items.lock().unwrap_or_else(|p| p.into_inner());
        // Coalesce back-to-back pure pointer moves for the same target & actor so
        // rapid 120Hz mouse motion never builds latency ahead of clicks/keys.
        if let SessionInputKind::Pointer(ref incoming) = op.kind {
            if incoming.action == "move" {
                let can_coalesce = matches!(
                    q.back(),
                    Some(SessionInputOp {
                        kind: SessionInputKind::Pointer(prev),
                        ..
                    }) if prev.action == "move"
                        && prev.target_id == incoming.target_id
                        && prev.actor_id == incoming.actor_id
                        && prev.preserve_host_pointer == incoming.preserve_host_pointer
                );
                if can_coalesce {
                    if let Some(superseded) = q.pop_back() {
                        let _ = superseded
                            .reply_tx
                            .send(Ok(json!({ "ok": true, "action": "move", "coalesced": true })));
                    }
                }
            }
        }
        if q.len() >= SESSION_INPUT_QUEUE_CAPACITY {
            return Err(RpcError::internal("session input queue overloaded"));
        }
        q.push_back(op);
        drop(q);
        self.notify.notify_one();
        Ok(())
    }
}

pub struct IpcV2Server {
    backend: Arc<dyn IpcV2Backend>,
    stream_engine: Arc<StreamEngine>,
    notify_tx: broadcast::Sender<RpcNotification>,
    pose_seq: AtomicU64,
    pose_last_emit: std::sync::Mutex<HashMap<(String, String), std::time::Instant>>,
    pose_pending: Arc<std::sync::Mutex<HashMap<(String, String), PendingPose>>>,
    pose_generation: AtomicU64,
    input_queues: std::sync::Mutex<HashMap<String, Arc<SessionInputQueue>>>,
    hit_test_semaphore: Arc<Semaphore>,
}

impl IpcV2Server {
    pub fn new(backend: Arc<dyn IpcV2Backend>, stream_engine: Arc<StreamEngine>) -> Arc<Self> {
        let (notify_tx, _) = broadcast::channel(512);
        let server = Arc::new(Self {
            backend,
            stream_engine: Arc::clone(&stream_engine),
            notify_tx: notify_tx.clone(),
            pose_seq: AtomicU64::new(1),
            pose_last_emit: std::sync::Mutex::new(HashMap::new()),
            pose_pending: Arc::new(std::sync::Mutex::new(HashMap::new())),
            pose_generation: AtomicU64::new(1),
            input_queues: std::sync::Mutex::new(HashMap::new()),
            hit_test_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_HIT_TESTS)),
        });

        // Bridge StreamEngine events (`stream.stats`, `damage.event`) into JSON-RPC notify.
        let mut engine_rx = stream_engine.subscribe_events();
        let tx_clone = notify_tx;
        tokio::spawn(async move {
            loop {
                match engine_rx.recv().await {
                    Ok(StreamEngineEvent::Stats(stats)) => {
                        let _ = tx_clone.send(RpcNotification {
                            method: "stream.stats".to_owned(),
                            params: serde_json::to_value(stats).unwrap_or(Value::Null),
                        });
                    }
                    Ok(StreamEngineEvent::Damage(damage)) => {
                        let _ = tx_clone.send(RpcNotification {
                            method: "damage.event".to_owned(),
                            params: serde_json::to_value(damage).unwrap_or(Value::Null),
                        });
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });

        server
    }

    pub fn stream_engine(&self) -> &Arc<StreamEngine> {
        &self.stream_engine
    }

    pub fn emit_notification(&self, method: &str, params: Value) {
        let _ = self.notify_tx.send(RpcNotification {
            method: method.to_owned(),
            params,
        });
    }

    pub fn emit_permissions_changed(&self, status: PermissionsStatusResult) {
        self.emit_notification(
            "permissions.changed",
            serde_json::to_value(status).unwrap_or(Value::Null),
        );
    }

    pub fn emit_targets_changed(&self, targets: Vec<TargetSummary>, geometry_epoch: u32) {
        self.emit_notification(
            "targets.changed",
            serde_json::to_value(TargetsChangedPayload {
                targets,
                geometry_epoch,
            })
            .unwrap_or(Value::Null),
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn emit_cursor_pose(
        &self,
        session_id: &str,
        actor_id: &str,
        actor_kind: &str,
        nx: f64,
        ny: f64,
        rotation_rad: f64,
        action: &str,
    ) {
        self.emit_cursor_pose_with_screen(
            session_id,
            actor_id,
            actor_kind,
            nx,
            ny,
            None,
            None,
            rotation_rad,
            action,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn emit_cursor_pose_with_screen(
        &self,
        session_id: &str,
        actor_id: &str,
        actor_kind: &str,
        nx: f64,
        ny: f64,
        screen_x: Option<f64>,
        screen_y: Option<f64>,
        rotation_rad: f64,
        action: &str,
    ) {
        let seq = self.pose_seq.fetch_add(1, Ordering::Relaxed);
        self.emit_notification(
            "cursor.pose",
            serde_json::to_value(CursorPoseNotifyPayload {
                session_id: session_id.to_owned(),
                actor_id: actor_id.to_owned(),
                actor_kind: actor_kind.to_owned(),
                nx: nx.clamp(0.0, 1.0),
                ny: ny.clamp(0.0, 1.0),
                screen_x: screen_x.filter(|v| v.is_finite()),
                screen_y: screen_y.filter(|v| v.is_finite()),
                rotation_rad: if rotation_rad.is_finite() { rotation_rad } else { 0.0 },
                action: action.to_owned(),
                seq,
            })
            .unwrap_or(Value::Null),
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn emit_cursor_pose_throttled(
        &self,
        session_id: &str,
        actor_id: &str,
        actor_kind: &str,
        nx: f64,
        ny: f64,
        rotation_rad: f64,
        action: &str,
    ) {
        self.emit_cursor_pose_screen_throttled(
            session_id,
            actor_id,
            actor_kind,
            nx,
            ny,
            None,
            None,
            rotation_rad,
            action,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn emit_cursor_pose_screen_throttled(
        &self,
        session_id: &str,
        actor_id: &str,
        actor_kind: &str,
        nx: f64,
        ny: f64,
        screen_x: Option<f64>,
        screen_y: Option<f64>,
        rotation_rad: f64,
        action: &str,
    ) {
        let immediate = action != "move";
        let now = std::time::Instant::now();
        let key = (session_id.to_owned(), actor_id.to_owned());
        let remaining = {
            let last_map = self.pose_last_emit.lock().unwrap_or_else(|p| p.into_inner());
            if !immediate {
                if let Some(prev) = last_map.get(&key) {
                    let elapsed = now.saturating_duration_since(*prev);
                    if elapsed < POSE_THROTTLE_INTERVAL {
                        Some(POSE_THROTTLE_INTERVAL - elapsed)
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some(wait) = remaining {
            // Trailing-edge flush: keep the latest resting move so fast mouse stops
            // never leave remote overlays parked at an earlier intermediate point.
            let gen = self.pose_generation.fetch_add(1, Ordering::Relaxed);
            let should_spawn = {
                let mut pending = self.pose_pending.lock().unwrap_or_else(|p| p.into_inner());
                let already_scheduled = pending.contains_key(&key);
                pending.insert(
                    key.clone(),
                    PendingPose {
                        session_id: session_id.to_owned(),
                        actor_id: actor_id.to_owned(),
                        actor_kind: actor_kind.to_owned(),
                        nx,
                        ny,
                        screen_x,
                        screen_y,
                        rotation_rad,
                        action: action.to_owned(),
                        generation: gen,
                    },
                );
                !already_scheduled
            };
            if should_spawn {
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    let pending_map = Arc::clone(&self.pose_pending);
                    let notify_tx = self.notify_tx.clone();
                    handle.spawn(async move {
                        tokio::time::sleep(wait).await;
                        let item = {
                            let mut pending = pending_map.lock().unwrap_or_else(|p| p.into_inner());
                            pending.remove(&key)
                        };
                        if let Some(p) = item {
                            let _ = notify_tx.send(RpcNotification {
                                method: "cursor.pose".to_owned(),
                                params: serde_json::to_value(CursorPoseNotifyPayload {
                                    session_id: p.session_id,
                                    actor_id: p.actor_id,
                                    actor_kind: p.actor_kind,
                                    nx: p.nx.clamp(0.0, 1.0),
                                    ny: p.ny.clamp(0.0, 1.0),
                                    screen_x: p.screen_x.filter(|v| v.is_finite()),
                                    screen_y: p.screen_y.filter(|v| v.is_finite()),
                                    rotation_rad: if p.rotation_rad.is_finite() {
                                        p.rotation_rad
                                    } else {
                                        0.0
                                    },
                                    action: p.action,
                                    seq: p.generation,
                                })
                                .unwrap_or(Value::Null),
                            });
                        }
                    });
                }
            }
            return;
        }

        // Cancel any older pending trailing move before emitting an immediate/new pose.
        self.pose_pending.lock().unwrap_or_else(|p| p.into_inner()).remove(&key);
        {
            let mut last_map = self.pose_last_emit.lock().unwrap_or_else(|p| p.into_inner());
            if last_map.len() > 256 {
                last_map.retain(|_, ts| now.saturating_duration_since(*ts) < std::time::Duration::from_secs(60));
            }
            last_map.insert(key, now);
        }
        self.emit_cursor_pose_with_screen(
            session_id,
            actor_id,
            actor_kind,
            nx,
            ny,
            screen_x,
            screen_y,
            rotation_rad,
            action,
        );
    }

    pub fn enqueue_session_input_rx(
        self: &Arc<Self>,
        queue_key: String,
        kind: SessionInputKind,
    ) -> Result<oneshot::Receiver<Result<Value, RpcError>>, RpcError> {
        let queue = {
            let mut queues = self.input_queues.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(existing) = queues.get(&queue_key) {
                Arc::clone(existing)
            } else {
                let q = Arc::new(SessionInputQueue::new());
                queues.insert(queue_key.clone(), Arc::clone(&q));
                let srv = Arc::clone(self);
                let q_worker = Arc::clone(&q);
                let key_worker = queue_key.clone();
                tokio::spawn(async move {
                    srv.run_session_input_worker(key_worker, q_worker).await;
                });
                q
            }
        };

        let (reply_tx, reply_rx) = oneshot::channel();
        queue.enqueue(SessionInputOp { kind, reply_tx })?;
        Ok(reply_rx)
    }

    async fn enqueue_session_input(
        self: &Arc<Self>,
        queue_key: String,
        kind: SessionInputKind,
    ) -> Result<Value, RpcError> {
        let reply_rx = self.enqueue_session_input_rx(queue_key, kind)?;
        reply_rx
            .await
            .unwrap_or_else(|_| Err(RpcError::internal("session input worker terminated")))
    }

    fn try_enqueue_ordered_input(
        self: &Arc<Self>,
        method: &str,
        params: &Value,
    ) -> Option<Result<oneshot::Receiver<Result<Value, RpcError>>, RpcError>> {
        match method {
            "input.pointer" => Some(
                serde_json::from_value::<InputPointerParams>(params.clone())
                    .map_err(|e| RpcError::invalid_params(format!("invalid input.pointer params: {e}")))
                    .and_then(|pointer| {
                        let queue_key = pointer
                            .session_id
                            .clone()
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| pointer.target_id.clone());
                        self.enqueue_session_input_rx(queue_key, SessionInputKind::Pointer(pointer))
                    }),
            ),
            "input.key" => Some(
                serde_json::from_value::<InputKeyParams>(params.clone())
                    .map_err(|e| RpcError::invalid_params(format!("invalid input.key params: {e}")))
                    .and_then(|key_params| {
                        let queue_key = key_params
                            .session_id
                            .clone()
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| key_params.target_id.clone());
                        self.enqueue_session_input_rx(queue_key, SessionInputKind::Key(key_params))
                    }),
            ),
            "input.text" => Some(
                serde_json::from_value::<InputTextParams>(params.clone())
                    .map_err(|e| RpcError::invalid_params(format!("invalid input.text params: {e}")))
                    .and_then(|text_params| {
                        let queue_key = text_params
                            .session_id
                            .clone()
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| text_params.target_id.clone());
                        self.enqueue_session_input_rx(queue_key, SessionInputKind::Text(text_params))
                    }),
            ),
            _ => None,
        }
    }

    async fn run_session_input_worker(self: Arc<Self>, queue_key: String, queue: Arc<SessionInputQueue>) {
        loop {
            let next_op = {
                let mut items = queue.items.lock().unwrap_or_else(|p| p.into_inner());
                items.pop_front()
            };
            let Some(op) = next_op else {
                if tokio::time::timeout(SESSION_INPUT_IDLE_TTL, queue.notify.notified())
                    .await
                    .is_err()
                {
                    let mut queues = self.input_queues.lock().unwrap_or_else(|p| p.into_inner());
                    let is_empty = queue.items.lock().unwrap_or_else(|p| p.into_inner()).is_empty();
                    if is_empty {
                        if let Some(current) = queues.get(&queue_key) {
                            if Arc::ptr_eq(current, &queue) {
                                queues.remove(&queue_key);
                            }
                        }
                        break;
                    }
                }
                continue;
            };

            let outcome = match op.kind {
                SessionInputKind::Pointer(pointer) => {
                    let session_id = pointer.session_id.clone().unwrap_or_else(|| "default".into());
                    let actor_id = pointer
                        .actor_id
                        .clone()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| session_id.clone());
                    let actor_kind = match pointer.actor_kind.as_deref() {
                        Some("agent") => "agent",
                        Some("human") | Some("local-operator") | Some("browser") | Some("device") => "human",
                        Some(other) if !other.is_empty() => other,
                        _ => "human",
                    }
                    .to_owned();
                    let nx = pointer.nx;
                    let ny = pointer.ny;
                    let action_label = match pointer.action.as_str() {
                        "down" | "click" | "double_click" | "right_click" => "click",
                        "drag" => "drag",
                        _ => "move",
                    };
                    match self.backend.input_pointer(pointer).await {
                        Ok(result) => {
                            self.emit_cursor_pose_throttled(
                                &session_id,
                                &actor_id,
                                &actor_kind,
                                nx,
                                ny,
                                0.0,
                                action_label,
                            );
                            Ok(result)
                        }
                        Err(err) => Err(err),
                    }
                }
                SessionInputKind::Key(key_params) => self.backend.input_key(key_params).await,
                SessionInputKind::Text(text_params) => self.backend.input_text(text_params).await,
            };
            let _ = op.reply_tx.send(outcome);
        }
    }

    pub async fn dispatch_rpc(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        targets_subscribed: &AtomicBool,
    ) -> Result<Value, RpcError> {
        match method {
            "daemon.hello" => {
                let res = self.backend.hello().await;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
            "daemon.configure" => {
                apply_core_daemon_configure(&params)?;
                if let Some(idle_s) = params
                    .get("idleEncoderReleaseS")
                    .or_else(|| params.get("idle_encoder_release_s"))
                    .and_then(Value::as_u64)
                {
                    self.stream_engine.set_default_idle_encoder_release_s(idle_s);
                }
                if let Some(excl) = params
                    .get("captureExclusion")
                    .or_else(|| params.get("capture_exclusion"))
                    .and_then(Value::as_bool)
                {
                    self.stream_engine.set_default_capture_exclusion(excl);
                }
                self.backend.configure(params).await
            }
            "permissions.status" => {
                let res = self.backend.permissions_status().await;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
            "permissions.request" => {
                let res = self.backend.permissions_request().await?;
                self.emit_permissions_changed(res.clone());
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
            "targets.list" => {
                let mut targets = self.backend.targets_list().await?;
                let geometry_epoch = targets.iter().map(|t| t.geometry_epoch).max().unwrap_or(0);
                if let Some(app_filter) = params.get("app").and_then(Value::as_str) {
                    let q = app_filter.to_ascii_lowercase();
                    targets.retain(|t| {
                        t.app_name
                            .as_deref()
                            .is_some_and(|a| a.to_ascii_lowercase().contains(&q))
                            || t.label.to_ascii_lowercase().contains(&q)
                    });
                }
                if let Some(did) = params
                    .get("displayId")
                    .or_else(|| params.get("display_id"))
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                {
                    targets.retain(|t| t.display_id == Some(did));
                }
                Ok(json!({ "targets": targets, "geometryEpoch": geometry_epoch }))
            }
            "targets.subscribe" => {
                targets_subscribed.store(true, Ordering::Release);
                let targets = self.backend.targets_list().await?;
                let epoch = targets.iter().map(|t| t.geometry_epoch).max().unwrap_or(0);
                Ok(json!({ "subscribed": true, "targets": targets, "geometryEpoch": epoch }))
            }
            "display.windows" => {
                let display_id = params
                    .get("displayId")
                    .or_else(|| params.get("display_id"))
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| RpcError::invalid_params("displayId is required"))?;
                self.backend.display_windows(display_id).await
            }
            "display.move_window" => {
                let display_id = params
                    .get("displayId")
                    .or_else(|| params.get("display_id"))
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| RpcError::invalid_params("displayId is required"))?;
                let pid = params
                    .get("pid")
                    .and_then(Value::as_i64)
                    .and_then(|v| i32::try_from(v).ok())
                    .ok_or_else(|| RpcError::invalid_params("pid is required"))?;
                let window_id = params
                    .get("windowId")
                    .or_else(|| params.get("window_id"))
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| RpcError::invalid_params("windowId is required"))?;
                self.backend.display_move_window(display_id, pid, window_id).await
            }
            "display.launch" => {
                let display_id = params
                    .get("displayId")
                    .or_else(|| params.get("display_id"))
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| RpcError::invalid_params("displayId is required"))?;
                let app = params.get("app").and_then(Value::as_str);
                let url = params.get("url").and_then(Value::as_str);
                if app.is_none() && url.is_none() {
                    return Err(RpcError::invalid_params("app or url is required"));
                }
                self.backend.display_launch(display_id, app, url).await
            }
            "display.curtain" => {
                let display_id = params
                    .get("displayId")
                    .or_else(|| params.get("display_id"))
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| RpcError::invalid_params("displayId is required"))?;
                let active = params.get("active").and_then(Value::as_bool).unwrap_or(false);
                self.backend.display_curtain(display_id, active).await
            }
            "clipboard.read" => {
                let include_image = params
                    .get("includeImage")
                    .or_else(|| params.get("include_image"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                self.backend.clipboard_read_rich(include_image).await
            }
            "clipboard.write" => {
                let text = params.get("text").and_then(Value::as_str).map(str::to_owned);
                let image_base64 = params
                    .get("imageBase64")
                    .or_else(|| params.get("image_base64"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let file_path = params
                    .get("filePath")
                    .or_else(|| params.get("file_path"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                self.backend.clipboard_write_rich(text, image_base64, file_path).await
            }
            "stream.open" => {
                let open_params: StreamOpenParams = serde_json::from_value(params)
                    .map_err(|e| RpcError::invalid_params(format!("invalid stream.open params: {e}")))?;
                let info: StreamOpenInfo = self
                    .stream_engine
                    .open_stream(open_params)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(info).map_err(|e| RpcError::internal(e.to_string()))
            }
            "stream.reconfigure" => {
                let stream_id = params
                    .get("streamId")
                    .or_else(|| params.get("stream_id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("streamId is required"))?
                    .to_owned();
                let update: StreamConfigUpdate = serde_json::from_value(params)
                    .map_err(|e| RpcError::invalid_params(format!("invalid stream.reconfigure params: {e}")))?;
                self.stream_engine
                    .reconfigure(&stream_id, update)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
            "stream.request_idr" => {
                let stream_id = params
                    .get("streamId")
                    .or_else(|| params.get("stream_id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("streamId is required"))?;
                self.stream_engine
                    .request_idr(stream_id)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
            "stream.close" => {
                let stream_id = params
                    .get("streamId")
                    .or_else(|| params.get("stream_id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("streamId is required"))?;
                let closed = self
                    .stream_engine
                    .close_stream(stream_id)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "closed": closed }))
            }
            "input.pointer" => {
                if has_live_observe_envelope(&params) {
                    return self.backend.live_act_and_observe(params).await;
                }
                let pointer: InputPointerParams = serde_json::from_value(params)
                    .map_err(|e| RpcError::invalid_params(format!("invalid input.pointer params: {e}")))?;
                let queue_key = pointer
                    .session_id
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| pointer.target_id.clone());
                self.enqueue_session_input(queue_key, SessionInputKind::Pointer(pointer))
                    .await
            }
            "input.key" => {
                if has_live_observe_envelope(&params) {
                    return self.backend.live_act_and_observe(params).await;
                }
                let key_params: InputKeyParams = serde_json::from_value(params)
                    .map_err(|e| RpcError::invalid_params(format!("invalid input.key params: {e}")))?;
                let queue_key = key_params
                    .session_id
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| key_params.target_id.clone());
                self.enqueue_session_input(queue_key, SessionInputKind::Key(key_params))
                    .await
            }
            "input.text" => {
                if has_live_observe_envelope(&params) {
                    return self.backend.live_act_and_observe(params).await;
                }
                let text_params: InputTextParams = serde_json::from_value(params)
                    .map_err(|e| RpcError::invalid_params(format!("invalid input.text params: {e}")))?;
                let queue_key = text_params
                    .session_id
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| text_params.target_id.clone());
                self.enqueue_session_input(queue_key, SessionInputKind::Text(text_params))
                    .await
            }
            "cursor.hit_test" => {
                let hit_params: CursorHitTestParams = serde_json::from_value(params)
                    .map_err(|e| RpcError::invalid_params(format!("invalid cursor.hit_test params: {e}")))?;
                let _permit = self
                    .hit_test_semaphore
                    .acquire()
                    .await
                    .map_err(|_| RpcError::internal("cursor.hit_test semaphore closed"))?;
                let (bounds, _) = self
                    .backend
                    .resolve_target_bounds(hit_params.target_id.as_deref())
                    .await?;
                let nx = hit_params.nx;
                let ny = hit_params.ny;
                // Run synchronous OS Accessibility hit-testing on the blocking pool so
                // slow target apps never stall Tokio video streaming or RPC dispatch.
                let res = tokio::task::spawn_blocking(move || perform_zero_warp_hit_test(&bounds, nx, ny))
                    .await
                    .map_err(|e| RpcError::internal(format!("cursor.hit_test task failed: {e}")))?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
            "agent.tool" => {
                let tool_params: AgentToolParams = serde_json::from_value(params)
                    .map_err(|e| RpcError::invalid_params(format!("invalid agent.tool params: {e}")))?;
                self.backend.call_agent_tool(tool_params).await
            }
            "media.rtc.offer" => self.backend.media_rtc_offer(params).await,
            "media.rtc.ice" => self.backend.media_rtc_ice(params).await,
            "media.rtc.close" => self.backend.media_rtc_close(params).await,
            "media.rtc.send_control" => self.backend.media_rtc_send_control(params).await,
            "media.session.revoke" => self.backend.media_session_revoke(params).await,
            "media.device.revoke" => self.backend.media_device_revoke(params).await,
            "media.direct.configure" => self.backend.media_direct_configure(params).await,
            "media.ticket.register" => self.backend.media_ticket_register(params).await,
            "media.ticket.revoke" => self.backend.media_ticket_revoke(params).await,
            "media.direct.send_control" => self.backend.media_direct_send_control(params).await,
            "media.browser.open" => self.backend.media_browser_open(params).await,
            "media.browser.reconfigure" => self.backend.media_browser_reconfigure(params).await,
            "media.browser.close" => self.backend.media_browser_close(params).await,
            "media.lease.sync" => self.backend.media_lease_sync(params).await,
            "media.lease.revoke" => self.backend.media_lease_revoke(params).await,
            "media.relay.configure" => self.backend.media_relay_configure(params).await,
            "media.relay.status" => self.backend.media_relay_status(params).await,
            "privacy.blackout.sync" => self.backend.privacy_blackout_sync(params).await,
            "overlay.annotations.upsert" => self.backend.overlay_annotations_upsert(params).await,
            "overlay.annotations.clear" => self.backend.overlay_annotations_clear(params).await,
            "ai.vision.frame" => self.backend.ai_vision_frame(params).await,
            "live.act_and_observe" => self.backend.live_act_and_observe(params).await,
            _ => Err(RpcError::method_not_found(method)),
        }
    }
}

/// Returns true when an `input.{pointer,key,text}` RPC carries frame-anchor
/// validation or post-action observation directives and should route through
/// atomic `live_act_and_observe`.
fn has_live_observe_envelope(params: &Value) -> bool {
    params.get("observedFrameSeq").is_some()
        || params.get("observed_frame_seq").is_some()
        || params.get("expectedGeometryEpoch").is_some()
        || params.get("expected_geometry_epoch").is_some()
        || params.get("observeAfter").is_some()
        || params.get("observe_after").is_some()
}

/// Apply Host-pushed `daemon.configure` settings into in-memory core stores
/// (eliminating `~/.cua-driver/config.json` dependency).
pub fn apply_core_daemon_configure(params: &Value) -> Result<(), RpcError> {
    let mut tuning = runtime_tuning();
    if let Some(v) = params
        .get("keyGapMs")
        .or_else(|| params.get("key_gap_ms"))
        .and_then(Value::as_u64)
    {
        tuning.key_gap_ms = v.clamp(2, 100);
        crate::key_pacing::set_configured_key_gap_ms(Some(tuning.key_gap_ms));
    }
    if let Some(v) = params
        .get("mousePrimerMs")
        .or_else(|| params.get("mouse_primer_ms"))
        .and_then(Value::as_u64)
    {
        tuning.mouse_primer_ms = v.min(200);
        crate::input_pacing::set_configured_mouse_primer_ms(Some(tuning.mouse_primer_ms));
    }
    if let Some(v) = params
        .get("clickGapMs")
        .or_else(|| params.get("click_gap_ms"))
        .and_then(Value::as_u64)
    {
        tuning.click_gap_ms = v.min(200);
        crate::input_pacing::set_configured_click_gap_ms(Some(tuning.click_gap_ms));
    }
    if let Some(v) = params
        .get("multiClickGapMs")
        .or_else(|| params.get("multi_click_gap_ms"))
        .and_then(Value::as_u64)
    {
        crate::input_pacing::set_configured_multi_click_gap_ms(Some(v.min(200)));
    }
    if let Some(v) = params
        .get("webkitSettleMs")
        .or_else(|| params.get("webkit_settle_ms"))
        .and_then(Value::as_u64)
    {
        crate::input_pacing::set_configured_webkit_settle_ms(Some(v.min(5000)));
    }
    if let Some(v) = params
        .get("windowChangeTimeoutMs")
        .or_else(|| params.get("window_change_timeout_ms"))
        .and_then(Value::as_u64)
    {
        crate::window_observation::set_configured_timeout_ms(Some(v));
    }
    if let Some(v) = params
        .get("windowChangePollMs")
        .or_else(|| params.get("window_change_poll_ms"))
        .and_then(Value::as_u64)
    {
        crate::window_observation::set_configured_poll_ms(Some(v));
    }
    if let Some(v) = params
        .get("typeBatchUnits")
        .or_else(|| params.get("type_batch_units"))
        .and_then(Value::as_u64)
    {
        tuning.type_batch_units = (v as usize).clamp(1, 128);
    }
    if let Some(v) = params
        .get("idleEncoderReleaseS")
        .or_else(|| params.get("idle_encoder_release_s"))
        .and_then(Value::as_u64)
    {
        tuning.idle_encoder_release_s = v.clamp(1, 600);
    }
    if let Some(v) = params
        .get("captureExclusion")
        .or_else(|| params.get("capture_exclusion"))
        .and_then(Value::as_bool)
    {
        tuning.capture_exclusion = v;
    }
    if let Some(arr) = params
        .get("accentRgb")
        .or_else(|| params.get("accent_rgb"))
        .and_then(Value::as_array)
    {
        if arr.len() == 3 {
            let r = arr[0].as_u64().unwrap_or(47).min(255) as u8;
            let g = arr[1].as_u64().unwrap_or(107).min(255) as u8;
            let b = arr[2].as_u64().unwrap_or(85).min(255) as u8;
            tuning.accent_rgb = Some([r, g, b]);
        }
    }
    set_runtime_tuning(tuning);

    if let Some(fast) = params
        .get("fastPath")
        .or_else(|| params.get("fast_path"))
        .and_then(Value::as_str)
    {
        if let Some(mode) = crate::fast_path::FastPathMode::parse(fast) {
            crate::fast_path::set_mode(mode);
        }
    }
    let mut max_el_override: Option<Option<usize>> = None;
    let mut max_depth_override: Option<Option<usize>> = None;
    if let Some(v) = params.get("axMaxElements").or_else(|| params.get("ax_max_elements")) {
        if v.is_null() || v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("default")) {
            max_el_override = Some(None);
            let _ = crate::config_file::write_config_key(crate::walk_defaults::MAX_ELEMENTS_KEY, Value::Null);
        } else if let Some(max_el) = v.as_u64() {
            let clamped = (max_el as usize).clamp(0, 50_000);
            max_el_override = Some(Some(clamped));
            let _ = crate::config_file::write_config_key(crate::walk_defaults::MAX_ELEMENTS_KEY, json!(max_el));
        }
    }
    if let Some(v) = params.get("axMaxDepth").or_else(|| params.get("ax_max_depth")) {
        if v.is_null() || v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("default")) {
            max_depth_override = Some(None);
            let _ = crate::config_file::write_config_key(crate::walk_defaults::MAX_DEPTH_KEY, Value::Null);
        } else if let Some(max_depth) = v.as_u64() {
            let clamped = (max_depth as usize).clamp(0, 256);
            max_depth_override = Some(Some(clamped));
            let _ = crate::config_file::write_config_key(crate::walk_defaults::MAX_DEPTH_KEY, json!(max_depth));
        }
    }
    if max_el_override.is_some() || max_depth_override.is_some() {
        crate::walk_defaults::set_runtime_overrides(max_el_override, max_depth_override);
    }
    if let Some(obj) = params.as_object() {
        for (k, v) in obj {
            let _ = crate::config_file::write_config_key(k, v.clone());
        }
    }
    Ok(())
}

/// Zero-warp accessibility hit-test at normalized `(nx, ny)` inside `bounds`.
pub fn perform_zero_warp_hit_test(bounds: &TargetBounds, nx: f64, ny: f64) -> CursorHitTestResult {
    let nx = nx.clamp(0.0, 1.0);
    let ny = ny.clamp(0.0, 1.0);
    let sx = bounds.x + nx * bounds.width;
    let sy = bounds.y + ny * bounds.height;

    let Some(backend) = pointer_shape_backend() else {
        return CursorHitTestResult {
            shape: "default".into(),
            role: String::new(),
            element_rect: None,
            interactive: false,
        };
    };

    let Some(hit) = backend.hit_test(sx, sy) else {
        return CursorHitTestResult {
            shape: "default".into(),
            role: String::new(),
            element_rect: None,
            interactive: false,
        };
    };

    let shape = system_cursor_shape_name(&hit.shape).to_owned();
    let element_rect = hit.element.and_then(|rect| normalize_rect(&rect, bounds));
    let interactive =
        !matches!(hit.shape, SystemCursorShape::Default | SystemCursorShape::Unknown) || !hit.role.is_empty();

    CursorHitTestResult {
        shape,
        role: hit.role,
        element_rect,
        interactive,
    }
}

fn normalize_rect(rect: &ScreenRect, bounds: &TargetBounds) -> Option<NormalizedRect> {
    if bounds.width <= 0.0 || bounds.height <= 0.0 {
        return None;
    }
    let nx = ((rect.x - bounds.x) / bounds.width).clamp(0.0, 1.0);
    let ny = ((rect.y - bounds.y) / bounds.height).clamp(0.0, 1.0);
    let nw = (rect.width / bounds.width).clamp(0.0, 1.0 - nx);
    let nh = (rect.height / bounds.height).clamp(0.0, 1.0 - ny);
    Some(NormalizedRect { nx, ny, nw, nh })
}

pub fn system_cursor_shape_name(shape: &SystemCursorShape) -> &'static str {
    match shape {
        SystemCursorShape::Default => "default",
        SystemCursorShape::Text => "text",
        SystemCursorShape::VerticalText => "vertical-text",
        SystemCursorShape::Pointer => "pointer",
        SystemCursorShape::Grab => "grab",
        SystemCursorShape::Grabbing => "grabbing",
        SystemCursorShape::Crosshair => "crosshair",
        SystemCursorShape::Wait => "wait",
        SystemCursorShape::Progress => "progress",
        SystemCursorShape::NotAllowed => "not-allowed",
        SystemCursorShape::Resize(ResizeAxis::NorthSouth) => "ns-resize",
        SystemCursorShape::Resize(ResizeAxis::EastWest) => "ew-resize",
        SystemCursorShape::Resize(ResizeAxis::NorthEastSouthWest) => "nesw-resize",
        SystemCursorShape::Resize(ResizeAxis::NorthWestSouthEast) => "nwse-resize",
        SystemCursorShape::Resize(ResizeAxis::All) => "all-scroll",
        SystemCursorShape::Resize(ResizeAxis::Column) => "col-resize",
        SystemCursorShape::Resize(ResizeAxis::Row) => "row-resize",
        SystemCursorShape::Custom { .. } | SystemCursorShape::Unknown => "unknown",
    }
}

// ── Control Frame Codec (`u32_be length` + UTF-8 JSON) ────────────────────────

pub async fn read_control_frame<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err.into()),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > CONTROL_MAX_FRAME_BYTES {
        bail!("invalid V2 control frame length: {len}");
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    Ok(Some(payload))
}

pub async fn write_control_frame<W: AsyncWrite + Unpin>(writer: &mut W, payload: &[u8]) -> Result<()> {
    if payload.len() > CONTROL_MAX_FRAME_BYTES {
        bail!("control frame exceeds max size: {}", payload.len());
    }
    let len = u32::try_from(payload.len())?;
    let mut framed = Vec::with_capacity(4 + payload.len());
    framed.extend_from_slice(&len.to_be_bytes());
    framed.extend_from_slice(payload);
    writer.write_all(&framed).await?;
    writer.flush().await?;
    Ok(())
}

// ── Full-Duplex Control JSON-RPC 2.0 Loop ─────────────────────────────────────

fn id_key(id: &Value) -> String {
    serde_json::to_string(id).unwrap_or_else(|_| "null".to_owned())
}

fn jsonrpc_ok_bytes(id: Value, result: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    }))
    .unwrap_or_default()
}

fn jsonrpc_err_bytes(id: Value, err: RpcError) -> Vec<u8> {
    let mut error_obj = json!({
        "code": err.code,
        "message": err.message,
    });
    if let Some(data) = err.data {
        error_obj["data"] = data;
    }
    serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": error_obj,
    }))
    .unwrap_or_default()
}

fn jsonrpc_notify_bytes(notification: &RpcNotification) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "method": notification.method,
        "params": notification.params,
    }))
    .unwrap_or_default()
}

// An opener cannot issue stream.close until its reply reaches the control
// socket. Carry cleanup ownership through both queue backpressure and writes.
struct ControlReply {
    bytes: Vec<u8>,
    pending_open: Option<(Arc<StreamEngine>, String)>,
}

impl From<Vec<u8>> for ControlReply {
    fn from(bytes: Vec<u8>) -> Self {
        Self {
            bytes,
            pending_open: None,
        }
    }
}

impl Drop for ControlReply {
    fn drop(&mut self) {
        if let Some((engine, stream_id)) = self.pending_open.take() {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = engine.close_stream(&stream_id).await;
                });
            }
        }
    }
}

struct ConnectionCursors {
    backend: Arc<dyn IpcV2Backend>,
    sessions: HashSet<String>,
}

impl ConnectionCursors {
    fn update(&mut self, params: &Value) {
        let Some(session) = params["sessionId"]
            .as_str()
            .filter(|id| id.starts_with("cs-") && id.len() <= 128)
        else {
            return;
        };
        let Ok(settings) =
            serde_json::from_value::<Option<crate::cursor_events::CursorPresentation>>(params["presentation"].clone())
        else {
            return;
        };
        if settings.is_some() {
            if self.sessions.len() >= 256 && !self.sessions.contains(session) {
                return;
            }
            self.sessions.insert(session.to_owned());
        } else if !self.sessions.remove(session) {
            return;
        }
        self.backend.configure_cursor(session, settings);
    }
}

impl Drop for ConnectionCursors {
    fn drop(&mut self) {
        for session in &self.sessions {
            self.backend.configure_cursor(session, None);
        }
    }
}

/// Serve one full-duplex Control JSON-RPC 2.0 connection.
/// `initial_prefix` may hold already-peeked/read bytes from protocol auto-detection.
pub async fn serve_control_connection<S>(server: Arc<IpcV2Server>, stream: S, initial_prefix: Vec<u8>) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (raw_reader, mut writer) = tokio::io::split(stream);
    let mut cursors = ConnectionCursors {
        backend: Arc::clone(&server.backend),
        sessions: HashSet::new(),
    };
    let mut reader = tokio::io::AsyncReadExt::chain(std::io::Cursor::new(initial_prefix), raw_reader);

    let (out_tx, mut out_rx) = mpsc::channel::<ControlReply>(256);
    let targets_subscribed = Arc::new(AtomicBool::new(false));
    let in_flight: Arc<Mutex<HashMap<String, (Value, tokio::task::AbortHandle)>>> =
        Arc::new(Mutex::new(HashMap::new()));

    // Writer task: serializes outgoing responses & server notifications cleanly.
    let writer_task = tokio::spawn(async move {
        while let Some(mut reply) = out_rx.recv().await {
            if write_control_frame(&mut writer, &reply.bytes).await.is_err() {
                break;
            }
            reply.pending_open = None;
        }
    });

    // Notification forwarder task.
    let mut notify_rx = server.notify_tx.subscribe();
    let notify_out = out_tx.clone();
    let notify_targets_flag = Arc::clone(&targets_subscribed);
    let notify_task = tokio::spawn(async move {
        loop {
            match notify_rx.recv().await {
                Ok(notif) => {
                    if notif.method == "targets.changed" && !notify_targets_flag.load(Ordering::Acquire) {
                        continue;
                    }
                    let bytes = jsonrpc_notify_bytes(&notif);
                    if notify_out.send(bytes.into()).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    while let Ok(Some(payload)) = read_control_frame(&mut reader).await {
        let msg: Value = match serde_json::from_slice(&payload) {
            Ok(v) => v,
            Err(err) => {
                let _ = out_tx
                    .send(
                        jsonrpc_err_bytes(
                            Value::Null,
                            RpcError {
                                code: -32700,
                                message: format!("Parse error: {err}"),
                                data: None,
                            },
                        )
                        .into(),
                    )
                    .await;
                continue;
            }
        };

        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
        let id = msg.get("id").cloned();

        // Cancellation notification (`$/cancel` `{ id }`)
        if method == "$/cancel" {
            if let Some(cancel_id) = params.get("id") {
                let key = id_key(cancel_id);
                if let Some((orig_id, handle)) = in_flight.lock().await.remove(&key) {
                    handle.abort();
                    let _ = out_tx
                        .send(
                            jsonrpc_err_bytes(
                                orig_id,
                                RpcError {
                                    code: -32800,
                                    message: "Request cancelled".into(),
                                    data: None,
                                },
                            )
                            .into(),
                        )
                        .await;
                }
            }
            continue;
        }

        let Some(req_id) = id else {
            if method == "cursor.configure" {
                cursors.update(&params);
                continue;
            }
            // A notification cannot receive or later close its new stream.
            if method == "stream.open" {
                continue;
            }
            // One-way notification from client; enqueue ordered input synchronously
            // so wire arrival order is preserved even under pipelining.
            if server.try_enqueue_ordered_input(method, &params).is_some() {
                continue;
            }
            let srv = Arc::clone(&server);
            let m = method.to_owned();
            let flag = Arc::clone(&targets_subscribed);
            tokio::spawn(async move {
                let _ = srv.dispatch_rpc(&m, params, &flag).await;
            });
            continue;
        };

        // Enqueue per-session ordered inputs directly on the read loop before spawning
        // the response waiter so pipelined down/move/up & key sequences can never reorder.
        let ordered_input = server.try_enqueue_ordered_input(method, &params);

        let key = id_key(&req_id);
        let srv = Arc::clone(&server);
        let m = method.to_owned();
        let tx = out_tx.clone();
        let flag = Arc::clone(&targets_subscribed);
        let map = Arc::clone(&in_flight);
        let id_for_task = req_id.clone();
        let key_for_task = key.clone();

        // Hold `in_flight` across `tokio::spawn` + `insert` so an instant RPC can
        // never finish and call `remove()` before its entry exists in the map.
        {
            let mut guard = in_flight.lock().await;
            let handle = tokio::spawn(async move {
                let outcome = match ordered_input {
                    Some(Ok(rx)) => rx
                        .await
                        .unwrap_or_else(|_| Err(RpcError::internal("session input worker terminated"))),
                    Some(Err(err)) => Err(err),
                    None => srv.dispatch_rpc(&m, params, &flag).await,
                };
                // Arm the guard before yielding to a concurrent cancel/disconnect.
                let pending_open = if m == "stream.open" {
                    outcome
                        .as_ref()
                        .ok()
                        .and_then(|v| v["streamId"].as_str())
                        .map(|id| (Arc::clone(&srv.stream_engine), id.to_owned()))
                } else {
                    None
                };
                let reply = ControlReply {
                    bytes: match outcome {
                        Ok(res) => jsonrpc_ok_bytes(id_for_task, res),
                        Err(err) => jsonrpc_err_bytes(id_for_task, err),
                    },
                    pending_open,
                };
                // Keep the request cancellable while the writer queue is full.
                let permit = tx.reserve().await;
                if map.lock().await.remove(&key_for_task).is_some() {
                    if let Ok(permit) = permit {
                        permit.send(reply);
                    }
                }
            });
            guard.insert(key, (req_id, handle.abort_handle()));
        }
    }

    // Abort remaining in-flight tasks on disconnect.
    for (_, (_, handle)) in in_flight.lock().await.drain() {
        handle.abort();
    }
    notify_task.abort();
    drop(out_tx);
    let _ = writer_task.await;
    Ok(())
}

// ── Media Binary Pipe Handler ─────────────────────────────────────────────────

/// Read media channel handshake (`u32_le streamIdLen + utf8 streamId`) and
/// stream raw `[32B RMC2 Header + payload]` frames until disconnect or stream close.
pub async fn serve_media_connection<S>(stream_engine: Arc<StreamEngine>, mut stream: S) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    let mut len_buf = [0u8; 4];
    match stream.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
        Err(err) => return Err(err.into()),
    }
    let id_len = u32::from_le_bytes(len_buf) as usize;
    if id_len == 0 || id_len > MEDIA_HANDSHAKE_MAX_ID_BYTES {
        bail!("invalid media streamId length: {id_len}");
    }
    let mut id_buf = vec![0u8; id_len];
    stream.read_exact(&mut id_buf).await?;
    let stream_id = String::from_utf8(id_buf).map_err(|_| anyhow!("media handshake streamId is not valid UTF-8"))?;

    let mut sub = stream_engine.subscribe(&stream_id).await?;
    while let Some(pkt) = sub.recv().await {
        if let Err(err) = stream.write_all(&pkt.packet_bytes).await {
            tracing::debug!(stream_id = %stream_id, %err, "media pipe write ended");
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stream_engine::{
        decode_frame_header, EncodedCodec, EncodedUnit, NativeVideoSource, VideoSourceConfig, VideoSourceFactory,
        COMPUTER_FRAME_FLAG_KEYFRAME,
    };
    use std::time::Duration;

    #[test]
    fn studio_application_audio_requires_an_explicit_capability() {
        let mut caps: DaemonCapabilities = serde_json::from_value(json!({"studioRecording":true})).unwrap();
        assert!(!caps.studio_application_audio);
        caps.studio_application_audio = true;
        assert_eq!(serde_json::to_value(caps).unwrap()["studioApplicationAudio"], true);
    }

    struct MockBackend {
        epoch: Arc<std::sync::atomic::AtomicU32>,
    }

    #[async_trait]
    impl IpcV2Backend for MockBackend {
        async fn hello(&self) -> DaemonHelloResult {
            DaemonHelloResult {
                version: "0.1.0".into(),
                protocol_version: 2,
                platform: "macos".into(),
                arch: "aarch64".into(),
                encoders: vec!["videotoolbox".into()],
                capabilities: DaemonCapabilities {
                    targeted_recording: true,
                    pointer_shape: true,
                    background_input: true,
                    media: None,
                    ..DaemonCapabilities::default()
                },
            }
        }
        async fn configure(&self, params: Value) -> Result<Value, RpcError> {
            Ok(json!({ "configured": true, "params": params }))
        }
        async fn permissions_status(&self) -> PermissionsStatusResult {
            PermissionsStatusResult {
                accessibility: true,
                screen_recording: true,
                restart_required: false,
            }
        }
        async fn permissions_request(&self) -> Result<PermissionsStatusResult, RpcError> {
            Ok(PermissionsStatusResult {
                accessibility: true,
                screen_recording: true,
                restart_required: false,
            })
        }
        async fn targets_list(&self) -> Result<Vec<TargetSummary>, RpcError> {
            Ok(vec![TargetSummary {
                id: "window:1".into(),
                kind: "window".into(),
                label: "Test".into(),
                detail: None,
                app_name: Some("TestApp".into()),
                pid: Some(100),
                window_id: Some(1),
                display_id: Some(1),
                bounds: TargetBounds {
                    x: 100.0,
                    y: 200.0,
                    width: 1000.0,
                    height: 500.0,
                },
                pixel_scale: None,
                space_id: Some(1),
                on_current_space: Some(true),
                background_capable: true,
                geometry_epoch: self.epoch.load(Ordering::SeqCst),
            }])
        }
        async fn resolve_target_bounds(&self, _target_id: Option<&str>) -> Result<(TargetBounds, u32), RpcError> {
            Ok((
                TargetBounds {
                    x: 100.0,
                    y: 200.0,
                    width: 1000.0,
                    height: 500.0,
                },
                self.epoch.load(Ordering::SeqCst),
            ))
        }
        async fn input_pointer(&self, params: InputPointerParams) -> Result<Value, RpcError> {
            let expected = self.epoch.load(Ordering::Acquire);
            if expected > 0 && expected != params.geometry_epoch {
                return Err(RpcError::stale_geometry_epoch(expected, params.geometry_epoch));
            }
            Ok(json!({ "action": params.action, "ok": true }))
        }
        async fn input_key(&self, params: InputKeyParams) -> Result<Value, RpcError> {
            Ok(json!({ "op": params.op, "ok": true }))
        }
        async fn input_text(&self, params: InputTextParams) -> Result<Value, RpcError> {
            Ok(json!({ "len": params.text.chars().count(), "ok": true }))
        }
        async fn call_agent_tool(&self, params: AgentToolParams) -> Result<Value, RpcError> {
            if params.name == "slow_op" {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Ok(json!({ "tool": params.name }))
        }
    }

    #[derive(Default)]
    struct MockVideoSource {
        fail_stop: bool,
        gate: Option<mpsc::UnboundedSender<PendingStart>>,
        dropped: Option<oneshot::Sender<()>>,
    }

    impl Drop for MockVideoSource {
        fn drop(&mut self) {
            if let Some(done) = self.dropped.take() {
                let _ = done.send(());
            }
        }
    }

    #[async_trait]
    impl NativeVideoSource for MockVideoSource {
        async fn start(&mut self, _config: VideoSourceConfig) -> Result<()> {
            if let Some(tx) = &self.gate {
                let (release, wait) = oneshot::channel();
                let (done, dropped) = oneshot::channel();
                self.dropped = Some(done);
                tx.send(PendingStart { release, dropped }).unwrap();
                wait.await?;
            }
            Ok(())
        }
        async fn reconfigure(&mut self, _config: VideoSourceConfig) -> Result<()> {
            Ok(())
        }
        async fn next_unit(&mut self, timeout: Duration) -> Result<Option<EncodedUnit>> {
            tokio::time::sleep(timeout.min(Duration::from_millis(5))).await;
            Ok(Some(EncodedUnit {
                codec: EncodedCodec::H264AnnexB,
                is_keyframe: true,
                is_config_change: false,
                is_roi: false,
                width: 1000,
                height: 500,
                capture_ts_us: 42,
                encode_us: 100,
                geometry_epoch: 5,
                data: vec![0, 0, 0, 1, 0x65],
            }))
        }
        async fn capture_lossless(&mut self, _roi: Option<[f32; 4]>) -> Result<EncodedUnit> {
            Ok(EncodedUnit {
                codec: EncodedCodec::PngLossless,
                is_keyframe: true,
                is_config_change: false,
                is_roi: false,
                width: 1000,
                height: 500,
                capture_ts_us: 43,
                encode_us: 100,
                geometry_epoch: 5,
                data: vec![1, 2, 3],
            })
        }
        fn request_keyframe(&mut self) {}
        fn current_geometry_epoch(&self) -> u32 {
            5
        }
        async fn stop(&mut self) -> Result<()> {
            if self.fail_stop {
                bail!("injected stop failure");
            }
            Ok(())
        }
    }

    struct MockVideoFactory;

    #[async_trait]
    impl VideoSourceFactory for MockVideoFactory {
        async fn open_source(&self, _target_id: &str) -> Result<Box<dyn NativeVideoSource>> {
            Ok(Box::new(MockVideoSource::default()))
        }
    }

    struct GatedFactory(mpsc::UnboundedSender<PendingStart>);

    struct PendingStart {
        release: oneshot::Sender<()>,
        dropped: oneshot::Receiver<()>,
    }

    #[async_trait]
    impl VideoSourceFactory for GatedFactory {
        async fn open_source(&self, _target_id: &str) -> Result<Box<dyn NativeVideoSource>> {
            Ok(Box::new(MockVideoSource {
                gate: Some(self.0.clone()),
                dropped: None,
                fail_stop: false,
            }))
        }
    }

    fn gated_engine() -> (Arc<StreamEngine>, mpsc::UnboundedReceiver<PendingStart>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (StreamEngine::new(Arc::new(GatedFactory(tx))), rx)
    }

    fn control(engine: &Arc<StreamEngine>, capacity: usize) -> tokio::io::DuplexStream {
        let server = IpcV2Server::new(
            Arc::new(MockBackend {
                epoch: Arc::new(std::sync::atomic::AtomicU32::new(5)),
            }),
            Arc::clone(engine),
        );
        let (client, control) = tokio::io::duplex(capacity);
        tokio::spawn(serve_control_connection(server, control, Vec::new()));
        client
    }

    async fn request(client: &mut tokio::io::DuplexStream, id: u64, method: &str, params: Value) {
        let req = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        write_control_frame(client, &serde_json::to_vec(&req).unwrap())
            .await
            .unwrap();
    }

    async fn reply(client: &mut tokio::io::DuplexStream, id: u64) -> Value {
        loop {
            let bytes = read_control_frame(client).await.unwrap().unwrap();
            let msg: Value = serde_json::from_slice(&bytes).unwrap();
            if msg.get("id").is_some() {
                assert_eq!(msg["id"], id);
                return msg;
            }
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn stream_start_allows_control_cancel_disconnect_and_retry() {
        tokio::time::timeout(Duration::from_secs(5), async {
            let (engine, mut starts) = gated_engine();
            let mut client = control(&engine, 8192);
            let params = json!({"targetId":"window:1"});
            request(&mut client, 1, "stream.open", params.clone()).await;
            let pending = starts.recv().await.unwrap();

            request(&mut client, 2, "daemon.hello", json!({})).await;
            assert_eq!(reply(&mut client, 2).await["result"]["protocolVersion"], 2);
            request(&mut client, 3, "targets.list", json!({})).await;
            assert_eq!(reply(&mut client, 3).await["result"]["targets"][0]["id"], "window:1");
            request(&mut client, 4, "media.session.revoke", json!({"sessionId":"s"})).await;
            assert_eq!(reply(&mut client, 4).await["result"]["closedPeers"], 0);

            write_control_frame(
                &mut client,
                br#"{"jsonrpc":"2.0","method":"$/cancel","params":{"id":1}}"#,
            )
            .await
            .unwrap();
            assert_eq!(reply(&mut client, 1).await["error"]["code"], -32800);
            pending.dropped.await.unwrap();
            assert!(pending.release.send(()).is_err());

            request(&mut client, 5, "stream.open", params.clone()).await;
            let retired = starts.recv().await.unwrap();
            engine.close_all().await;
            retired.dropped.await.unwrap();
            assert!(retired.release.send(()).is_err());
            assert!(reply(&mut client, 5).await.get("error").is_some());

            request(&mut client, 6, "stream.open", params.clone()).await;
            let interrupted = starts.recv().await.unwrap();
            drop(client);
            interrupted.dropped.await.unwrap();
            assert!(interrupted.release.send(()).is_err());

            let mut next = control(&engine, 8192);
            request(&mut next, 1, "stream.open", params).await;
            let active = starts.recv().await.unwrap();
            active.release.send(()).unwrap();
            let opened = reply(&mut next, 1).await;
            let id = opened["result"]["streamId"].as_str().unwrap();
            assert_eq!(engine.current_geometry_epoch(id).await, Some(5));
            request(&mut next, 2, "stream.close", json!({"streamId":id})).await;
            assert_eq!(reply(&mut next, 2).await["result"]["closed"], true);
            active.dropped.await.unwrap();
            assert_eq!(engine.current_geometry_epoch(id).await, None);
        })
        .await
        .expect("control must progress with a blocked asynchronous start on one worker");
    }

    #[tokio::test]
    async fn stream_start_closes_unclaimed_stream_when_reply_cannot_be_delivered() {
        tokio::time::timeout(Duration::from_secs(3), async {
            let (engine, mut starts) = gated_engine();
            // Backpressure the writer inside the success reply, then lose the peer.
            let mut client = control(&engine, 8);
            request(&mut client, 1, "stream.open", json!({"targetId":"window:1"})).await;
            let pending = starts.recv().await.unwrap();
            pending.release.send(()).unwrap();
            assert!(client.read_u32().await.unwrap() > 8);
            drop(client);
            pending.dropped.await.unwrap();
        })
        .await
        .expect("undelivered stream ID must not leave an unowned source");
    }

    #[tokio::test]
    async fn stream_start_failed_native_stop_does_not_confirm_closure() {
        struct FailedStopFactory;

        #[async_trait]
        impl VideoSourceFactory for FailedStopFactory {
            async fn open_source(&self, _target_id: &str) -> Result<Box<dyn NativeVideoSource>> {
                Ok(Box::new(MockVideoSource {
                    fail_stop: true,
                    gate: None,
                    dropped: None,
                }))
            }
        }

        let engine = StreamEngine::new(Arc::new(FailedStopFactory));
        let params = serde_json::from_value(json!({"targetId":"window:1"})).unwrap();
        let id = engine.open_stream(params).await.unwrap().stream_id;
        assert!(!engine.close_stream(&id).await.unwrap());
        assert_eq!(engine.current_geometry_epoch(&id).await, None);
    }

    #[tokio::test]
    async fn stream_start_reopen_is_cancelled_when_the_last_stream_is_closed() {
        tokio::time::timeout(Duration::from_secs(6), async {
            let (engine, mut starts) = gated_engine();
            engine.set_default_idle_encoder_release_s(1);
            let mut client = control(&engine, 8192);
            request(&mut client, 1, "stream.open", json!({"targetId":"window:1"})).await;
            let first = starts.recv().await.unwrap();
            first.release.send(()).unwrap();
            let opened = reply(&mut client, 1).await;
            let id = opened["result"]["streamId"].as_str().unwrap();
            first.dropped.await.unwrap();
            let _sub = engine.subscribe(id).await.unwrap();
            let pending = starts.recv().await.unwrap();
            request(&mut client, 2, "stream.close", json!({"streamId":id})).await;
            assert_eq!(reply(&mut client, 2).await["result"]["closed"], false);
            pending.dropped.await.unwrap();
            assert!(pending.release.send(()).is_err());
            assert_eq!(engine.current_geometry_epoch(id).await, None);
        })
        .await
        .expect("close must cancel idle restart without waiting for a frame");
    }

    #[tokio::test]
    async fn full_duplex_concurrent_out_of_order_cancel_and_media_pipe() {
        let epoch = Arc::new(std::sync::atomic::AtomicU32::new(5));
        let backend = Arc::new(MockBackend {
            epoch: Arc::clone(&epoch),
        });
        let engine = StreamEngine::new(Arc::new(MockVideoFactory));
        let server = IpcV2Server::new(backend, Arc::clone(&engine));

        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        let srv_clone = Arc::clone(&server);
        let conn_task =
            tokio::spawn(async move { serve_control_connection(srv_clone, server_stream, Vec::new()).await });

        let (mut cr, mut cw) = tokio::io::split(client_stream);

        // 1. Send slow request (id 1) and fast request (id 2) back-to-back -> expect id 2 before id 1!
        let slow = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "agent.tool",
            "params": { "name": "slow_op", "args": {} }
        }))
        .unwrap();
        let fast = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "daemon.hello",
            "params": {}
        }))
        .unwrap();
        write_control_frame(&mut cw, &slow).await.unwrap();
        write_control_frame(&mut cw, &fast).await.unwrap();

        let first_reply: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(first_reply["id"], 2);
        assert_eq!(first_reply["result"]["protocolVersion"], 2);

        let second_reply: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(second_reply["id"], 1);
        assert_eq!(second_reply["result"]["tool"], "slow_op");

        // 2. Test $/cancel on slow request (id 3)
        let cancel_target = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "agent.tool",
            "params": { "name": "slow_op", "args": {} }
        }))
        .unwrap();
        let cancel_msg = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "method": "$/cancel",
            "params": { "id": 3 }
        }))
        .unwrap();
        write_control_frame(&mut cw, &cancel_target).await.unwrap();
        write_control_frame(&mut cw, &cancel_msg).await.unwrap();
        let cancel_reply: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(cancel_reply["id"], 3);
        assert_eq!(cancel_reply["error"]["code"], -32800);

        // 3. Test stale geometryEpoch rejection on input.pointer
        let stale_ptr = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "input.pointer",
            "params": {
                "targetId": "window:1",
                "geometryEpoch": 1,
                "action": "click",
                "nx": 0.5,
                "ny": 0.5
            }
        }))
        .unwrap();
        write_control_frame(&mut cw, &stale_ptr).await.unwrap();
        let stale_reply: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(stale_reply["id"], 4);
        assert_eq!(stale_reply["error"]["code"], -32001);

        // 4. Open stream & verify Media Binary Pipe handshake + 32B RMC2 frame
        let open_req = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "stream.open",
            "params": { "targetId": "window:1" }
        }))
        .unwrap();
        write_control_frame(&mut cw, &open_req).await.unwrap();
        let open_reply: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        let stream_id = open_reply["result"]["streamId"].as_str().unwrap().to_owned();

        let (mut media_client, media_server) = tokio::io::duplex(64 * 1024);
        let eng_clone = Arc::clone(&engine);
        let media_task = tokio::spawn(async move { serve_media_connection(eng_clone, media_server).await });

        let id_bytes = stream_id.as_bytes();
        media_client
            .write_all(&(id_bytes.len() as u32).to_le_bytes())
            .await
            .unwrap();
        media_client.write_all(id_bytes).await.unwrap();
        media_client.flush().await.unwrap();

        let mut hdr = [0u8; 32];
        media_client.read_exact(&mut hdr).await.unwrap();
        let meta = decode_frame_header(&hdr).unwrap();
        assert_eq!(meta.codec, EncodedCodec::H264AnnexB);
        assert_eq!(meta.flags & COMPUTER_FRAME_FLAG_KEYFRAME, COMPUTER_FRAME_FLAG_KEYFRAME);
        assert_eq!(meta.geometry_epoch, 5);
        assert_eq!(meta.width, 1000);
        assert_eq!(meta.height, 500);
        let mut payload = vec![0u8; meta.payload_len as usize];
        media_client.read_exact(&mut payload).await.unwrap();
        assert_eq!(payload, vec![0, 0, 0, 1, 0x65]);

        drop(media_client);
        drop(cw);
        drop(cr);
        let _ = tokio::time::timeout(Duration::from_secs(1), media_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(1), conn_task).await;
    }

    #[test]
    fn normalize_rect_and_shape_mapping() {
        let bounds = TargetBounds {
            x: 100.0,
            y: 200.0,
            width: 1000.0,
            height: 500.0,
        };
        let rect = ScreenRect::new(350.0, 325.0, 200.0, 100.0);
        let norm = normalize_rect(&rect, &bounds).unwrap();
        assert!((norm.nx - 0.25).abs() < 1e-6);
        assert!((norm.ny - 0.25).abs() < 1e-6);
        assert!((norm.nw - 0.20).abs() < 1e-6);
        assert!((norm.nh - 0.20).abs() < 1e-6);
        assert_eq!(system_cursor_shape_name(&SystemCursorShape::Text), "text");
        assert_eq!(
            system_cursor_shape_name(&SystemCursorShape::Resize(ResizeAxis::NorthWestSouthEast)),
            "nwse-resize"
        );
    }

    #[tokio::test]
    async fn wire_contract_shapes_walk_defaults_and_throttled_pose() {
        let epoch = Arc::new(std::sync::atomic::AtomicU32::new(5));
        let engine = StreamEngine::new(Arc::new(MockVideoFactory));
        let server = IpcV2Server::new(Arc::new(MockBackend { epoch }), Arc::clone(&engine));
        let mut notify_rx = server.notify_tx.subscribe();

        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        let srv_clone = Arc::clone(&server);
        let conn_task = tokio::spawn(async move {
            let _ = serve_control_connection(srv_clone, server_stream, Vec::new()).await;
        });
        let (mut cr, mut cw) = tokio::io::split(client_stream);

        let rpc = |id: u64, method: &str, params: Value| {
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            }))
            .unwrap()
        };

        // permissions.status has snake_case `screen_recording`
        write_control_frame(&mut cw, &rpc(1, "permissions.status", json!({})))
            .await
            .unwrap();
        let perms: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(perms["result"]["accessibility"], true);
        assert_eq!(perms["result"]["screen_recording"], true);
        assert!(perms["result"].get("restartRequired").is_none());

        let stale_json = serde_json::to_value(PermissionsStatusResult {
            accessibility: true,
            screen_recording: true,
            restart_required: true,
        })
        .unwrap();
        assert_eq!(stale_json["restartRequired"], true);

        // targets.list returns `{ targets, geometryEpoch }`
        write_control_frame(&mut cw, &rpc(2, "targets.list", json!({})))
            .await
            .unwrap();
        let targets: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert!(targets["result"]["targets"].is_array());
        assert_eq!(targets["result"]["geometryEpoch"], 5);

        for method in [
            "display.create",
            "display.list",
            "display.resize",
            "display.remove",
            "cursor.rescue",
        ] {
            write_control_frame(&mut cw, &rpc(3, method, json!({}))).await.unwrap();
            let response: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
            assert_eq!(response["error"]["code"], -32601, "{method}");
        }

        // daemon.configure updates walk_defaults::active()
        write_control_frame(
            &mut cw,
            &rpc(4, "daemon.configure", json!({ "axMaxElements": 333, "axMaxDepth": 9 })),
        )
        .await
        .unwrap();
        let _cfg: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        let wd = crate::walk_defaults::active();
        assert_eq!(wd.max_elements, Some(333));
        assert_eq!(wd.max_depth, Some(9));
        crate::walk_defaults::set_runtime_overrides(Some(None), Some(None));

        // Rapid move events are throttled while click emits immediately with actorKind/actorId
        for seq in 0..3 {
            let expected_id = 10 + seq;
            write_control_frame(
                &mut cw,
                &rpc(
                    expected_id,
                    "input.pointer",
                    json!({
                        "targetId": "window:1",
                        "sessionId": "s-1",
                        "actorId": "agent-99",
                        "actorKind": "agent",
                        "geometryEpoch": 5,
                        "action": "move",
                        "nx": 0.1 + 0.05 * (seq as f64),
                        "ny": 0.2
                    }),
                ),
            )
            .await
            .unwrap();
            loop {
                let frame: Value =
                    serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
                if frame.get("id").and_then(Value::as_u64) == Some(expected_id) {
                    break;
                }
            }
        }
        write_control_frame(
            &mut cw,
            &rpc(
                20,
                "input.pointer",
                json!({
                    "targetId": "window:1",
                    "sessionId": "s-1",
                    "actorId": "agent-99",
                    "actorKind": "agent",
                    "geometryEpoch": 5,
                    "action": "click",
                    "nx": 0.4,
                    "ny": 0.5
                }),
            ),
        )
        .await
        .unwrap();
        loop {
            let frame: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
            if frame.get("id").and_then(Value::as_u64) == Some(20) {
                break;
            }
        }

        let mut poses = Vec::new();
        while let Ok(ev) = notify_rx.try_recv() {
            if ev.method == "cursor.pose" {
                poses.push(ev.params);
            }
        }
        // Only 1 throttled move + 1 immediate click = 2 pose notifications
        assert_eq!(poses.len(), 2, "expected 2 pose notifications, got {poses:?}");
        assert_eq!(poses[0]["actorId"], "agent-99");
        assert_eq!(poses[0]["actorKind"], "agent");
        assert_eq!(poses[0]["action"], "move");
        assert_eq!(poses[1]["action"], "click");

        drop(cw);
        drop(cr);
        let _ = tokio::time::timeout(Duration::from_secs(1), conn_task).await;
    }

    #[tokio::test]
    async fn pipelined_inputs_preserve_fifo_order_and_coalesce_moves() {
        struct RecordingBackend {
            log: Arc<std::sync::Mutex<Vec<String>>>,
        }
        #[async_trait]
        impl IpcV2Backend for RecordingBackend {
            async fn hello(&self) -> DaemonHelloResult {
                DaemonHelloResult {
                    version: "0.1.0".into(),
                    protocol_version: 2,
                    platform: "macos".into(),
                    arch: "aarch64".into(),
                    encoders: vec![],
                    capabilities: DaemonCapabilities {
                        targeted_recording: true,
                        pointer_shape: true,
                        background_input: true,
                        media: None,
                        ..DaemonCapabilities::default()
                    },
                }
            }
            async fn configure(&self, _params: Value) -> Result<Value, RpcError> {
                Ok(json!({ "ok": true }))
            }
            async fn permissions_status(&self) -> PermissionsStatusResult {
                PermissionsStatusResult {
                    accessibility: true,
                    screen_recording: true,
                    restart_required: false,
                }
            }
            async fn permissions_request(&self) -> Result<PermissionsStatusResult, RpcError> {
                Ok(self.permissions_status().await)
            }
            async fn targets_list(&self) -> Result<Vec<TargetSummary>, RpcError> {
                Ok(vec![])
            }
            async fn resolve_target_bounds(&self, _id: Option<&str>) -> Result<(TargetBounds, u32), RpcError> {
                Ok((
                    TargetBounds {
                        x: 0.0,
                        y: 0.0,
                        width: 100.0,
                        height: 100.0,
                    },
                    1,
                ))
            }
            async fn input_pointer(&self, params: InputPointerParams) -> Result<Value, RpcError> {
                tokio::time::sleep(Duration::from_millis(12)).await;
                self.log
                    .lock()
                    .unwrap()
                    .push(format!("{}:{:.2}", params.action, params.nx));
                Ok(json!({ "ok": true, "action": params.action }))
            }
            async fn input_key(&self, params: InputKeyParams) -> Result<Value, RpcError> {
                self.log.lock().unwrap().push(format!("key:{}", params.op));
                Ok(json!({ "ok": true }))
            }
            async fn input_text(&self, _params: InputTextParams) -> Result<Value, RpcError> {
                Ok(json!({ "ok": true }))
            }
            async fn call_agent_tool(&self, _params: AgentToolParams) -> Result<Value, RpcError> {
                Ok(json!({ "ok": true }))
            }
        }

        let log = Arc::new(std::sync::Mutex::new(Vec::new()));
        let engine = StreamEngine::new(Arc::new(MockVideoFactory));
        let server = IpcV2Server::new(Arc::new(RecordingBackend { log: Arc::clone(&log) }), engine);
        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        let srv_clone = Arc::clone(&server);
        let conn_task = tokio::spawn(async move {
            let _ = serve_control_connection(srv_clone, server_stream, Vec::new()).await;
        });
        let (mut cr, mut cw) = tokio::io::split(client_stream);

        let events = [
            (1u64, "down", 0.10),
            (2u64, "move", 0.20),
            (3u64, "move", 0.30),
            (4u64, "move", 0.40),
            (5u64, "up", 0.40),
        ];
        for (id, action, nx) in events {
            let msg = serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "input.pointer",
                "params": {
                    "targetId": "display:1",
                    "sessionId": "s-pipe",
                    "geometryEpoch": 1,
                    "action": action,
                    "nx": nx,
                    "ny": 0.5
                }
            }))
            .unwrap();
            write_control_frame(&mut cw, &msg).await.unwrap();
        }

        let mut received_ids = Vec::new();
        while received_ids.len() < 5 {
            let frame: Value = serde_json::from_slice(
                &tokio::time::timeout(Duration::from_secs(2), read_control_frame(&mut cr))
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap(),
            )
            .unwrap();
            if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                received_ids.push(id);
            }
        }
        received_ids.sort();
        assert_eq!(received_ids, vec![1, 2, 3, 4, 5]);

        let recorded = log.lock().unwrap().clone();
        assert_eq!(recorded.first().map(String::as_str), Some("down:0.10"));
        assert_eq!(recorded.last().map(String::as_str), Some("up:0.40"));
        // Consecutive moves while `down` was running collapse to the latest move (`0.40`).
        assert!(recorded.contains(&"move:0.40".to_owned()));
        assert!(recorded.len() <= 4, "expected move coalescing, got {recorded:?}");

        drop(cw);
        drop(cr);
        let _ = tokio::time::timeout(Duration::from_secs(1), conn_task).await;
    }
}
