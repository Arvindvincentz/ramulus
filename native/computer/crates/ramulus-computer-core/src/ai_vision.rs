// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Damage-gated AI vision frame tap (`AiVisionHub` / `AiVisionSubscriber`) and
//! monotonic frame/geometry fence (`DisplayFrameFence`).
//!
//! Platform capture loops (after applying [`crate::blackout::BlackoutMasker`])
//! or [`crate::stream_engine::StreamEngine`] feed frames into [`AiVisionHub`]:
//! - Subscribers receive frames gated by visual damage + `max_fps`, with a
//!   `heartbeat_ms` fallback so static screens still refresh predictably.
//! - Each subscriber retains a bounded depth-2 ring buffer
//!   ([`AI_VISION_RING_DEPTH`]) of the latest masked frames paired with their
//!   [`FrameAnchor`].
//! - [`DisplayFrameFence`] validates action anchors (`observed_seq`,
//!   `expected_epoch`, `max_age_us`) and returns structured [`StaleFrameNack`]
//!   errors whenever the display geometry shifted, a newer frame superseded the
//!   observed one, or the frame aged out.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, Result};
use bytes::Bytes;
use image::{imageops::FilterType, ImageBuffer, Rgba};
pub use ramulus_computer_contract::{FrameAnchor, StaleFrameNack};
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use crate::image_utils::{CapturedImage, RgbaFrame, ScreenshotEncoding};
use crate::stream_engine::{monotonic_now_us, EncodedCodec};

/// Fixed ring-buffer depth storing the latest 2 masked frames + anchors.
pub const AI_VISION_RING_DEPTH: usize = 2;

pub const DEFAULT_AI_VISION_MAX_FPS: u32 = 2;
pub const MAX_AI_VISION_FPS: u32 = 30;
pub const DEFAULT_AI_VISION_MAX_EDGE: u32 = 1280;
pub const DEFAULT_AI_VISION_HEARTBEAT_MS: u64 = 3_000;

const FENCE_HISTORY_DEPTH: usize = 16;

/// Subscription settings controlling AI vision tap cadence and resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVisionConfig {
    /// Maximum admitted frames per second when the display has visual damage.
    pub max_fps: u32,
    /// Maximum long-edge dimension in pixels for RGBA taps (`0` disables downscaling).
    pub max_edge: u32,
    /// Fallback interval in milliseconds to admit an unchanged frame as a
    /// heartbeat (`0` disables heartbeat fallback).
    pub heartbeat_ms: u64,
}

impl Default for AiVisionConfig {
    fn default() -> Self {
        Self {
            max_fps: DEFAULT_AI_VISION_MAX_FPS,
            max_edge: DEFAULT_AI_VISION_MAX_EDGE,
            heartbeat_ms: DEFAULT_AI_VISION_HEARTBEAT_MS,
        }
    }
}

impl AiVisionConfig {
    pub fn normalized(self) -> Self {
        Self {
            max_fps: self.max_fps.clamp(1, MAX_AI_VISION_FPS),
            max_edge: self.max_edge,
            heartbeat_ms: self.heartbeat_ms,
        }
    }

    pub fn min_frame_interval_us(self) -> u64 {
        let fps = u64::from(self.max_fps.clamp(1, MAX_AI_VISION_FPS));
        1_000_000 / fps
    }
}

/// Masked frame pixels or pre-encoded bitstream stored in the AI vision ring.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AiVisionFramePayload {
    /// Straight-alpha RGBA8 pixels (already privacy-masked).
    Rgba {
        width: u32,
        height: u32,
        pixels: Arc<Vec<u8>>,
    },
    /// Pre-encoded frame bytes (e.g. PNG/JPEG/WebP/H.264/HEVC from `StreamEngine`).
    Encoded {
        codec: EncodedCodec,
        width: u32,
        height: u32,
        bytes: Bytes,
    },
}

impl AiVisionFramePayload {
    pub fn width(&self) -> u32 {
        match self {
            Self::Rgba { width, .. } | Self::Encoded { width, .. } => *width,
        }
    }

    pub fn height(&self) -> u32 {
        match self {
            Self::Rgba { height, .. } | Self::Encoded { height, .. } => *height,
        }
    }

    pub fn byte_len(&self) -> usize {
        match self {
            Self::Rgba { pixels, .. } => pixels.len(),
            Self::Encoded { bytes, .. } => bytes.len(),
        }
    }

