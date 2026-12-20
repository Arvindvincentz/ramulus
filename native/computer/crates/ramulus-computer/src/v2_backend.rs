// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Concrete [`IpcV2Backend`] bridging Control JSON-RPC 2.0 & Binary Media Pipe
//! in `ramulus-computer` to the platform adapters, `SdkAdapter`, `StreamEngine`,
//! and `ramulus-computer-overlay`.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use ramulus_computer_contract::{
    BlackoutMode, BlackoutRect, FrameAnchor, LiveAnnotation, LiveAnnotationKind, ObserveAfterMode, ObserveAfterParams,
    ObserveAfterResult,
};
use ramulus_computer_core::ai_vision::{AiVisionFramePayload, AiVisionHub};
use ramulus_computer_core::ax_prune::{diff_ax_trees, AxNode};
#[cfg(target_os = "macos")]
use ramulus_computer_core::ax_prune::{prune_ax_tree, AxBounds, AxPruneConfig};
use ramulus_computer_core::blackout::{BlackoutConfig, BlackoutMasker};
use ramulus_computer_core::global_safety::{GlobalSafetyCoordinator, DEFAULT_PREEMPT_THRESHOLD_PX};
#[cfg(any(target_os = "macos", test))]
use ramulus_computer_core::global_safety::{GlobalSafetyEvent, SafetyOutcome};
use ramulus_computer_core::image_utils::{CapturedImage, RgbaFrame, ScreenshotEncoding};
use ramulus_computer_core::interactive_input::gestures::{Gesture, GestureFolder};
use ramulus_computer_core::interactive_input::{InteractiveInputEvent, Modifier, PointerButton, PointerPhase};
use ramulus_computer_core::ipc_v2::{
    apply_core_daemon_configure, runtime_tuning, AgentToolParams, DaemonCapabilities, DaemonHelloResult,
    DaemonMediaCapabilities, InputKeyParams, InputPointerParams, InputTextParams, IpcV2Backend, IpcV2Server,
    PermissionsStatusResult, RpcError, TargetBounds, TargetSummary,
};
use ramulus_computer_core::lease_fastpath::{
    now_epoch_ms, AgentLeaseTrackParams, AuditBatchBuffer, FastPathDecision, HumanLeaseSyncParams, LeaseFastPathTable,
    LeaseRevokeParams, RevokedHoldState, AUDIT_BATCH_FLUSH_INTERVAL_MS,
};
use ramulus_computer_core::stream_engine::{monotonic_now_us, StreamEngine, VideoSourceFactory};
use ramulus_media_browser::{BrowserMediaManager, BrowserMediaOpenParams, CdpScreencastConfig};
use ramulus_media_core::{BweConfig, RenditionId, SubscriberCapabilities, TransportKind};
use ramulus_media_rtc::{IcePolicy, RtcMediaManager, RtcPeerConfig, RtcPeerEvent};
use ramulus_media_transport::{DirectBindScope, DirectTicketRecord, DirectWsEvent, DirectWsServer, StreamSubscribeFn};
use ramulus_relay_core::{RelayHostConfig, RelayHostEvent, RelayHostRuntime, RelayMediaSubscribeFn};
use serde_json::{json, Value};

use crate::sdk_adapter::SdkAdapter;

#[derive(Clone, Debug)]
struct ResolvedTargetInfo {
    summary: TargetSummary,
}

#[derive(Default)]
struct PointerSessionState {
    folder: GestureFolder,
    modifiers: Vec<String>,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    held_button: Option<String>,
    /// Sub-pixel scroll accumulators for silky smooth trackpad wheel delivery.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    scroll_res_x: f64,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    scroll_res_y: f64,
    /// Last normal app window hit on a display session so
    /// subsequent display-scoped keyboard input routes directly to that window
    /// in the background instead of falling through to global HID.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    last_display_window: Option<(i64, u64)>,
}

#[derive(Clone, Debug)]
struct RtcPeerMeta {
    session_id: String,
    stream_id: String,
    actor_id: Option<String>,
    device_grant_id: Option<String>,
}

pub struct DaemonIpcV2Backend {
    sdk: Arc<SdkAdapter>,
    stream_engine: Arc<StreamEngine>,
    rtc_manager: Arc<RtcMediaManager>,
    rtc_events_rx: Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<RtcPeerEvent>>>,
    rtc_peer_meta: Arc<Mutex<HashMap<String, RtcPeerMeta>>>,
    direct_ws: Arc<DirectWsServer>,
    direct_ws_events_rx: Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<DirectWsEvent>>>,
    browser_media: Arc<BrowserMediaManager>,
    relay_runtime: Arc<RelayHostRuntime>,
    relay_events_rx: Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<RelayHostEvent>>>,
    lease_fastpath: Arc<LeaseFastPathTable>,
    audit_buffer: Arc<AuditBatchBuffer>,
    blackout_masker: Arc<BlackoutMasker>,
    blackout_changed_us: AtomicU64,
    safety_coordinator: Arc<GlobalSafetyCoordinator>,
    #[cfg(target_os = "macos")]
    safety_tap: Mutex<Option<ramulus_computer_macos::input::GlobalSafetyTap>>,
    target_vision_hubs: Mutex<HashMap<String, Arc<AiVisionHub>>>,
    vision_frame_seq: AtomicU64,
    last_ax_trees: Mutex<HashMap<String, AxNode>>,
    annotation_ids: Mutex<HashMap<String, HashSet<String>>>,
    server_ref: Mutex<Option<Weak<IpcV2Server>>>,
    epoch: AtomicU32,
    encoders: Vec<String>,
    pointer_sessions: Mutex<HashMap<String, PointerSessionState>>,
    agent_action_hints: Arc<Mutex<HashMap<String, &'static str>>>,
}

