// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Dual-mode live desktop IPC contract payloads shared across Host, core engine,
//! and overlay renderers.
//!
//! Covers:
//! - Privacy blackout configuration & rects (`BlackoutMode`, `BlackoutRect`,
//!   `PrivacyBlackoutSyncParams`)
//! - Live desktop overlay annotations (`LiveAnnotationKind`, `LiveAnnotation`,
//!   `OverlayAnnotationsUpsertParams`, `OverlayAnnotationsClearParams`)
//! - Visual frame anchoring & stale-frame guards (`FrameAnchor`,
//!   `StaleFrameNack`)
//! - Post-action observation controls (`ObserveAfterMode`, `ObserveAfterParams`,
//!   `ObserveAfterResult`)
//! - Hardware-level global safety events (`GlobalSafetyEvent`)

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

// ── Privacy Blackout ──────────────────────────────────────────────────────────

/// Strategy for preventing sensitive windows or custom regions from leaking
/// into screenshots, live video streams, AI vision frames, or recordings.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum BlackoutMode {
    /// Exclude matching sensitive windows at the OS capture API level where
    /// supported AND overwrite their screen rects in pixel buffers as defense
    /// in depth.
    #[default]
    ExcludeAndMask,
    /// Keep windows in the capture surface and physically overwrite their
    /// bounding rects in pixel buffers before encoding.
    MaskOnly,
    /// Privacy blackout disabled.
    Off,
}

/// Rectangular blackout region in either physical pixels or normalized `[0, 1]`
/// display coordinates.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlackoutRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default, alias = "display_id", skip_serializing_if = "Option::is_none")]
    pub display_id: Option<u32>,
    /// When `true`, `x`, `y`, `width`, `height` are normalized `[0.0, 1.0]`
    /// relative to the captured frame dimensions.
    #[serde(default)]
    pub normalized: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Host -> Rust `privacy.blackout.sync` payload.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyBlackoutSyncParams {
    #[serde(default)]
    pub mode: BlackoutMode,
    #[serde(default, alias = "blocked_apps")]
    pub blocked_apps: Vec<String>,
    #[serde(default, alias = "custom_rects")]
    pub custom_rects: Vec<BlackoutRect>,
}

// ── Live Overlay Annotations ──────────────────────────────────────────────────

/// Visual primitive kind rendered by the non-capturable desktop overlay.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum LiveAnnotationKind {
    Circle,
    Rect,
    Arrow,
    Label,
    Highlight,
    ConfirmRing,
}

/// One live desktop annotation expressed in normalized display/target
/// coordinates `[0.0, 1.0]`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveAnnotation {
    pub id: String,
    pub kind: LiveAnnotationKind,
    /// Normalized origin X in `[0.0, 1.0]`.
    pub nx: f64,
    /// Normalized origin Y in `[0.0, 1.0]`.
    pub ny: f64,
    /// Optional normalized width in `[0.0, 1.0]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nw: Option<f64>,
    /// Optional normalized height in `[0.0, 1.0]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nh: Option<f64>,
    /// Optional normalized arrow destination X in `[0.0, 1.0]`.
    #[serde(default, alias = "to_nx", skip_serializing_if = "Option::is_none")]
    pub to_nx: Option<f64>,
    /// Optional normalized arrow destination Y in `[0.0, 1.0]`.
    #[serde(default, alias = "to_ny", skip_serializing_if = "Option::is_none")]
    pub to_ny: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Optional hex color (`#RRGGBB` or `#RRGGBBAA`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Lifetime in milliseconds before automatic expiry.
    #[serde(default, alias = "ttl_ms", skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    /// Optional confirmation countdown duration in milliseconds (`ConfirmRing`).
    #[serde(default, alias = "confirm_timeout_ms", skip_serializing_if = "Option::is_none")]
    pub confirm_timeout_ms: Option<u64>,
    /// Display/target geometry epoch when coordinates were computed.
    #[serde(default, alias = "geometry_epoch")]
    pub geometry_epoch: u32,
}