    /// Encode an RGBA payload into PNG/JPEG bounded to `max_edge`.
    pub fn encode_image(&self, max_edge: u32, encoding: ScreenshotEncoding) -> Result<(Vec<u8>, u32, u32)> {
        match self {
            Self::Rgba { width, height, pixels } => CapturedImage::Rgba(RgbaFrame {
                width: *width,
                height: *height,
                rgba: (**pixels).clone(),
            })
            .encode(max_edge, encoding),
            Self::Encoded {
                codec: EncodedCodec::PngLossless,
                bytes,
                ..
            } => CapturedImage::Png(bytes.to_vec()).encode(max_edge, encoding),
            Self::Encoded {
                codec: EncodedCodec::Jpeg,
                width,
                height,
                bytes,
            } => Ok((bytes.to_vec(), *width, *height)),
            Self::Encoded { codec, .. } => Err(anyhow!("cannot directly encode {codec:?} payload as image")),
        }
    }
}

/// Single masked AI vision frame paired with its monotonic [`FrameAnchor`].
#[derive(Debug, Clone, PartialEq)]
pub struct AiVisionFrame {
    pub anchor: FrameAnchor,
    pub payload: AiVisionFramePayload,
    /// Optional content digest for automatic damage change detection.
    pub digest: Option<u64>,
    /// True when this frame was admitted via the heartbeat fallback rather than visual damage.
    pub is_heartbeat: bool,
}

impl AiVisionFrame {
    pub fn downscaled_to_max_edge(&self, max_edge: u32) -> Self {
        if max_edge == 0 {
            return self.clone();
        }
        let AiVisionFramePayload::Rgba { width, height, pixels } = &self.payload else {
            return self.clone();
        };
        if (*width).max(*height) <= max_edge {
            return self.clone();
        }
        let Some((new_w, new_h, scaled)) = downscale_rgba_to_max_edge(*width, *height, pixels, max_edge) else {
            return self.clone();
        };
        Self {
            anchor: self.anchor.clone(),
            payload: AiVisionFramePayload::Rgba {
                width: new_w,
                height: new_h,
                pixels: Arc::new(scaled),
            },
            digest: self.digest,
            is_heartbeat: self.is_heartbeat,
        }
    }
}

/// Fast aspect-preserving RGBA8 downscale so neither edge exceeds `max_edge`.
pub fn downscale_rgba_to_max_edge(
    width: u32,
    height: u32,
    pixels: &[u8],
    max_edge: u32,
) -> Option<(u32, u32, Vec<u8>)> {
    if max_edge == 0 || width == 0 || height == 0 || width.max(height) <= max_edge {
        return None;
    }
    let expected = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
    if pixels.len() < expected {
        return None;
    }
    let scale = f64::from(max_edge) / f64::from(width.max(height));
    let new_w = ((f64::from(width) * scale).round() as u32).max(1);
    let new_h = ((f64::from(height) * scale).round() as u32).max(1);
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_raw(width, height, pixels[..expected].to_vec())?;
    let resized = image::imageops::resize(&img, new_w, new_h, FilterType::Triangle);
    Some((new_w, new_h, resized.into_raw()))
}

// ── DisplayFrameFence ─────────────────────────────────────────────────────────

#[derive(Debug)]
struct FenceState {
    display_id: Option<u32>,
    geometry_epoch: u32,
    latest_frame_seq: Option<u64>,
    latest_capture_ts_us: u64,
    recent_anchors: VecDeque<(u64, u64)>,
}

/// Monotonic frame-sequence and geometry-epoch guard for a display or stream.
///
/// Rejects actions referencing an outdated `geometry_epoch`, a superseded
/// `frame_seq`, or an expired frame timestamp with a structured [`StaleFrameNack`].
pub struct DisplayFrameFence {
    state: Mutex<FenceState>,
}

impl DisplayFrameFence {
    pub fn new(display_id: Option<u32>, initial_geometry_epoch: u32) -> Self {
        Self {
            state: Mutex::new(FenceState {
                display_id,
                geometry_epoch: initial_geometry_epoch,
                latest_frame_seq: None,
                latest_capture_ts_us: 0,
                recent_anchors: VecDeque::with_capacity(FENCE_HISTORY_DEPTH),
            }),
        }
    }