impl DaemonIpcV2Backend {
    pub fn new(sdk: Arc<SdkAdapter>, stream_engine: Arc<StreamEngine>, encoders: Vec<String>) -> Arc<Self> {
        let (rtc_manager, rtc_events_rx) = RtcMediaManager::new();
        let browser_media = Arc::new(BrowserMediaManager::new());
        let se_for_ws = Arc::clone(&stream_engine);
        let bm_for_ws = Arc::clone(&browser_media);
        let subscribe_fn: StreamSubscribeFn = Arc::new(move |stream_id, caps, device_grant_id, rendition| {
            let se = Arc::clone(&se_for_ws);
            let bm = Arc::clone(&bm_for_ws);
            Box::pin(async move {
                if let Some(browser_sid) = stream_id.strip_prefix("browser:") {
                    return bm.subscribe(browser_sid, caps, device_grant_id).await;
                }
                se.subscribe_media(&stream_id, caps, device_grant_id, rendition).await
            })
        });
        let (direct_ws, direct_ws_events_rx) = DirectWsServer::new(Arc::clone(&subscribe_fn));
        let relay_sub_fn: RelayMediaSubscribeFn = subscribe_fn;
        let (relay_runtime, relay_events_rx) = RelayHostRuntime::new(relay_sub_fn);
        let lease_fastpath = Arc::new(LeaseFastPathTable::new());
        let safety_coordinator = Arc::new(GlobalSafetyCoordinator::new(
            Arc::clone(&lease_fastpath),
            DEFAULT_PREEMPT_THRESHOLD_PX,
        ));
        Arc::new(Self {
            sdk,
            stream_engine,
            rtc_manager: Arc::new(rtc_manager),
            rtc_events_rx: Mutex::new(Some(rtc_events_rx)),
            rtc_peer_meta: Arc::new(Mutex::new(HashMap::new())),
            direct_ws: Arc::new(direct_ws),
            direct_ws_events_rx: Mutex::new(Some(direct_ws_events_rx)),
            browser_media,
            relay_runtime: Arc::new(relay_runtime),
            relay_events_rx: Mutex::new(Some(relay_events_rx)),
            lease_fastpath,
            audit_buffer: Arc::new(AuditBatchBuffer::new()),
            blackout_masker: Arc::new(BlackoutMasker::default()),
            blackout_changed_us: AtomicU64::new(0),
            safety_coordinator,
            #[cfg(target_os = "macos")]
            safety_tap: Mutex::new(None),
            target_vision_hubs: Mutex::new(HashMap::new()),
            vision_frame_seq: AtomicU64::new(1),
            last_ax_trees: Mutex::new(HashMap::new()),
            annotation_ids: Mutex::new(HashMap::new()),
            server_ref: Mutex::new(None),
            epoch: AtomicU32::new(1),
            encoders,
            pointer_sessions: Mutex::new(HashMap::new()),
            agent_action_hints: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    #[cfg(test)]
    pub fn safety_coordinator(&self) -> &Arc<GlobalSafetyCoordinator> {
        &self.safety_coordinator
    }

    #[cfg(test)]
    pub fn blackout_masker(&self) -> &Arc<BlackoutMasker> {
        &self.blackout_masker
    }

    fn target_vision_hub(&self, target_id: &str, display_id: Option<u32>, epoch: u32) -> Arc<AiVisionHub> {
        let mut guard = self.target_vision_hubs.lock().unwrap_or_else(|p| p.into_inner());
        let hub = guard
            .entry(target_id.to_owned())
            .or_insert_with(|| AiVisionHub::new(display_id, epoch));
        hub.advance_geometry_epoch(epoch);
        Arc::clone(hub)
    }

    #[cfg(any(target_os = "macos", test))]
    fn emit_safety_outcome_via_server(server: &Arc<IpcV2Server>, outcome: SafetyOutcome) {
        for holds in outcome.released_holds {
            Self::release_revoked_holds_via_server(server, holds);
        }
        if let Some(event) = outcome.event {
            let event_val = serde_json::to_value(&event).unwrap_or(Value::Null);
            server.emit_notification("safety.global_event", event_val);
            match event {
                GlobalSafetyEvent::PhysicalPreempt {
                    lease_id,
                    delta_px,
                    reason,
                    ts_us,
                } => {
                    server.emit_notification(
                        "physical.preempt",
                        json!({
                            "kind": "physical_preempt",
                            "leaseId": lease_id,
                            "deltaPx": delta_px,
                            "reason": reason,
                            "tsUs": ts_us,
                        }),
                    );
                }
                GlobalSafetyEvent::EmergencyStop { trigger, ts_us } => {
                    server.emit_notification(
                        "physical.preempt",
                        json!({
                            "kind": "emergency_stop",
                            "reason": trigger,
                            "tsUs": ts_us,
                        }),
                    );
                }
            }
        }
    }

    pub fn spawn_global_safety_monitor(&self, server: Arc<IpcV2Server>) {
        #[cfg(target_os = "macos")]
        {
            let server_weak = Arc::downgrade(&server);
            let on_outcome: Arc<dyn Fn(SafetyOutcome) + Send + Sync + 'static> = Arc::new(move |outcome| {
                if let Some(srv) = server_weak.upgrade() {
                    Self::emit_safety_outcome_via_server(&srv, outcome);
                }
            });
            let tap =
                ramulus_computer_macos::input::GlobalSafetyTap::start(Arc::clone(&self.safety_coordinator), on_outcome);
            *self.safety_tap.lock().unwrap_or_else(|p| p.into_inner()) = tap;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = server;
        }
    }

    pub fn attach_server(&self, server: &Arc<IpcV2Server>) {
        *self.server_ref.lock().unwrap_or_else(|p| p.into_inner()) = Some(Arc::downgrade(server));
    }

    fn release_revoked_holds_via_server(server: &Arc<IpcV2Server>, holds: RevokedHoldState) {
        if !holds.has_held_inputs() {
            return;
        }
        let session_id = holds.session_id.clone();
        for op in holds.synthetic_release_ops() {
            let _ = server.enqueue_session_input_rx(session_id.clone(), op);
        }
    }

    fn release_revoked_holds(&self, holds: RevokedHoldState) {
        if !holds.has_held_inputs() {
            return;
        }
        let server = self
            .server_ref
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .and_then(Weak::upgrade);
        if let Some(server) = server {
            Self::release_revoked_holds_via_server(&server, holds);
        }
    }

    pub fn spawn_audit_flush_loop(&self, server: Arc<IpcV2Server>) {
        let audit_buffer = Arc::clone(&self.audit_buffer);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(AUDIT_BATCH_FLUSH_INTERVAL_MS));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let entries = audit_buffer.drain();
                if !entries.is_empty() {
                    server.emit_notification("media.audit.batch", json!({ "entries": entries }));
                }
            }
        });
    }

    pub fn spawn_relay_event_bridge(&self, server: Arc<IpcV2Server>) {
        let Some(mut rx) = self.relay_events_rx.lock().unwrap_or_else(|p| p.into_inner()).take() else {
            return;
        };
        tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                match ev {
                    RelayHostEvent::StatusChanged(status) => {
                        server.emit_notification(
                            "media.relay.status",
                            serde_json::to_value(status).unwrap_or(Value::Null),
                        );
                    }
                    RelayHostEvent::WebhookDeliver(payload) => {
                        server.emit_notification("media.relay.webhook", payload);
                    }
                }
            }
        });
    }

    pub fn spawn_direct_ws_event_bridge(&self, server: Arc<IpcV2Server>) {
        let Some(mut rx) = self
            .direct_ws_events_rx
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        else {
            return;
        };
        let stream_engine = Arc::clone(&self.stream_engine);
        let direct_ws = Arc::clone(&self.direct_ws);
        let lease_fastpath = Arc::clone(&self.lease_fastpath);
        let audit_buffer = Arc::clone(&self.audit_buffer);
        tokio::spawn(async move {
            use base64::Engine as _;
            while let Some(ev) = rx.recv().await {
                match ev {
                    DirectWsEvent::Connected {
                        conn_id,
                        session_id,
                        actor_id,
                        device_grant_id,
                        scope,
                        protocol,
                    } => {
                        server.emit_notification(
                            "media.direct.state",
                            json!({
                                "connId": conn_id,
                                "sessionId": session_id,
                                "actorId": actor_id,
                                "deviceGrantId": device_grant_id,
                                "scope": scope,
                                "protocol": protocol,
                                "state": "connected",
                            }),
                        );
                    }
                    DirectWsEvent::Disconnected {
                        conn_id,
                        session_id,
                        actor_id,
                        reason,
                    } => {
                        if let Some(holds) = lease_fastpath.revoke_actor_disconnect(&session_id, Some(&actor_id), None)
                        {
                            Self::release_revoked_holds_via_server(&server, holds);
                        }
                        server.emit_notification(
                            "media.direct.state",
                            json!({
                                "connId": conn_id,
                                "sessionId": session_id,
                                "actorId": actor_id,
                                "state": "disconnected",
                                "reason": reason,
                            }),
                        );
                    }
                    DirectWsEvent::ControlJson {
                        conn_id,
                        session_id,
                        actor_id,
                        device_grant_id,
                        text,
                    } => {
                        match lease_fastpath.evaluate_control_json(
                            &session_id,
                            &actor_id,
                            device_grant_id.as_deref(),
                            &text,
                            now_epoch_ms(),
                        ) {
                            FastPathDecision::FallbackToHost => {
                                server.emit_notification(
                                    "media.direct.control",
                                    json!({
                                        "connId": conn_id,
                                        "sessionId": session_id,
                                        "actorId": actor_id,
                                        "deviceGrantId": device_grant_id,
                                        "text": text,
                                    }),
                                );
                            }
                            FastPathDecision::Reject {
                                seq,
                                code,
                                message,
                                expired_holds,
                            } => {
                                if let Some(holds) = expired_holds {
                                    Self::release_revoked_holds_via_server(&server, holds);
                                }
                                let reply = json!({
                                    "type": "input.result",
                                    "seq": seq,
                                    "outcome": { "ok": false, "code": code, "message": message },
                                })
                                .to_string();
                                let _ = direct_ws.send_control_json(&conn_id, reply).await;
                            }
                            FastPathDecision::Execute {
                                seq,
                                lease_id,
                                target_id,
                                action_kind,
                                input,
                            } => {
                                // Enqueue synchronously before spawning reply awaiter so per-session
                                // FIFO input ordering is strictly preserved without stalling the bridge.
                                match server.enqueue_session_input_rx(session_id.clone(), input) {
                                    Ok(reply_rx) => {
                                        let ws_reply = Arc::clone(&direct_ws);
                                        let audit_reply = Arc::clone(&audit_buffer);
                                        let lease_reply = Arc::clone(&lease_fastpath);
                                        let srv_reply = Arc::clone(&server);
                                        tokio::spawn(async move {
                                            let res = reply_rx.await.unwrap_or_else(|_| {
                                                Err(RpcError::internal("session input worker terminated"))
                                            });
                                            let (outcome_json, outcome_label) = match res {
                                                Ok(_) => (json!({ "ok": true }), "ok"),
                                                Err(err) => {
                                                    let code = fast_path_error_code(&err);
                                                    if code == "input_unknown" {
                                                        for holds in lease_reply.revoke(&LeaseRevokeParams {
                                                            session_id: Some(session_id.clone()),
                                                            lease_id: Some(lease_id.clone()),
                                                            device_grant_id: None,
                                                            reason: "input_unknown".to_owned(),
                                                        }) {
                                                            Self::release_revoked_holds_via_server(&srv_reply, holds);
                                                        }
                                                    }
                                                    (
                                                        json!({ "ok": false, "code": code, "message": err.message }),
                                                        if code == "input_unknown" { "unknown" } else { "error" },
                                                    )
                                                }
                                            };
                                            audit_reply.record(
                                                &session_id,
                                                &lease_id,
                                                &actor_id,
                                                &target_id,
                                                device_grant_id.as_deref(),
                                                &action_kind,
                                                outcome_label,
                                                now_epoch_ms(),
                                            );
                                            let reply = json!({
                                                "type": "input.result",
                                                "seq": seq,
                                                "outcome": outcome_json,
                                            })
                                            .to_string();
                                            let _ = ws_reply.send_control_json(&conn_id, reply).await;
                                        });
                                    }
                                    Err(err) => {
                                        let reply = json!({
                                            "type": "input.result",
                                            "seq": seq,
                                            "outcome": { "ok": false, "code": "input_failed", "message": err.message },
                                        })
                                        .to_string();
                                        let _ = direct_ws.send_control_json(&conn_id, reply).await;
                                    }
                                }
                            }
                        }
                    }
                    DirectWsEvent::CursorPoseBinary {
                        conn_id,
                        session_id,
                        actor_id,
                        data,
                    } => {
                        let binary_base64 = base64::engine::general_purpose::STANDARD.encode(&data);
                        server.emit_notification(
                            "media.direct.pose",
                            json!({
                                "connId": conn_id,
                                "sessionId": session_id,
                                "actorId": actor_id,
                                "binaryBase64": binary_base64,
                            }),
                        );
                    }
                    DirectWsEvent::KeyframeRequested { stream_id, .. } => {
                        let _ = stream_engine.request_idr(&stream_id).await;
                    }
                    DirectWsEvent::BweUpdated {
                        conn_id,
                        session_id,
                        decision,
                    } => {
                        server.emit_notification(
                            "media.bwe",
                            json!({
                                "connId": conn_id,
                                "sessionId": session_id,
                                "transport": "direct_ws",
                                "decision": decision,
                            }),
                        );
                    }
                }
            }
        });
    }

    pub fn spawn_rtc_event_bridge(&self, server: Arc<IpcV2Server>) {
        let Some(mut rx) = self.rtc_events_rx.lock().unwrap_or_else(|p| p.into_inner()).take() else {
            return;
        };
        let stream_engine = Arc::clone(&self.stream_engine);
        let peer_meta = Arc::clone(&self.rtc_peer_meta);
        let rtc_manager = Arc::clone(&self.rtc_manager);
        let lease_fastpath = Arc::clone(&self.lease_fastpath);
        let audit_buffer = Arc::clone(&self.audit_buffer);
        tokio::spawn(async move {
            use base64::Engine as _;
            while let Some(ev) = rx.recv().await {
                match ev {
                    RtcPeerEvent::Connected { peer_id } => {
                        let session_id = peer_meta
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .get(&peer_id)
                            .map(|m| m.session_id.clone());
                        server.emit_notification(
                            "media.rtc.state",
                            json!({ "peerId": peer_id, "sessionId": session_id, "state": "connected" }),
                        );
                    }
                    RtcPeerEvent::Disconnected { peer_id } => {
                        let meta = peer_meta
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .get(&peer_id)
                            .cloned();
                        if let Some(ref m) = meta {
                            if let Some(holds) = lease_fastpath.revoke_actor_disconnect(
                                &m.session_id,
                                m.actor_id.as_deref(),
                                m.device_grant_id.as_deref(),
                            ) {
                                Self::release_revoked_holds_via_server(&server, holds);
                            }
                        }
                        server.emit_notification(
                            "media.rtc.state",
                            json!({
                                "peerId": peer_id,
                                "sessionId": meta.map(|m| m.session_id),
                                "state": "disconnected",
                            }),
                        );
                    }
                    RtcPeerEvent::Closed { peer_id, reason } => {
                        let meta = peer_meta.lock().unwrap_or_else(|p| p.into_inner()).remove(&peer_id);
                        if let Some(ref m) = meta {
                            if let Some(holds) = lease_fastpath.revoke_actor_disconnect(
                                &m.session_id,
                                m.actor_id.as_deref(),
                                m.device_grant_id.as_deref(),
                            ) {
                                Self::release_revoked_holds_via_server(&server, holds);
                            }
                        }
                        server.emit_notification(
                            "media.rtc.state",
                            json!({
                                "peerId": peer_id,
                                "sessionId": meta.map(|m| m.session_id),
                                "state": "closed",
                                "reason": reason,
                            }),
                        );
                    }
                    RtcPeerEvent::ControlJson { peer_id, text } => {
                        let meta = peer_meta
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .get(&peer_id)
                            .cloned();
                        let fast_decision = meta.as_ref().and_then(|m| {
                            let actor_id = m.actor_id.as_deref()?;
                            Some((
                                m.session_id.clone(),
                                actor_id.to_owned(),
                                m.device_grant_id.clone(),
                                lease_fastpath.evaluate_control_json(
                                    &m.session_id,
                                    actor_id,
                                    m.device_grant_id.as_deref(),
                                    &text,
                                    now_epoch_ms(),
                                ),
                            ))
                        });
                        match fast_decision {
                            Some((
                                session_id,
                                actor_id,
                                device_grant_id,
                                FastPathDecision::Execute {
                                    seq,
                                    lease_id,
                                    target_id,
                                    action_kind,
                                    input,
                                },
                            )) => match server.enqueue_session_input_rx(session_id.clone(), input) {
                                Ok(reply_rx) => {
                                    let rtc_reply = Arc::clone(&rtc_manager);
                                    let audit_reply = Arc::clone(&audit_buffer);
                                    let lease_reply = Arc::clone(&lease_fastpath);
                                    let srv_reply = Arc::clone(&server);
                                    tokio::spawn(async move {
                                        let res = reply_rx.await.unwrap_or_else(|_| {
                                            Err(RpcError::internal("session input worker terminated"))
                                        });
                                        let (outcome_json, outcome_label) = match res {
                                            Ok(_) => (json!({ "ok": true }), "ok"),
                                            Err(err) => {
                                                let code = fast_path_error_code(&err);
                                                if code == "input_unknown" {
                                                    for holds in lease_reply.revoke(&LeaseRevokeParams {
                                                        session_id: Some(session_id.clone()),
                                                        lease_id: Some(lease_id.clone()),
                                                        device_grant_id: None,
                                                        reason: "input_unknown".to_owned(),
                                                    }) {
                                                        Self::release_revoked_holds_via_server(&srv_reply, holds);
                                                    }
                                                }
                                                (
                                                    json!({ "ok": false, "code": code, "message": err.message }),
                                                    if code == "input_unknown" { "unknown" } else { "error" },
                                                )
                                            }
                                        };
                                        audit_reply.record(
                                            &session_id,
                                            &lease_id,
                                            &actor_id,
                                            &target_id,
                                            device_grant_id.as_deref(),
                                            &action_kind,
                                            outcome_label,
                                            now_epoch_ms(),
                                        );
                                        let reply = json!({
                                            "type": "input.result",
                                            "seq": seq,
                                            "outcome": outcome_json,
                                        })
                                        .to_string();
                                        let _ = rtc_reply.send_control_json(&peer_id, reply).await;
                                    });
                                }
                                Err(err) => {
                                    let reply = json!({
                                        "type": "input.result",
                                        "seq": seq,
                                        "outcome": { "ok": false, "code": "input_failed", "message": err.message },
                                    })
                                    .to_string();
                                    let _ = rtc_manager.send_control_json(&peer_id, reply).await;
                                }
                            },
                            Some((
                                _,
                                _,
                                _,
                                FastPathDecision::Reject {
                                    seq,
                                    code,
                                    message,
                                    expired_holds,
                                },
                            )) => {
                                if let Some(holds) = expired_holds {
                                    Self::release_revoked_holds_via_server(&server, holds);
                                }
                                let reply = json!({
                                    "type": "input.result",
                                    "seq": seq,
                                    "outcome": { "ok": false, "code": code, "message": message },
                                })
                                .to_string();
                                let _ = rtc_manager.send_control_json(&peer_id, reply).await;
                            }
                            _ => {
                                server.emit_notification(
                                    "media.rtc.control",
                                    json!({
                                        "peerId": peer_id,
                                        "sessionId": meta.map(|m| m.session_id),
                                        "text": text,
                                    }),
                                );
                            }
                        }
                    }
                    RtcPeerEvent::CursorPoseBinary { peer_id, data } => {
                        let session_id = peer_meta
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .get(&peer_id)
                            .map(|m| m.session_id.clone());
                        let binary_base64 = base64::engine::general_purpose::STANDARD.encode(&data);
                        server.emit_notification(
                            "media.rtc.pose",
                            json!({ "peerId": peer_id, "sessionId": session_id, "binaryBase64": binary_base64 }),
                        );
                    }
                    RtcPeerEvent::KeyframeRequested { peer_id } => {
                        let stream_id = peer_meta
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .get(&peer_id)
                            .map(|m| m.stream_id.clone());
                        if let Some(sid) = stream_id {
                            let _ = stream_engine.request_idr(&sid).await;
                        }
                    }
                    RtcPeerEvent::BweUpdated { peer_id, decision } => {
                        let session_id = peer_meta
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .get(&peer_id)
                            .map(|m| m.session_id.clone());
                        server.emit_notification(
                            "media.bwe",
                            json!({ "peerId": peer_id, "sessionId": session_id, "decision": decision }),
                        );
                    }
                    RtcPeerEvent::Telemetry { peer_id, stats } => {
                        let session_id = peer_meta
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .get(&peer_id)
                            .map(|m| m.session_id.clone());
                        server.emit_notification(
                            "media.telemetry",
                            json!({ "peerId": peer_id, "sessionId": session_id, "stats": stats }),
                        );
                    }
                }
            }
        });
    }

    async fn resolve_target(&self, target_id: &str) -> Result<ResolvedTargetInfo, RpcError> {
        #[cfg(target_os = "macos")]
        if let Some(summary) = self.macos_input_target(target_id) {
            return Ok(ResolvedTargetInfo { summary });
        }

        let targets = self.targets_list().await?;
        if target_id.is_empty() || target_id == "primary" || target_id == "display:primary" {
            if let Some(primary) = targets.iter().find(|t| t.kind == "display") {
                return Ok(ResolvedTargetInfo {
                    summary: primary.clone(),
                });
            }
        }
        if let Some(found) = targets.into_iter().find(|t| t.id == target_id) {
            return Ok(ResolvedTargetInfo { summary: found });
        }
        Err(RpcError::invalid_params(format!("unknown target_id '{target_id}'")))
    }

    #[cfg(target_os = "macos")]
    fn macos_input_target(&self, id: &str) -> Option<TargetSummary> {
        let (kind, pid, window_id, display_id, bounds) = if let Some(wid) = id.strip_prefix("window:") {
            let wid = wid.parse::<u32>().ok()?;
            let (pid, bounds) = ramulus_computer_macos::windows::window_input_geometry(wid)?;
            (
                "window",
                Some(i64::from(pid)),
                Some(u64::from(wid)),
                None,
                TargetBounds {
                    x: bounds.x,
                    y: bounds.y,
                    width: bounds.width,
                    height: bounds.height,
                },
            )
        } else {
            let display_id = if matches!(id, "" | "primary" | "display:primary") {
                None
            } else {
                Some(id.strip_prefix("display:")?.parse::<u32>().ok()?)
            };
            let bounds = ramulus_computer_macos::display::input_display_geometry(display_id)?;
            (
                "display",
                None,
                None,
                Some(bounds.display_id),
                TargetBounds {
                    x: bounds.x,
                    y: bounds.y,
                    width: bounds.width,
                    height: bounds.height,
                },
            )
        };
        Some(TargetSummary {
            id: id.to_owned(),
            kind: kind.into(),
            label: id.to_owned(),
            detail: None,
            app_name: None,
            pid,
            window_id,
            display_id,
            bounds,
            pixel_scale: None,
            space_id: None,
            on_current_space: None,
            background_capable: true,
            geometry_epoch: self.epoch.load(Ordering::Acquire),
        })
    }

    fn add_target_args(
        args: &mut serde_json::Map<String, Value>,
        window: Option<(i64, u64)>,
        tool: &str,
        is_agent: bool,
    ) {
        if cfg!(target_os = "macos") && is_agent && tool == "move_cursor" {
            if let Some((pid, wid)) = window {
                args.insert("target".into(), json!({"kind": "window", "pid": pid, "window_id": wid}));
            }
        } else if let Some((pid, wid)) = window {
            args.insert("pid".into(), json!(pid));
            args.insert("window_id".into(), json!(wid));
        } else {
            args.insert("scope".into(), json!("desktop"));
        }
    }

    fn coord_scale(target: &TargetSummary) -> f64 {
        #[cfg(target_os = "macos")]
        {
            if target.window_id.is_some() {
                let cx = target.bounds.x + target.bounds.width * 0.5;
                let cy = target.bounds.y + target.bounds.height * 0.5;
                ramulus_computer_macos::display_backing_scale_at(cx, cy)
            } else {
                ramulus_computer_macos::main_display_backing_scale()
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = target;
            1.0
        }
    }

    #[cfg(target_os = "macos")]
    fn logical_display_xy(target: &TargetSummary, nx: f64, ny: f64) -> (f64, f64) {
        let offset = |unit: f64, length: f64| (unit.clamp(0.0, 1.0) * length).min((length - 0.5).max(0.0));
        (
            target.bounds.x + offset(nx, target.bounds.width),
            target.bounds.y + offset(ny, target.bounds.height),
        )
    }

    fn target_xy(target: &TargetSummary, nx: f64, ny: f64) -> (f64, f64) {
        let offset = |unit: f64, length: f64| (unit.clamp(0.0, 1.0) * length).min((length - 0.5).max(0.0));
        let x = offset(nx, target.bounds.width);
        let y = offset(ny, target.bounds.height);
        let scale = Self::coord_scale(target);
        if target.window_id.is_some() {
            (x * scale, y * scale)
        } else {
            ((target.bounds.x + x) * scale, (target.bounds.y + y) * scale)
        }
    }

    #[cfg(target_os = "macos")]
    fn target_from_hit_window(
        &self,
        hit: ramulus_computer_macos::windows::DisplayHitWindow,
        display_id: Option<u32>,
    ) -> TargetSummary {
        let title = if hit.title.is_empty() {
            hit.app_name.clone()
        } else {
            hit.title
        };
        let cx = hit.bounds.x + hit.bounds.width * 0.5;
        let cy = hit.bounds.y + hit.bounds.height * 0.5;
        TargetSummary {
            id: format!("window:{}", hit.window_id),
            kind: "window".into(),
            label: title,
            detail: Some(hit.app_name.clone()),
            app_name: Some(hit.app_name),
            pid: Some(i64::from(hit.pid)),
            window_id: Some(u64::from(hit.window_id)),
            display_id: display_id.or_else(|| ramulus_computer_macos::display::display_id_for_bounds(&hit.bounds)),
            bounds: TargetBounds {
                x: hit.bounds.x,
                y: hit.bounds.y,
                width: hit.bounds.width,
                height: hit.bounds.height,
            },
            pixel_scale: Some(ramulus_computer_macos::display_backing_scale_at(cx, cy)),
            space_id: None,
            on_current_space: Some(true),
            background_capable: true,
            geometry_epoch: self.epoch.load(Ordering::Acquire),
        }
    }

    #[cfg(target_os = "macos")]
    fn remember_display_window(&self, session_key: &str, pid: i64, window_id: u64) {
        let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions.entry(session_key.to_owned()).or_default().last_display_window = Some((pid, window_id));
    }

    #[cfg(target_os = "macos")]
    fn window_local_logical_xy(bounds: &TargetBounds, lx: f64, ly: f64) -> (f64, f64) {
        let max_x = (bounds.width - 0.5).max(0.0);
        let max_y = (bounds.height - 0.5).max(0.0);
        ((lx - bounds.x).clamp(0.0, max_x), (ly - bounds.y).clamp(0.0, max_y))
    }

    #[cfg(target_os = "macos")]
    fn extract_scroll_deltas(&self, session_key: &str, dx: f64, dy: f64) -> (f64, f64) {
        let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
        if sessions.len() > 64 && !sessions.contains_key(session_key) {
            sessions.retain(|k, s| k == session_key || s.held_button.is_some());
        }
        let state = sessions.entry(session_key.to_owned()).or_default();
        state.scroll_res_x += dx;
        state.scroll_res_y += dy;
        let ix = state.scroll_res_x.trunc();
        let iy = state.scroll_res_y.trunc();
        state.scroll_res_x -= ix;
        state.scroll_res_y -= iy;
        (ix, iy)
    }

    #[cfg(target_os = "macos")]
    fn window_local_xy(win_target: &TargetSummary, lx: f64, ly: f64) -> (f64, f64) {
        let (local_x, local_y) = Self::window_local_logical_xy(&win_target.bounds, lx, ly);
        let scale = Self::coord_scale(win_target);
        (local_x * scale, local_y * scale)
    }

    /// Resolve a normal (`layer == 0`) background-capable app window under
    /// display-logical point `(lx, ly)`. Always records any hit layer-0 window
    /// on the session for subsequent keyboard routing, but returns `None` if
    /// the topmost surface is a popup/menu/Dock (`layer > 0`) or a
    /// pointer-reading toolkit (`Tk` / `Vcl` / `GdkQuartz`) that cannot accept
    /// PID-routed background clicks.
    #[cfg(target_os = "macos")]
    fn resolve_display_pointer_window(
        &self,
        target: &TargetSummary,
        session_key: &str,
        lx: f64,
        ly: f64,
    ) -> Option<TargetSummary> {
        let hit = ramulus_computer_macos::windows::topmost_window_at_point(lx, ly)?;
        if hit.layer != 0 {
            return None;
        }
        self.remember_display_window(session_key, i64::from(hit.pid), u64::from(hit.window_id));
        if ramulus_computer_macos::input::pointer_toolkit::detect(hit.pid).is_some() {
            return None;
        }
        Some(self.target_from_hit_window(hit, target.display_id))
    }

    /// Resolve the active/topmost normal (`layer == 0`) app window residing on
    /// `target`'s display so Agent keyboard input stays window-scoped.
    #[cfg(target_os = "macos")]
    fn resolve_display_keyboard_window(&self, target: &TargetSummary, session_key: &str) -> Option<TargetSummary> {
        let display_bounds = ramulus_computer_macos::windows::WindowBounds {
            x: target.bounds.x,
            y: target.bounds.y,
            width: target.bounds.width,
            height: target.bounds.height,
        };
        let remembered = {
            let sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
            sessions.get(session_key).and_then(|s| s.last_display_window)
        };
        if let Some((_, wid)) = remembered {
            if let Ok(wid_u32) = u32::try_from(wid) {
                if let Some(hit) = ramulus_computer_macos::windows::window_on_display(wid_u32, &display_bounds) {
                    return Some(self.target_from_hit_window(hit, target.display_id));
                }
            }
        }
        let hit = ramulus_computer_macos::windows::topmost_layer0_window_on_display(&display_bounds)?;
        self.remember_display_window(session_key, i64::from(hit.pid), u64::from(hit.window_id));
        Some(self.target_from_hit_window(hit, target.display_id))
    }

    async fn invoke_gesture(
        &self,
        target: &TargetSummary,
        session_id: Option<&str>,
        actor_kind: Option<&str>,
        tool: &str,
        mut args: serde_json::Map<String, Value>,
    ) -> Result<Value, RpcError> {
        let is_agent = actor_kind == Some("agent");
        Self::add_target_args(&mut args, target.pid.zip(target.window_id), tool, is_agent);
        if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            args.insert("session".into(), json!(sid));
        }
        args.insert("_input_origin".into(), json!(gesture_input_origin(actor_kind)));
        if ramulus_computer_core::post_action_wait::accepts(tool) {
            args.insert("post_action_wait".into(), json!("none"));
        }
        if target.window_id.is_none()
            && !is_agent
            && matches!(tool, "click" | "double_click" | "right_click" | "drag" | "scroll")
        {
            args.entry("delivery_mode").or_insert_with(|| json!("foreground"));
        }
        let value = if target.window_id.is_some() {
            self.sdk
                .invoke_native_window_raw(tool, Value::Object(args))
                .await
                .map_err(RpcError::internal)?
        } else {
            self.sdk
                .invoke_raw(tool, Value::Object(args))
                .await
                .map_err(RpcError::internal)?
        };
        if value.get("isError").and_then(Value::as_bool) == Some(true) {
            let reason = value
                .pointer("/structuredContent/refusal/message")
                .and_then(Value::as_str)
                .or_else(|| value.pointer("/content/0/text").and_then(Value::as_str))
                .unwrap_or("tool execution failed");
            return Err(RpcError::internal(format!("{tool}: {reason}")));
        }
        Ok(value)
    }
}

fn gesture_input_origin(actor_kind: Option<&str>) -> &'static str {
    if actor_kind == Some("agent") {
        "agent"
    } else {
        "human"
    }
}

/// Whether a display-logical point lies on a window's titlebar, unified tab bar,
/// or outer resize border where WindowServer requires global HID dragging rather
/// than PID-routed background content dragging.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_window_chrome_point(bounds: &TargetBounds, lx: f64, ly: f64) -> bool {
    let local_x = lx - bounds.x;
    let local_y = ly - bounds.y;
    local_y < 52.0
        || local_x < 8.0
        || local_x > (bounds.width - 8.0).max(0.0)
        || local_y > (bounds.height - 8.0).max(0.0)
}

fn click_args(
    x: f64,
    y: f64,
    button: PointerButton,
    count: u64,
    modifiers: &[Modifier],
) -> serde_json::Map<String, Value> {
    let button = match button {
        PointerButton::Left => "left",
        PointerButton::Right => "right",
        PointerButton::Middle => "middle",
    };
    let mut args = serde_json::Map::from_iter([
        ("x".into(), json!(x)),
        ("y".into(), json!(y)),
        ("button".into(), json!(button)),
        ("count".into(), json!(count)),
    ]);
    if !modifiers.is_empty() {
        args.insert("modifier".into(), json!(modifiers_to_strings(modifiers)));
    }
    args
}

fn parse_button(btn: Option<&str>) -> PointerButton {
    match btn.unwrap_or("left").to_ascii_lowercase().as_str() {
        "right" => PointerButton::Right,
        "middle" => PointerButton::Middle,
        _ => PointerButton::Left,
    }
}

fn parse_modifiers(mods: &[String]) -> Vec<Modifier> {
    mods.iter()
        .filter_map(|m| match m.to_ascii_lowercase().as_str() {
            "shift" => Some(Modifier::Shift),
            "ctrl" | "control" => Some(Modifier::Control),
            "alt" | "option" => Some(Modifier::Option),
            "cmd" | "command" | "meta" | "super" => Some(Modifier::Command),
            _ => None,
        })
        .collect()
}

fn modifiers_to_strings(mods: &[Modifier]) -> Vec<String> {
    mods.iter()
        .map(|m| match m {
            Modifier::Shift => "shift".to_owned(),
            Modifier::Control => "ctrl".to_owned(),
            Modifier::Option => "alt".to_owned(),
            Modifier::Command => "cmd".to_owned(),
            Modifier::Function => "fn".to_owned(),
        })
        .collect()
}

#[async_trait]
impl IpcV2Backend for DaemonIpcV2Backend {
    async fn hello(&self) -> DaemonHelloResult {
        DaemonHelloResult {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            protocol_version: 2,
            platform: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            encoders: self.encoders.clone(),
            capabilities: DaemonCapabilities {
                #[cfg(target_os = "macos")]
                targeted_recording: ramulus_computer_macos::video_sckit::supports_targeted_recording(),
                #[cfg(not(target_os = "macos"))]
                targeted_recording: false,
                #[cfg(target_os = "macos")]
                studio_recording: ramulus_computer_macos::video_sckit::supports_studio_recording(),
                #[cfg(not(target_os = "macos"))]
                studio_recording: false,
                #[cfg(target_os = "macos")]
                studio_cursor_events: ramulus_computer_macos::video_sckit::supports_studio_recording(),
                #[cfg(not(target_os = "macos"))]
                studio_cursor_events: false,
                #[cfg(target_os = "macos")]
                studio_application_audio: ramulus_computer_macos::video_sckit::supports_studio_recording(),
                #[cfg(not(target_os = "macos"))]
                studio_application_audio: false,
                protected_recording: cfg!(target_os = "macos"),
                pointer_shape: ramulus_computer_core::pointer_shape::pointer_shape_backend().is_some(),
                background_input: true,
                media: Some(DaemonMediaCapabilities {
                    rust_webrtc: true,
                    hevc_webrtc: self.encoders.iter().any(|e| e == "hevc"),
                    opus_audio: true,
                    direct_ws: true,
                    browser_media: true,
                    input_fast_path: true,
                    relay_mux: true,
                }),
                blackout_zones: true,
                live_annotations: true,
                global_kill_switch: true,
                ai_vision_tap: true,
                scoped_vision_frames: true,
                ax_prune_v2: true,
            },
        }
    }

