// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Live desktop overlay annotation primitives (`LiveAnnotation`,
//! `LiveAnnotationKind`), thread-safe TTL registry (`AnnotationRegistry`),
//! and cross-platform vector painting (`paint_annotations`).
//!
//! Annotations share the overlay window's capture-exclusion policy
//! ([`crate::capture_exclusion_enabled`]) so guidance callouts, highlights,
//! and confirmation rings remain visible to the human without polluting
//! captured screenshots, AI vision frames, or video streams.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use indexmap::IndexMap;
pub use ramulus_computer_contract::{LiveAnnotation, LiveAnnotationKind};
use tiny_skia::{Color, FillRule, LineCap, LineJoin, Paint, Path, PathBuilder, Pixmap, Rect, Stroke, Transform};

/// A normalized annotation belongs to its captured window or display. The
/// renderer may be painting only a tile of that target, on a different scale.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AnnotationTarget {
    pub frame: crate::ScreenFrame,
    pub window_id: Option<u64>,
}

/// Default lifetime for an annotation when `ttl_ms` is omitted or zero.
pub const DEFAULT_ANNOTATION_TTL_MS: u64 = 5_000;

/// Upper bound on any single annotation's TTL so abandoned callouts always decay.
pub const MAX_ANNOTATION_TTL_MS: u64 = 60_000;

/// Maximum simultaneous live annotations retained per session.
pub const MAX_ANNOTATIONS_PER_SESSION: usize = 64;

/// Default warm Ramulus accent color (`#FF6B35`) used when an annotation omits `color`.
pub const DEFAULT_ANNOTATION_RGBA: [u8; 4] = [0xFF, 0x6B, 0x35, 0xFF];

/// Active annotation snapshot delivered to the platform renderer.
#[derive(Debug, Clone, PartialEq)]
pub struct ActiveAnnotation {
    pub session_id: String,
    pub annotation: LiveAnnotation,
    pub created_at: Instant,
    pub expires_at: Instant,
    /// Normalized remaining lifetime in `[0.0, 1.0]`.
    pub remaining_fraction: f32,
    /// Normalized confirmation countdown progress in `[0.0, 1.0]` when
    /// `confirm_timeout_ms` is configured.
    pub confirm_progress: Option<f32>,
}

#[derive(Debug, Clone)]
struct StoredAnnotation {
    session_id: String,
    annotation: LiveAnnotation,
    created_at: Instant,
    expires_at: Instant,
    ttl_ms: u64,
}

impl StoredAnnotation {
    fn to_active(&self, now: Instant) -> ActiveAnnotation {
        let total = Duration::from_millis(self.ttl_ms.max(1)).as_secs_f64();
        let remaining = self.expires_at.saturating_duration_since(now).as_secs_f64();
        let remaining_fraction = (remaining / total).clamp(0.0, 1.0) as f32;

        let confirm_progress = self
            .annotation
            .confirm_timeout_ms
            .filter(|ms| *ms > 0)
            .map(|timeout_ms| {
                let elapsed_ms = now.saturating_duration_since(self.created_at).as_secs_f64() * 1000.0;
                (elapsed_ms / timeout_ms as f64).clamp(0.0, 1.0) as f32
            });

        ActiveAnnotation {
            session_id: self.session_id.clone(),
            annotation: self.annotation.clone(),
            created_at: self.created_at,
            expires_at: self.expires_at,
            remaining_fraction,
            confirm_progress,
        }
    }
}

/// Thread-safe registry tracking active live annotations with per-item TTL
/// expiration, upsert-by-ID semantics, and session-scoped cleanup.
#[derive(Debug, Default)]
pub struct AnnotationRegistry {
    /// Keyed by `(session_id, annotation_id)` in stable insertion (paint) order.
    entries: Mutex<IndexMap<(String, String), StoredAnnotation>>,
}