    pub fn display_id(&self) -> Option<u32> {
        self.state.lock().unwrap_or_else(|p| p.into_inner()).display_id
    }

    pub fn current_geometry_epoch(&self) -> u32 {
        self.state.lock().unwrap_or_else(|p| p.into_inner()).geometry_epoch
    }

    pub fn latest_frame_seq(&self) -> Option<u64> {
        self.state.lock().unwrap_or_else(|p| p.into_inner()).latest_frame_seq
    }

    pub fn latest_capture_ts_us(&self) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .latest_capture_ts_us
    }

    /// Record a freshly captured masked frame's sequence, timestamp, and geometry epoch.
    pub fn record_frame(&self, frame_seq: u64, capture_ts_us: u64, geometry_epoch: u32) {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if geometry_epoch > guard.geometry_epoch {
            guard.geometry_epoch = geometry_epoch;
        }
        let is_newer = guard.latest_frame_seq.is_none_or(|prev| frame_seq >= prev);
        if is_newer {
            guard.latest_frame_seq = Some(frame_seq);
            guard.latest_capture_ts_us = guard.latest_capture_ts_us.max(capture_ts_us);
        }
        if guard.recent_anchors.len() >= FENCE_HISTORY_DEPTH {
            guard.recent_anchors.pop_front();
        }
        guard.recent_anchors.push_back((frame_seq, capture_ts_us));
    }

    /// Advance the authoritative geometry epoch (e.g. display resize, DPI change,
    /// or window frame shift).
    pub fn advance_geometry_epoch(&self, new_epoch: u32) {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if new_epoch > guard.geometry_epoch {
            guard.geometry_epoch = new_epoch;
        }
    }

    /// Validate `(observed_seq, expected_epoch, max_age_us)` against current wall clock.
    pub fn validate_frame_anchor(
        &self,
        observed_seq: u64,
        expected_epoch: u32,
        max_age_us: u64,
    ) -> std::result::Result<(), StaleFrameNack> {
        self.validate_frame_anchor_at(observed_seq, expected_epoch, max_age_us, monotonic_now_us())
    }

    /// Deterministic validation using an explicit `now_us`.
    pub fn validate_frame_anchor_at(
        &self,
        observed_seq: u64,
        expected_epoch: u32,
        max_age_us: u64,
        now_us: u64,
    ) -> std::result::Result<(), StaleFrameNack> {
        self.validate_frame_anchor_with_tolerance(observed_seq, expected_epoch, max_age_us, 0, now_us)
    }

    /// Validate an anchor allowing up to `max_seq_lag` newer frames while still
    /// strictly enforcing `expected_epoch == current_geometry_epoch` and `max_age_us`.
    pub fn validate_frame_anchor_with_tolerance(
        &self,
        observed_seq: u64,
        expected_epoch: u32,
        max_age_us: u64,
        max_seq_lag: u64,
        now_us: u64,
    ) -> std::result::Result<(), StaleFrameNack> {
        let guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let current_epoch = guard.geometry_epoch;
        let latest_seq = guard.latest_frame_seq.unwrap_or(0);

        if expected_epoch != current_epoch {
            return Err(StaleFrameNack {
                observed_frame_seq: observed_seq,
                latest_frame_seq: latest_seq,
                expected_geometry_epoch: expected_epoch,
                current_geometry_epoch: current_epoch,
                reason: "geometry_epoch_mismatch".to_owned(),
            });
        }

        let Some(latest) = guard.latest_frame_seq else {
            return Err(StaleFrameNack {
                observed_frame_seq: observed_seq,
                latest_frame_seq: 0,
                expected_geometry_epoch: expected_epoch,
                current_geometry_epoch: current_epoch,
                reason: "no_frame_captured".to_owned(),
            });
        };

        if observed_seq > latest {
            return Err(StaleFrameNack {
                observed_frame_seq: observed_seq,
                latest_frame_seq: latest,
                expected_geometry_epoch: expected_epoch,
                current_geometry_epoch: current_epoch,
                reason: "unknown_future_frame_seq".to_owned(),
            });
        }

        if latest.saturating_sub(observed_seq) > max_seq_lag {
            return Err(StaleFrameNack {
                observed_frame_seq: observed_seq,
                latest_frame_seq: latest,
                expected_geometry_epoch: expected_epoch,
                current_geometry_epoch: current_epoch,
                reason: "superseded_frame_seq".to_owned(),
            });
        }

        if max_age_us > 0 {
            let observed_ts = guard
                .recent_anchors
                .iter()
                .rev()
                .find(|(seq, _)| *seq == observed_seq)
                .map(|(_, ts)| *ts)
                .unwrap_or(guard.latest_capture_ts_us);
            if now_us.saturating_sub(observed_ts) > max_age_us {
                return Err(StaleFrameNack {
                    observed_frame_seq: observed_seq,
                    latest_frame_seq: latest,
                    expected_geometry_epoch: expected_epoch,
                    current_geometry_epoch: current_epoch,
                    reason: "frame_anchor_expired".to_owned(),
                });
            }
        }

        Ok(())
    }
}