    fn configure_cursor(
        &self,
        session: &str,
        settings: Option<ramulus_computer_core::cursor_events::CursorPresentation>,
    ) {
        self.sdk.configure_cursor(session, settings);
    }

    async fn configure(&self, params: Value) -> Result<Value, RpcError> {
        apply_core_daemon_configure(&params)?;
        let tuning = runtime_tuning();
        ramulus_computer_overlay::theme::set_configured_accent_rgb(tuning.accent_rgb);
        ramulus_computer_overlay::set_capture_exclusion_enabled(tuning.capture_exclusion);
        self.stream_engine
            .set_default_idle_encoder_release_s(tuning.idle_encoder_release_s);
        self.stream_engine
            .set_default_capture_exclusion(tuning.capture_exclusion);
        Ok(serde_json::to_value(tuning).unwrap_or_else(|_| json!({})))
    }

    async fn permissions_status(&self) -> PermissionsStatusResult {
        #[cfg(target_os = "macos")]
        {
            let fresh = tokio::task::spawn_blocking(|| {
                ramulus_computer_macos::permissions::fresh_status_bounded(std::time::Duration::from_secs(2))
                    .ok()
                    .map(|s| (s.accessibility, s.screen_recording))
            })
            .await
            .ok()
            .flatten();

            resolve_macos_permissions_status(
                fresh,
                ramulus_computer_macos::permissions::status::accessibility_granted,
                ramulus_computer_macos::permissions::status::screen_recording_granted,
            )
        }
        #[cfg(not(target_os = "macos"))]
        {
            PermissionsStatusResult {
                accessibility: true,
                screen_recording: true,
                restart_required: false,
            }
        }
    }

    async fn permissions_request(&self) -> Result<PermissionsStatusResult, RpcError> {
        let _ = self.sdk.invoke_raw("check_permissions", json!({})).await;
        Ok(self.permissions_status().await)
    }