impl AnnotationRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether the overlay surface presenting these annotations should exclude
    /// itself from hardware screen/video capture (`crate::capture_exclusion_enabled`).
    pub fn should_exclude_from_capture(&self) -> bool {
        crate::capture_exclusion_enabled()
    }

    /// Upsert annotations for `session_id` using `Instant::now()`.
    /// Returns the number of accepted annotations.
    pub fn upsert(&self, session_id: &str, geometry_epoch: u32, items: Vec<LiveAnnotation>) -> usize {
        self.upsert_at(session_id, geometry_epoch, items, Instant::now())
    }

    /// Deterministic variant of [`Self::upsert`] using an explicit monotonic `now`.
    pub fn upsert_at(&self, session_id: &str, geometry_epoch: u32, items: Vec<LiveAnnotation>, now: Instant) -> usize {
        if session_id.trim().is_empty() || items.is_empty() {
            return 0;
        }
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        // Purge already-expired items before enforcing session capacity.
        map.retain(|_, entry| now < entry.expires_at);

        let mut accepted = 0usize;
        for raw in items {
            let Some(item) = sanitize_annotation(raw, geometry_epoch) else {
                continue;
            };
            let ttl_ms = resolve_ttl_ms(item.ttl_ms);
            let expires_at = now + Duration::from_millis(ttl_ms);
            let key = (session_id.to_owned(), item.id.clone());

            if !map.contains_key(&key) {
                let session_count = map.values().filter(|entry| entry.session_id == session_id).count();
                if session_count >= MAX_ANNOTATIONS_PER_SESSION {
                    if let Some(oldest_key) = map
                        .iter()
                        .find(|(_, entry)| entry.session_id == session_id)
                        .map(|(k, _)| k.clone())
                    {
                        map.shift_remove(&oldest_key);
                    }
                }
            }

            map.insert(
                key,
                StoredAnnotation {
                    session_id: session_id.to_owned(),
                    annotation: item,
                    created_at: now,
                    expires_at,
                    ttl_ms,
                },
            );
            accepted += 1;
        }
        accepted
    }

    /// Remove all expired annotations as of `Instant::now()`. Returns removed count.
    pub fn expire_stale(&self) -> usize {
        self.expire_stale_at(Instant::now())
    }

    /// Deterministic variant of [`Self::expire_stale`] using an explicit `now`.
    pub fn expire_stale_at(&self, now: Instant) -> usize {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let before = map.len();
        map.retain(|_, entry| now < entry.expires_at);
        before - map.len()
    }

    /// Clear annotations for `session_id`. When `ids` is `None`, removes every
    /// annotation belonging to `session_id`; when `Some(ids)`, removes only
    /// matching annotation IDs in that session. Returns removed count.
    pub fn clear(&self, session_id: &str, ids: Option<&[String]>) -> usize {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let before = map.len();
        match ids {
            None => map.retain(|(sid, _), _| sid != session_id),
            Some(id_list) => {
                for id in id_list {
                    map.shift_remove(&(session_id.to_owned(), id.clone()));
                }
            }
        }
        before - map.len()
    }

    /// Remove every annotation across all sessions.
    pub fn clear_all(&self) -> usize {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let count = map.len();
        map.clear();
        count
    }

    /// Remove annotations bound to an older non-zero geometry epoch.
    pub fn clear_stale_geometry_epoch(&self, current_epoch: u32) -> usize {
        if current_epoch == 0 {
            return 0;
        }
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let before = map.len();
        map.retain(|_, entry| entry.annotation.geometry_epoch == 0 || entry.annotation.geometry_epoch >= current_epoch);
        before - map.len()
    }

    /// Snapshot all non-expired annotations in stable paint order for rendering.
    pub fn snapshot(&self) -> Vec<ActiveAnnotation> {
        self.snapshot_at(Instant::now())
    }

    /// Deterministic variant of [`Self::snapshot`]. Expires stale items first.
    pub fn snapshot_at(&self, now: Instant) -> Vec<ActiveAnnotation> {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        map.retain(|_, entry| now < entry.expires_at);
        map.values().map(|entry| entry.to_active(now)).collect()
    }

    /// Snapshot active annotations belonging strictly to `session_id`.
    pub fn snapshot_for_session(&self, session_id: &str) -> Vec<ActiveAnnotation> {
        self.snapshot_for_session_at(session_id, Instant::now())
    }

    /// Deterministic variant of [`Self::snapshot_for_session`].
    pub fn snapshot_for_session_at(&self, session_id: &str, now: Instant) -> Vec<ActiveAnnotation> {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        map.retain(|_, entry| now < entry.expires_at);
        map.values()
            .filter(|entry| entry.session_id == session_id)
            .map(|entry| entry.to_active(now))
            .collect()
    }

    /// Count active (non-expired) annotations as of `Instant::now()`.
    pub fn active_count(&self) -> usize {
        self.active_count_at(Instant::now())
    }

    /// Deterministic variant of [`Self::active_count`].
    pub fn active_count_at(&self, now: Instant) -> usize {
        let map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        map.values().filter(|entry| now < entry.expires_at).count()
    }

    /// Whether at least one non-expired annotation is active right now.
    pub fn has_active(&self) -> bool {
        self.active_count() > 0
    }

    /// Duration until the soonest active annotation expires, for render-loop wake timers.
    pub fn next_expiry_wait(&self) -> Option<Duration> {
        self.next_expiry_wait_at(Instant::now())
    }

    /// Deterministic variant of [`Self::next_expiry_wait`].
    pub fn next_expiry_wait_at(&self, now: Instant) -> Option<Duration> {
        let map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        map.values()
            .filter(|entry| now < entry.expires_at)
            .map(|entry| entry.expires_at.saturating_duration_since(now))
            .min()
    }
}