// ── AiVisionHub & AiVisionSubscriber ──────────────────────────────────────────

struct SubscriberState {
    config: AiVisionConfig,
    ring: VecDeque<AiVisionFrame>,
    last_accepted_ts_us: Option<u64>,
    last_digest: Option<u64>,
    last_epoch: Option<u32>,
}

struct SubscriberInner {
    state: Mutex<SubscriberState>,
    notify: Notify,
}

impl SubscriberInner {
    fn new(config: AiVisionConfig) -> Self {
        Self {
            state: Mutex::new(SubscriberState {
                config: config.normalized(),
                ring: VecDeque::with_capacity(AI_VISION_RING_DEPTH),
                last_accepted_ts_us: None,
                last_digest: None,
                last_epoch: None,
            }),
            notify: Notify::new(),
        }
    }

    fn try_admit(&self, frame: &AiVisionFrame, has_damage: bool) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let cfg = st.config;
        let ts_us = frame.anchor.capture_ts_us;
        let epoch = frame.anchor.geometry_epoch;

        let effective_damage = has_damage
            || match (st.last_digest, frame.digest) {
                (Some(prev), Some(curr)) => prev != curr,
                (None, Some(_)) => true,
                _ => false,
            };

        let is_first = st.last_accepted_ts_us.is_none();
        let epoch_changed = st.last_epoch.is_some_and(|prev| prev != epoch);
        let elapsed_us = st
            .last_accepted_ts_us
            .map_or(u64::MAX, |prev| ts_us.saturating_sub(prev));
        let min_interval_us = cfg.min_frame_interval_us();
        let heartbeat_us = cfg.heartbeat_ms.saturating_mul(1_000);

        let (admit, is_heartbeat) = if is_first || epoch_changed {
            (true, false)
        } else if effective_damage {
            (elapsed_us >= min_interval_us, false)
        } else if heartbeat_us > 0 && elapsed_us >= heartbeat_us {
            (true, true)
        } else {
            (false, false)
        };

        if !admit {
            return false;
        }

        let mut stored = frame.downscaled_to_max_edge(cfg.max_edge);
        stored.is_heartbeat = is_heartbeat;

        if st.ring.len() >= AI_VISION_RING_DEPTH {
            st.ring.pop_front();
        }
        st.ring.push_back(stored);
        st.last_accepted_ts_us = Some(ts_us);
        st.last_digest = frame.digest;
        st.last_epoch = Some(epoch);
        drop(st);

        self.notify.notify_waiters();
        true
    }
}

/// Shared fan-out hub tapping privacy-masked frames for AI vision subscribers
/// with damage gating, FPS capping, heartbeat fallback, and frame anchoring.
pub struct AiVisionHub {
    fence: Arc<DisplayFrameFence>,
    latest_ring: Mutex<VecDeque<AiVisionFrame>>,
    subscribers: Mutex<HashMap<u64, Arc<SubscriberInner>>>,
    next_sub_id: AtomicU64,
    subscriber_count: AtomicUsize,
    wake_on_change: Option<Arc<Notify>>,
}

impl AiVisionHub {
    pub fn new(display_id: Option<u32>, initial_geometry_epoch: u32) -> Arc<Self> {
        Arc::new(Self {
            fence: Arc::new(DisplayFrameFence::new(display_id, initial_geometry_epoch)),
            latest_ring: Mutex::new(VecDeque::with_capacity(AI_VISION_RING_DEPTH)),
            subscribers: Mutex::new(HashMap::new()),
            next_sub_id: AtomicU64::new(1),
            subscriber_count: AtomicUsize::new(0),
            wake_on_change: None,
        })
    }