/// Host -> Rust `overlay.annotations.upsert` payload.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayAnnotationsUpsertParams {
    #[serde(alias = "session_id")]
    pub session_id: String,
    #[serde(default, alias = "geometry_epoch")]
    pub geometry_epoch: u32,
    pub items: Vec<LiveAnnotation>,
}

/// Host -> Rust `overlay.annotations.clear` payload.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayAnnotationsClearParams {
    #[serde(alias = "session_id")]
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ids: Option<Vec<String>>,
}

// ── Frame Anchoring & Post-Action Observation ─────────────────────────────────

/// Monotonic frame provenance attached to masked AI vision frames and checked
/// against [`DisplayFrameFence`] before acting on visual coordinates.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FrameAnchor {
    #[serde(alias = "frame_seq")]
    pub frame_seq: u64,
    #[serde(alias = "capture_ts_us")]
    pub capture_ts_us: u64,
    #[serde(alias = "geometry_epoch")]
    pub geometry_epoch: u32,
    #[serde(default, alias = "display_id", skip_serializing_if = "Option::is_none")]
    pub display_id: Option<u32>,
    #[serde(default, alias = "cursor_nx", skip_serializing_if = "Option::is_none")]
    pub cursor_nx: Option<f64>,
    #[serde(default, alias = "cursor_ny", skip_serializing_if = "Option::is_none")]
    pub cursor_ny: Option<f64>,
}

/// Requested post-action observation channel(s) bundled with an input call.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ObserveAfterMode {
    #[default]
    None,
    AxDiff,
    Frame,
    Both,
}

/// Post-action observation parameters attached to an action call.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ObserveAfterParams {
    #[serde(default)]
    pub mode: ObserveAfterMode,
    #[serde(default, alias = "settle_ms", skip_serializing_if = "Option::is_none")]
    pub settle_ms: Option<u64>,
    #[serde(default, alias = "max_edge", skip_serializing_if = "Option::is_none")]
    pub max_edge: Option<u32>,
}

/// Bundled post-action observation payload returned to the caller after an
/// action settles.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ObserveAfterResult {
    pub mode: ObserveAfterMode,
    #[serde(default)]
    pub settled: bool,
    #[serde(default, alias = "elapsed_ms")]
    pub elapsed_ms: u64,
    #[serde(default, alias = "frame_anchor", skip_serializing_if = "Option::is_none")]
    pub frame_anchor: Option<FrameAnchor>,
    #[serde(default, alias = "frame_mime_type", skip_serializing_if = "Option::is_none")]
    pub frame_mime_type: Option<String>,
    #[serde(default, alias = "frame_base64", skip_serializing_if = "Option::is_none")]
    pub frame_base64: Option<String>,
    #[serde(default, alias = "frame_width", skip_serializing_if = "Option::is_none")]
    pub frame_width: Option<u32>,
    #[serde(default, alias = "frame_height", skip_serializing_if = "Option::is_none")]
    pub frame_height: Option<u32>,
    #[serde(default, alias = "ax_diff", skip_serializing_if = "Option::is_none")]
    pub ax_diff: Option<Value>,
}

/// Structured rejection returned when an action references a stale or
/// geometry-mismatched [`FrameAnchor`].
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StaleFrameNack {
    #[serde(alias = "observed_frame_seq")]
    pub observed_frame_seq: u64,
    #[serde(alias = "latest_frame_seq")]
    pub latest_frame_seq: u64,
    #[serde(alias = "expected_geometry_epoch")]
    pub expected_geometry_epoch: u32,
    #[serde(alias = "current_geometry_epoch")]
    pub current_geometry_epoch: u32,
    pub reason: String,
}

impl fmt::Display for StaleFrameNack {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "stale_frame_nack ({}): observed_seq={} latest_seq={} expected_epoch={} current_epoch={}",
            self.reason,
            self.observed_frame_seq,
            self.latest_frame_seq,
            self.expected_geometry_epoch,
            self.current_geometry_epoch
        )
    }
}

impl std::error::Error for StaleFrameNack {}

// ── Global Safety Events ──────────────────────────────────────────────────────