fn resolve_ttl_ms(ttl_ms: Option<u64>) -> u64 {
    match ttl_ms {
        None | Some(0) => DEFAULT_ANNOTATION_TTL_MS,
        Some(ms) => ms.min(MAX_ANNOTATION_TTL_MS),
    }
}

fn sanitize_unit_coord(v: f64) -> Option<f64> {
    v.is_finite().then(|| v.clamp(0.0, 1.0))
}

fn sanitize_annotation(mut item: LiveAnnotation, fallback_epoch: u32) -> Option<LiveAnnotation> {
    if item.id.trim().is_empty() {
        return None;
    }
    item.nx = sanitize_unit_coord(item.nx)?;
    item.ny = sanitize_unit_coord(item.ny)?;
    item.nw = item.nw.and_then(sanitize_unit_coord);
    item.nh = item.nh.and_then(sanitize_unit_coord);
    item.to_nx = item.to_nx.and_then(sanitize_unit_coord);
    item.to_ny = item.to_ny.and_then(sanitize_unit_coord);
    if item.geometry_epoch == 0 {
        item.geometry_epoch = fallback_epoch;
    }
    Some(item)
}

/// Parse `#RGB`, `#RRGGBB`, or `#RRGGBBAA` (with or without leading `#`) into RGBA bytes.
pub fn parse_hex_rgba(hex: &str) -> Option<[u8; 4]> {
    let raw = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    match raw.len() {
        3 => {
            let r = u8::from_str_radix(&raw[0..1], 16).ok()?;
            let g = u8::from_str_radix(&raw[1..2], 16).ok()?;
            let b = u8::from_str_radix(&raw[2..3], 16).ok()?;
            Some([r * 17, g * 17, b * 17, 0xFF])
        }
        6 => {
            let r = u8::from_str_radix(&raw[0..2], 16).ok()?;
            let g = u8::from_str_radix(&raw[2..4], 16).ok()?;
            let b = u8::from_str_radix(&raw[4..6], 16).ok()?;
            Some([r, g, b, 0xFF])
        }
        8 => {
            let r = u8::from_str_radix(&raw[0..2], 16).ok()?;
            let g = u8::from_str_radix(&raw[2..4], 16).ok()?;
            let b = u8::from_str_radix(&raw[4..6], 16).ok()?;
            let a = u8::from_str_radix(&raw[6..8], 16).ok()?;
            Some([r, g, b, a])
        }
        _ => None,
    }
}