    /// Construct a hub wired to a parent stream wake notifier so subscribing or
    /// dropping the last AI subscriber immediately wakes the producer loop.
    pub fn with_wake(display_id: Option<u32>, initial_geometry_epoch: u32, wake: Arc<Notify>) -> Arc<Self> {
        Arc::new(Self {
            fence: Arc::new(DisplayFrameFence::new(display_id, initial_geometry_epoch)),
            latest_ring: Mutex::new(VecDeque::with_capacity(AI_VISION_RING_DEPTH)),
            subscribers: Mutex::new(HashMap::new()),
            next_sub_id: AtomicU64::new(1),
            subscriber_count: AtomicUsize::new(0),
            wake_on_change: Some(wake),
        })
    }

    pub fn fence(&self) -> &Arc<DisplayFrameFence> {
        &self.fence
    }

    pub fn subscriber_count(&self) -> usize {
        self.subscriber_count.load(Ordering::Acquire)
    }

    /// Create a new damage-gated [`AiVisionSubscriber`] with its own depth-2 ring.
    pub fn subscribe(self: &Arc<Self>, config: AiVisionConfig) -> AiVisionSubscriber {
        let id = self.next_sub_id.fetch_add(1, Ordering::Relaxed);
        let inner = Arc::new(SubscriberInner::new(config));

        // Seed the subscriber immediately if the hub already holds a latest masked frame.
        if let Some(latest) = self.latest_frame() {
            let _ = inner.try_admit(&latest, true);
        }

        {
            let mut subs = self.subscribers.lock().unwrap_or_else(|p| p.into_inner());
            subs.insert(id, Arc::clone(&inner));
            self.subscriber_count.store(subs.len(), Ordering::Release);
        }
        if let Some(wake) = &self.wake_on_change {
            wake.notify_one();
        }
        AiVisionSubscriber {
            id,
            hub: Arc::clone(self),
            inner,
        }
    }

    /// Update the [`DisplayFrameFence`] without copying frame bytes (used on hot
    /// paths when `subscriber_count() == 0`).
    pub fn record_anchor_only(&self, anchor: &FrameAnchor) {
        self.fence
            .record_frame(anchor.frame_seq, anchor.capture_ts_us, anchor.geometry_epoch);
    }

    /// Push a freshly captured, already privacy-masked frame into the hub.
    ///
    /// Always updates [`DisplayFrameFence`] and the hub's depth-2 ring buffer,
    /// then fans out to all damage/FPS/heartbeat-gated subscribers. Returns the
    /// number of subscribers that admitted this frame.
    pub fn push_frame(&self, frame: AiVisionFrame, has_damage: bool) -> usize {
        self.fence.record_frame(
            frame.anchor.frame_seq,
            frame.anchor.capture_ts_us,
            frame.anchor.geometry_epoch,
        );
        {
            let mut ring = self.latest_ring.lock().unwrap_or_else(|p| p.into_inner());
            if ring.len() >= AI_VISION_RING_DEPTH {
                ring.pop_front();
            }
            ring.push_back(frame.clone());
        }

        let subs: Vec<Arc<SubscriberInner>> = {
            let guard = self.subscribers.lock().unwrap_or_else(|p| p.into_inner());
            guard.values().cloned().collect()
        };
        let mut admitted = 0usize;
        for sub in subs {
            if sub.try_admit(&frame, has_damage) {
                admitted += 1;
            }
        }
        admitted
    }

    pub fn advance_geometry_epoch(&self, new_epoch: u32) {
        self.fence.advance_geometry_epoch(new_epoch);
    }

    pub fn latest_frame(&self) -> Option<AiVisionFrame> {
        self.latest_ring
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .back()
            .cloned()
    }

    pub fn ring_snapshot(&self) -> Vec<AiVisionFrame> {
        self.latest_ring
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .cloned()
            .collect()
    }

    pub fn validate_frame_anchor(
        &self,
        observed_seq: u64,
        expected_epoch: u32,
        max_age_us: u64,
    ) -> std::result::Result<(), StaleFrameNack> {
        self.fence
            .validate_frame_anchor(observed_seq, expected_epoch, max_age_us)
    }

