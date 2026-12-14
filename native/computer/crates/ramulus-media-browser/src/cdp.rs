// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Direct CDP `Page.screencastFrame` consumer with single-pass Base64 decode,
//! true JPEG SOF dimension extraction, CSS viewport/scroll/zoom propagation,
//! decoupled `Page.screencastFrameAck`, and dynamic-motion detection.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use base64::Engine as _;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use ramulus_media_core::{
    monotonic_now_us, EncodedCodec, MediaFrame, MediaFrameMeta, RenditionId, SourceKind, SubscriberHub,
    COMPUTER_FRAME_EXT_FLAG_BROWSER_DYNAMIC, COMPUTER_FRAME_FLAG_KEYFRAME,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use crate::jpeg_meta::probe_image_dimensions;

const MAX_IN_FLIGHT_CDP_ACKS: usize = 3;
const ESCALATE_WINDOW_MS: u64 = 500;
const ESCALATE_MIN_FRAMES: usize = 5;
const ESCALATE_MIN_SPAN_MS: u64 = 250;
const DEESCALATE_IDLE_MS: u64 = 350;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserStreamMode {
    #[default]
    StillJpeg,
    DynamicH264,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrowserEscalatorTransition {
    pub mode: BrowserStreamMode,
    pub changed: bool,
    pub fps: u32,
    pub needs_crisp_settle_frame: bool,
}

/// Hysteresis motion escalator (`StillJpeg` <-> `DynamicH264`) matching
/// `BrowserMotionEscalator` in `packages/core/src/browser-stream.ts`.
#[derive(Debug, Default)]
pub struct BrowserMotionEscalator {
    frame_timestamps_ms: VecDeque<u64>,
    wheel_timestamps_ms: VecDeque<u64>,
    mode: BrowserStreamMode,
    last_activity_ms: Option<u64>,
}

impl BrowserMotionEscalator {
    pub fn current_mode(&self) -> BrowserStreamMode {
        self.mode
    }

    pub fn record_wheel(&mut self, now_ms: u64) {
        self.last_activity_ms = Some(self.last_activity_ms.map_or(now_ms, |prev| prev.max(now_ms)));
        self.wheel_timestamps_ms.push_back(now_ms);
        self.prune(now_ms);
    }

    pub fn record_frame(&mut self, now_ms: u64, client_supports_h264: bool) -> BrowserEscalatorTransition {
        self.last_activity_ms = Some(self.last_activity_ms.map_or(now_ms, |prev| prev.max(now_ms)));
        self.frame_timestamps_ms.push_back(now_ms);
        self.prune(now_ms);

        let fps = self.estimate_fps();
        if !client_supports_h264 {
            let changed = self.mode != BrowserStreamMode::StillJpeg;
            self.mode = BrowserStreamMode::StillJpeg;
            return BrowserEscalatorTransition {
                mode: BrowserStreamMode::StillJpeg,
                changed,
                fps,
                needs_crisp_settle_frame: false,
            };
        }

        let span_ms = self
            .frame_timestamps_ms
            .front()
            .map_or(0, |first| now_ms.saturating_sub(*first));
        let sustained_motion = self.frame_timestamps_ms.len() >= ESCALATE_MIN_FRAMES && span_ms >= ESCALATE_MIN_SPAN_MS;
        let scroll_burst = self.wheel_timestamps_ms.len() >= 2 && self.frame_timestamps_ms.len() >= 2;

        if self.mode == BrowserStreamMode::StillJpeg && (sustained_motion || scroll_burst) {
            self.mode = BrowserStreamMode::DynamicH264;
            return BrowserEscalatorTransition {
                mode: BrowserStreamMode::DynamicH264,
                changed: true,
                fps,
                needs_crisp_settle_frame: false,
            };
        }

        BrowserEscalatorTransition {
            mode: self.mode,
            changed: false,
            fps,
            needs_crisp_settle_frame: false,
        }
    }

    pub fn check_idle(&mut self, now_ms: u64) -> BrowserEscalatorTransition {
        self.prune(now_ms);
        let fps = self.estimate_fps();
        if self.mode == BrowserStreamMode::DynamicH264
            && self
                .last_activity_ms
                .is_some_and(|last| now_ms.saturating_sub(last) >= DEESCALATE_IDLE_MS)
        {
            self.mode = BrowserStreamMode::StillJpeg;
            return BrowserEscalatorTransition {
                mode: BrowserStreamMode::StillJpeg,
                changed: true,
                fps: 0,
                needs_crisp_settle_frame: true,
            };
        }
        BrowserEscalatorTransition {
            mode: self.mode,
            changed: false,
            fps,
            needs_crisp_settle_frame: false,
        }
    }

    fn prune(&mut self, now_ms: u64) {
        while self
            .frame_timestamps_ms
            .front()
            .is_some_and(|&t| now_ms.saturating_sub(t) > ESCALATE_WINDOW_MS)
        {
            self.frame_timestamps_ms.pop_front();
        }
        while self
            .wheel_timestamps_ms
            .front()
            .is_some_and(|&t| now_ms.saturating_sub(t) > 250)
        {
            self.wheel_timestamps_ms.pop_front();
        }
    }

    fn estimate_fps(&self) -> u32 {
        if self.frame_timestamps_ms.len() < 2 {
            return 0;
        }
        let first = *self.frame_timestamps_ms.front().unwrap_or(&0);
        let last = *self.frame_timestamps_ms.back().unwrap_or(&0);
        let span_ms = last.saturating_sub(first).max(1);
        (((self.frame_timestamps_ms.len() - 1) as u64 * 1000) / span_ms) as u32
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdpScreencastConfig {
    pub cdp_ws_url: String,
    #[serde(default = "default_quality")]
    pub quality: u8,
    #[serde(default = "default_max_width")]
    pub max_width: u32,
    #[serde(default = "default_max_height")]
    pub max_height: u32,
    #[serde(default = "default_every_nth")]
    pub every_nth_frame: u32,
}

fn default_quality() -> u8 {
    78
}
fn default_max_width() -> u32 {
    1440
}
fn default_max_height() -> u32 {
    900
}
fn default_every_nth() -> u32 {
    1
}

pub struct CdpScreencastHandle {
    reconfig_tx: mpsc::Sender<CdpScreencastConfig>,
    stop_tx: Option<oneshot::Sender<()>>,
    closed: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl CdpScreencastHandle {
    pub async fn reconfigure(&self, cfg: CdpScreencastConfig) -> Result<()> {
        self.reconfig_tx
            .send(cfg)
            .await
            .map_err(|_| anyhow::anyhow!("CDP screencast task closed"))
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    pub fn stop(mut self) {
        self.closed.store(true, Ordering::Release);
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        self.task.abort();
    }
}

pub fn spawn_cdp_screencast(
    cfg: CdpScreencastConfig,
    hub: Arc<SubscriberHub>,
    frame_seq: Arc<AtomicU32>,
    generation: Arc<AtomicU32>,
) -> CdpScreencastHandle {
    let (reconfig_tx, mut reconfig_rx) = mpsc::channel::<CdpScreencastConfig>(8);
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
    let closed = Arc::new(AtomicBool::new(false));
    let closed_c = Arc::clone(&closed);

    let task = tokio::spawn(async move {
        let ws_res = tokio_tungstenite::connect_async(&cfg.cdp_ws_url).await;
        let Ok((ws_stream, _)) = ws_res else {
            tracing::warn!(url = %cfg.cdp_ws_url, "CDP screencast WebSocket connect failed");
            closed_c.store(true, Ordering::Release);
            return;
        };
        let (mut ws_tx, mut ws_rx) = ws_stream.split();
        let mut rpc_id = 1u64;

        let send_start = |id: u64, c: &CdpScreencastConfig| {
            json!({
                "id": id,
                "method": "Page.startScreencast",
                "params": {
                    "format": "jpeg",
                    "quality": c.quality.clamp(10, 100),
                    "maxWidth": c.max_width.clamp(64, 3840),
                    "maxHeight": c.max_height.clamp(64, 2400),
                    "everyNthFrame": c.every_nth_frame.max(1),
                }
            })
            .to_string()
        };

        if ws_tx.send(Message::Text(send_start(rpc_id, &cfg))).await.is_err() {
            closed_c.store(true, Ordering::Release);
            return;
        }
        rpc_id += 1;

        let stream_started = Instant::now();
        let mut escalator = BrowserMotionEscalator::default();
        let mut pending_acks: VecDeque<i64> = VecDeque::with_capacity(8);

        loop {
            tokio::select! {
                _ = &mut stop_rx => {
                    let _ = ws_tx.send(Message::Text(json!({ "id": rpc_id, "method": "Page.stopScreencast" }).to_string())).await;
                    break;
                }
                Some(new_cfg) = reconfig_rx.recv() => {
                    generation.fetch_add(1, Ordering::AcqRel);
                    let _ = ws_tx.send(Message::Text(send_start(rpc_id, &new_cfg))).await;
                    rpc_id += 1;
                }
                msg = ws_rx.next() => {
                    let Some(Ok(msg)) = msg else { break };
                    let text = match msg {
                        Message::Text(t) => t,
                        Message::Close(_) => break,
                        _ => continue,
                    };
                    let Ok(val) = serde_json::from_str::<Value>(&text) else { continue };
                    if val.get("method").and_then(Value::as_str) != Some("Page.screencastFrame") {
                        continue;
                    }
                    let Some(params) = val.get("params") else { continue };
                    let session_id = params.get("sessionId").and_then(Value::as_i64).unwrap_or(0);

                    // Decoupled ack pacing: acknowledge promptly without stalling Chromium, keeping <= 3 in flight.
                    pending_acks.push_back(session_id);
                    while let Some(ack_sid) = pending_acks.pop_front() {
                        let ack_msg = json!({
                            "id": rpc_id,
                            "method": "Page.screencastFrameAck",
                            "params": { "sessionId": ack_sid }
                        }).to_string();
                        rpc_id += 1;
                        let _ = ws_tx.send(Message::Text(ack_msg)).await;
                        if pending_acks.len() <= MAX_IN_FLIGHT_CDP_ACKS {
                            break;
                        }
                    }

                    let Some(b64) = params.get("data").and_then(Value::as_str) else { continue };
                    let Ok(raw_jpeg) = base64::engine::general_purpose::STANDARD.decode(b64) else {
                        continue;
                    };
                    let meta_obj = params.get("metadata");
                    let css_w = meta_obj
                        .and_then(|m| m.get("deviceWidth"))
                        .and_then(Value::as_f64)
                        .map(|v| v.round().clamp(1.0, f64::from(u16::MAX)) as u16)
                        .unwrap_or(0);
                    let css_h = meta_obj
                        .and_then(|m| m.get("deviceHeight"))
                        .and_then(Value::as_f64)
                        .map(|v| v.round().clamp(1.0, f64::from(u16::MAX)) as u16)
                        .unwrap_or(0);
                    let scroll_x = meta_obj
                        .and_then(|m| m.get("scrollOffsetX"))
                        .and_then(Value::as_f64)
                        .map(|v| v.round().clamp(0.0, f64::from(u16::MAX)) as u16)
                        .unwrap_or(0);
                    let scroll_y = meta_obj
                        .and_then(|m| m.get("scrollOffsetY"))
                        .and_then(Value::as_f64)
                        .map(|v| v.round().clamp(0.0, f64::from(u16::MAX)) as u16)
                        .unwrap_or(0);
                    let page_scale = meta_obj
                        .and_then(|m| m.get("pageScaleFactor"))
                        .and_then(Value::as_f64)
                        .unwrap_or(1.0);
                    let zoom_x1000 = (page_scale.clamp(0.1, 16.0) * 1000.0).round() as u16;

                    let (img_w, img_h) = probe_image_dimensions(&raw_jpeg).unwrap_or((css_w.max(1), css_h.max(1)));
                    let now_ms = stream_started.elapsed().as_millis() as u64;
                    let esc = escalator.record_frame(now_ms, true);
                    let is_dynamic_motion = esc.mode == BrowserStreamMode::DynamicH264;

                    let seq = frame_seq.fetch_add(1, Ordering::Relaxed);
                    let mut v2 = MediaFrameMeta::new_v2(
                        EncodedCodec::Jpeg,
                        COMPUTER_FRAME_FLAG_KEYFRAME,
                        seq,
                        1,
                        img_w,
                        img_h,
                        raw_jpeg.len() as u32,
                        monotonic_now_us(),
                    );
                    v2.source_kind = SourceKind::BrowserCdp;
                    v2.rendition_id = RenditionId::Primary;
                    v2.generation = generation.load(Ordering::Acquire);
                    v2.viewport_w = if css_w > 0 { css_w } else { img_w };
                    v2.viewport_h = if css_h > 0 { css_h } else { img_h };
                    v2.scroll_x = scroll_x;
                    v2.scroll_y = scroll_y;
                    v2.zoom_x1000 = zoom_x1000;
                    if is_dynamic_motion {
                        v2.ext_flags |= COMPUTER_FRAME_EXT_FLAG_BROWSER_DYNAMIC;
                    }
                    if let Ok(frame) = MediaFrame::new(v2, Bytes::from(raw_jpeg)) {
                        hub.dispatch(&frame);
                    }
                }
            }
        }
        closed_c.store(true, Ordering::Release);
    });

    CdpScreencastHandle {
        reconfig_tx,
        stop_tx: Some(stop_tx),
        closed,
        task,
    }
}

#[derive(Debug, Clone)]
pub struct BrowserFrameInput {
    pub jpeg: Bytes,
    pub css_w: u16,
    pub css_h: u16,
    pub scroll_x: u16,
    pub scroll_y: u16,
    pub page_scale: f64,
    pub dynamic_motion: bool,
}

/// Helper for direct testing / Electron dirty-frame ingestion (T13).
pub fn build_browser_media_frame(input: BrowserFrameInput, seq: u32, generation: u32) -> Result<MediaFrame> {
    let (img_w, img_h) = probe_image_dimensions(&input.jpeg).unwrap_or((input.css_w.max(1), input.css_h.max(1)));
    let mut v2 = MediaFrameMeta::new_v2(
        EncodedCodec::Jpeg,
        COMPUTER_FRAME_FLAG_KEYFRAME,
        seq,
        1,
        img_w,
        img_h,
        input.jpeg.len() as u32,
        monotonic_now_us(),
    );
    v2.source_kind = SourceKind::BrowserSurface;
    v2.rendition_id = RenditionId::Primary;
    v2.generation = generation;
    v2.viewport_w = if input.css_w > 0 { input.css_w } else { img_w };
    v2.viewport_h = if input.css_h > 0 { input.css_h } else { img_h };
    v2.scroll_x = input.scroll_x;
    v2.scroll_y = input.scroll_y;
    v2.zoom_x1000 = (input.page_scale.clamp(0.1, 16.0) * 1000.0).round() as u16;
    if input.dynamic_motion {
        v2.ext_flags |= COMPUTER_FRAME_EXT_FLAG_BROWSER_DYNAMIC;
    }
    MediaFrame::new(v2, input.jpeg)
}

#[allow(dead_code)]
fn _keep_duration_used() -> Duration {
    Duration::from_millis(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn motion_escalator_hysteresis_matches_ts_contract() {
        let mut esc = BrowserMotionEscalator::default();
        assert_eq!(esc.current_mode(), BrowserStreamMode::StillJpeg);
        // Legacy client stays in StillJpeg even under sustained 50 FPS
        for t in (0..=400).step_by(20) {
            assert_eq!(esc.record_frame(t, false).mode, BrowserStreamMode::StillJpeg);
        }

        let mut esc = BrowserMotionEscalator::default();
        assert_eq!(esc.record_frame(100, true).mode, BrowserStreamMode::StillJpeg);
        assert_eq!(esc.record_frame(160, true).mode, BrowserStreamMode::StillJpeg);
        let mut escalated = false;
        for t in [220, 290, 360] {
            let tr = esc.record_frame(t, true);
            if tr.changed && tr.mode == BrowserStreamMode::DynamicH264 {
                escalated = true;
            }
        }
        assert!(escalated);
        assert_eq!(esc.current_mode(), BrowserStreamMode::DynamicH264);

        // Still active before 350ms quiet
        assert_eq!(
            esc.check_idle(360 + DEESCALATE_IDLE_MS - 10).mode,
            BrowserStreamMode::DynamicH264
        );
        // Settles back to crisp StillJpeg after 350ms idle
        let settled = esc.check_idle(360 + DEESCALATE_IDLE_MS);
        assert_eq!(settled.mode, BrowserStreamMode::StillJpeg);
        assert!(settled.changed);
        assert!(settled.needs_crisp_settle_frame);

        // Scroll burst escalates quickly
        esc.record_wheel(2000);
        esc.record_wheel(2030);
        esc.record_frame(2040, true);
        let wheel_esc = esc.record_frame(2060, true);
        assert_eq!(wheel_esc.mode, BrowserStreamMode::DynamicH264);
        assert!(wheel_esc.changed);
    }
}