fn solid_paint(r: u8, g: u8, b: u8, a: u8) -> Paint<'static> {
    let mut paint = Paint {
        anti_alias: true,
        ..Paint::default()
    };
    paint.set_color(Color::from_rgba8(r, g, b, a));
    paint
}

/// Paint a snapshot of active live annotations onto a `tiny_skia::Pixmap`.
///
/// Normalized `[0.0, 1.0]` coordinates map onto `(surface_width, surface_height)`
/// logical points scaled by `scale`.
pub fn paint_annotations(
    pixmap: &mut Pixmap,
    annotations: &[ActiveAnnotation],
    surface_width: f32,
    surface_height: f32,
    scale: f32,
) {
    paint_annotations_in_frame(
        pixmap,
        annotations,
        crate::ScreenFrame::new(0.0, 0.0, surface_width as f64, surface_height as f64),
        (0.0, 0.0),
        scale,
    );
}

/// Map target-local points to backing pixels relative to the global tile origin.
pub fn paint_annotations_in_frame(
    pixmap: &mut Pixmap,
    annotations: &[ActiveAnnotation],
    target: crate::ScreenFrame,
    tile_origin: (f64, f64),
    scale: f32,
) {
    let surface_width = target.width as f32;
    let surface_height = target.height as f32;
    if annotations.is_empty() || surface_width <= 0.0 || surface_height <= 0.0 || scale <= 0.0 {
        return;
    }

    let xform = Transform::from_scale(scale, scale).post_translate(
        (target.x - tile_origin.0) as f32 * scale,
        (target.y - tile_origin.1) as f32 * scale,
    );

    for active in annotations {
        let ann = &active.annotation;
        // Fade gently during the final 10% of TTL.
        let fade = (active.remaining_fraction / 0.10).clamp(0.0, 1.0);
        if fade <= 0.004 {
            continue;
        }
        let [r, g, b, a] = ann
            .color
            .as_deref()
            .and_then(parse_hex_rgba)
            .unwrap_or(DEFAULT_ANNOTATION_RGBA);
        let base_alpha = (f32::from(a) / 255.0) * fade;

        let x = (ann.nx as f32) * surface_width;
        let y = (ann.ny as f32) * surface_height;
        let w = (ann.nw.unwrap_or(0.08) as f32) * surface_width;
        let h = (ann.nh.unwrap_or(0.08) as f32) * surface_height;

        match ann.kind {
            LiveAnnotationKind::Circle => {
                let radius = (w.max(h) * 0.5).clamp(10.0, 180.0);
                if let Some(path) = circle_path(x, y, radius) {
                    let fill_paint = solid_paint(r, g, b, (base_alpha * 42.0) as u8);
                    pixmap.fill_path(&path, &fill_paint, FillRule::Winding, xform, None);

                    let stroke_paint = solid_paint(r, g, b, (base_alpha * 255.0) as u8);
                    let stroke = Stroke {
                        width: 2.5,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&path, &stroke_paint, &stroke, xform, None);
                }
            }
            LiveAnnotationKind::Rect => {
                let rw = w.max(8.0);
                let rh = h.max(8.0);
                if let Some(path) = rounded_rect_path(x, y, rw, rh, 8.0) {
                    let stroke_paint = solid_paint(r, g, b, (base_alpha * 255.0) as u8);
                    let stroke = Stroke {
                        width: 2.5,
                        line_join: LineJoin::Round,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&path, &stroke_paint, &stroke, xform, None);
                }
            }
            LiveAnnotationKind::Highlight => {
                let rw = w.max(8.0);
                let rh = h.max(8.0);
                if let Some(path) = rounded_rect_path(x, y, rw, rh, 10.0) {
                    let fill_paint = solid_paint(r, g, b, (base_alpha * 72.0) as u8);
                    pixmap.fill_path(&path, &fill_paint, FillRule::Winding, xform, None);

                    let stroke_paint = solid_paint(r, g, b, (base_alpha * 210.0) as u8);
                    let stroke = Stroke {
                        width: 2.0,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&path, &stroke_paint, &stroke, xform, None);
                }
            }
            LiveAnnotationKind::Arrow => {
                let tx = (ann.to_nx.unwrap_or((ann.nx + 0.08).min(1.0)) as f32) * surface_width;
                let ty = (ann.to_ny.unwrap_or((ann.ny + 0.08).min(1.0)) as f32) * surface_height;
                if let Some(path) = arrow_path(x, y, tx, ty) {
                    let paint = solid_paint(r, g, b, (base_alpha * 255.0) as u8);
                    let stroke = Stroke {
                        width: 3.0,
                        line_cap: LineCap::Round,
                        line_join: LineJoin::Round,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&path, &paint, &stroke, xform, None);
                }
            }
            LiveAnnotationKind::Label => {
                let pill_w = ann
                    .label
                    .as_deref()
                    .map(|text| ((text.chars().count() as f32) * 7.5 + 20.0).clamp(48.0, 260.0))
                    .unwrap_or(64.0);
                let pill_h = 26.0;
                if let Some(path) = rounded_rect_path(x, y, pill_w, pill_h, pill_h * 0.5) {
                    let fill_paint = solid_paint(r, g, b, (base_alpha * 235.0) as u8);
                    pixmap.fill_path(&path, &fill_paint, FillRule::Winding, xform, None);
                }
            }
            LiveAnnotationKind::ConfirmRing => {
                let radius = (w.max(h) * 0.5).clamp(16.0, 120.0);
                if let Some(bg_ring) = circle_path(x, y, radius) {
                    let track_paint = solid_paint(r, g, b, (base_alpha * 70.0) as u8);
                    let stroke = Stroke {
                        width: 3.5,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&bg_ring, &track_paint, &stroke, xform, None);
                }
                let progress = active.confirm_progress.unwrap_or(1.0 - active.remaining_fraction);
                let sweep = ((1.0 - progress).clamp(0.02, 1.0)) * std::f32::consts::TAU;
                if let Some(arc) = arc_path(x, y, radius, -std::f32::consts::FRAC_PI_2, sweep) {
                    let arc_paint = solid_paint(r, g, b, (base_alpha * 255.0) as u8);
                    let stroke = Stroke {
                        width: 3.5,
                        line_cap: LineCap::Round,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&arc, &arc_paint, &stroke, xform, None);
                }
            }
        }
    }
}