/// Hardware-level safety event emitted immediately by the Rust daemon upon
/// detecting a physical user emergency stop or input preemption.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GlobalSafetyEvent {
    #[serde(rename_all = "camelCase")]
    EmergencyStop {
        trigger: String,
        #[serde(alias = "ts_us")]
        ts_us: u64,
    },
    #[serde(rename_all = "camelCase")]
    PhysicalPreempt {
        #[serde(default, alias = "lease_id", skip_serializing_if = "Option::is_none")]
        lease_id: Option<String>,
        #[serde(alias = "delta_px")]
        delta_px: f64,
        reason: String,
        #[serde(alias = "ts_us")]
        ts_us: u64,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn privacy_blackout_payloads_roundtrip_camel_and_snake_case() {
        let params = PrivacyBlackoutSyncParams {
            mode: BlackoutMode::ExcludeAndMask,
            blocked_apps: vec!["1Password".into(), "Keychain Access".into()],
            custom_rects: vec![BlackoutRect {
                x: 100.0,
                y: 200.0,
                width: 400.0,
                height: 300.0,
                display_id: Some(1),
                normalized: false,
                label: Some("vault".into()),
            }],
        };

        let encoded = serde_json::to_value(&params).expect("serialize");
        assert_eq!(encoded["mode"], "exclude_and_mask");
        assert_eq!(encoded["blockedApps"][0], "1Password");
        assert_eq!(encoded["customRects"][0]["displayId"], 1);

        let decoded: PrivacyBlackoutSyncParams = serde_json::from_value(encoded).expect("deserialize camelCase");
        assert_eq!(decoded, params);

        let snake = json!({
            "mode": "mask_only",
            "blocked_apps": ["Bitwarden"],
            "custom_rects": [{
                "x": 0.1,
                "y": 0.2,
                "width": 0.3,
                "height": 0.4,
                "display_id": 2,
                "normalized": true,
                "label": "secret"
            }]
        });
        let from_snake: PrivacyBlackoutSyncParams = serde_json::from_value(snake).expect("deserialize snake_case");
        assert_eq!(from_snake.mode, BlackoutMode::MaskOnly);
        assert_eq!(from_snake.blocked_apps, vec!["Bitwarden"]);
        assert_eq!(from_snake.custom_rects[0].display_id, Some(2));
        assert!(from_snake.custom_rects[0].normalized);
    }

    #[test]
    fn overlay_annotations_payloads_roundtrip_all_kinds() {
        let kinds = [
            LiveAnnotationKind::Circle,
            LiveAnnotationKind::Rect,
            LiveAnnotationKind::Arrow,
            LiveAnnotationKind::Label,
            LiveAnnotationKind::Highlight,
            LiveAnnotationKind::ConfirmRing,
        ];
        let items: Vec<LiveAnnotation> = kinds
            .iter()
            .enumerate()
            .map(|(i, kind)| LiveAnnotation {
                id: format!("ann-{i}"),
                kind: *kind,
                nx: 0.25,
                ny: 0.5,
                nw: Some(0.1),
                nh: Some(0.1),
                to_nx: Some(0.75),
                to_ny: Some(0.6),
                label: Some("Click here".into()),
                color: Some("#ff6b35".into()),
                ttl_ms: Some(4_000),
                confirm_timeout_ms: Some(1_500),
                geometry_epoch: 9,
            })
            .collect();

        let upsert = OverlayAnnotationsUpsertParams {
            session_id: "sess-1".into(),
            geometry_epoch: 9,
            items,
        };
        let encoded = serde_json::to_value(&upsert).expect("serialize upsert");
        assert_eq!(encoded["items"][5]["kind"], "confirm_ring");
        assert_eq!(encoded["items"][5]["confirmTimeoutMs"], 1_500);
        let decoded: OverlayAnnotationsUpsertParams = serde_json::from_value(encoded).expect("deserialize upsert");
        assert_eq!(decoded, upsert);

        let clear = OverlayAnnotationsClearParams {
            session_id: "sess-1".into(),
            ids: Some(vec!["ann-0".into()]),
        };
        let clear_json = serde_json::to_value(&clear).expect("serialize clear");
        let clear_decoded: OverlayAnnotationsClearParams =
            serde_json::from_value(clear_json).expect("deserialize clear");
        assert_eq!(clear_decoded, clear);
    }

    #[test]
    fn frame_anchor_observe_after_stale_nack_and_safety_events_roundtrip() {
        let anchor = FrameAnchor {
            frame_seq: 42,
            capture_ts_us: 1_700_000_000_000,
            geometry_epoch: 4,
            display_id: Some(1),
            cursor_nx: Some(0.5),
            cursor_ny: Some(0.25),
        };
        let observe_params = ObserveAfterParams {
            mode: ObserveAfterMode::Both,
            settle_ms: Some(250),
            max_edge: Some(1280),
        };
        let observe_result = ObserveAfterResult {
            mode: ObserveAfterMode::Both,
            settled: true,
            elapsed_ms: 82,
            frame_anchor: Some(anchor.clone()),
            frame_mime_type: Some("image/jpeg".into()),
            frame_base64: Some("AAAA".into()),
            frame_width: Some(1280),
            frame_height: Some(720),
            ax_diff: Some(json!({"added": [], "removed": [], "changed": []})),
        };
        let nack = StaleFrameNack {
            observed_frame_seq: 40,
            latest_frame_seq: 42,
            expected_geometry_epoch: 3,
            current_geometry_epoch: 4,
            reason: "geometry_epoch_mismatch".into(),
        };
        let estop = GlobalSafetyEvent::EmergencyStop {
            trigger: "double_esc".into(),
            ts_us: 99_000,
        };
        let preempt = GlobalSafetyEvent::PhysicalPreempt {
            lease_id: Some("cl-agent-1".into()),
            delta_px: 24.5,
            reason: "physical_pointer_move".into(),
            ts_us: 100_000,
        };

        assert_eq!(
            serde_json::from_value::<FrameAnchor>(serde_json::to_value(&anchor).unwrap()).unwrap(),
            anchor
        );
        assert_eq!(
            serde_json::from_value::<ObserveAfterParams>(serde_json::to_value(&observe_params).unwrap()).unwrap(),
            observe_params
        );
        assert_eq!(
            serde_json::from_value::<ObserveAfterResult>(serde_json::to_value(&observe_result).unwrap()).unwrap(),
            observe_result
        );
        assert_eq!(
            serde_json::from_value::<StaleFrameNack>(serde_json::to_value(&nack).unwrap()).unwrap(),
            nack
        );
        assert!(nack.to_string().contains("geometry_epoch_mismatch"));

        let estop_val = serde_json::to_value(&estop).unwrap();
        assert_eq!(estop_val["kind"], "emergency_stop");
        assert_eq!(serde_json::from_value::<GlobalSafetyEvent>(estop_val).unwrap(), estop);

        let preempt_val = serde_json::to_value(&preempt).unwrap();
        assert_eq!(preempt_val["kind"], "physical_preempt");
        assert_eq!(preempt_val["deltaPx"], 24.5);
        assert_eq!(
            serde_json::from_value::<GlobalSafetyEvent>(preempt_val).unwrap(),
            preempt
        );
    }

    #[test]
    fn json_schemas_generate_cleanly_for_live_ipc_types() {
        let gen = crate::schema_settings().into_generator();
        let _ = gen.clone().into_root_schema_for::<PrivacyBlackoutSyncParams>();
        let _ = gen.clone().into_root_schema_for::<OverlayAnnotationsUpsertParams>();
        let _ = gen.clone().into_root_schema_for::<OverlayAnnotationsClearParams>();
        let _ = gen.clone().into_root_schema_for::<FrameAnchor>();
        let _ = gen.clone().into_root_schema_for::<ObserveAfterParams>();
        let _ = gen.clone().into_root_schema_for::<ObserveAfterResult>();
        let _ = gen.clone().into_root_schema_for::<StaleFrameNack>();
        let _ = gen.into_root_schema_for::<GlobalSafetyEvent>();
    }
}