    pub fn validate_frame_anchor_at(
        &self,
        observed_seq: u64,
        expected_epoch: u32,
        max_age_us: u64,
        now_us: u64,
    ) -> std::result::Result<(), StaleFrameNack> {
        self.fence
            .validate_frame_anchor_at(observed_seq, expected_epoch, max_age_us, now_us)
    }
}

/// Active AI vision subscriber backed by a depth-2 ring buffer.
/// Dropping it automatically unsubscribes from its [`AiVisionHub`].
pub struct AiVisionSubscriber {
    id: u64,
    hub: Arc<AiVisionHub>,
    inner: Arc<SubscriberInner>,
}

impl AiVisionSubscriber {
    pub fn id(&self) -> u64 {
        self.id
    }

    pub fn config(&self) -> AiVisionConfig {
        self.inner.state.lock().unwrap_or_else(|p| p.into_inner()).config
    }

    pub fn update_config(&self, config: AiVisionConfig) {
        self.inner.state.lock().unwrap_or_else(|p| p.into_inner()).config = config.normalized();
    }

    /// Return the most recently admitted masked frame + [`FrameAnchor`].
    pub fn latest(&self) -> Option<AiVisionFrame> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .ring
            .back()
            .cloned()
    }

    /// Return up to [`AI_VISION_RING_DEPTH`] (2) frames in oldest-to-newest order.
    pub fn ring_snapshot(&self) -> Vec<AiVisionFrame> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .ring
            .iter()
            .cloned()
            .collect()
    }

    /// Return the latest frame only if its `frame_seq > after_seq`.
    pub fn latest_if_newer(&self, after_seq: u64) -> Option<AiVisionFrame> {
        self.latest().filter(|frame| frame.anchor.frame_seq > after_seq)
    }

    /// Wait asynchronously until a frame strictly newer than `after_seq` arrives
    /// (or any frame when `after_seq` is `None`), bounded by `timeout`.
    pub async fn wait_for_frame(&self, after_seq: Option<u64>, timeout: Duration) -> Option<AiVisionFrame> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            // Register notification BEFORE checking ring to eliminate lost wakeups.
            let notified = self.inner.notify.notified();
            let ready = match after_seq {
                Some(seq) => self.latest_if_newer(seq),
                None => self.latest(),
            };
            if ready.is_some() {
                return ready;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            if tokio::time::timeout(remaining, notified).await.is_err() {
                return match after_seq {
                    Some(seq) => self.latest_if_newer(seq),
                    None => self.latest(),
                };
            }
        }
    }

    /// Delegate anchor validation to the owning [`DisplayFrameFence`].
    pub fn validate_frame_anchor(
        &self,
        observed_seq: u64,
        expected_epoch: u32,
        max_age_us: u64,
    ) -> std::result::Result<(), StaleFrameNack> {
        self.hub.validate_frame_anchor(observed_seq, expected_epoch, max_age_us)
    }
}