fn circle_path(cx: f32, cy: f32, radius: f32) -> Option<Path> {
    PathBuilder::from_circle(cx, cy, radius)
}

fn rounded_rect_path(x: f32, y: f32, w: f32, h: f32, radius: f32) -> Option<Path> {
    let r = radius.min(w * 0.5).min(h * 0.5).max(0.0);
    if r <= 0.5 {
        return Rect::from_xywh(x, y, w, h).map(PathBuilder::from_rect);
    }
    let mut pb = PathBuilder::new();
    pb.move_to(x + r, y);
    pb.line_to(x + w - r, y);
    pb.quad_to(x + w, y, x + w, y + r);
    pb.line_to(x + w, y + h - r);
    pb.quad_to(x + w, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.quad_to(x, y + h, x, y + h - r);
    pb.line_to(x, y + r);
    pb.quad_to(x, y, x + r, y);
    pb.close();
    pb.finish()
}

fn arrow_path(x0: f32, y0: f32, x1: f32, y1: f32) -> Option<Path> {
    let dx = x1 - x0;
    let dy = y1 - y0;
    let len = dx.hypot(dy);
    if len < 1.0 {
        return None;
    }
    let angle = dy.atan2(dx);
    let head_len = (len * 0.25).clamp(8.0, 18.0);
    let spread = 0.45_f32;

    let mut pb = PathBuilder::new();
    pb.move_to(x0, y0);
    pb.line_to(x1, y1);
    pb.move_to(x1, y1);
    pb.line_to(
        x1 - head_len * (angle - spread).cos(),
        y1 - head_len * (angle - spread).sin(),
    );
    pb.move_to(x1, y1);
    pb.line_to(
        x1 - head_len * (angle + spread).cos(),
        y1 - head_len * (angle + spread).sin(),
    );
    pb.finish()
}

fn arc_path(cx: f32, cy: f32, radius: f32, start_angle: f32, sweep_angle: f32) -> Option<Path> {
    let steps = ((sweep_angle.abs() / std::f32::consts::TAU) * 48.0).ceil().max(4.0) as usize;
    let mut pb = PathBuilder::new();
    for i in 0..=steps {
        let t = i as f32 / steps as f32;
        let a = start_angle + sweep_angle * t;
        let px = cx + radius * a.cos();
        let py = cy + radius * a.sin();
        if i == 0 {
            pb.move_to(px, py);
        } else {
            pb.line_to(px, py);
        }
    }
    pb.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CursorConfig, KeyedOverlayCommand, OverlayCommand, OverlayMsg, RenderMap, RenderStateCore};
    use std::sync::Arc;

    static CAPTURE_EXCLUSION_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn sample_annotation(id: &str, kind: LiveAnnotationKind, ttl_ms: Option<u64>) -> LiveAnnotation {
        LiveAnnotation {
            id: id.into(),
            kind,
            nx: 0.4,
            ny: 0.5,
            nw: Some(0.15),
            nh: Some(0.10),
            to_nx: Some(0.7),
            to_ny: Some(0.6),
            label: Some("Target".into()),
            color: Some("#ff6b35".into()),
            ttl_ms,
            confirm_timeout_ms: (kind == LiveAnnotationKind::ConfirmRing).then_some(1_000),
            geometry_epoch: 0,
        }
    }

    #[test]
    fn upsert_replaces_by_id_inherits_epoch_and_refreshes_ttl() {
        let reg = AnnotationRegistry::new();
        let t0 = Instant::now();

        let count = reg.upsert_at(
            "sess-1",
            7,
            vec![
                sample_annotation("a1", LiveAnnotationKind::Circle, Some(2_000)),
                sample_annotation("a2", LiveAnnotationKind::Rect, Some(4_000)),
            ],
            t0,
        );
        assert_eq!(count, 2);

        let snap0 = reg.snapshot_at(t0);
        assert_eq!(snap0.len(), 2);
        assert_eq!(snap0[0].annotation.id, "a1");
        assert_eq!(snap0[0].annotation.geometry_epoch, 7);
        assert_eq!(snap0[1].annotation.id, "a2");

        // Replace a1 at t0 + 1500ms with a fresh 2000ms TTL (now expires at t0 + 3500ms).
        let t1 = t0 + Duration::from_millis(1_500);
        let mut updated = sample_annotation("a1", LiveAnnotationKind::Highlight, Some(2_000));
        updated.nx = 0.8;
        reg.upsert_at("sess-1", 8, vec![updated], t1);

        // At t0 + 2500ms, a1 would have expired if not refreshed, but must still be active.
        let t2 = t0 + Duration::from_millis(2_500);
        let snap2 = reg.snapshot_at(t2);
        assert_eq!(snap2.len(), 2);
        assert_eq!(snap2[0].annotation.kind, LiveAnnotationKind::Highlight);
        assert_eq!(snap2[0].annotation.nx, 0.8);
        assert_eq!(snap2[0].annotation.geometry_epoch, 8);

        // At t0 + 3600ms, a1 expired while a2 remains until t0 + 4000ms.
        let t3 = t0 + Duration::from_millis(3_600);
        assert_eq!(reg.expire_stale_at(t3), 1);
        let snap3 = reg.snapshot_at(t3);
        assert_eq!(snap3.len(), 1);
        assert_eq!(snap3[0].annotation.id, "a2");
    }

    #[test]
    fn confirm_ring_progress_and_next_expiry_wait_advance_deterministically() {
        let reg = AnnotationRegistry::new();
        let t0 = Instant::now();
        reg.upsert_at(
            "sess-1",
            1,
            vec![sample_annotation(
                "confirm",
                LiveAnnotationKind::ConfirmRing,
                Some(2_000),
            )],
            t0,
        );

        let mid = t0 + Duration::from_millis(500);
        let snap = reg.snapshot_at(mid);
        assert_eq!(snap.len(), 1);
        let progress = snap[0].confirm_progress.expect("confirm progress");
        assert!((progress - 0.5).abs() < 0.01, "expected ~0.5 progress, got {progress}");
        assert!((snap[0].remaining_fraction - 0.75).abs() < 0.01);
        assert_eq!(reg.next_expiry_wait_at(mid), Some(Duration::from_millis(1_500)));

        let expired = t0 + Duration::from_millis(2_000);
        assert!(reg.snapshot_at(expired).is_empty());
        assert_eq!(reg.next_expiry_wait_at(expired), None);
    }

    #[test]
    fn clear_by_ids_and_by_session_preserves_other_sessions() {
        let reg = AnnotationRegistry::new();
        let t0 = Instant::now();
        reg.upsert_at(
            "sess-a",
            1,
            vec![
                sample_annotation("x", LiveAnnotationKind::Label, Some(5_000)),
                sample_annotation("y", LiveAnnotationKind::Arrow, Some(5_000)),
            ],
            t0,
        );
        reg.upsert_at(
            "sess-b",
            1,
            vec![sample_annotation("x", LiveAnnotationKind::Circle, Some(5_000))],
            t0,
        );

        assert_eq!(reg.clear("sess-a", Some(&["x".into()])), 1);
        assert_eq!(reg.snapshot_for_session_at("sess-a", t0).len(), 1);
        assert_eq!(reg.snapshot_for_session_at("sess-a", t0)[0].annotation.id, "y");
        assert_eq!(reg.snapshot_for_session_at("sess-b", t0).len(), 1);

        assert_eq!(reg.clear("sess-a", None), 1);
        assert!(reg.snapshot_for_session_at("sess-a", t0).is_empty());
        assert_eq!(reg.snapshot_for_session_at("sess-b", t0).len(), 1);
    }

    #[test]
    fn sanitizes_invalid_coords_enforces_capacity_and_prunes_stale_epochs() {
        let reg = AnnotationRegistry::new();
        let t0 = Instant::now();

        let mut bad = sample_annotation("bad", LiveAnnotationKind::Circle, Some(5_000));
        bad.nx = f64::NAN;
        let mut clamped = sample_annotation("clamped", LiveAnnotationKind::Rect, Some(5_000));
        clamped.nx = -0.5;
        clamped.ny = 1.8;
        clamped.nw = Some(2.5);
        clamped.geometry_epoch = 3;

        assert_eq!(reg.upsert_at("s1", 3, vec![bad, clamped], t0), 1);
        let snap = reg.snapshot_at(t0);
        assert_eq!(snap[0].annotation.nx, 0.0);
        assert_eq!(snap[0].annotation.ny, 1.0);
        assert_eq!(snap[0].annotation.nw, Some(1.0));

        // Stale epoch pruning drops epoch 3 when current epoch advances to 4.
        assert_eq!(reg.clear_stale_geometry_epoch(4), 1);
        assert_eq!(reg.active_count_at(t0), 0);

        // Capacity cap prevents unbounded memory growth per session.
        let many: Vec<_> = (0..(MAX_ANNOTATIONS_PER_SESSION + 10))
            .map(|i| sample_annotation(&format!("id-{i}"), LiveAnnotationKind::Circle, Some(5_000)))
            .collect();
        reg.upsert_at("s1", 4, many, t0);
        assert_eq!(reg.active_count_at(t0), MAX_ANNOTATIONS_PER_SESSION);
    }

    #[test]
    fn registry_is_thread_safe_under_concurrent_upserts_and_snapshots() {
        let reg = Arc::new(AnnotationRegistry::new());
        let mut handles = Vec::new();
        for t in 0..4 {
            let reg = Arc::clone(&reg);
            handles.push(std::thread::spawn(move || {
                for i in 0..32 {
                    reg.upsert(
                        &format!("sess-{t}"),
                        1,
                        vec![sample_annotation(
                            &format!("ann-{i}"),
                            LiveAnnotationKind::Circle,
                            Some(5_000),
                        )],
                    );
                    let _ = reg.snapshot();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(reg.active_count(), 128);
        reg.clear_all();
        assert_eq!(reg.active_count(), 0);
    }

    #[test]
    fn capture_exclusion_enabled_is_respected_by_registry_and_config() {
        let _guard = CAPTURE_EXCLUSION_TEST_LOCK.lock().unwrap();
        let original = crate::capture_exclusion_enabled();

        struct Restore(bool);
        impl Drop for Restore {
            fn drop(&mut self) {
                crate::set_capture_exclusion_enabled(self.0);
            }
        }
        let _restore = Restore(original);

        let reg = AnnotationRegistry::new();
        crate::set_capture_exclusion_enabled(true);
        assert!(reg.should_exclude_from_capture());
        assert!(CursorConfig::default().capture_exclusion);

        crate::set_capture_exclusion_enabled(false);
        assert!(!reg.should_exclude_from_capture());
        assert!(!CursorConfig::default().capture_exclusion);
    }

    #[test]
    fn overlay_commands_dispatch_through_render_map_and_core() {
        let mut map = RenderMap::<RenderStateCore>::new(CursorConfig::default(), ());
        let outcome = map.apply_msg(OverlayMsg::Cmd(KeyedOverlayCommand {
            key: "sess-live".into(),
            cmd: OverlayCommand::UpsertAnnotations {
                session_id: "sess-live".into(),
                geometry_epoch: 5,
                target: None,
                items: vec![sample_annotation(
                    "ring-1",
                    LiveAnnotationKind::ConfirmRing,
                    Some(5_000),
                )],
            },
        }));
        assert!(outcome.is_dirty());
        assert_eq!(map.cursors["sess-live"].annotations.active_count(), 1);
        assert!(map.needs_frame_tick());

        let clear_outcome = map.apply_msg(OverlayMsg::Cmd(KeyedOverlayCommand {
            key: "sess-live".into(),
            cmd: OverlayCommand::ClearAnnotations {
                session_id: "sess-live".into(),
                ids: Some(vec!["ring-1".into()]),
            },
        }));
        assert!(clear_outcome.is_dirty());
        assert_eq!(map.cursors["sess-live"].annotations.active_count(), 0);
        assert!(!map.needs_frame_tick());
    }

    #[test]
    fn paint_annotations_renders_pixels_for_every_kind() {
        let kinds = [
            LiveAnnotationKind::Circle,
            LiveAnnotationKind::Rect,
            LiveAnnotationKind::Arrow,
            LiveAnnotationKind::Label,
            LiveAnnotationKind::Highlight,
            LiveAnnotationKind::ConfirmRing,
        ];
        let t0 = Instant::now();
        for kind in kinds {
            let reg = AnnotationRegistry::new();
            reg.upsert_at("s", 1, vec![sample_annotation("a", kind, Some(5_000))], t0);
            let snap = reg.snapshot_at(t0);
            let mut pixmap = Pixmap::new(320, 200).unwrap();
            paint_annotations(&mut pixmap, &snap, 320.0, 200.0, 1.0);
            assert!(
                pixmap.data().iter().any(|&b| b != 0),
                "expected painted pixels for kind={kind:?}"
            );
        }
        assert_eq!(parse_hex_rgba("#f0a"), Some([0xFF, 0x00, 0xAA, 0xFF]));
        assert_eq!(parse_hex_rgba("#11223344"), Some([0x11, 0x22, 0x33, 0x44]));
        assert_eq!(parse_hex_rgba("invalid"), None);
    }
}