    async fn targets_list(&self) -> Result<Vec<TargetSummary>, RpcError> {
        let epoch = self.epoch.load(Ordering::Acquire);
        #[cfg(target_os = "macos")]
        {
            let mut out = Vec::new();
            unsafe {
                extern "C" {
                    fn CGMainDisplayID() -> u32;
                    fn CGGetOnlineDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
                }
                let main = CGMainDisplayID();
                let mut ids = [0u32; 32];
                let mut count = 0u32;
                let _ = CGGetOnlineDisplayList(32, ids.as_mut_ptr(), &mut count);
                let slice = &ids[..count.min(32) as usize];
                for &did in slice {
                    let Some(b) = ramulus_computer_macos::display::input_display_geometry(Some(did)) else {
                        continue;
                    };
                    let (id_str, label) =
                        display_target_descriptor(did, main, b.width.round() as u32, b.height.round() as u32);
                    out.push(TargetSummary {
                        id: id_str,
                        kind: "display".into(),
                        label,
                        detail: Some(format!("{}x{}", b.width as u32, b.height as u32)),
                        app_name: None,
                        pid: None,
                        window_id: None,
                        display_id: Some(did),
                        bounds: TargetBounds {
                            x: b.x,
                            y: b.y,
                            width: b.width,
                            height: b.height,
                        },
                        pixel_scale: Some(ramulus_computer_macos::display_backing_scale_at(
                            b.x + b.width * 0.5,
                            b.y + b.height * 0.5,
                        )),
                        space_id: None,
                        on_current_space: Some(true),
                        background_capable: true,
                        geometry_epoch: epoch,
                    });
                }
            }

            let own_pid = std::process::id() as i32;
            let mut bg_capable_cache: HashMap<i32, bool> = HashMap::new();
            let mut headless_cache: HashMap<i32, bool> = HashMap::new();
            for w in ramulus_computer_macos::windows::all_windows() {
                // Skip non-standard layers, own overlay/helper windows, macOS menu-bar/status strips
                // (<= 44pt tall), tiny utility widgets, unnamed off-space Cocoa helper ghosts,
                // and platform windows created by Chromium Headless. New Headless shares the
                // regular Chromium window stack, so WindowServer can report its hidden pages
                // under the user's installed browser name.
                if w.layer != 0
                    || w.pid == own_pid
                    || ramulus_computer_macos::windows::is_non_interactive_layer0_window(&w.app_name, &w.title)
                    || *headless_cache
                        .entry(w.pid)
                        .or_insert_with(|| ramulus_computer_macos::browser::platform::is_headless_process(w.pid))
                    || w.bounds.width < 80.0
                    || w.bounds.height <= 44.0
                    || (w.title.is_empty() && w.on_current_space != Some(true))
                {
                    continue;
                }
                let bg_capable = *bg_capable_cache.entry(w.pid).or_insert_with(|| {
                    ramulus_computer_macos::input::pointer_toolkit::detect(w.pid).is_none()
                        && ramulus_computer_macos::input::keyboard::key_forwarder_for_pid(w.pid).is_none()
                });
                let title = if w.title.is_empty() {
                    w.app_name.clone()
                } else {
                    w.title.clone()
                };
                out.push(TargetSummary {
                    id: format!("window:{}", w.window_id),
                    kind: "window".into(),
                    label: title,
                    detail: Some(w.app_name.clone()),
                    app_name: Some(w.app_name),
                    pid: Some(i64::from(w.pid)),
                    window_id: Some(u64::from(w.window_id)),
                    display_id: ramulus_computer_macos::display::display_id_for_bounds(&w.bounds),
                    bounds: TargetBounds {
                        x: w.bounds.x,
                        y: w.bounds.y,
                        width: w.bounds.width,
                        height: w.bounds.height,
                    },
                    pixel_scale: Some(ramulus_computer_macos::display_backing_scale_at(
                        w.bounds.x + w.bounds.width * 0.5,
                        w.bounds.y + w.bounds.height * 0.5,
                    )),
                    space_id: w.current_space_id,
                    on_current_space: w.on_current_space,
                    background_capable: bg_capable,
                    geometry_epoch: epoch,
                });
            }
            return Ok(out);
        }

        #[cfg(not(target_os = "macos"))]
        {
            let mut out = Vec::new();
            let screen = self.sdk.invoke_raw("get_screen_size", json!({})).await.ok();
            let (sw, sh) = screen
                .as_ref()
                .and_then(|v| {
                    let sc = v.get("structuredContent").unwrap_or(v);
                    Some((
                        sc.get("width").and_then(Value::as_f64)?,
                        sc.get("height").and_then(Value::as_f64)?,
                    ))
                })
                .unwrap_or((1920.0, 1080.0));
            out.push(TargetSummary {
                id: "primary".into(),
                kind: "display".into(),
                label: format!("Primary Display ({}x{})", sw as u32, sh as u32),
                detail: Some(format!("{}x{}", sw as u32, sh as u32)),
                app_name: None,
                pid: None,
                window_id: None,
                display_id: Some(0),
                bounds: TargetBounds {
                    x: 0.0,
                    y: 0.0,
                    width: sw,
                    height: sh,
                },
                pixel_scale: None,
                space_id: None,
                on_current_space: Some(true),
                background_capable: true,
                geometry_epoch: epoch,
            });

            if let Ok(wins) = self.sdk.invoke_raw("list_windows", json!({})).await {
                let list = wins
                    .get("structuredContent")
                    .and_then(|s| s.get("windows"))
                    .or_else(|| wins.get("windows"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for w in list {
                    let wid = w.get("window_id").and_then(Value::as_u64);
                    let pid = w.get("pid").and_then(Value::as_i64);
                    let Some(wid) = wid else { continue };
                    let b = w.get("bounds");
                    let bx = b.and_then(|x| x.get("x")).and_then(Value::as_f64).unwrap_or(0.0);
                    let by = b.and_then(|x| x.get("y")).and_then(Value::as_f64).unwrap_or(0.0);
                    let bw = b.and_then(|x| x.get("width")).and_then(Value::as_f64).unwrap_or(0.0);
                    let bh = b.and_then(|x| x.get("height")).and_then(Value::as_f64).unwrap_or(0.0);
                    if bw <= 1.0 || bh <= 1.0 {
                        continue;
                    }
                    let app_name = w.get("app_name").and_then(Value::as_str).map(str::to_owned);
                    let title = w
                        .get("title")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .or_else(|| app_name.clone())
                        .unwrap_or_else(|| format!("Window {wid}"));
                    out.push(TargetSummary {
                        id: format!("window:{wid}"),
                        kind: "window".into(),
                        label: title,
                        detail: app_name.clone(),
                        app_name,
                        pid,
                        window_id: Some(wid),
                        display_id: None,
                        bounds: TargetBounds {
                            x: bx,
                            y: by,
                            width: bw,
                            height: bh,
                        },
                        pixel_scale: None,
                        space_id: None,
                        on_current_space: Some(true),
                        background_capable: true,
                        geometry_epoch: epoch,
                    });
                }
            }
            Ok(out)
        }
    }

    async fn resolve_target_bounds(&self, target_id: Option<&str>) -> Result<(TargetBounds, u32), RpcError> {
        let tid = target_id.unwrap_or("primary");
        let resolved = self.resolve_target(tid).await?;
        Ok((resolved.summary.bounds, resolved.summary.geometry_epoch))
    }

    async fn display_windows(&self, display_id: u32) -> Result<Value, RpcError> {
        #[cfg(target_os = "macos")]
        {
            let windows =
                tokio::task::spawn_blocking(move || ramulus_computer_macos::display::windows_on_display(display_id))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
            let items: Vec<Value> = windows
                .into_iter()
                .map(|w| {
                    json!({
                        "pid": w.pid,
                        "windowId": w.window_id,
                        "appName": w.app_name,
                        "title": w.title,
                        "displayId": w.display_id,
                        "bounds": {
                            "x": w.bounds.x,
                            "y": w.bounds.y,
                            "width": w.bounds.width,
                            "height": w.bounds.height,
                        }
                    })
                })
                .collect();
            Ok(json!({ "windows": items }))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = display_id;
            Ok(json!({ "windows": [] }))
        }
    }

    async fn display_move_window(&self, display_id: u32, pid: i32, window_id: u32) -> Result<Value, RpcError> {
        #[cfg(target_os = "macos")]
        {
            let bounds = tokio::task::spawn_blocking(move || {
                ramulus_computer_macos::display::move_window_to_display(pid, window_id, display_id)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::invalid_params)?;
            let next_epoch = self.epoch.fetch_add(1, Ordering::AcqRel) + 1;
            self.stream_engine.sync_geometry_epoch(next_epoch).await;
            Ok(json!({
                "ok": true,
                "displayId": display_id,
                "pid": pid,
                "windowId": window_id,
                "bounds": {
                    "x": bounds.x,
                    "y": bounds.y,
                    "width": bounds.width,
                    "height": bounds.height,
                }
            }))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (display_id, pid, window_id);
            Err(RpcError::method_not_found("display.move_window"))
        }
    }

    async fn display_launch(&self, display_id: u32, app: Option<&str>, url: Option<&str>) -> Result<Value, RpcError> {
        #[cfg(target_os = "macos")]
        {
            let app_owned = app.map(str::to_owned);
            let url_owned = url.map(str::to_owned);
            let launched = app_owned.as_deref().or(url_owned.as_deref()).unwrap_or("").to_owned();
            let (pid, window_id, moved) = tokio::task::spawn_blocking(move || {
                ramulus_computer_macos::display::launch_on_display(
                    display_id,
                    app_owned.as_deref(),
                    url_owned.as_deref(),
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)?;
            if moved {
                let next_epoch = self.epoch.fetch_add(1, Ordering::AcqRel) + 1;
                self.stream_engine.sync_geometry_epoch(next_epoch).await;
            }
            Ok(json!({
                "displayId": display_id,
                "launched": launched,
                "pid": pid,
                "windowId": window_id,
                "movedToDisplay": moved,
            }))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (display_id, app, url);
            Err(RpcError::method_not_found("display.launch"))
        }
    }

    async fn display_curtain(&self, display_id: u32, active: bool) -> Result<Value, RpcError> {
        #[cfg(target_os = "macos")]
        {
            let (is_active, supported) =
                tokio::task::spawn_blocking(move || ramulus_computer_macos::curtain::set_curtain(display_id, active))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({
                "displayId": display_id,
                "active": is_active,
                "supported": supported,
            }))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = active;
            Ok(json!({
                "displayId": display_id,
                "active": false,
                "supported": false,
            }))
        }
    }

    async fn clipboard_read_rich(&self, include_image: bool) -> Result<Value, RpcError> {
        #[cfg(target_os = "macos")]
        {
            use base64::Engine as _;
            use ramulus_computer_core::clipboard::ClipboardBackend as _;
            let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
                let cb = ramulus_computer_macos::tools::clipboard::MacosClipboard::new();
                let types = cb.available_formats()?;
                let text = cb.read_text().ok().flatten();
                let image_png = if include_image {
                    cb.read_image_png().ok().flatten()
                } else {
                    None
                };
                let image_base64 = image_png
                    .as_deref()
                    .filter(|b| b.len() <= 6 * 1024 * 1024)
                    .map(|b| base64::engine::general_purpose::STANDARD.encode(b));
                Ok(json!({
                    "supported": true,
                    "types": types,
                    "text": text,
                    "imageBase64": image_base64,
                    "imageMime": image_base64.as_ref().map(|_| "image/png"),
                }))
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?;
            match res {
                Ok(v) => Ok(v),
                Err(_) => Ok(json!({ "supported": false, "types": [], "text": null })),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = include_image;
            Err(RpcError::method_not_found("clipboard.read"))
        }
    }

    async fn clipboard_write_rich(
        &self,
        text: Option<String>,
        image_base64: Option<String>,
        file_path: Option<String>,
    ) -> Result<Value, RpcError> {
        #[cfg(target_os = "macos")]
        {
            use base64::Engine as _;
            use ramulus_computer_core::clipboard::ClipboardBackend as _;
            let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
                let cb = ramulus_computer_macos::tools::clipboard::MacosClipboard::new();
                let written_type = if let Some(b64) = image_base64 {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(b64.trim())
                        .map_err(|e| format!("invalid image base64: {e}"))?;
                    if bytes.len() > 8 * 1024 * 1024 {
                        return Err("image clipboard payload exceeds 8 MiB".into());
                    }
                    cb.write_image_bytes(&bytes)?;
                    "image"
                } else if let Some(fp) = file_path {
                    cb.write_file_url(&fp)?;
                    "file_url"
                } else if let Some(t) = text {
                    cb.write_text(t)?;
                    "text"
                } else {
                    return Err("text, imageBase64, or filePath is required".into());
                };
                let types = cb.available_formats().unwrap_or_default();
                Ok(json!({
                    "supported": true,
                    "writtenType": written_type,
                    "types": types,
                }))
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?;
            res.map_err(RpcError::invalid_params)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (text, image_base64, file_path);
            Err(RpcError::method_not_found("clipboard.write"))
        }
    }

    async fn input_pointer(&self, params: InputPointerParams) -> Result<Value, RpcError> {
        let resolved = self.resolve_target(&params.target_id).await?;
        let target = resolved.summary;
        if target.geometry_epoch > 0 && params.geometry_epoch != target.geometry_epoch {
            return Err(RpcError::stale_geometry_epoch(
                target.geometry_epoch,
                params.geometry_epoch,
            ));
        }

        check_window_owner(params.expected_pid, target.pid)?;
        if params
            .expected_width
            .is_some_and(|width| (width - target.bounds.width).abs() > 1.0)
            || params
                .expected_height
                .is_some_and(|height| (height - target.bounds.height).abs() > 1.0)
        {
            return Err(RpcError {
                code: -32001,
                message: "The selected target changed size".into(),
                data: Some(json!({ "code": "stale_geometry_epoch" })),
            });
        }

        let (x, y) = Self::target_xy(&target, params.nx, params.ny);
        let mods = parse_modifiers(&params.modifiers);
        let btn = parse_button(params.button.as_deref());

        #[cfg(target_os = "macos")]
        if target.window_id.is_none() {
            let is_agent = params.actor_kind.as_deref() == Some("agent");
            let (lx, ly) = Self::logical_display_xy(&target, params.nx, params.ny);
            let preserve = is_agent || params.preserve_host_pointer;
            let button_str = match btn {
                PointerButton::Right => "right",
                PointerButton::Middle => "middle",
                PointerButton::Left => "left",
            };
            let mod_strings = modifiers_to_strings(&mods);
            let session_key = params.session_id.as_deref().unwrap_or("default");
            let actor_opt = if is_agent { Some("agent") } else { Some("human") };

            match params.action.as_str() {
                "move" | "pointer_move" => {
                    if is_agent {
                        let mut args = serde_json::Map::new();
                        args.insert("x".into(), json!(lx));
                        args.insert("y".into(), json!(ly));
                        self.invoke_gesture(&target, params.session_id.as_deref(), actor_opt, "move_cursor", args)
                            .await?;
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    if preserve {
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    let held = {
                        let sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                        sessions.get(session_key).and_then(|s| s.held_button.clone())
                    };
                    tokio::task::spawn_blocking(move || {
                        let mod_refs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                        if let Some(held_btn) = held {
                            ramulus_computer_macos::input::mouse::human_drag_step_desktop(lx, ly, &held_btn, &mod_refs)
                        } else {
                            ramulus_computer_macos::input::mouse::human_move_desktop(lx, ly)
                        }
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                }
                "click" | "double_click" | "right_click" => {
                    let eff_btn = if params.action == "right_click" {
                        "right"
                    } else {
                        button_str
                    };
                    let eff_btn_enum = if params.action == "right_click" {
                        PointerButton::Right
                    } else {
                        btn
                    };
                    let count = if params.action == "double_click" {
                        2usize
                    } else {
                        usize::from(params.click_count.unwrap_or(1).max(1))
                    };
                    if is_agent {
                        if let Some(win) = self.resolve_display_pointer_window(&target, session_key, lx, ly) {
                            let (wx, wy) = Self::window_local_xy(&win, lx, ly);
                            self.invoke_gesture(
                                &win,
                                params.session_id.as_deref(),
                                actor_opt,
                                "click",
                                click_args(wx, wy, eff_btn_enum, count as u64, &mods),
                            )
                            .await?;
                            return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                        }
                    }
                    tokio::task::spawn_blocking(move || {
                        let _focus = if is_agent {
                            ramulus_computer_macos::input::mouse::AgentFocusRestore::capture()
                        } else {
                            None
                        };
                        let _restore = if preserve {
                            ramulus_computer_macos::input::mouse::ViewerPointerRestore::capture(lx, ly)
                        } else {
                            None
                        };
                        let mod_refs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                        ramulus_computer_macos::input::mouse::human_click_desktop(
                            lx, ly, eff_btn, count, &mod_refs, preserve,
                        )
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                }
                "wheel" | "scroll" => {
                    let raw_dx = params.dx.unwrap_or(0.0);
                    let raw_dy = params.dy.unwrap_or(0.0);
                    let (dx, dy) = self.extract_scroll_deltas(session_key, raw_dx, raw_dy);
                    if dx == 0.0 && dy == 0.0 {
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    let smooth = params.smooth.unwrap_or(true);
                    if is_agent {
                        if let Some(win) = self.resolve_display_pointer_window(&target, session_key, lx, ly) {
                            let (direction, mag) = if dy.abs() >= dx.abs() {
                                (if dy >= 0.0 { "down" } else { "up" }, dy.abs())
                            } else {
                                (if dx >= 0.0 { "right" } else { "left" }, dx.abs())
                            };
                            let clicks = (mag / 80.0).round().clamp(1.0, 4.0) as i64;
                            let (wx, wy) = Self::window_local_xy(&win, lx, ly);
                            let mut map = serde_json::Map::new();
                            map.insert("direction".into(), json!(direction));
                            map.insert("amount".into(), json!(clicks));
                            map.insert("x".into(), json!(wx));
                            map.insert("y".into(), json!(wy));
                            self.invoke_gesture(&win, params.session_id.as_deref(), actor_opt, "scroll", map)
                                .await?;
                            return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                        }
                    }
                    tokio::task::spawn_blocking(move || {
                        let _restore = if preserve {
                            ramulus_computer_macos::input::mouse::ViewerPointerRestore::capture(lx, ly)
                        } else {
                            None
                        };
                        let mod_refs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                        ramulus_computer_macos::input::mouse::human_scroll_desktop(
                            lx, ly, dx, dy, smooth, &mod_refs, preserve,
                        )
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                }
                "drag" => {
                    let (to_lx, to_ly) = Self::logical_display_xy(
                        &target,
                        params.to_nx.unwrap_or(params.nx),
                        params.to_ny.unwrap_or(params.ny),
                    );
                    if is_agent {
                        if let Some(win) = self.resolve_display_pointer_window(&target, session_key, lx, ly) {
                            if !is_window_chrome_point(&win.bounds, lx, ly) {
                                let (fx, fy) = Self::window_local_xy(&win, lx, ly);
                                let (tx, ty) = Self::window_local_xy(&win, to_lx, to_ly);
                                let mut map = serde_json::Map::new();
                                map.insert("from_x".into(), json!(fx));
                                map.insert("from_y".into(), json!(fy));
                                map.insert("to_x".into(), json!(tx));
                                map.insert("to_y".into(), json!(ty));
                                map.insert("duration_ms".into(), json!(120));
                                map.insert("steps".into(), json!(10));
                                self.invoke_gesture(&win, params.session_id.as_deref(), actor_opt, "drag", map)
                                    .await?;
                                return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                            }
                        }
                    }
                    tokio::task::spawn_blocking(move || {
                        let _focus = if is_agent {
                            ramulus_computer_macos::input::mouse::AgentFocusRestore::capture()
                        } else {
                            None
                        };
                        let _restore = if preserve {
                            ramulus_computer_macos::input::mouse::ViewerPointerRestore::capture(to_lx, to_ly)
                        } else {
                            None
                        };
                        let mod_refs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                        ramulus_computer_macos::input::mouse::human_drag_desktop(
                            lx, ly, to_lx, to_ly, button_str, &mod_refs,
                        )
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                }
                "down" | "pointer_down" | "up" | "pointer_up" => {
                    let is_down = matches!(params.action.as_str(), "down" | "pointer_down");
                    let click_count = i64::from(params.click_count.unwrap_or(1).max(1));
                    if !preserve {
                        {
                            let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                            let state = sessions.entry(session_key.to_owned()).or_default();
                            state.held_button = is_down.then(|| button_str.to_owned());
                        }
                        tokio::task::spawn_blocking(move || {
                            let mod_refs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                            ramulus_computer_macos::input::mouse::human_pointer_button_desktop(
                                lx,
                                ly,
                                button_str,
                                is_down,
                                click_count,
                                &mod_refs,
                            )
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    // Same-host chrome / empty-desktop / Agent mode: fold down->up into atomic click/drag.
                    let phase = if is_down { PointerPhase::Down } else { PointerPhase::Up };
                    let gestures = {
                        let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                        let state = sessions.entry(session_key.to_owned()).or_default();
                        state.folder.fold(
                            &[InteractiveInputEvent::Pointer {
                                x_normalized: params.nx.clamp(0.0, 1.0),
                                y_normalized: params.ny.clamp(0.0, 1.0),
                                phase,
                                button: Some(btn),
                                modifiers: mods.clone(),
                            }],
                            (
                                target.bounds.width.max(1.0).round() as u32,
                                target.bounds.height.max(1.0).round() as u32,
                            ),
                        )
                    };
                    for g in gestures {
                        match g {
                            Gesture::Click {
                                x: gx,
                                y: gy,
                                button,
                                modifiers,
                            } => {
                                let (clx, cly) = Self::logical_display_xy(&target, gx, gy);
                                let bstr = match button {
                                    PointerButton::Right => "right",
                                    PointerButton::Middle => "middle",
                                    PointerButton::Left => "left",
                                };
                                let mstrs = modifiers_to_strings(&modifiers);
                                let count = usize::from(params.click_count.unwrap_or(1).max(1));
                                if is_agent {
                                    if let Some(win) =
                                        self.resolve_display_pointer_window(&target, session_key, clx, cly)
                                    {
                                        let (wx, wy) = Self::window_local_xy(&win, clx, cly);
                                        self.invoke_gesture(
                                            &win,
                                            params.session_id.as_deref(),
                                            actor_opt,
                                            "click",
                                            click_args(wx, wy, button, count as u64, &modifiers),
                                        )
                                        .await?;
                                        continue;
                                    }
                                }
                                tokio::task::spawn_blocking(move || {
                                    let _focus = if is_agent {
                                        ramulus_computer_macos::input::mouse::AgentFocusRestore::capture()
                                    } else {
                                        None
                                    };
                                    let _restore =
                                        ramulus_computer_macos::input::mouse::ViewerPointerRestore::capture(clx, cly);
                                    let mrefs: Vec<&str> = mstrs.iter().map(String::as_str).collect();
                                    ramulus_computer_macos::input::mouse::human_click_desktop(
                                        clx, cly, bstr, count, &mrefs, true,
                                    )
                                })
                                .await
                                .map_err(|e| RpcError::internal(e.to_string()))?
                                .map_err(|e| RpcError::internal(e.to_string()))?;
                            }
                            Gesture::Drag {
                                from,
                                to,
                                button,
                                modifiers,
                            } => {
                                let (flx, fly) = Self::logical_display_xy(&target, from.0, from.1);
                                let (tlx, tly) = Self::logical_display_xy(&target, to.0, to.1);
                                let bstr = match button {
                                    PointerButton::Right => "right",
                                    PointerButton::Middle => "middle",
                                    PointerButton::Left => "left",
                                };
                                let mstrs = modifiers_to_strings(&modifiers);
                                if is_agent {
                                    if let Some(win) =
                                        self.resolve_display_pointer_window(&target, session_key, flx, fly)
                                    {
                                        if !is_window_chrome_point(&win.bounds, flx, fly) {
                                            let (fx, fy) = Self::window_local_xy(&win, flx, fly);
                                            let (tx, ty) = Self::window_local_xy(&win, tlx, tly);
                                            let mut map = serde_json::Map::new();
                                            map.insert("from_x".into(), json!(fx));
                                            map.insert("from_y".into(), json!(fy));
                                            map.insert("to_x".into(), json!(tx));
                                            map.insert("to_y".into(), json!(ty));
                                            map.insert("duration_ms".into(), json!(120));
                                            map.insert("steps".into(), json!(10));
                                            self.invoke_gesture(
                                                &win,
                                                params.session_id.as_deref(),
                                                actor_opt,
                                                "drag",
                                                map,
                                            )
                                            .await?;
                                            continue;
                                        }
                                    }
                                }
                                tokio::task::spawn_blocking(move || {
                                    let _focus = if is_agent {
                                        ramulus_computer_macos::input::mouse::AgentFocusRestore::capture()
                                    } else {
                                        None
                                    };
                                    let _restore =
                                        ramulus_computer_macos::input::mouse::ViewerPointerRestore::capture(tlx, tly);
                                    let mrefs: Vec<&str> = mstrs.iter().map(String::as_str).collect();
                                    ramulus_computer_macos::input::mouse::human_drag_desktop(
                                        flx, fly, tlx, tly, bstr, &mrefs,
                                    )
                                })
                                .await
                                .map_err(|e| RpcError::internal(e.to_string()))?
                                .map_err(|e| RpcError::internal(e.to_string()))?;
                            }
                            _ => {}
                        }
                    }
                    return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                }
                _ => {}
            }
        }

        // macOS direct window target fast interactive path for human viewers (<1ms zero-sleep).
        #[cfg(target_os = "macos")]
        if let (Some(pid), Some(wid)) = (target.pid, target.window_id) {
            if params.actor_kind.as_deref() != Some("agent") {
                let (lx, ly) = Self::logical_display_xy(&target, params.nx, params.ny);
                let (wlx, wly) = Self::window_local_logical_xy(&target.bounds, lx, ly);
                let button_str = match btn {
                    PointerButton::Right => "right",
                    PointerButton::Middle => "middle",
                    PointerButton::Left => "left",
                };
                let mod_strings = modifiers_to_strings(&mods);
                let session_key = params.session_id.as_deref().unwrap_or("default");
                let pid_i32 = pid as i32;
                let wid_u32 = wid as u32;
                match params.action.as_str() {
                    "move" | "pointer_move" => {
                        let held = {
                            let sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                            sessions.get(session_key).and_then(|s| s.held_button.clone())
                        };
                        tokio::task::spawn_blocking(move || {
                            let mrefs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                            if let Some(held_btn) = held {
                                ramulus_computer_macos::input::mouse::human_drag_step_window(
                                    pid_i32, wid_u32, lx, ly, wlx, wly, &held_btn, &mrefs,
                                )
                            } else {
                                ramulus_computer_macos::input::mouse::human_move_window(
                                    pid_i32, wid_u32, lx, ly, wlx, wly, &mrefs,
                                )
                            }
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    "down" | "pointer_down" | "up" | "pointer_up" => {
                        let is_down = matches!(params.action.as_str(), "down" | "pointer_down");
                        let click_count = i64::from(params.click_count.unwrap_or(1).max(1));
                        {
                            let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                            let state = sessions.entry(session_key.to_owned()).or_default();
                            state.held_button = is_down.then(|| button_str.to_owned());
                        }
                        tokio::task::spawn_blocking(move || {
                            let mrefs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                            ramulus_computer_macos::input::mouse::human_pointer_button_window(
                                pid_i32,
                                wid_u32,
                                lx,
                                ly,
                                wlx,
                                wly,
                                button_str,
                                is_down,
                                click_count,
                                &mrefs,
                            )
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    "click" | "double_click" | "right_click" => {
                        let eff_btn = if params.action == "right_click" {
                            "right"
                        } else {
                            button_str
                        };
                        let count = if params.action == "double_click" {
                            2usize
                        } else {
                            usize::from(params.click_count.unwrap_or(1).max(1))
                        };
                        tokio::task::spawn_blocking(move || {
                            let mrefs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                            ramulus_computer_macos::input::mouse::human_click_window(
                                pid_i32, wid_u32, lx, ly, wlx, wly, eff_btn, count, &mrefs,
                            )
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    "wheel" | "scroll" => {
                        let (dx, dy) =
                            self.extract_scroll_deltas(session_key, params.dx.unwrap_or(0.0), params.dy.unwrap_or(0.0));
                        if dx == 0.0 && dy == 0.0 {
                            return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                        }
                        let smooth = params.smooth.unwrap_or(true);
                        tokio::task::spawn_blocking(move || {
                            let mrefs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                            ramulus_computer_macos::input::mouse::human_scroll_window(
                                pid_i32, wid_u32, lx, ly, wlx, wly, dx, dy, smooth, &mrefs,
                            )
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    "drag" => {
                        let (to_lx, to_ly) = Self::logical_display_xy(
                            &target,
                            params.to_nx.unwrap_or(params.nx),
                            params.to_ny.unwrap_or(params.ny),
                        );
                        let to_local = Self::window_local_logical_xy(&target.bounds, to_lx, to_ly);
                        tokio::task::spawn_blocking(move || {
                            let mrefs: Vec<&str> = mod_strings.iter().map(String::as_str).collect();
                            ramulus_computer_macos::input::mouse::human_drag_window(
                                pid_i32,
                                wid_u32,
                                (lx, ly),
                                (wlx, wly),
                                (to_lx, to_ly),
                                to_local,
                                button_str,
                                &mrefs,
                            )
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                        return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                    }
                    _ => {}
                }
            }
        }

        let actor_opt = params.actor_kind.as_deref();
        match params.action.as_str() {
            "move" | "pointer_move" => {
                let mut map = serde_json::Map::new();
                map.insert("x".into(), json!(x));
                map.insert("y".into(), json!(y));
                if target.window_id.is_none() || (cfg!(target_os = "macos") && actor_opt == Some("agent")) {
                    if cfg!(target_os = "macos") && actor_opt == Some("human") {
                        map.insert("delivery_mode".into(), json!("foreground"));
                    }
                    self.invoke_gesture(&target, params.session_id.as_deref(), actor_opt, "move_cursor", map)
                        .await?;
                }
            }
            "click" | "double_click" | "right_click" => {
                let button = if params.action == "right_click" {
                    PointerButton::Right
                } else {
                    btn
                };
                let count = if params.action == "double_click" {
                    2
                } else {
                    params.click_count.unwrap_or(1)
                };
                self.invoke_gesture(
                    &target,
                    params.session_id.as_deref(),
                    actor_opt,
                    "click",
                    click_args(x, y, button, count.into(), &mods),
                )
                .await?;
            }
            "drag" => {
                let to_nx = params.to_nx.unwrap_or(params.nx);
                let to_ny = params.to_ny.unwrap_or(params.ny);
                let (to_x, to_y) = Self::target_xy(&target, to_nx, to_ny);
                let mut map = serde_json::Map::new();
                map.insert("from_x".into(), json!(x));
                map.insert("from_y".into(), json!(y));
                map.insert("to_x".into(), json!(to_x));
                map.insert("to_y".into(), json!(to_y));
                if cfg!(target_os = "macos") {
                    map.insert("duration_ms".into(), json!(120));
                    map.insert("steps".into(), json!(10));
                }
                self.invoke_gesture(&target, params.session_id.as_deref(), actor_opt, "drag", map)
                    .await?;
            }
            "wheel" | "scroll" => {
                let dx = params.dx.unwrap_or(0.0);
                let dy = params.dy.unwrap_or(0.0);
                let (direction, mag) = if dy.abs() >= dx.abs() {
                    (if dy >= 0.0 { "down" } else { "up" }, dy.abs())
                } else {
                    (if dx >= 0.0 { "right" } else { "left" }, dx.abs())
                };
                if mag == 0.0 {
                    return Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }));
                }
                // Browser wheel values are pixels. The native tool expects discrete steps.
                let clicks = (mag / 80.0).round().clamp(1.0, 4.0) as i64;
                let mut map = serde_json::Map::new();
                map.insert("direction".into(), json!(direction));
                map.insert("amount".into(), json!(clicks));
                map.insert("x".into(), json!(x));
                map.insert("y".into(), json!(y));
                self.invoke_gesture(&target, params.session_id.as_deref(), actor_opt, "scroll", map)
                    .await?;
            }
            "down" | "pointer_down" | "up" | "pointer_up" => {
                let phase = if params.action == "down" || params.action == "pointer_down" {
                    PointerPhase::Down
                } else {
                    PointerPhase::Up
                };
                let session_key = params.session_id.as_deref().unwrap_or("default");
                let gestures = {
                    let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                    let state = sessions.entry(session_key.to_owned()).or_default();
                    state.folder.fold(
                        &[InteractiveInputEvent::Pointer {
                            x_normalized: params.nx.clamp(0.0, 1.0),
                            y_normalized: params.ny.clamp(0.0, 1.0),
                            phase,
                            button: Some(btn),
                            modifiers: mods,
                        }],
                        (
                            target.bounds.width.max(1.0).round() as u32,
                            target.bounds.height.max(1.0).round() as u32,
                        ),
                    )
                };
                for g in gestures {
                    match g {
                        Gesture::Click {
                            x: gx,
                            y: gy,
                            button,
                            modifiers,
                        } => {
                            let (px, py) = Self::target_xy(&target, gx, gy);
                            self.invoke_gesture(
                                &target,
                                params.session_id.as_deref(),
                                actor_opt,
                                "click",
                                click_args(px, py, button, 1, &modifiers),
                            )
                            .await?;
                        }
                        Gesture::Drag { from, to, .. } => {
                            let (fx, fy) = Self::target_xy(&target, from.0, from.1);
                            let (tx, ty) = Self::target_xy(&target, to.0, to.1);
                            let mut map = serde_json::Map::new();
                            map.insert("from_x".into(), json!(fx));
                            map.insert("from_y".into(), json!(fy));
                            map.insert("to_x".into(), json!(tx));
                            map.insert("to_y".into(), json!(ty));
                            self.invoke_gesture(&target, params.session_id.as_deref(), actor_opt, "drag", map)
                                .await?;
                        }
                        _ => {}
                    }
                }
            }
            other => {
                return Err(RpcError::invalid_params(format!(
                    "unsupported pointer action '{other}'"
                )));
            }
        }

        Ok(json!({ "ok": true, "geometryEpoch": target.geometry_epoch }))
    }

    async fn input_key(&self, params: InputKeyParams) -> Result<Value, RpcError> {
        let resolved = self.resolve_target(&params.target_id).await?;
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut target = resolved.summary;
        let session_key = params.session_id.as_deref().unwrap_or("default");
        let actor_opt = params.actor_kind.as_deref();

        // Bare modifier down/up only updates local session modifier state — never
        // needs a target window lookup.
        let is_bare_modifier = matches!(params.op.as_str(), "press" | "down" | "up")
            && params.key.as_deref().is_some_and(|k| {
                matches!(
                    k.to_ascii_lowercase().as_str(),
                    "shift" | "control" | "ctrl" | "alt" | "option" | "command" | "cmd" | "meta" | "super"
                )
            });

        #[cfg(target_os = "macos")]
        if target.window_id.is_none() && !is_bare_modifier && actor_opt == Some("agent") {
            if let Some(win) = self.resolve_display_keyboard_window(&target, session_key) {
                target = win;
            } else if params.op != "up" {
                return Err(RpcError::invalid_params(
                    "no visible application window on target display; launch or move a window onto the display before sending keyboard input",
                ));
            }
        }

        // macOS zero-sleep interactive keyboard path for human viewers (<1ms, true key
        // hold/release, DOM Delete -> Forward Delete 117, physical `code` fallback, zero
        // 60ms AX oracle or 50ms focus guard).
        #[cfg(target_os = "macos")]
        if actor_opt != Some("agent") {
            let target_pid = target.pid.map(|p| p as i32);
            match params.op.as_str() {
                "down" | "up" | "press" => {
                    let Some(key_raw) = params.key.as_deref() else {
                        if params.op == "up" {
                            return Ok(json!({ "ok": true }));
                        }
                        return Err(RpcError::invalid_params("input.key requires 'key'"));
                    };
                    if is_bare_modifier {
                        let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                        let state = sessions.entry(session_key.to_owned()).or_default();
                        let k_low = key_raw.to_ascii_lowercase();
                        if params.op == "up" {
                            state.modifiers.retain(|m| m != &k_low);
                        } else if !state.modifiers.contains(&k_low) {
                            state.modifiers.push(k_low);
                        }
                        return Ok(json!({ "ok": true }));
                    }
                    let mut mods = params.modifiers.clone();
                    if mods.is_empty() {
                        let sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                        if let Some(st) = sessions.get(session_key) {
                            mods = st.modifiers.clone();
                        }
                    }
                    let key_owned = key_raw.to_owned();
                    let code_owned = params.code.clone();
                    let repeat = params.repeat.unwrap_or(false);
                    let op = params.op.clone();
                    tokio::task::spawn_blocking(move || {
                        let mrefs: Vec<&str> = mods.iter().map(String::as_str).collect();
                        if op == "press" {
                            ramulus_computer_macos::input::keyboard::interactive_key_event(
                                target_pid,
                                &key_owned,
                                code_owned.as_deref(),
                                true,
                                repeat,
                                &mrefs,
                            )?;
                            ramulus_computer_macos::input::keyboard::interactive_key_event(
                                target_pid,
                                &key_owned,
                                code_owned.as_deref(),
                                false,
                                false,
                                &mrefs,
                            )
                        } else {
                            ramulus_computer_macos::input::keyboard::interactive_key_event(
                                target_pid,
                                &key_owned,
                                code_owned.as_deref(),
                                op == "down",
                                repeat,
                                &mrefs,
                            )
                        }
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true }));
                }
                "hotkey" => {
                    let keys = params
                        .keys
                        .clone()
                        .filter(|k| !k.is_empty())
                        .or_else(|| {
                            params.key.as_ref().map(|k| {
                                let mut all = params.modifiers.clone();
                                all.push(k.clone());
                                all
                            })
                        })
                        .ok_or_else(|| RpcError::invalid_params("hotkey requires 'keys'"))?;
                    if let Some((last_key, mod_slice)) = keys.split_last() {
                        let key_owned = last_key.clone();
                        let mods_owned = mod_slice.to_vec();
                        tokio::task::spawn_blocking(move || {
                            let mrefs: Vec<&str> = mods_owned.iter().map(String::as_str).collect();
                            ramulus_computer_macos::input::keyboard::interactive_key_event(
                                target_pid, &key_owned, None, true, false, &mrefs,
                            )?;
                            ramulus_computer_macos::input::keyboard::interactive_key_event(
                                target_pid, &key_owned, None, false, false, &mrefs,
                            )
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                        return Ok(json!({ "ok": true }));
                    }
                }
                _ => {}
            }
        }

        match params.op.as_str() {
            "hotkey" => {
                let keys = params
                    .keys
                    .filter(|k| !k.is_empty())
                    .or_else(|| {
                        params.key.as_ref().map(|k| {
                            let mut all = params.modifiers.clone();
                            all.push(k.clone());
                            all
                        })
                    })
                    .ok_or_else(|| RpcError::invalid_params("hotkey requires 'keys'"))?;
                let mut map = serde_json::Map::new();
                map.insert("keys".into(), json!(keys));
                self.invoke_gesture(&target, params.session_id.as_deref(), actor_opt, "hotkey", map)
                    .await?;
            }
            "press" | "down" => {
                let key = params
                    .key
                    .as_deref()
                    .ok_or_else(|| RpcError::invalid_params("input.key requires 'key'"))?;
                // Bare modifiers during down/up update active modifier state instead of failing.
                if is_bare_modifier {
                    let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                    let state = sessions.entry(session_key.to_owned()).or_default();
                    let k_low = key.to_ascii_lowercase();
                    if !state.modifiers.contains(&k_low) {
                        state.modifiers.push(k_low);
                    }
                    return Ok(json!({ "ok": true }));
                }
                let mut map = serde_json::Map::new();
                map.insert("key".into(), json!(key));
                let mut mods = params.modifiers.clone();
                if mods.is_empty() {
                    let sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(st) = sessions.get(session_key) {
                        mods = st.modifiers.clone();
                    }
                }
                if !mods.is_empty() {
                    map.insert("modifiers".into(), json!(mods));
                }
                self.invoke_gesture(&target, params.session_id.as_deref(), actor_opt, "press_key", map)
                    .await?;
            }
            "up" => {
                if let Some(key) = params.key.as_deref() {
                    let k_low = key.to_ascii_lowercase();
                    let mut sessions = self.pointer_sessions.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(st) = sessions.get_mut(session_key) {
                        st.modifiers.retain(|m| m != &k_low);
                    }
                }
            }
            other => {
                return Err(RpcError::invalid_params(format!("unsupported input.key op '{other}'")));
            }
        }
        Ok(json!({ "ok": true }))
    }

    async fn input_text(&self, params: InputTextParams) -> Result<Value, RpcError> {
        let resolved = self.resolve_target(&params.target_id).await?;
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut target = resolved.summary;
        #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
        let session_key = params.session_id.as_deref().unwrap_or("default");
        let actor_opt = params.actor_kind.as_deref();

        #[cfg(target_os = "macos")]
        if target.window_id.is_none() && actor_opt == Some("agent") {
            if let Some(win) = self.resolve_display_keyboard_window(&target, session_key) {
                target = win;
            } else {
                return Err(RpcError::invalid_params(
                    "no visible application window on target display; launch or move a window onto the display before sending text input",
                ));
            }
        }

        #[cfg(target_os = "macos")]
        if actor_opt != Some("agent") {
            let target_pid = target.pid.map(|p| p as i32);
            let text = params.text;
            tokio::task::spawn_blocking(move || {
                ramulus_computer_macos::input::keyboard::interactive_type_text(target_pid, &text)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(|e| RpcError::internal(e.to_string()))?;
            return Ok(json!({ "ok": true }));
        }

        let mut map = serde_json::Map::new();
        map.insert("text".into(), json!(params.text));
        map.insert("literal".into(), json!(true));
        self.invoke_gesture(&target, params.session_id.as_deref(), actor_opt, "type_text", map)
            .await?;
        Ok(json!({ "ok": true }))
    }

    async fn call_agent_tool(&self, params: AgentToolParams) -> Result<Value, RpcError> {
        let mut args = match params.args {
            Value::Object(map) => map,
            Value::Null => serde_json::Map::new(),
            other => {
                return Err(RpcError::invalid_params(format!(
                    "agent.tool args must be object, got {other}"
                )));
            }
        };
        let session_key = params.session.clone().filter(|s| !s.is_empty()).or_else(|| {
            args.get("session")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });
        if let Some(session) = &session_key {
            args.entry("session").or_insert_with(|| json!(session));
        }
        // Always mark agent.tool calls with agent input origin so human clicks earlier in the
        // same session never suppress subsequent Agent cursor poses.
        args.insert("_input_origin".into(), json!("agent"));

        let _action_guard = session_key.map(|sid| {
            let hint = cursor_action_for_tool(&params.name);
            SessionActionHintGuard::new(Arc::clone(&self.agent_action_hints), sid, hint)
        });

        if params.name == "get_desktop_state" {
            let display_id = args
                .remove("display_id")
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok());
            let screenshot_format = args
                .remove("screenshot_format")
                .and_then(|v| v.as_str().map(str::to_ascii_lowercase));
            let screenshot_quality = args
                .remove("screenshot_quality")
                .and_then(|v| v.as_u64())
                .map(|q| q.clamp(1, 95) as u8)
                .unwrap_or(72);

            #[cfg(target_os = "macos")]
            if let Some(did) = display_id {
                let fmt = screenshot_format.unwrap_or_else(|| "png".to_owned());
                let captured = tokio::task::spawn_blocking(move || {
                    capture_display_screenshot_macos(did, &fmt, screenshot_quality)
                })
                .await
                .map_err(|e| RpcError::internal(format!("display capture task failed: {e}")))?
                .map_err(RpcError::internal)?;
                return Ok(captured);
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (display_id, screenshot_format, screenshot_quality);
            }
        }

        // Host semantic actions with observeAfter run as an action + read.
        // Keep the visual glide, but use the existing bounded step pacing and
        // let the following Host read collect the window changes exactly once.
        let followed_by_read = ramulus_computer_core::post_action_wait::accepts(&params.name)
            && args.get("post_action_wait").and_then(Value::as_str) == Some("none");
        let call = self.sdk.invoke_raw(&params.name, Value::Object(args));
        if followed_by_read {
            use ramulus_computer_core::step_pacing::{scope, StepPacing};
            scope(StepPacing::Batched, call).await
        } else {
            call.await
        }
        .map_err(RpcError::internal)
    }

    async fn media_rtc_offer(&self, params: Value) -> Result<Value, RpcError> {
        let peer_id = params
            .get("peerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?
            .to_owned();
        let stream_id = params
            .get("streamId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| RpcError::invalid_params("streamId is required"))?
            .to_owned();
        let sdp = params
            .get("sdp")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| RpcError::invalid_params("sdp is required"))?;
        let actor_id = params
            .get("actorId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let device_grant_id = params
            .get("deviceGrantId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let prefer_hevc = params.get("preferHevc").and_then(Value::as_bool).unwrap_or(false);
        let enable_opus = params.get("enableOpus").and_then(Value::as_bool).unwrap_or(true);
        let enable_lossless_detail = params
            .get("enableLosslessDetail")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let ice_policy = match params.get("policy").and_then(Value::as_str).unwrap_or("lan_only") {
            "public_direct" => {
                let stun_url = params
                    .get("stunUrl")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| {
                        params
                            .get("stunUrls")
                            .and_then(Value::as_array)
                            .and_then(|arr| arr.first())
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    })
                    .unwrap_or_else(|| "stun:stun.cloudflare.com:3478".to_owned());
                IcePolicy::PublicDirect { stun_url }
            }
            "managed_turn_relay_only" => {
                let turn = params
                    .get("turn")
                    .and_then(Value::as_object)
                    .ok_or_else(|| RpcError::invalid_params("turn credentials required for managed_turn_relay_only"))?;
                let urls: Vec<String> = match turn.get("urls") {
                    Some(Value::String(s)) => vec![s.clone()],
                    Some(Value::Array(arr)) => arr.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                    _ => Vec::new(),
                };
                if urls.is_empty() {
                    return Err(RpcError::invalid_params("turn.urls must be non-empty"));
                }
                let username = turn
                    .get("username")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("turn.username is required"))?
                    .to_owned();
                let credential = turn
                    .get("credential")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("turn.credential is required"))?
                    .to_owned();
                let expires_at_ms = turn
                    .get("expiresAtMs")
                    .or_else(|| params.get("turnExpiresAtMs"))
                    .and_then(Value::as_u64)
                    .unwrap_or_else(|| {
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64
                            + 600_000
                    });
                IcePolicy::ManagedTurnRelayOnly {
                    urls,
                    username,
                    credential,
                    expires_at_ms,
                }
            }
            _ => IcePolicy::LanOnly,
        };

        let mut bwe_config = BweConfig::default();
        if let Some(max_bps) = params.get("maxBitrateBps").and_then(Value::as_u64) {
            bwe_config.preset_max_bitrate_bps = (max_bps.clamp(300_000, 100_000_000)) as u32;
        }
        if let Some(max_fps) = params.get("maxFps").and_then(Value::as_u64) {
            bwe_config.preset_max_fps = (max_fps as u32).clamp(1, 120);
        }

        let caps = SubscriberCapabilities {
            supports_hevc: prefer_hevc,
            wants_audio_opus: enable_opus,
            wants_lossless: enable_lossless_detail,
            transport: TransportKind::WebRtc,
            max_fps: bwe_config.preset_max_fps,
            max_bitrate_bps: bwe_config.preset_max_bitrate_bps,
            ..SubscriberCapabilities::default()
        };

        let subscription = self
            .stream_engine
            .subscribe_media(&stream_id, caps, device_grant_id.clone(), RenditionId::Primary)
            .await
            .map_err(|e| RpcError::internal(format!("failed to subscribe stream {stream_id}: {e}")))?;

        self.rtc_peer_meta.lock().unwrap_or_else(|p| p.into_inner()).insert(
            peer_id.clone(),
            RtcPeerMeta {
                session_id: session_id.clone(),
                stream_id: stream_id.clone(),
                actor_id,
                device_grant_id: device_grant_id.clone(),
            },
        );

        let peer_cfg = RtcPeerConfig {
            peer_id: peer_id.clone(),
            session_id,
            device_grant_id,
            ice_policy,
            prefer_hevc,
            enable_opus,
            bwe_config,
            ..RtcPeerConfig::default()
        };

        match self.rtc_manager.accept_offer(peer_cfg, sdp, subscription).await {
            Ok(answer) => {
                let _ = self.stream_engine.request_idr(&stream_id).await;
                Ok(json!({
                    "peerId": answer.peer_id,
                    "type": "answer",
                    "sdp": answer.sdp,
                    "candidates": answer.candidates,
                    "codec": answer.negotiated_video_codec,
                    "audioOpus": answer.negotiated_audio_opus,
                }))
            }
            Err(err) => {
                self.rtc_peer_meta
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&peer_id);
                Err(RpcError::internal(format!("media.rtc.offer failed: {err}")))
            }
        }
    }

    async fn media_rtc_ice(&self, params: Value) -> Result<Value, RpcError> {
        let peer_id = params
            .get("peerId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("peerId is required"))?;
        let candidate = params
            .get("candidate")
            .and_then(|c| c.as_str().or_else(|| c.get("candidate").and_then(Value::as_str)))
            .ok_or_else(|| RpcError::invalid_params("candidate is required"))?
            .to_owned();
        self.rtc_manager
            .add_ice_candidate(peer_id, candidate)
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?;
        Ok(json!({ "ok": true }))
    }

    async fn media_rtc_close(&self, params: Value) -> Result<Value, RpcError> {
        let peer_id = params
            .get("peerId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("peerId is required"))?;
        let reason = params.get("reason").and_then(Value::as_str).unwrap_or("host_closed");
        self.rtc_peer_meta
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(peer_id);
        let closed = self.rtc_manager.close_peer(peer_id, reason).await;
        Ok(json!({ "closed": closed }))
    }

    async fn media_rtc_send_control(&self, params: Value) -> Result<Value, RpcError> {
        let peer_id = params
            .get("peerId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("peerId is required"))?;
        let json_str = params
            .get("json")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("json string is required"))?
            .to_owned();
        self.rtc_manager
            .send_control_json(peer_id, json_str)
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?;
        Ok(json!({ "ok": true }))
    }

    async fn media_session_revoke(&self, params: Value) -> Result<Value, RpcError> {
        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
        let reason = params
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("session_revoked");
        let closed_peers = self.rtc_manager.close_session(session_id, reason).await;
        let closed_ws = self.direct_ws.revoke_session(session_id, reason).await;
        for holds in self.lease_fastpath.revoke(&LeaseRevokeParams {
            session_id: Some(session_id.to_owned()),
            lease_id: None,
            device_grant_id: None,
            reason: reason.to_owned(),
        }) {
            self.release_revoked_holds(holds);
        }
        self.rtc_peer_meta
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, meta| meta.session_id != session_id);
        Ok(json!({ "closedPeers": closed_peers, "closedDirectWs": closed_ws }))
    }

    async fn media_device_revoke(&self, params: Value) -> Result<Value, RpcError> {
        let device_grant_id = params
            .get("deviceGrantId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("deviceGrantId is required"))?;
        let reason = params.get("reason").and_then(Value::as_str).unwrap_or("device_revoked");
        let closed_peers = self.rtc_manager.revoke_device(device_grant_id).await;
        let closed_ws = self.direct_ws.revoke_device(device_grant_id, reason).await;
        let closed_subs = self.stream_engine.revoke_device_media(device_grant_id).await;
        for holds in self.lease_fastpath.revoke(&LeaseRevokeParams {
            session_id: None,
            lease_id: None,
            device_grant_id: Some(device_grant_id.to_owned()),
            reason: reason.to_owned(),
        }) {
            self.release_revoked_holds(holds);
        }
        Ok(json!({
            "closedPeers": closed_peers,
            "closedDirectWs": closed_ws,
            "closedSubscribers": closed_subs,
        }))
    }

    async fn media_direct_configure(&self, params: Value) -> Result<Value, RpcError> {
        let scope: DirectBindScope = serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(format!("invalid media.direct.configure params: {e}")))?;
        let candidates = self
            .direct_ws
            .configure(scope)
            .await
            .map_err(|e| RpcError::internal(format!("media.direct.configure failed: {e}")))?;
        Ok(json!({ "candidates": candidates }))
    }

    async fn media_ticket_register(&self, params: Value) -> Result<Value, RpcError> {
        let record: DirectTicketRecord = serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(format!("invalid media.ticket.register params: {e}")))?;
        self.direct_ws
            .register_ticket(record)
            .map_err(|e| RpcError::internal(e.to_string()))?;
        let candidates = self.direct_ws.candidates().await;
        Ok(json!({ "registered": true, "candidates": candidates }))
    }

    async fn media_ticket_revoke(&self, params: Value) -> Result<Value, RpcError> {
        let ticket_hash = params
            .get("ticketHash")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("ticketHash is required"))?;
        let revoked = self.direct_ws.revoke_ticket_hash(ticket_hash);
        Ok(json!({ "revoked": revoked }))
    }

    async fn media_direct_send_control(&self, params: Value) -> Result<Value, RpcError> {
        let conn_id = params
            .get("connId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("connId is required"))?;
        let json_str = params
            .get("json")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("json is required"))?
            .to_owned();
        let sent = self.direct_ws.send_control_json(conn_id, json_str).await;
        Ok(json!({ "sent": sent }))
    }

    async fn media_browser_open(&self, params: Value) -> Result<Value, RpcError> {
        let open: BrowserMediaOpenParams = serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(format!("invalid media.browser.open params: {e}")))?;
        let session_id = self
            .browser_media
            .open(open)
            .await
            .map_err(|e| RpcError::internal(format!("media.browser.open failed: {e}")))?;
        Ok(json!({
            "sessionId": session_id,
            "streamId": format!("browser:{session_id}"),
        }))
    }

    async fn media_browser_reconfigure(&self, params: Value) -> Result<Value, RpcError> {
        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
        let cfg: CdpScreencastConfig = serde_json::from_value(params.clone())
            .map_err(|e| RpcError::invalid_params(format!("invalid media.browser.reconfigure params: {e}")))?;
        self.browser_media
            .reconfigure_cdp(session_id, cfg)
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?;
        Ok(json!({ "ok": true }))
    }

    async fn media_browser_close(&self, params: Value) -> Result<Value, RpcError> {
        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
        let closed = self.browser_media.close(session_id).await;
        Ok(json!({ "closed": closed }))
    }

    async fn media_lease_sync(&self, params: Value) -> Result<Value, RpcError> {
        let holder_kind = params
            .get("holderKind")
            .or_else(|| params.get("actorKind"))
            .and_then(Value::as_str);
        if holder_kind == Some("agent") {
            let track: AgentLeaseTrackParams = serde_json::from_value(params)
                .map_err(|e| RpcError::invalid_params(format!("invalid agent media.lease.sync params: {e}")))?;
            let lease_id = track.lease_id.clone();
            let prev = self
                .lease_fastpath
                .track_agent_lease(track)
                .map_err(RpcError::invalid_params)?;
            let mut released_keys = 0usize;
            let mut released_buttons = 0usize;
            if let Some(holds) = prev {
                released_keys = holds.held_keys.len();
                released_buttons = holds.held_buttons.len();
                self.release_revoked_holds(holds);
            }
            self.safety_coordinator.arm_agent_lease(lease_id.clone(), None);
            return Ok(json!({
                "synced": true,
                "leaseId": lease_id,
                "holderKind": "agent",
                "releasedKeys": released_keys,
                "releasedButtons": released_buttons,
            }));
        }

        let sync: HumanLeaseSyncParams = serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(format!("invalid media.lease.sync params: {e}")))?;
        let lease_id = sync.lease_id.clone();
        let prev = self.lease_fastpath.sync_lease(sync).map_err(RpcError::invalid_params)?;
        let mut released_keys = 0usize;
        let mut released_buttons = 0usize;
        if let Some(holds) = prev {
            released_keys = holds.held_keys.len();
            released_buttons = holds.held_buttons.len();
            self.release_revoked_holds(holds);
        }
        Ok(json!({
            "synced": true,
            "leaseId": lease_id,
            "releasedKeys": released_keys,
            "releasedButtons": released_buttons,
        }))
    }

    async fn media_lease_revoke(&self, params: Value) -> Result<Value, RpcError> {
        let revoke: LeaseRevokeParams = serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(format!("invalid media.lease.revoke params: {e}")))?;
        let revoked_list = self.lease_fastpath.revoke(&revoke);
        let revoked_count = revoked_list.len();
        if revoked_count > 0 && self.lease_fastpath.active_agent_lease_count() == 0 {
            self.safety_coordinator.disarm();
        }
        let mut released_keys = 0usize;
        let mut released_buttons = 0usize;
        for holds in revoked_list {
            released_keys += holds.held_keys.len();
            released_buttons += holds.held_buttons.len();
            self.release_revoked_holds(holds);
        }
        Ok(json!({
            "revoked": revoked_count > 0,
            "revokedCount": revoked_count,
            "releasedKeys": released_keys,
            "releasedButtons": released_buttons,
        }))
    }

    async fn media_relay_configure(&self, params: Value) -> Result<Value, RpcError> {
        let cfg: RelayHostConfig = serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(format!("invalid media.relay.configure params: {e}")))?;
        let status = self
            .relay_runtime
            .configure(cfg)
            .await
            .map_err(|e| RpcError::internal(format!("media.relay.configure failed: {e}")))?;
        serde_json::to_value(status).map_err(|e| RpcError::internal(e.to_string()))
    }

    async fn media_relay_status(&self, _params: Value) -> Result<Value, RpcError> {
        serde_json::to_value(self.relay_runtime.status()).map_err(|e| RpcError::internal(e.to_string()))
    }

    async fn privacy_blackout_sync(&self, params: Value) -> Result<Value, RpcError> {
        let cfg = parse_blackout_config(&params)?;
        let mode_str = match cfg.mode {
            BlackoutMode::ExcludeAndMask => "exclude_and_mask",
            BlackoutMode::MaskOnly => "mask_only",
            BlackoutMode::Off => "off",
        };
        let blocked_apps_count = cfg.blocked_apps.len();
        let custom_rects_count = cfg.custom_rects.len();

        self.blackout_masker.update_config(cfg.clone());
        sync_platform_blackout_config(cfg);
        self.blackout_changed_us.store(monotonic_now_us(), Ordering::Release);

        Ok(json!({
            "ok": true,
            "mode": mode_str,
            "blockedAppsCount": blocked_apps_count,
            "customRectsCount": custom_rects_count,
        }))
    }

    async fn overlay_annotations_upsert(&self, params: Value) -> Result<Value, RpcError> {
        let session_id = params
            .get("sessionId")
            .or_else(|| params.get("session_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("default")
            .to_owned();
        let geometry_epoch = params
            .get("geometryEpoch")
            .or_else(|| params.get("geometry_epoch"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or_else(|| self.epoch.load(Ordering::Acquire));
        let replace = params.get("replace").and_then(Value::as_bool).unwrap_or(false);

        let raw_items = params
            .get("items")
            .or_else(|| params.get("annotations"))
            .and_then(Value::as_array)
            .ok_or_else(|| RpcError::invalid_params("items or annotations array is required"))?;

        let mut items = Vec::with_capacity(raw_items.len());
        for raw in raw_items {
            if let Some(ann) = parse_live_annotation(raw, geometry_epoch) {
                items.push(ann);
            }
        }

        let valid_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
        let target = match params
            .get("targetId")
            .or_else(|| params.get("target_id"))
            .and_then(Value::as_str)
        {
            Some(id) if !id.trim().is_empty() => {
                let summary = self.resolve_target(id).await?.summary;
                if geometry_epoch != 0 && summary.geometry_epoch != 0 && geometry_epoch != summary.geometry_epoch {
                    return Err(RpcError::stale_geometry_epoch(summary.geometry_epoch, geometry_epoch));
                }
                check_window_owner(params.get("expectedPid").and_then(Value::as_i64), summary.pid)?;
                let b = summary.bounds;
                Some(ramulus_computer_overlay::AnnotationTarget {
                    frame: ramulus_computer_overlay::ScreenFrame::new(b.x, b.y, b.width, b.height),
                    window_id: summary.window_id,
                })
            }
            // Compatibility with pre-target IPC senders.
            _ => None,
        };
        let count = platform_upsert_annotations(session_id.clone(), target, geometry_epoch, items, replace);

        {
            let mut guard = self.annotation_ids.lock().unwrap_or_else(|p| p.into_inner());
            let set = guard.entry(session_id).or_default();
            if replace {
                set.clear();
            }
            for id in valid_ids {
                set.insert(id);
            }
        }

        Ok(json!({
            "ok": true,
            "count": count,
            "geometryEpoch": geometry_epoch,
        }))
    }

    async fn overlay_annotations_clear(&self, params: Value) -> Result<Value, RpcError> {
        let session_id = params
            .get("sessionId")
            .or_else(|| params.get("session_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("default")
            .to_owned();
        let ids: Option<Vec<String>> = params.get("ids").and_then(Value::as_array).map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .collect()
        });

        let tracked_cleared = {
            let mut guard = self.annotation_ids.lock().unwrap_or_else(|p| p.into_inner());
            match guard.get_mut(&session_id) {
                None => 0,
                Some(set) => match &ids {
                    None => {
                        let n = set.len();
                        set.clear();
                        n
                    }
                    Some(filter) => {
                        let before = set.len();
                        set.retain(|id| !filter.contains(id));
                        before - set.len()
                    }
                },
            }
        };
        let overlay_cleared = platform_clear_annotations(session_id, ids);
        let cleared = overlay_cleared.max(tracked_cleared);

        Ok(json!({
            "ok": true,
            "cleared": cleared,
        }))
    }

    async fn ai_vision_frame(&self, params: Value) -> Result<Value, RpcError> {
        let stream_id = params
            .get("streamId")
            .or_else(|| params.get("stream_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let target_id = params
            .get("targetId")
            .or_else(|| params.get("target_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("primary");
        let max_edge = params
            .get("maxEdge")
            .or_else(|| params.get("max_edge"))
            .and_then(Value::as_u64)
            .map(|v| (v as u32).clamp(64, 4096))
            .unwrap_or(1024);
        let format = params
            .get("format")
            .and_then(Value::as_str)
            .map(str::to_ascii_lowercase);
        let quality = params
            .get("quality")
            .and_then(Value::as_u64)
            .map(|q| q.clamp(1, 95) as u8)
            .unwrap_or(78);
        let encoding = if format.as_deref() == Some("png") {
            ScreenshotEncoding::Png
        } else {
            ScreenshotEncoding::Jpeg { quality }
        };

        let captured = self
            .capture_masked_vision_frame(
                stream_id,
                target_id,
                params.get("expectedPid").and_then(Value::as_i64),
                max_edge,
                encoding,
            )
            .await?;

        Ok(json!({
            "frameBase64": captured.frame_base64,
            "mimeType": captured.mime_type,
            "width": captured.width,
            "height": captured.height,
            "anchor": captured.anchor,
            "captureMetrics": captured.metrics,
        }))
    }

    async fn live_act_and_observe(&self, params: Value) -> Result<Value, RpcError> {
        let total_started = Instant::now();
        let stream_id = params
            .get("streamId")
            .or_else(|| params.get("stream_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let target_id = params
            .get("targetId")
            .or_else(|| params.get("target_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("primary")
            .to_owned();
        let session_id = params
            .get("sessionId")
            .or_else(|| params.get("session_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let actor_kind = params
            .get("actorKind")
            .or_else(|| params.get("actor_kind"))
            .and_then(Value::as_str)
            .map(str::to_owned);

        // ── Stage 1: FrameAnchor validation ───────────────────────────────────
        let anchor_started = Instant::now();
        let observed_seq = params
            .get("observedFrameSeq")
            .or_else(|| params.get("observed_frame_seq"))
            .and_then(Value::as_u64);
        let expected_epoch = params
            .get("expectedGeometryEpoch")
            .or_else(|| params.get("expected_geometry_epoch"))
            .or_else(|| params.get("geometryEpoch"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        let max_age_us = params
            .get("maxAgeMs")
            .or_else(|| params.get("max_age_ms"))
            .and_then(Value::as_u64)
            .unwrap_or(15_000)
            .saturating_mul(1_000);

        if observed_seq.is_some()
            || params.get("expectedGeometryEpoch").is_some()
            || params.get("expected_geometry_epoch").is_some()
        {
            let seq = observed_seq.unwrap_or(0);
            let exp_epoch = expected_epoch.unwrap_or_else(|| self.epoch.load(Ordering::Acquire));
            if let Some(ref sid) = stream_id {
                match self
                    .stream_engine
                    .validate_frame_anchor(sid, seq, exp_epoch, max_age_us)
                    .await
                {
                    Ok(Ok(())) => {}
                    Ok(Err(nack)) => return Err(RpcError::stale_frame_nack(&nack)),
                    Err(e) => return Err(RpcError::invalid_params(e.to_string())),
                }
            } else {
                let current_epoch = self.epoch.load(Ordering::Acquire);
                let hub = self.target_vision_hub(&target_id, None, current_epoch);
                if let Err(nack) = hub.validate_frame_anchor(seq, exp_epoch, max_age_us) {
                    return Err(RpcError::stale_frame_nack(&nack));
                }
            }
        }
        let anchor_check_us = anchor_started.elapsed().as_micros() as u64;

        // ── Stage 2: Atomic password-field preflight ──────────────────────────
        let preflight_started = Instant::now();
        let allow_secure = params
            .get("allowSecureField")
            .or_else(|| params.get("allow_secure_field"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let target_summary = self.resolve_target(&target_id).await.ok().map(|r| r.summary);
        let screen_pt = match (
            &target_summary,
            params.get("nx").and_then(Value::as_f64),
            params.get("ny").and_then(Value::as_f64),
        ) {
            (Some(t), Some(nx), Some(ny)) => Some((
                t.bounds.x + nx.clamp(0.0, 1.0) * t.bounds.width,
                t.bounds.y + ny.clamp(0.0, 1.0) * t.bounds.height,
            )),
            _ => None,
        };
        if !allow_secure {
            let target_pid = target_summary.as_ref().and_then(|t| t.pid).map(|p| p as i32);
            if let Some(reason) = platform_secure_field_preflight(target_pid, screen_pt).await {
                return Err(RpcError::password_field_blocked(reason));
            }
        }
        let preflight_us = preflight_started.elapsed().as_micros() as u64;

        // Parse observeAfter specification (defaults to Frame 1024px when calling `live.act_and_observe`
        // without an explicit `observeAfter`, or respects caller's `observeAfter` object).
        let observe_params: ObserveAfterParams = params
            .get("observeAfter")
            .or_else(|| params.get("observe_after"))
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or(ObserveAfterParams {
                mode: ObserveAfterMode::Frame,
                settle_ms: Some(60),
                max_edge: Some(1024),
            });
        let want_ax = matches!(observe_params.mode, ObserveAfterMode::AxDiff | ObserveAfterMode::Both);
        let want_frame = matches!(observe_params.mode, ObserveAfterMode::Frame | ObserveAfterMode::Both);

        let ax_key = format!("{}:{target_id}", session_id.as_deref().unwrap_or("default"));
        let before_ax = if want_ax {
            let cached = self
                .last_ax_trees
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&ax_key)
                .cloned();
            if cached.is_some() {
                cached
            } else {
                capture_pruned_ax_tree(target_summary.as_ref()).await
            }
        } else {
            None
        };

        // ── Stage 3: Execute action ───────────────────────────────────────────
        let action_started = Instant::now();
        let action_result = self
            .dispatch_live_action(
                &params,
                &target_id,
                session_id.as_deref(),
                actor_kind.as_deref(),
                target_summary.as_ref().map(|t| t.geometry_epoch),
            )
            .await?;
        let action_us = action_started.elapsed().as_micros() as u64;

        // ── Stage 4: Settle wait ──────────────────────────────────────────────
        let settle_started = Instant::now();
        let settle_ms = if observe_params.mode == ObserveAfterMode::None {
            0
        } else {
            observe_params.settle_ms.unwrap_or(60).min(1500)
        };
        if settle_ms > 0 {
            tokio::time::sleep(Duration::from_millis(settle_ms)).await;
        }
        let settle_us = settle_started.elapsed().as_micros() as u64;

        // ── Stage 5: Post-action masked vision frame ──────────────────────────
        let capture_started = Instant::now();
        let mut observe = ObserveAfterResult {
            mode: observe_params.mode,
            settled: true,
            elapsed_ms: 0,
            ..ObserveAfterResult::default()
        };
        if want_frame {
            let max_edge = observe_params.max_edge.unwrap_or(1024).clamp(64, 4096);
            if let Ok(captured) = self
                .capture_masked_vision_frame(
                    stream_id.as_deref(),
                    &target_id,
                    target_summary.as_ref().and_then(|t| t.pid),
                    max_edge,
                    ScreenshotEncoding::Jpeg { quality: 78 },
                )
                .await
            {
                observe.frame_anchor = Some(captured.anchor);
                observe.frame_mime_type = Some(captured.mime_type);
                observe.frame_base64 = Some(captured.frame_base64);
                observe.frame_width = Some(captured.width);
                observe.frame_height = Some(captured.height);
            }
        }
        let capture_us = capture_started.elapsed().as_micros() as u64;

        // ── Stage 6: Optional pruned AX diff ──────────────────────────────────
        let ax_diff_started = Instant::now();
        if want_ax {
            let after_ax = capture_pruned_ax_tree(target_summary.as_ref()).await;
            let empty_root = AxNode {
                role: "AXApplication".to_owned(),
                ..AxNode::default()
            };
            let diff = diff_ax_trees(
                before_ax.as_ref().unwrap_or(&empty_root),
                after_ax.as_ref().unwrap_or(&empty_root),
            );
            if let Some(after) = after_ax {
                self.last_ax_trees
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(ax_key, after);
            }
            observe.ax_diff = serde_json::to_value(diff).ok();
        }
        let ax_diff_us = ax_diff_started.elapsed().as_micros() as u64;

        let total_us = total_started.elapsed().as_micros() as u64;
        observe.elapsed_ms = total_us / 1_000;

        Ok(json!({
            "ok": true,
            "actionResult": action_result,
            "observe": observe,
            "timingsUs": {
                "anchorCheckUs": anchor_check_us,
                "preflightUs": preflight_us,
                "actionUs": action_us,
                "settleUs": settle_us,
                "captureUs": capture_us,
                "axDiffUs": ax_diff_us,
                "totalUs": total_us,
            }
        }))
    }
}

struct CapturedVisionFrame {
    metrics: Value,
    frame_base64: String,
    mime_type: String,
    width: u32,
    height: u32,
    anchor: FrameAnchor,
}

impl DaemonIpcV2Backend {
    async fn dispatch_live_action(
        &self,
        params: &Value,
        target_id: &str,
        session_id: Option<&str>,
        actor_kind: Option<&str>,
        resolved_epoch: Option<u32>,
    ) -> Result<Value, RpcError> {
        let action_obj = params.get("action").and_then(Value::as_object);
        let raw_kind = params
            .get("kind")
            .and_then(Value::as_str)
            .or_else(|| action_obj.and_then(|o| o.get("kind").and_then(Value::as_str)))
            .or_else(|| params.get("action").and_then(Value::as_str))
            .or_else(|| params.get("op").and_then(Value::as_str))
            .unwrap_or_else(|| if params.get("text").is_some() { "text" } else { "click" });

        let src = action_obj
            .map(|o| Value::Object(o.clone()))
            .unwrap_or_else(|| params.clone());

        if matches!(raw_kind, "text" | "type_text") {
            let text = src
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("text is required for text action"))?
                .to_owned();
            return self
                .input_text(InputTextParams {
                    target_id: target_id.to_owned(),
                    session_id: session_id.map(str::to_owned),
                    actor_kind: actor_kind.map(str::to_owned),
                    text,
                })
                .await;
        }

        if matches!(raw_kind, "key" | "press" | "press_key" | "hotkey") || src.get("op").is_some() {
            let op = src
                .get("op")
                .and_then(Value::as_str)
                .unwrap_or(if raw_kind == "hotkey" { "hotkey" } else { "press" })
                .to_owned();
            let key = src.get("key").and_then(Value::as_str).map(str::to_owned);
            let code = src.get("code").and_then(Value::as_str).map(str::to_owned);
            let repeat = src.get("repeat").and_then(Value::as_bool);
            let keys = src
                .get("keys")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect());
            let modifiers = src
                .get("modifiers")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                .unwrap_or_default();
            return self
                .input_key(InputKeyParams {
                    target_id: target_id.to_owned(),
                    session_id: session_id.map(str::to_owned),
                    actor_kind: actor_kind.map(str::to_owned),
                    op,
                    key,
                    code,
                    repeat,
                    keys,
                    modifiers,
                })
                .await;
        }

        let geometry_epoch = src
            .get("geometryEpoch")
            .or_else(|| params.get("geometryEpoch"))
            .or_else(|| params.get("expectedGeometryEpoch"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .or(resolved_epoch)
            .unwrap_or_else(|| self.epoch.load(Ordering::Acquire));

        let pointer = InputPointerParams {
            target_id: target_id.to_owned(),
            preserve_host_pointer: src
                .get("preserveHostPointer")
                .or_else(|| params.get("preserveHostPointer"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            session_id: session_id.map(str::to_owned),
            actor_id: params.get("actorId").and_then(Value::as_str).map(str::to_owned),
            actor_kind: actor_kind.map(str::to_owned),
            geometry_epoch,
            expected_pid: src.get("expectedPid").and_then(Value::as_i64),
            expected_width: src.get("expectedWidth").and_then(Value::as_f64),
            expected_height: src.get("expectedHeight").and_then(Value::as_f64),
            action: raw_kind.to_owned(),
            nx: src.get("nx").and_then(Value::as_f64).unwrap_or(0.5),
            ny: src.get("ny").and_then(Value::as_f64).unwrap_or(0.5),
            button: src.get("button").and_then(Value::as_str).map(str::to_owned),
            click_count: src
                .get("clickCount")
                .and_then(Value::as_u64)
                .and_then(|v| u8::try_from(v).ok()),
            dx: src.get("dx").and_then(Value::as_f64),
            dy: src.get("dy").and_then(Value::as_f64),
            to_nx: src.get("toNx").and_then(Value::as_f64),
            to_ny: src.get("toNy").and_then(Value::as_f64),
            smooth: src.get("smooth").and_then(Value::as_bool),
            modifiers: src
                .get("modifiers")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                .unwrap_or_default(),
        };
        self.input_pointer(pointer).await
    }

    async fn capture_masked_vision_frame(
        &self,
        stream_id: Option<&str>,
        target_id: &str,
        expected_pid: Option<i64>,
        max_edge: u32,
        encoding: ScreenshotEncoding,
    ) -> Result<CapturedVisionFrame, RpcError> {
        #[cfg(not(target_os = "macos"))]
        use base64::Engine as _;

        let mime_type = match encoding {
            ScreenshotEncoding::Png => "image/png".to_owned(),
            ScreenshotEncoding::Jpeg { .. } => "image/jpeg".to_owned(),
        };

        let start = Instant::now();
        let target = self.resolve_target(target_id).await?.summary;
        check_window_owner(expected_pid, target.pid)?;
        let resolved = Instant::now();
        let epoch = target.geometry_epoch.max(self.epoch.load(Ordering::Acquire));
        let display_id = target.display_id;
        let blackout = Arc::clone(&self.blackout_masker);
        let policy_since = self.blackout_changed_us.load(Ordering::Acquire);
        let window_frame = match (stream_id, target.window_id, expected_pid) {
            (Some(sid), Some(_), Some(pid)) => {
                self.stream_engine
                    .recent_window_frame(sid, target_id, pid, epoch, policy_since)
                    .await
            }
            _ => None,
        };
        // Never send an ROI or a compressed video delta as a still, or use
        // pixels from a different capture owner. Reapply masks before encoding.
        let cached = if let Some(sid) =
            stream_id.filter(|_| window_frame.is_none() && (target.window_id.is_none() || expected_pid.is_some()))
        {
            self.stream_engine
                .recent_vision_still(sid, target_id, epoch, display_id, policy_since)
                .await
        } else {
            None
        };
        let cached = cached.and_then(|frame| {
            let AiVisionFramePayload::Encoded { bytes, .. } = frame.payload else {
                return None;
            };
            let img = image::load_from_memory(&bytes).ok()?.into_rgba8();
            Some((
                CapturedImage::Rgba(RgbaFrame {
                    width: img.width(),
                    height: img.height(),
                    rgba: img.into_raw(),
                }),
                frame.anchor.capture_ts_us,
            ))
        });
        let cache_checked = Instant::now();
        let mut captured_at = None;
        let source;

        let captured_img: CapturedImage = if let Some(frame) = window_frame {
            source = "window_stream";
            captured_at = Some(frame.capture_ts_us);
            CapturedImage::Rgba(frame.pixels)
        } else if let Some((image, ts)) = cached {
            source = "stream_still";
            captured_at = Some(ts);
            image
        } else {
            source = "fresh";
            #[cfg(target_os = "macos")]
            {
                let wid = target
                    .window_id
                    .map(u32::try_from)
                    .transpose()
                    .map_err(|_| RpcError::invalid_params("Invalid capture window"))?;
                let did = display_id;
                tokio::task::spawn_blocking(move || -> anyhow::Result<CapturedImage> {
                    if let Some(window_id) = wid {
                        ramulus_computer_macos::capture::screenshot_window_image(window_id)
                    } else if let Some(d) = did {
                        let (png, _) =
                            ramulus_computer_macos::capture::screenshot_display_id_bytes_excluding_overlay(d)?;
                        Ok(CapturedImage::Png(png))
                    } else {
                        let (png, _) = ramulus_computer_macos::capture::screenshot_display_bytes_excluding_overlay()?;
                        Ok(CapturedImage::Png(png))
                    }
                })
                .await
                .map_err(|e| RpcError::internal(format!("ai.vision.frame task failed: {e}")))?
                .map_err(|e| RpcError::internal(format!("ai.vision.frame capture failed: {e}")))?
            }
            #[cfg(not(target_os = "macos"))]
            {
                let (tool, args) = vision_capture_request(target.window_id, target.pid)?;
                let res = self
                    .sdk
                    .invoke_raw(tool, args)
                    .await
                    .map_err(|e| RpcError::internal(format!("ai.vision.frame capture failed: {e}")))?;
                let b64 = res
                    .get("content")
                    .and_then(Value::as_array)
                    .and_then(|blocks| blocks.iter().find_map(|block| block.get("data")?.as_str()))
                    .ok_or_else(|| RpcError::internal("ai.vision.frame: no image returned"))?;
                let raw = base64::engine::general_purpose::STANDARD
                    .decode(b64)
                    .map_err(|e| RpcError::internal(format!("ai.vision.frame decode failed: {e}")))?;
                CapturedImage::Png(raw)
            }
        };

        let acquired = Instant::now();
        let capture_ts_us = captured_at.unwrap_or_else(monotonic_now_us);
        let frame_seq = self.vision_frame_seq.fetch_add(1, Ordering::AcqRel);

        // Keep image processing off the control socket's executor. Publish
        // the anchor only after the worker returned and the policy still matches.
        let (frame_base64, width, height, mut metrics) = tokio::task::spawn_blocking(move || {
            encode_vision_still(captured_img, &blackout, display_id, max_edge, encoding, acquired)
        })
        .await
        .map_err(|e| RpcError::internal(format!("vision worker failed: {e}")))??;
        if self.blackout_changed_us.load(Ordering::Acquire) != policy_since
            || self.epoch.load(Ordering::Acquire) > epoch
        {
            return Err(RpcError::invalid_params(
                "Capture policy or display changed during capture",
            ));
        }

        let anchor = FrameAnchor {
            frame_seq,
            capture_ts_us,
            geometry_epoch: epoch,
            display_id,
            cursor_nx: None,
            cursor_ny: None,
        };
        // This private hub only validates model action anchors. The viewer
        // retains its own pictures. Do not retain or clone full RGBA frames here.
        self.target_vision_hub(target_id, display_id, epoch)
            .record_anchor_only(&anchor);
        metrics["source"] = json!(source);
        metrics["resolveUs"] = json!(resolved.duration_since(start).as_micros() as u64);
        metrics["lookupUs"] = json!(cache_checked.duration_since(resolved).as_micros() as u64);
        metrics["acquireUs"] = json!(acquired.duration_since(cache_checked).as_micros() as u64);
        Ok(CapturedVisionFrame {
            frame_base64,
            mime_type,
            width,
            height,
            anchor,
            metrics,
        })
    }
}

fn encode_vision_still(
    image: CapturedImage,
    blackout: &BlackoutMasker,
    display_id: Option<u32>,
    max_edge: u32,
    encoding: ScreenshotEncoding,
    submitted: Instant,
) -> Result<(String, u32, u32, Value), RpcError> {
    use base64::Engine as _;
    let begin = Instant::now();
    let mut frame = match image {
        CapturedImage::Rgba(f) => f,
        CapturedImage::Png(bytes) => {
            let decoded = image::load_from_memory(&bytes)
                .map_err(|e| RpcError::internal(format!("ai.vision.frame image decode failed: {e}")))?
                .into_rgba8();
            RgbaFrame {
                width: decoded.width(),
                height: decoded.height(),
                rgba: decoded.into_raw(),
            }
        }
    };
    let decoded = Instant::now();
    let (source_width, source_height) = (frame.width, frame.height);
    let _masked_regions = blackout.mask_rgba_frame(&mut frame, &[], display_id);
    let masked = Instant::now();
    // Preserve the established pixel path for masked images and lossless PNGs.
    #[cfg(target_os = "macos")]
    let scaled = if _masked_regions == 0 && matches!(encoding, ScreenshotEncoding::Jpeg { .. }) {
        ramulus_computer_macos::capture::resize_vision_frame(frame, max_edge)
    } else {
        frame.resized(max_edge)
    };
    #[cfg(not(target_os = "macos"))]
    let scaled = frame.resized(max_edge);
    let scaled = scaled.map_err(|e| RpcError::internal(format!("ai.vision.frame resize failed: {e}")))?;
    let resized = Instant::now();
    let (bytes, width, height) = CapturedImage::Rgba(scaled)
        .encode(0, encoding)
        .map_err(|e| RpcError::internal(format!("ai.vision.frame encode failed: {e}")))?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let metrics = json!({
        "sourceWidth": source_width, "sourceHeight": source_height,
        "workerWaitUs": begin.duration_since(submitted).as_micros() as u64,
        "decodeUs": decoded.duration_since(begin).as_micros() as u64,
        "maskUs": masked.duration_since(decoded).as_micros() as u64,
        "resizeUs": resized.duration_since(masked).as_micros() as u64,
        "encodeUs": resized.elapsed().as_micros() as u64,
    });
    Ok((encoded, width, height, metrics))
}

fn parse_display_id_value(v: &Value) -> Option<u32> {
    if let Some(n) = v.as_u64() {
        return u32::try_from(n).ok();
    }
    let s = v.as_str()?.trim();
    if let Some(rest) = s.strip_prefix("display:") {
        return rest.parse::<u32>().ok();
    }
    s.parse::<u32>().ok()
}

fn parse_blackout_config(params: &Value) -> Result<BlackoutConfig, RpcError> {
    let mode_raw = params
        .get("mode")
        .or_else(|| params.get("blackoutMode"))
        .or_else(|| params.get("blackout_mode"))
        .and_then(Value::as_str)
        .unwrap_or("exclude_and_mask");
    let mode = match mode_raw.trim().to_ascii_lowercase().as_str() {
        "exclude_and_mask" | "excludeandmask" => BlackoutMode::ExcludeAndMask,
        "mask_only" | "maskonly" => BlackoutMode::MaskOnly,
        "off" | "disabled" => BlackoutMode::Off,
        other => {
            return Err(RpcError::invalid_params(format!(
                "invalid blackout mode '{other}' (expected exclude_and_mask, mask_only, or off)"
            )));
        }
    };

    let blocked_apps: Vec<String> = params
        .get("blockedApps")
        .or_else(|| params.get("blocked_apps"))
        .or_else(|| params.get("sensitiveAppBlocklist"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let mut custom_rects = Vec::new();
    if let Some(arr) = params
        .get("customRects")
        .or_else(|| params.get("custom_rects"))
        .or_else(|| params.get("customRedactedRects"))
        .and_then(Value::as_array)
    {
        for item in arr {
            let Some(obj) = item.as_object() else { continue };
            let (x, y, width, height, normalized) = if obj.contains_key("nx") {
                let (Some(nx), Some(ny), Some(nw), Some(nh)) = (
                    obj.get("nx").and_then(Value::as_f64),
                    obj.get("ny").and_then(Value::as_f64),
                    obj.get("nw").and_then(Value::as_f64),
                    obj.get("nh").and_then(Value::as_f64),
                ) else {
                    continue;
                };
                (nx, ny, nw, nh, true)
            } else {
                let (Some(x), Some(y), Some(w), Some(h)) = (
                    obj.get("x").and_then(Value::as_f64),
                    obj.get("y").and_then(Value::as_f64),
                    obj.get("width").and_then(Value::as_f64),
                    obj.get("height").and_then(Value::as_f64),
                ) else {
                    continue;
                };
                let norm = obj.get("normalized").and_then(Value::as_bool).unwrap_or(false);
                (x, y, w, h, norm)
            };
            let display_id = obj
                .get("displayId")
                .or_else(|| obj.get("display_id"))
                .and_then(parse_display_id_value);
            let label = obj.get("label").and_then(Value::as_str).map(str::to_owned);
            custom_rects.push(BlackoutRect {
                x,
                y,
                width,
                height,
                display_id,
                normalized,
                label,
            });
        }
    }

    Ok(BlackoutConfig {
        mode,
        blocked_apps,
        custom_rects,
    })
}

fn check_window_owner(expected: Option<i64>, actual: Option<i64>) -> Result<(), RpcError> {
    if expected.is_some() && expected != actual {
        return Err(RpcError {
            code: -32002,
            message: "The selected window changed ownership".into(),
            data: Some(json!({ "code": "target_lost" })),
        });
    }
    Ok(())
}

#[cfg(any(not(target_os = "macos"), test))]
fn vision_capture_request(window_id: Option<u64>, pid: Option<i64>) -> Result<(&'static str, Value), RpcError> {
    match (window_id, pid) {
        (Some(wid), Some(pid)) => Ok((
            "get_window_state",
            json!({
                "pid": pid, "window_id": wid, "include_accessibility_tree": false, "include_screenshot": true,
            }),
        )),
        (None, None) => Ok(("get_desktop_state", json!({}))),
        _ => Err(RpcError::invalid_params("Incomplete capture window identity")),
    }
}

fn parse_live_annotation(raw: &Value, default_epoch: u32) -> Option<LiveAnnotation> {
    if let Ok(mut ann) = serde_json::from_value::<LiveAnnotation>(raw.clone()) {
        if ann.geometry_epoch == 0 {
            ann.geometry_epoch = default_epoch;
        }
        return Some(ann);
    }
    let obj = raw.as_object()?;
    let id = obj.get("id").and_then(Value::as_str)?.trim().to_owned();
    if id.is_empty() {
        return None;
    }
    let kind_str = obj.get("kind").and_then(Value::as_str)?;
    let kind = match kind_str.trim().to_ascii_lowercase().as_str() {
        "circle" => LiveAnnotationKind::Circle,
        "rect" => LiveAnnotationKind::Rect,
        "arrow" => LiveAnnotationKind::Arrow,
        "label" => LiveAnnotationKind::Label,
        "highlight" => LiveAnnotationKind::Highlight,
        "confirm_ring" | "confirmring" => LiveAnnotationKind::ConfirmRing,
        _ => return None,
    };
    let nx = obj.get("nx").and_then(Value::as_f64)?;
    let ny = obj.get("ny").and_then(Value::as_f64)?;
    Some(LiveAnnotation {
        id,
        kind,
        nx,
        ny,
        nw: obj.get("nw").and_then(Value::as_f64),
        nh: obj.get("nh").and_then(Value::as_f64),
        to_nx: obj.get("toNx").or_else(|| obj.get("to_nx")).and_then(Value::as_f64),
        to_ny: obj.get("toNy").or_else(|| obj.get("to_ny")).and_then(Value::as_f64),
        label: obj.get("label").and_then(Value::as_str).map(str::to_owned),
        color: obj.get("color").and_then(Value::as_str).map(str::to_owned),
        ttl_ms: obj.get("ttlMs").or_else(|| obj.get("ttl_ms")).and_then(Value::as_u64),
        confirm_timeout_ms: obj
            .get("confirmTimeoutMs")
            .or_else(|| obj.get("confirm_timeout_ms"))
            .and_then(Value::as_u64),
        geometry_epoch: obj
            .get("geometryEpoch")
            .or_else(|| obj.get("geometry_epoch"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(default_epoch),
    })
}

fn sync_platform_blackout_config(cfg: BlackoutConfig) {
    #[cfg(target_os = "macos")]
    ramulus_computer_macos::stream_source::sync_blackout_config(cfg);
    #[cfg(target_os = "windows")]
    ramulus_computer_windows::stream_source::sync_blackout_config(cfg);
    #[cfg(target_os = "linux")]
    ramulus_computer_linux::stream_source::sync_blackout_config(cfg);
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    let _ = cfg;
}

fn platform_upsert_annotations(
    session_id: String,
    target: Option<ramulus_computer_overlay::AnnotationTarget>,
    geometry_epoch: u32,
    items: Vec<LiveAnnotation>,
    replace: bool,
) -> usize {
    #[cfg(target_os = "macos")]
    {
        ramulus_computer_macos::cursor::overlay::upsert_annotations(session_id, target, geometry_epoch, items, replace)
    }
    #[cfg(target_os = "windows")]
    {
        ramulus_computer_windows::overlay::upsert_annotations(session_id, target, geometry_epoch, items, replace)
    }
    #[cfg(target_os = "linux")]
    {
        ramulus_computer_linux::overlay::upsert_annotations(session_id, target, geometry_epoch, items, replace)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (session_id, target, geometry_epoch, replace);
        items.len()
    }
}

fn platform_clear_annotations(session_id: String, ids: Option<Vec<String>>) -> usize {
    #[cfg(target_os = "macos")]
    {
        ramulus_computer_macos::cursor::overlay::clear_annotations(session_id, ids)
    }
    #[cfg(target_os = "windows")]
    {
        ramulus_computer_windows::overlay::clear_annotations(session_id, ids)
    }
    #[cfg(target_os = "linux")]
    {
        ramulus_computer_linux::overlay::clear_annotations(session_id, ids)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (session_id, ids);
        0
    }
}

async fn platform_secure_field_preflight(pid: Option<i32>, screen_point: Option<(f64, f64)>) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(move || {
            ramulus_computer_macos::security_prompt::is_secure_text_field_at_or_focused(pid, screen_point)
        })
        .await
        .ok()
        .flatten()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (pid, screen_point);
        None
    }
}

async fn capture_pruned_ax_tree(target: Option<&TargetSummary>) -> Option<AxNode> {
    #[cfg(target_os = "macos")]
    {
        let pid = target
            .and_then(|t| t.pid)
            .and_then(|p| i32::try_from(p).ok())
            .or_else(ramulus_computer_macos::apps::frontmost_pid)?;
        let wid = target.and_then(|t| t.window_id).and_then(|w| u32::try_from(w).ok());
        let viewport = target.map(|t| AxBounds::new(t.bounds.x, t.bounds.y, t.bounds.width, t.bounds.height));
        tokio::task::spawn_blocking(move || {
            let walked = ramulus_computer_macos::ax::tree::walk_tree_budgeted(
                pid,
                wid,
                None,
                12,
                ramulus_computer_core::walk_budget::WalkBudget::new(250, 256),
            );
            // RAII-release retained AXUIElementRef handles after reading fields.
            let _release_guard = ramulus_computer_macos::ax::snapshot::AxSnapshot::from_nodes(&walked.nodes);
            let mut root = AxNode {
                id: Some(format!("pid:{pid}")),
                role: "AXApplication".to_owned(),
                bounds: viewport,
                visible: true,
                enabled: true,
                ..AxNode::default()
            };
            for node in &walked.nodes {
                root.children.push(AxNode {
                    id: node
                        .identifier
                        .clone()
                        .or_else(|| node.element_index.map(|i| format!("el:{i}"))),
                    role: node.role.clone(),
                    name: node.title.clone().or_else(|| node.description.clone()),
                    value: node.value.clone(),
                    description: node.description.clone(),
                    bounds: node.frame.map(|[x, y, w, h]| AxBounds::new(x, y, w, h)),
                    visible: true,
                    enabled: true,
                    focused: false,
                    interactive: node.element_index.is_some() || !node.actions.is_empty(),
                    ..AxNode::default()
                });
            }
            let cfg = AxPruneConfig {
                viewport,
                ..AxPruneConfig::default()
            };
            prune_ax_tree(&root, &cfg)
        })
        .await
        .ok()
        .flatten()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = target;
        None
    }
}

fn fast_path_error_code(err: &RpcError) -> &'static str {
    if let Some(code) = err.data.as_ref().and_then(|d| d.get("code")).and_then(Value::as_str) {
        return match code {
            "stale_epoch" => "stale_epoch",
            "target_lost" => "target_lost",
            "input_unknown" => "input_unknown",
            "lease_inactive" => "lease_inactive",
            "session_stopped" => "session_stopped",
            _ => "input_failed",
        };
    }
    let lower = err.message.to_ascii_lowercase();
    if lower.contains("stale_epoch") || lower.contains("geometryepoch") {
        "stale_epoch"
    } else if lower.contains("target_lost") || lower.contains("not found") {
        "target_lost"
    } else if lower.contains("unknown") || lower.contains("timed out") {
        "input_unknown"
    } else {
        "input_failed"
    }
}

#[cfg(target_os = "macos")]
fn capture_display_screenshot_macos(display_id: u32, format: &str, jpeg_quality: u8) -> Result<Value, String> {
    use base64::Engine as _;

    let (png_bytes, _) = ramulus_computer_macos::capture::screenshot_display_id_bytes_excluding_overlay(display_id)
        .map_err(|e| format!("failed to capture display {display_id}: {e}"))?;
    let decoded = image::load_from_memory(&png_bytes)
        .map_err(|e| format!("failed to decode screenshot for display {display_id}: {e}"))?;
    let width = decoded.width();
    let height = decoded.height();

    let (bytes, mime) = if format == "jpeg" || format == "jpg" {
        let rgb = decoded.to_rgb8();
        let mut out = Vec::new();
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, jpeg_quality);
        enc.encode_image(&rgb)
            .map_err(|e| format!("failed to encode jpeg for display {display_id}: {e}"))?;
        (out, "image/jpeg")
    } else {
        (png_bytes, "image/png")
    };

    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(json!({
        "content": [
            {
                "type": "image",
                "data": b64,
                "mimeType": mime
            }
        ],
        "structuredContent": {
            "display_id": display_id,
            "screenshot_width": width,
            "screenshot_height": height,
            "elements": []
        },
        "isError": false
    }))
}

pub fn platform_video_source_factory() -> Arc<dyn VideoSourceFactory> {
    #[cfg(target_os = "macos")]
    {
        ramulus_computer_macos::video_source_factory()
    }
    #[cfg(target_os = "windows")]
    {
        ramulus_computer_windows::video_source_factory()
    }
    #[cfg(target_os = "linux")]
    {
        ramulus_computer_linux::video_source_factory()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        struct UnsupportedFactory;
        #[async_trait]
        impl VideoSourceFactory for UnsupportedFactory {
            async fn open_source(
                &self,
                _target_id: &str,
            ) -> anyhow::Result<Box<dyn ramulus_computer_core::stream_engine::NativeVideoSource>> {
                anyhow::bail!("video source unsupported on this OS")
            }
        }
        Arc::new(UnsupportedFactory)
    }
}

pub fn platform_available_encoders() -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        vec!["videotoolbox".into(), "h264".into(), "hevc".into(), "lossless".into()]
    }
    #[cfg(target_os = "windows")]
    {
        vec!["mf".into(), "h264".into(), "hevc".into(), "lossless".into()]
    }
    #[cfg(target_os = "linux")]
    {
        ramulus_computer_linux::stream_source::available_encoders()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        vec!["lossless".into()]
    }
}

pub fn install_platform_pointer_shape_backend() -> bool {
    #[cfg(target_os = "macos")]
    {
        ramulus_computer_macos::install_pointer_shape_backend()
    }
    #[cfg(target_os = "windows")]
    {
        ramulus_computer_windows::install_pointer_shape_backend()
    }
    #[cfg(target_os = "linux")]
    {
        ramulus_computer_linux::install_pointer_shape_backend()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        false
    }
}

pub fn default_media_socket_path(control_socket: &str) -> String {
    if let Some(v) = crate::env_vars::var("RAMULUS_COMPUTER_MEDIA_SOCKET") {
        if !v.trim().is_empty() {
            return v;
        }
    }
    #[cfg(unix)]
    {
        let candidate = format!("{control_socket}.media");
        if candidate.len() <= 100 {
            candidate
        } else {
            let dir = std::path::Path::new(control_socket)
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "/tmp".to_owned());
            format!("{dir}/rmc-media-{}.sock", std::process::id())
        }
    }
    #[cfg(not(unix))]
    {
        format!("{control_socket}.media")
    }
}

pub fn clear_privacy_curtains_on_exit() {
    #[cfg(target_os = "macos")]
    ramulus_computer_macos::curtain::clear_all();
}

struct SessionActionHintGuard {
    map: Arc<Mutex<HashMap<String, &'static str>>>,
    session_id: String,
    previous: Option<&'static str>,
}

impl SessionActionHintGuard {
    fn new(map: Arc<Mutex<HashMap<String, &'static str>>>, session_id: String, action: &'static str) -> Self {
        let previous = {
            let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
            guard.insert(session_id.clone(), action)
        };
        Self {
            map,
            session_id,
            previous,
        }
    }
}

impl Drop for SessionActionHintGuard {
    fn drop(&mut self) {
        let mut guard = self.map.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(prev) = self.previous {
            guard.insert(self.session_id.clone(), prev);
        } else {
            guard.remove(&self.session_id);
        }
    }
}

fn cursor_action_for_tool(tool_name: &str) -> &'static str {
    match tool_name {
        "type_text" | "set_value" => "type",
        "drag" => "drag",
        "click" | "double_click" | "right_click" => "click",
        _ => "move",
    }
}

fn velocity_tilt_rad(dx: f64, pressed: bool) -> f64 {
    if pressed || !dx.is_finite() || dx.abs() < 2.0 {
        return 0.0;
    }
    // Gentle optional tilt ceiling (~4 deg) so the classic macOS arrow silhouette never twists upright.
    (dx * 0.0012).clamp(-0.07, 0.07)
}

fn fallback_screen_norm(x: f64, y: f64) -> (f64, f64) {
    #[cfg(target_os = "macos")]
    {
        let pt_bounds = ramulus_computer_macos::windows::WindowBounds {
            x,
            y,
            width: 1.0,
            height: 1.0,
        };
        if let Some(bounds) = ramulus_computer_macos::display::input_display_geometry(
            ramulus_computer_macos::display::display_id_for_bounds(&pt_bounds),
        ) {
            if bounds.width > 0.0 && bounds.height > 0.0 {
                return (
                    ((x - bounds.x) / bounds.width).clamp(0.0, 1.0),
                    ((y - bounds.y) / bounds.height).clamp(0.0, 1.0),
                );
            }
        }
    }
    let _ = (x, y);
    (0.5, 0.5)
}

struct ActiveCursorBridge {
    server: Weak<IpcV2Server>,
    action_hints: Arc<Mutex<HashMap<String, &'static str>>>,
    last_xy: Mutex<HashMap<String, (f64, f64)>>,
}

static CURSOR_BRIDGE: OnceLock<Mutex<Option<Arc<ActiveCursorBridge>>>> = OnceLock::new();

fn normalize_cursor_session_id(cursor_id: &str) -> &str {
    if cursor_id.starts_with("__cua_runtime_") {
        if let Some((_, suffix)) = cursor_id.rsplit_once(':') {
            if !suffix.is_empty() {
                return suffix;
            }
        }
    }
    cursor_id
}

fn install_cursor_pose_hook(server: &Arc<IpcV2Server>, action_hints: Arc<Mutex<HashMap<String, &'static str>>>) {
    let slot = CURSOR_BRIDGE.get_or_init(|| Mutex::new(None));
    *slot.lock().unwrap_or_else(|p| p.into_inner()) = Some(Arc::new(ActiveCursorBridge {
        server: Arc::downgrade(server),
        action_hints,
        last_xy: Mutex::new(HashMap::new()),
    }));

    let _ = ramulus_computer_core::cursor_hook::set_cursor_hook_fn(|ev| {
        if ev.cursor_id.is_empty() || ramulus_computer_core::agent_cursor::overlay_suppressed(&ev.cursor_id) {
            return;
        }
        let session_id = normalize_cursor_session_id(&ev.cursor_id);
        if ramulus_computer_core::agent_cursor::overlay_suppressed(session_id) {
            return;
        }
        let bridge = {
            let Some(slot) = CURSOR_BRIDGE.get() else {
                return;
            };
            slot.lock().unwrap_or_else(|p| p.into_inner()).clone()
        };
        let Some(bridge) = bridge else {
            return;
        };
        let Some(server) = bridge.server.upgrade() else {
            return;
        };
        let dx = {
            let mut last = bridge.last_xy.lock().unwrap_or_else(|p| p.into_inner());
            let prev = last.insert(session_id.to_owned(), (ev.x, ev.y));
            if last.len() > 256 {
                last.retain(|k, _| k == session_id);
            }
            prev.map(|(px, _)| ev.x - px).unwrap_or(0.0)
        };
        let hint = bridge
            .action_hints
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(session_id)
            .copied();
        let action = if ev.pressed {
            match hint {
                Some("drag") => "drag",
                _ => "click",
            }
        } else {
            match hint {
                Some("type") => "type",
                Some("drag") => "drag",
                _ => "move",
            }
        };
        let (nx, ny) = fallback_screen_norm(ev.x, ev.y);
        let rot = velocity_tilt_rad(dx, ev.pressed);
        server.emit_cursor_pose_screen_throttled(
            session_id,
            session_id,
            "agent",
            nx,
            ny,
            Some(ev.x),
            Some(ev.y),
            rot,
            action,
        );
    });
}

pub fn build_ipc_v2_hub(sdk: Arc<SdkAdapter>) -> (Arc<StreamEngine>, Arc<IpcV2Server>, Arc<DaemonIpcV2Backend>) {
    let _ = install_platform_pointer_shape_backend();
    let factory = platform_video_source_factory();
    let stream_engine = StreamEngine::new(factory);
    let backend = DaemonIpcV2Backend::new(sdk, Arc::clone(&stream_engine), platform_available_encoders());
    let server = IpcV2Server::new(backend.clone(), Arc::clone(&stream_engine));
    backend.attach_server(&server);
    backend.spawn_rtc_event_bridge(Arc::clone(&server));
    backend.spawn_direct_ws_event_bridge(Arc::clone(&server));
    backend.spawn_audit_flush_loop(Arc::clone(&server));
    backend.spawn_relay_event_bridge(Arc::clone(&server));
    backend.spawn_global_safety_monitor(Arc::clone(&server));
    install_cursor_pose_hook(&server, Arc::clone(&backend.agent_action_hints));
    (stream_engine, server, backend)
}

#[allow(dead_code)]
pub fn idle_release_timeout() -> Duration {
    Duration::from_secs(runtime_tuning().idle_encoder_release_s.clamp(1, 600))
}

#[cfg(any(target_os = "macos", test))]
fn display_target_descriptor(did: u32, main_id: u32, width: u32, height: u32) -> (String, String) {
    if did == main_id {
        ("primary".to_owned(), format!("Primary Display ({width}x{height})"))
    } else {
        (format!("display:{did}"), format!("Display {did} ({width}x{height})"))
    }
}

#[cfg(any(target_os = "macos", test))]
fn resolve_macos_permissions_status(
    fresh: Option<(bool, bool)>,
    in_process_ax: impl FnOnce() -> bool,
    in_process_sr: impl FnOnce() -> bool,
) -> PermissionsStatusResult {
    if let Some((accessibility, screen_recording)) = fresh {
        // Never invoke in-process AXIsProcessTrusted() / CGPreflightScreenCaptureAccess()
        // while a grant is false — doing so poisons macOS's per-process negative TCC cache.
        // Once the fresh helper confirms a grant is active, check whether this long-lived
        // daemon process still holds a stale negative cache and therefore needs a restart.
        let stale_ax = accessibility && !in_process_ax();
        let stale_sr = screen_recording && !in_process_sr();
        return PermissionsStatusResult {
            accessibility,
            screen_recording,
            restart_required: stale_ax || stale_sr,
        };
    }

    PermissionsStatusResult {
        accessibility: in_process_ax(),
        screen_recording: in_process_sr(),
        restart_required: false,
    }
}

#[cfg(test)]
mod permissions_status_tests {
    use super::resolve_macos_permissions_status;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[cfg(target_os = "macos")]
    #[test]
    fn agent_moves_use_a_window_target_or_overlay_only_screen_points() {
        use super::DaemonIpcV2Backend;
        use serde_json::json;

        let mut args = serde_json::Map::new();
        DaemonIpcV2Backend::add_target_args(&mut args, Some((42, 17)), "move_cursor", true);
        assert_eq!(json!(args), json!({"target":{"kind":"window","pid":42,"window_id":17}}));
        args.clear();
        DaemonIpcV2Backend::add_target_args(&mut args, None, "move_cursor", true);
        assert!(args.is_empty());
        DaemonIpcV2Backend::add_target_args(&mut args, None, "move_cursor", false);
        assert_eq!(json!(args), json!({"scope":"desktop"}));
    }

    #[test]
    fn skips_in_process_probes_when_fresh_reports_missing_grants() {
        let ax_calls = AtomicUsize::new(0);
        let sr_calls = AtomicUsize::new(0);
        let res = resolve_macos_permissions_status(
            Some((false, false)),
            || {
                ax_calls.fetch_add(1, Ordering::Relaxed);
                false
            },
            || {
                sr_calls.fetch_add(1, Ordering::Relaxed);
                false
            },
        );
        assert!(!res.accessibility);
        assert!(!res.screen_recording);
        assert!(!res.restart_required);
        assert_eq!(ax_calls.load(Ordering::Relaxed), 0);
        assert_eq!(sr_calls.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn flags_restart_required_when_fresh_is_granted_but_in_process_cache_is_stale() {
        let res = resolve_macos_permissions_status(Some((true, true)), || false, || true);
        assert!(res.accessibility);
        assert!(res.screen_recording);
        assert!(res.restart_required);
    }

    #[test]
    fn reports_ready_without_restart_when_fresh_and_in_process_agree() {
        let res = resolve_macos_permissions_status(Some((true, true)), || true, || true);
        assert!(res.accessibility);
        assert!(res.screen_recording);
        assert!(!res.restart_required);
    }

    #[test]
    fn falls_back_to_in_process_probes_when_fresh_probe_fails() {
        let res = resolve_macos_permissions_status(None, || false, || true);
        assert!(!res.accessibility);
        assert!(!res.restart_required);
        assert!(res.screen_recording);
    }

    #[test]
    fn classifies_primary_and_secondary_displays() {
        assert_eq!(
            super::display_target_descriptor(1, 1, 1710, 1112),
            ("primary".to_owned(), "Primary Display (1710x1112)".to_owned())
        );
        assert_eq!(
            super::display_target_descriptor(2, 1, 2560, 1440),
            ("display:2".to_owned(), "Display 2 (2560x1440)".to_owned())
        );
    }

    #[test]
    fn maps_agent_tools_and_velocity_to_cursor_pose_hints() {
        assert_eq!(super::cursor_action_for_tool("click"), "click");
        assert_eq!(super::cursor_action_for_tool("double_click"), "click");
        assert_eq!(super::cursor_action_for_tool("drag"), "drag");
        assert_eq!(super::cursor_action_for_tool("type_text"), "type");
        assert_eq!(super::cursor_action_for_tool("set_value"), "type");
        assert_eq!(super::cursor_action_for_tool("move_cursor"), "move");
        assert_eq!(super::velocity_tilt_rad(50.0, true), 0.0);
        assert_eq!(super::velocity_tilt_rad(1.0, false), 0.0);
        assert!((super::velocity_tilt_rad(50.0, false) - 0.06).abs() < 1e-6);
        assert_eq!(super::velocity_tilt_rad(500.0, false), 0.07);
        assert_eq!(super::velocity_tilt_rad(-500.0, false), -0.07);
        assert_eq!(
            super::normalize_cursor_session_id("__cua_runtime_abc123:cs-xyz789"),
            "cs-xyz789"
        );
        assert_eq!(super::normalize_cursor_session_id("cs-plain"), "cs-plain");
    }

    #[test]
    fn preserves_agent_input_origin_and_detects_window_chrome_drag_zones() {
        assert_eq!(super::gesture_input_origin(Some("agent")), "agent");
        assert_eq!(super::gesture_input_origin(Some("human")), "human");
        assert_eq!(super::gesture_input_origin(None), "human");

        let bounds = super::TargetBounds {
            x: 2560.0,
            y: 40.0,
            width: 1200.0,
            height: 800.0,
        };
        // Titlebar & resize edges use HID drag.
        assert!(super::is_window_chrome_point(&bounds, 2800.0, 55.0));
        assert!(super::is_window_chrome_point(&bounds, 2564.0, 400.0));
        assert!(super::is_window_chrome_point(&bounds, 3756.0, 400.0));
        assert!(super::is_window_chrome_point(&bounds, 3000.0, 836.0));
        // Interior content stays background window-targeted.
        assert!(!super::is_window_chrome_point(&bounds, 3000.0, 200.0));
    }

    #[test]
    fn parses_blackout_config_in_both_contract_and_host_wire_shapes() {
        use ramulus_computer_contract::BlackoutMode;
        use serde_json::json;

        let host_payload = json!({
            "blackoutMode": "mask_only",
            "sensitiveAppBlocklist": ["1Password", "Keychain Access"],
            "customRedactedRects": [{
                "id": "r1",
                "displayId": "display:2",
                "nx": 0.1,
                "ny": 0.2,
                "nw": 0.3,
                "nh": 0.4,
                "label": "vault"
            }]
        });
        let parsed = super::parse_blackout_config(&host_payload).expect("host payload parses");
        assert_eq!(parsed.mode, BlackoutMode::MaskOnly);
        assert_eq!(parsed.blocked_apps, vec!["1Password", "Keychain Access"]);
        assert_eq!(parsed.custom_rects.len(), 1);
        assert!(parsed.custom_rects[0].normalized);
        assert_eq!(parsed.custom_rects[0].display_id, Some(2));
        assert!((parsed.custom_rects[0].x - 0.1).abs() < 1e-9);
        assert!((parsed.custom_rects[0].width - 0.3).abs() < 1e-9);

        let contract_payload = json!({
            "mode": "exclude_and_mask",
            "blockedApps": ["Bitwarden"],
            "customRects": [{
                "x": 10.0,
                "y": 20.0,
                "width": 100.0,
                "height": 50.0,
                "displayId": 1,
                "normalized": false
            }]
        });
        let parsed2 = super::parse_blackout_config(&contract_payload).expect("contract payload parses");
        assert_eq!(parsed2.mode, BlackoutMode::ExcludeAndMask);
        assert_eq!(parsed2.blocked_apps, vec!["Bitwarden"]);
        assert!(!parsed2.custom_rects[0].normalized);
        assert_eq!(parsed2.custom_rects[0].display_id, Some(1));
    }

    #[test]
    fn live_ipc_window_capture_requires_the_selected_owner() {
        let (tool, args) = super::vision_capture_request(Some(521), Some(10)).unwrap();
        assert_eq!(tool, "get_window_state");
        assert_eq!(args["window_id"], 521);
        assert_eq!(args["pid"], 10);
        assert!(super::vision_capture_request(Some(521), None).is_err());
        assert!(super::vision_capture_request(None, Some(10)).is_err());
        assert_eq!(
            super::vision_capture_request(None, None).unwrap().0,
            "get_desktop_state"
        );
        assert!(super::check_window_owner(Some(10), Some(10)).is_ok());
        for other in [Some(11), None] {
            let error = super::check_window_owner(Some(10), other).unwrap_err();
            assert_eq!(error.data.unwrap()["code"], "target_lost");
        }
    }

    #[tokio::test]
    async fn live_ipc_rpcs_capabilities_stale_nack_and_safety_notifications_work() {
        use ramulus_computer_contract::{FrameAnchor, GlobalSafetyEvent};
        use ramulus_computer_core::ipc_v2::{read_control_frame, serve_control_connection, write_control_frame};
        use serde_json::{json, Value};
        use std::sync::Arc;
        use std::time::Duration;

        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let driver =
            ramulus_computer_runtime::CuaDriver::create_for_host(ramulus_computer_runtime::DriverHostOptions {
                cursor: ramulus_computer_overlay::CursorConfig {
                    enabled: false,
                    ..ramulus_computer_overlay::CursorConfig::default()
                },
                host_owns_permission_ux: false,
                host_bundle_id: None,
                claude_code_compatibility: false,
                prepare_desktop_environment: false,
                register_host_tools: None,
                authorization_host: None,
                activity_observer: None,
            });
        let sdk = crate::sdk_adapter::SdkAdapter::load(driver).await.expect("SDK adapter");
        let stream_engine =
            ramulus_computer_core::stream_engine::StreamEngine::new(super::platform_video_source_factory());
        let backend = super::DaemonIpcV2Backend::new(sdk, Arc::clone(&stream_engine), vec!["h264".into()]);
        let server = ramulus_computer_core::ipc_v2::IpcV2Server::new(backend.clone(), Arc::clone(&stream_engine));
        backend.attach_server(&server);

        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        let srv_clone = Arc::clone(&server);
        let conn_task = tokio::spawn(async move {
            let _ = serve_control_connection(srv_clone, server_stream, Vec::new()).await;
        });
        let (mut cr, mut cw) = tokio::io::split(client_stream);

        let send_rpc = |id: u64, method: &str, params: Value| {
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            }))
            .unwrap()
        };

        // 1. daemon.hello exposes all 5 new capability flags
        write_control_frame(&mut cw, &send_rpc(1, "daemon.hello", json!({})))
            .await
            .unwrap();
        let hello: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        let caps = &hello["result"]["capabilities"];
        assert_eq!(caps["blackoutZones"], true);
        assert_eq!(caps["liveAnnotations"], true);
        assert_eq!(caps["globalKillSwitch"], true);
        assert_eq!(caps["aiVisionTap"], true);
        assert_eq!(caps["axPruneV2"], true);

        // 2. privacy.blackout.sync updates masker and returns counts
        write_control_frame(
            &mut cw,
            &send_rpc(
                2,
                "privacy.blackout.sync",
                json!({
                    "mode": "mask_only",
                    "blockedApps": ["1Password"],
                    "customRects": [{ "x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2, "normalized": true }]
                }),
            ),
        )
        .await
        .unwrap();
        let sync_res: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(sync_res["result"]["ok"], true);
        assert_eq!(sync_res["result"]["mode"], "mask_only");
        assert_eq!(sync_res["result"]["blockedAppsCount"], 1);
        assert_eq!(sync_res["result"]["customRectsCount"], 1);
        assert!(backend.blackout_masker().matches_app("1Password"));

        // 3. overlay.annotations.upsert & clear
        write_control_frame(
            &mut cw,
            &send_rpc(
                3,
                "overlay.annotations.upsert",
                json!({
                    "sessionId": "s-ann",
                    "geometryEpoch": 7,
                    "items": [
                        { "id": "a1", "kind": "circle", "nx": 0.25, "ny": 0.5 },
                        { "id": "a2", "kind": "confirm_ring", "nx": 0.75, "ny": 0.5, "confirmTimeoutMs": 1500 }
                    ]
                }),
            ),
        )
        .await
        .unwrap();
        let upsert_res: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(upsert_res["result"]["ok"], true);
        assert_eq!(upsert_res["result"]["count"], 2);
        assert_eq!(upsert_res["result"]["geometryEpoch"], 7);

        write_control_frame(
            &mut cw,
            &send_rpc(
                4,
                "overlay.annotations.clear",
                json!({ "sessionId": "s-ann", "ids": ["a1"] }),
            ),
        )
        .await
        .unwrap();
        let clear_res: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(clear_res["result"]["ok"], true);
        assert_eq!(clear_res["result"]["cleared"], 1);

        // 4. live.act_and_observe enforces FrameAnchor and returns explicit stale_frame_nack
        let hub = backend.target_vision_hub("display:1", Some(1), 5);
        hub.push_frame(
            ramulus_computer_core::ai_vision::AiVisionFrame {
                anchor: FrameAnchor {
                    frame_seq: 10,
                    capture_ts_us: ramulus_computer_core::stream_engine::monotonic_now_us(),
                    geometry_epoch: 5,
                    display_id: Some(1),
                    cursor_nx: None,
                    cursor_ny: None,
                },
                payload: ramulus_computer_core::ai_vision::AiVisionFramePayload::Rgba {
                    width: 4,
                    height: 4,
                    pixels: Arc::new(vec![0u8; 4 * 4 * 4]),
                },
                digest: None,
                is_heartbeat: false,
            },
            true,
        );
        write_control_frame(
            &mut cw,
            &send_rpc(
                5,
                "live.act_and_observe",
                json!({
                    "targetId": "display:1",
                    "observedFrameSeq": 3,
                    "expectedGeometryEpoch": 5,
                    "action": "click",
                    "nx": 0.5,
                    "ny": 0.5
                }),
            ),
        )
        .await
        .unwrap();
        let nack_res: Value = serde_json::from_slice(&read_control_frame(&mut cr).await.unwrap().unwrap()).unwrap();
        assert_eq!(nack_res["error"]["code"], -32009);
        assert_eq!(nack_res["error"]["data"]["code"], "stale_frame_nack");
        assert_eq!(nack_res["error"]["data"]["observedFrameSeq"], 3);
        assert_eq!(nack_res["error"]["data"]["latestFrameSeq"], 10);

        // 5. GlobalSafetyCoordinator Double-Esc fires EmergencyStop and emits
        //    `safety.global_event` (+ `physical.preempt`)
        let first_esc = backend
            .safety_coordinator()
            .handle_key_down("Escape", 100_000, 0, false);
        assert!(first_esc.event.is_none());
        let outcome = backend
            .safety_coordinator()
            .handle_key_down("Escape", 200_000, 0, false);
        assert!(matches!(
            outcome.event,
            Some(GlobalSafetyEvent::EmergencyStop { ref trigger, .. }) if trigger == "double_esc"
        ));
        super::DaemonIpcV2Backend::emit_safety_outcome_via_server(&server, outcome);
        let mut saw_global_event = false;
        let mut saw_preempt = false;
        for _ in 0..4 {
            let Ok(Ok(Some(raw))) = tokio::time::timeout(Duration::from_millis(200), read_control_frame(&mut cr)).await
            else {
                break;
            };
            let msg: Value = serde_json::from_slice(&raw).unwrap();
            if msg.get("method").and_then(Value::as_str) == Some("safety.global_event") {
                assert_eq!(msg["params"]["kind"], "emergency_stop");
                assert_eq!(msg["params"]["trigger"], "double_esc");
                saw_global_event = true;
            }
            if msg.get("method").and_then(Value::as_str) == Some("physical.preempt") {
                assert_eq!(msg["params"]["kind"], "emergency_stop");
                saw_preempt = true;
            }
            if saw_global_event && saw_preempt {
                break;
            }
        }
        assert!(saw_global_event, "expected safety.global_event IPC notification");
        assert!(saw_preempt, "expected physical.preempt IPC notification");

        // Reset global blackout state so other tests stay isolated.
        super::sync_platform_blackout_config(ramulus_computer_core::blackout::BlackoutConfig::default());

        drop(cw);
        drop(cr);
        let _ = tokio::time::timeout(Duration::from_secs(1), conn_task).await;
    }
}

#[cfg(test)]
mod vision_still_tests {
    use super::*;
    use base64::Engine as _;

    #[test]
    fn vision_preserves_pixels_and_dimensions_after_masking() {
        let masker = BlackoutMasker::new(BlackoutConfig {
            mode: BlackoutMode::MaskOnly,
            blocked_apps: vec![],
            custom_rects: vec![BlackoutRect {
                x: 0.25,
                y: 0.25,
                width: 0.5,
                height: 0.5,
                display_id: Some(1),
                normalized: true,
                label: None,
            }],
        });
        let raw = RgbaFrame {
            width: 99,
            height: 104,
            rgba: [255, 64, 32, 255].repeat(99 * 104),
        };
        let mut reference = raw.clone();
        assert!(masker.mask_rgba_frame(&mut reference, &[], Some(1)) > 0);
        for edge in [64, 102, 104, 2048] {
            for encoding in [ScreenshotEncoding::Jpeg { quality: 78 }, ScreenshotEncoding::Png] {
                let (bytes, w, h) = CapturedImage::Rgba(reference.clone()).encode(edge, encoding).unwrap();
                for input in [
                    CapturedImage::Rgba(raw.clone()),
                    CapturedImage::Png(CapturedImage::Rgba(raw.clone()).into_png().unwrap()),
                ] {
                    let (data, width, height, metrics) =
                        encode_vision_still(input, &masker, Some(1), edge, encoding, Instant::now()).unwrap();
                    assert_eq!((width, height), (w, h));
                    assert_eq!(base64::engine::general_purpose::STANDARD.decode(data).unwrap(), bytes);
                    assert_eq!(metrics["sourceHeight"], 104);
                    for key in ["maskUs", "resizeUs", "encodeUs", "workerWaitUs", "decodeUs"] {
                        assert!(metrics[key].is_u64());
                    }
                }
            }
        }
    }
}
