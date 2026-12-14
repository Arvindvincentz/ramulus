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
const MOTION_WINDOW_MS: u128 = 400;
const MOTION_FRAMES_THRESHOLD: usize = 6; // >= 15 FPS active motion -> flag dynamic video candidate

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

        let mut recent_frames: VecDeque<Instant> = VecDeque::with_capacity(16);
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
                    let now = Instant::now();
                    recent_frames.push_back(now);
                    while recent_frames
                        .front()
                        .is_some_and(|t| now.duration_since(*t).as_millis() > MOTION_WINDOW_MS)
                    {
                        recent_frames.pop_front();
                    }
                    let is_dynamic_motion = recent_frames.len() >= MOTION_FRAMES_THRESHOLD;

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