impl Drop for AiVisionSubscriber {
    fn drop(&mut self) {
        let mut subs = self.hub.subscribers.lock().unwrap_or_else(|p| p.into_inner());
        subs.remove(&self.id);
        self.hub.subscriber_count.store(subs.len(), Ordering::Release);
        drop(subs);
        if let Some(wake) = &self.hub.wake_on_change {
            wake.notify_one();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rgba_frame(seq: u64, ts_us: u64, epoch: u32, w: u32, h: u32, digest: Option<u64>) -> AiVisionFrame {
        AiVisionFrame {
            anchor: FrameAnchor {
                frame_seq: seq,
                capture_ts_us: ts_us,
                geometry_epoch: epoch,
                display_id: Some(1),
                cursor_nx: Some(0.5),
                cursor_ny: Some(0.5),
            },
            payload: AiVisionFramePayload::Rgba {
                width: w,
                height: h,
                pixels: Arc::new(vec![128u8; (w * h * 4) as usize]),
            },
            digest,
            is_heartbeat: false,
        }
    }

    #[test]
    fn damage_gating_max_fps_heartbeat_and_ring_depth_2() {
        let hub = AiVisionHub::new(Some(1), 1);
        let sub = hub.subscribe(AiVisionConfig {
            max_fps: 2,          // 500ms min interval
            max_edge: 128,       // downscale 256x128 -> 128x64
            heartbeat_ms: 2_000, // 2000ms heartbeat fallback
        });
        assert_eq!(hub.subscriber_count(), 1);

        // 1. First frame always admitted + downscaled to max_edge=128.
        assert_eq!(
            hub.push_frame(rgba_frame(1, 1_000_000, 1, 256, 128, Some(10)), false),
            1
        );
        let f1 = sub.latest().expect("f1");
        assert_eq!(f1.anchor.frame_seq, 1);
        assert_eq!((f1.payload.width(), f1.payload.height()), (128, 64));
        assert!(!f1.is_heartbeat);

        // 2. Damaged frame only 200ms later is rejected by max_fps=2 (500ms window).
        assert_eq!(hub.push_frame(rgba_frame(2, 1_200_000, 1, 256, 128, Some(20)), true), 0);
        assert_eq!(sub.latest().unwrap().anchor.frame_seq, 1);

        // 3. Damaged frame 500ms later is admitted.
        assert_eq!(hub.push_frame(rgba_frame(3, 1_500_000, 1, 256, 128, Some(30)), true), 1);
        assert_eq!(sub.ring_snapshot().len(), 2);

        // 4. Static frame 1000ms later (same digest, no damage, < 2000ms heartbeat) is skipped.
        assert_eq!(
            hub.push_frame(rgba_frame(4, 2_500_000, 1, 256, 128, Some(30)), false),
            0
        );

        // 5. Static frame 2000ms after last accepted triggers heartbeat fallback and evicts oldest (ring depth=2).
        assert_eq!(
            hub.push_frame(rgba_frame(5, 3_500_000, 1, 256, 128, Some(30)), false),
            1
        );
        let ring = sub.ring_snapshot();
        assert_eq!(ring.len(), AI_VISION_RING_DEPTH);
        assert_eq!(ring[0].anchor.frame_seq, 3);
        assert_eq!(ring[1].anchor.frame_seq, 5);
        assert!(ring[1].is_heartbeat);

        drop(sub);
        assert_eq!(hub.subscriber_count(), 0);
    }

    #[test]
    fn display_frame_fence_validates_and_nacks_stale_seq_epoch_and_age() {
        let fence = DisplayFrameFence::new(Some(1), 4);

        // Before any frame is recorded -> no_frame_captured.
        let err = fence.validate_frame_anchor_at(1, 4, 1_000_000, 5_000_000).unwrap_err();
        assert_eq!(err.reason, "no_frame_captured");

        fence.record_frame(10, 5_000_000, 4);
        // Exact latest seq + matching epoch + fresh age -> Ok.
        assert_eq!(fence.validate_frame_anchor_at(10, 4, 500_000, 5_200_000), Ok(()));

        // Aged beyond max_age_us -> frame_anchor_expired.
        let expired = fence.validate_frame_anchor_at(10, 4, 500_000, 5_600_000).unwrap_err();
        assert_eq!(expired.reason, "frame_anchor_expired");

        // Newer frame arrives -> older seq rejected with superseded_frame_seq.
        fence.record_frame(11, 5_250_000, 4);
        let superseded = fence.validate_frame_anchor_at(10, 4, 500_000, 5_300_000).unwrap_err();
        assert_eq!(superseded.reason, "superseded_frame_seq");
        assert_eq!(superseded.observed_frame_seq, 10);
        assert_eq!(superseded.latest_frame_seq, 11);

        // Geometry epoch advances -> mismatched epoch rejected immediately.
        fence.advance_geometry_epoch(5);
        let epoch_err = fence.validate_frame_anchor_at(11, 4, 500_000, 5_300_000).unwrap_err();
        assert_eq!(epoch_err.reason, "geometry_epoch_mismatch");
        assert_eq!(epoch_err.expected_geometry_epoch, 4);
        assert_eq!(epoch_err.current_geometry_epoch, 5);
    }

    #[tokio::test]
    async fn subscriber_wait_for_frame_wakes_immediately_on_push() {
        let hub = AiVisionHub::new(Some(2), 1);
        let sub = hub.subscribe(AiVisionConfig {
            max_fps: 10,
            max_edge: 0,
            heartbeat_ms: 0,
        });

        let hub_clone = Arc::clone(&hub);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(15)).await;
            hub_clone.push_frame(rgba_frame(7, 100_000, 1, 16, 16, Some(77)), true);
        });

        let frame = sub
            .wait_for_frame(Some(6), Duration::from_millis(250))
            .await
            .expect("should receive pushed frame");
        assert_eq!(frame.anchor.frame_seq, 7);
    }
}
