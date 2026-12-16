// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! In-place privacy blackout pixel masking for BGRA/RGBA and NV12 frame buffers.
//!
//! Security invariant:
//! - Masked pixels are **physically overwritten** with opaque constant values
//!   (dark charcoal fill + subtle diagonal hatch + 2px perimeter border).
//! - Original pixel values are NEVER read or alpha-blended inside masked
//!   regions, ensuring zero sensitive bits survive before hardware video
//!   encoding, JPEG/PNG snapshotting, AI vision tapping, or MP4 recording.
//! - For NV12 (4:2:0 subsampled chroma), every 2×2 UV chroma block overlapping
//!   the masked rectangle — including odd-coordinate edges — is overwritten with
//!   neutral chroma `(128, 128)` so no residual color leaks across boundaries.

use std::sync::RwLock;

pub use ramulus_computer_contract::{BlackoutMode, BlackoutRect, PrivacyBlackoutSyncParams};
use serde::{Deserialize, Serialize};

use crate::image_utils::RgbaFrame;

/// Base opaque charcoal fill (`#18181C`) in `[R, G, B, A]`.
pub const BLACKOUT_FILL_RGBA: [u8; 4] = [24, 24, 28, 0xFF];
/// Subtle diagonal hatch stripe (`#24242A`) in `[R, G, B, A]`.
pub const BLACKOUT_HATCH_RGBA: [u8; 4] = [36, 36, 42, 0xFF];
/// Subtle 2px perimeter border (`#40404A`) in `[R, G, B, A]`.
pub const BLACKOUT_BORDER_RGBA: [u8; 4] = [64, 64, 74, 0xFF];

/// NV12 luma (Y) values matching the opaque dark charcoal fill, hatch, and border.
pub const BLACKOUT_FILL_Y: u8 = 26;
pub const BLACKOUT_HATCH_Y: u8 = 38;
pub const BLACKOUT_BORDER_Y: u8 = 64;
/// Neutral NV12 interleaved chroma `[U, V]` (`128, 128`).
pub const BLACKOUT_CHROMA_UV: [u8; 2] = [128, 128];

const HATCH_PERIOD_PX: u32 = 16;
const HATCH_WIDTH_PX: u32 = 2;
const BORDER_THICKNESS_PX: u32 = 2;

/// 4-byte-per-pixel channel ordering for packed RGB buffers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PixelFormat4Bpp {
    Bgra8,
    Rgba8,
}

impl PixelFormat4Bpp {
    #[inline]
    const fn encode(self, rgba: [u8; 4]) -> [u8; 4] {
        match self {
            Self::Rgba8 => rgba,
            Self::Bgra8 => [rgba[2], rgba[1], rgba[0], rgba[3]],
        }
    }
}

/// Concrete pixel-space blackout region within a frame buffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlackoutRegion {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

impl BlackoutRegion {
    pub fn new(x: u32, y: u32, width: u32, height: u32, label: Option<String>) -> Self {
        Self {
            x,
            y,
            width,
            height,
            label,
        }
    }

    /// Resolve a contract [`BlackoutRect`] (either pixel or normalized `[0, 1]`)
    /// against concrete `(frame_width, frame_height)` pixel dimensions.
    pub fn from_rect(rect: &BlackoutRect, frame_width: u32, frame_height: u32) -> Option<Self> {
        if frame_width == 0
            || frame_height == 0
            || !rect.x.is_finite()
            || !rect.y.is_finite()
            || !rect.width.is_finite()
            || !rect.height.is_finite()
            || rect.width <= 0.0
            || rect.height <= 0.0
        {
            return None;
        }
        let (rx, ry, rw, rh) = if rect.normalized {
            let fw = f64::from(frame_width);
            let fh = f64::from(frame_height);
            (
                rect.x.clamp(0.0, 1.0) * fw,
                rect.y.clamp(0.0, 1.0) * fh,
                rect.width.clamp(0.0, 1.0) * fw,
                rect.height.clamp(0.0, 1.0) * fh,
            )
        } else {
            (rect.x, rect.y, rect.width, rect.height)
        };

        let x0 = rx.floor().max(0.0) as u64;
        let y0 = ry.floor().max(0.0) as u64;
        let x1 = (rx + rw).ceil().max(0.0) as u64;
        let y1 = (ry + rh).ceil().max(0.0) as u64;

        let clamped_x0 = x0.min(u64::from(frame_width)) as u32;
        let clamped_y0 = y0.min(u64::from(frame_height)) as u32;
        let clamped_x1 = x1.min(u64::from(frame_width)) as u32;
        let clamped_y1 = y1.min(u64::from(frame_height)) as u32;

        if clamped_x1 <= clamped_x0 || clamped_y1 <= clamped_y0 {
            return None;
        }
        Some(Self {
            x: clamped_x0,
            y: clamped_y0,
            width: clamped_x1 - clamped_x0,
            height: clamped_y1 - clamped_y0,
            label: rect.label.clone(),
        })
    }

    /// Return clamped inclusive-start / exclusive-end bounds `(x0, y0, x1, y1)`
    /// inside `(frame_width, frame_height)`, or `None` if empty/out-of-bounds.
    #[inline]
    pub fn clamped_bounds(&self, frame_width: u32, frame_height: u32) -> Option<(u32, u32, u32, u32)> {
        if self.width == 0 || self.height == 0 || frame_width == 0 || frame_height == 0 {
            return None;
        }
        let x0 = self.x.min(frame_width);
        let y0 = self.y.min(frame_height);
        let x1 = self.x.saturating_add(self.width).min(frame_width);
        let y1 = self.y.saturating_add(self.height).min(frame_height);
        (x1 > x0 && y1 > y0).then_some((x0, y0, x1, y1))
    }
}

/// Active privacy blackout policy synchronized from Host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlackoutConfig {
    pub mode: BlackoutMode,
    pub blocked_apps: Vec<String>,
    pub custom_rects: Vec<BlackoutRect>,
}

impl Default for BlackoutConfig {
    fn default() -> Self {
        Self {
            mode: BlackoutMode::ExcludeAndMask,
            blocked_apps: Vec::new(),
            custom_rects: Vec::new(),
        }
    }
}

impl From<PrivacyBlackoutSyncParams> for BlackoutConfig {
    fn from(params: PrivacyBlackoutSyncParams) -> Self {
        Self {
            mode: params.mode,
            blocked_apps: params.blocked_apps,
            custom_rects: params.custom_rects,
        }
    }
}

impl BlackoutConfig {
    pub fn is_active(&self) -> bool {
        self.mode != BlackoutMode::Off
    }

    pub fn should_exclude_capture(&self) -> bool {
        self.mode == BlackoutMode::ExcludeAndMask
    }

    pub fn should_mask_pixels(&self) -> bool {
        matches!(self.mode, BlackoutMode::ExcludeAndMask | BlackoutMode::MaskOnly)
    }

    /// Case-insensitive check whether an application name / bundle identifier
    /// matches any configured `blocked_apps` entry.
    pub fn matches_app(&self, app_name: &str) -> bool {
        if !self.is_active() {
            return false;
        }
        let needle = app_name.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return false;
        }
        self.blocked_apps.iter().any(|blocked| {
            let b = blocked.trim().to_ascii_lowercase();
            !b.is_empty() && (needle == b || needle.contains(&b) || b.contains(&needle))
        })
    }

    /// Resolve all configured `custom_rects` applicable to `display_id` into
    /// pixel-space [`BlackoutRegion`]s for a `(frame_width, frame_height)` frame.
    pub fn resolve_custom_regions(
        &self,
        frame_width: u32,
        frame_height: u32,
        display_id: Option<u32>,
    ) -> Vec<BlackoutRegion> {
        if !self.should_mask_pixels() {
            return Vec::new();
        }
        self.custom_rects
            .iter()
            .filter(|rect| match (rect.display_id, display_id) {
                (Some(expected), Some(actual)) => expected == actual,
                (Some(_), None) => false,
                (None, _) => true,
            })
            .filter_map(|rect| BlackoutRegion::from_rect(rect, frame_width, frame_height))
            .collect()
    }
}

#[inline]
fn is_border_pixel(x: u32, y: u32, x0: u32, y0: u32, x1: u32, y1: u32) -> bool {
    x < x0.saturating_add(BORDER_THICKNESS_PX)
        || x.saturating_add(BORDER_THICKNESS_PX) >= x1
        || y < y0.saturating_add(BORDER_THICKNESS_PX)
        || y.saturating_add(BORDER_THICKNESS_PX) >= y1
}

#[inline]
fn is_hatch_pixel(x: u32, y: u32) -> bool {
    x.wrapping_add(y) % HATCH_PERIOD_PX < HATCH_WIDTH_PX
}

/// Overwrite all pixels inside `regions` in a packed 4-bpp BGRA or RGBA buffer
/// in-place. Returns the total number of pixel writes performed.
pub fn mask_4bpp_in_place(
    buf: &mut [u8],
    width: u32,
    height: u32,
    stride_bytes: usize,
    format: PixelFormat4Bpp,
    regions: &[BlackoutRegion],
) -> usize {
    let min_row_bytes = (width as usize).saturating_mul(4);
    if width == 0 || height == 0 || stride_bytes < min_row_bytes || regions.is_empty() {
        return 0;
    }
    let max_rows = (buf.len() / stride_bytes).min(height as usize) as u32;
    if max_rows == 0 {
        return 0;
    }

    let fill_px = format.encode(BLACKOUT_FILL_RGBA);
    let hatch_px = format.encode(BLACKOUT_HATCH_RGBA);
    let border_px = format.encode(BLACKOUT_BORDER_RGBA);

    let mut written = 0usize;
    for region in regions {
        let Some((x0, y0, x1, y1)) = region.clamped_bounds(width, max_rows) else {
            continue;
        };
        for y in y0..y1 {
            let row_offset = (y as usize) * stride_bytes;
            let row = &mut buf[row_offset..row_offset + min_row_bytes];
            for x in x0..x1 {
                let px = if is_border_pixel(x, y, x0, y0, x1, y1) {
                    border_px
                } else if is_hatch_pixel(x, y) {
                    hatch_px
                } else {
                    fill_px
                };
                let off = (x as usize) * 4;
                row[off..off + 4].copy_from_slice(&px);
                written += 1;
            }
        }
    }
    written
}

/// In-place BGRA8 masking helper.
pub fn mask_bgra_in_place(
    buf: &mut [u8],
    width: u32,
    height: u32,
    stride_bytes: usize,
    regions: &[BlackoutRegion],
) -> usize {
    mask_4bpp_in_place(buf, width, height, stride_bytes, PixelFormat4Bpp::Bgra8, regions)
}

/// In-place RGBA8 masking helper.
pub fn mask_rgba_in_place(
    buf: &mut [u8],
    width: u32,
    height: u32,
    stride_bytes: usize,
    regions: &[BlackoutRegion],
) -> usize {
    mask_4bpp_in_place(buf, width, height, stride_bytes, PixelFormat4Bpp::Rgba8, regions)
}

/// Overwrite all luma (Y) pixels and overlapping 4:2:0 interleaved chroma (UV)
/// blocks inside `regions` in separate NV12 planes in-place.
///
/// Returns the total number of luma pixel writes performed.
#[allow(clippy::too_many_arguments)]
pub fn mask_nv12_planes_in_place(
    y_plane: &mut [u8],
    y_stride: usize,
    uv_plane: &mut [u8],
    uv_stride: usize,
    width: u32,
    height: u32,
    regions: &[BlackoutRegion],
) -> usize {
    let w = width as usize;
    let uv_pairs_per_row = w.div_ceil(2);
    let min_uv_row_bytes = uv_pairs_per_row.saturating_mul(2);
    if width == 0 || height == 0 || y_stride < w || uv_stride < min_uv_row_bytes || regions.is_empty() {
        return 0;
    }

    let max_y_rows = (y_plane.len() / y_stride).min(height as usize) as u32;
    let max_uv_rows = (uv_plane.len() / uv_stride).min((height as usize).div_ceil(2)) as u32;
    if max_y_rows == 0 {
        return 0;
    }

    let mut written = 0usize;
    for region in regions {
        let Some((x0, y0, x1, y1)) = region.clamped_bounds(width, max_y_rows) else {
            continue;
        };

        // 1. Destroy every Y luma byte in [x0..x1) x [y0..y1).
        for y in y0..y1 {
            let row_off = (y as usize) * y_stride;
            let row = &mut y_plane[row_off..row_off + w];
            for x in x0..x1 {
                let luma = if is_border_pixel(x, y, x0, y0, x1, y1) {
                    BLACKOUT_BORDER_Y
                } else if is_hatch_pixel(x, y) {
                    BLACKOUT_HATCH_Y
                } else {
                    BLACKOUT_FILL_Y
                };
                row[x as usize] = luma;
                written += 1;
            }
        }

        // 2. Destroy EVERY 2x2 UV chroma sample overlapping [x0..x1) x [y0..y1),
        //    rounding start down and end up so odd edges leak zero chroma bits.
        let cx0 = (x0 / 2) as usize;
        let cx1 = (x1.div_ceil(2) as usize).min(uv_pairs_per_row);
        let cy0 = (y0 / 2).min(max_uv_rows);
        let cy1 = y1.div_ceil(2).min(max_uv_rows);

        for cy in cy0..cy1 {
            let row_off = (cy as usize) * uv_stride;
            let row = &mut uv_plane[row_off..row_off + min_uv_row_bytes];
            for cx in cx0..cx1 {
                let off = cx * 2;
                row[off] = BLACKOUT_CHROMA_UV[0];
                row[off + 1] = BLACKOUT_CHROMA_UV[1];
            }
        }
    }
    written
}

/// Mask a tightly packed contiguous NV12 buffer (`width * height` Y bytes
/// immediately followed by `((width + 1) / 2) * 2 * ((height + 1) / 2)` UV bytes).
pub fn mask_nv12_contiguous_in_place(buf: &mut [u8], width: u32, height: u32, regions: &[BlackoutRegion]) -> usize {
    let y_stride = width as usize;
    let y_len = y_stride.saturating_mul(height as usize);
    let uv_stride = y_stride.div_ceil(2).saturating_mul(2);
    let uv_len = uv_stride.saturating_mul((height as usize).div_ceil(2));
    if buf.len() < y_len.saturating_add(uv_len) {
        return 0;
    }
    let (y_plane, uv_plane) = buf.split_at_mut(y_len);
    mask_nv12_planes_in_place(
        y_plane,
        y_stride,
        &mut uv_plane[..uv_len],
        uv_stride,
        width,
        height,
        regions,
    )
}

/// Thread-safe stateful privacy blackout masker shared across capture, video
/// streaming, AI vision tapping, and recording pipelines.
pub struct BlackoutMasker {
    config: RwLock<BlackoutConfig>,
}

impl Default for BlackoutMasker {
    fn default() -> Self {
        Self::new(BlackoutConfig::default())
    }
}

impl BlackoutMasker {
    pub fn new(config: BlackoutConfig) -> Self {
        Self {
            config: RwLock::new(config),
        }
    }

    pub fn config(&self) -> BlackoutConfig {
        self.config.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub fn update_config(&self, config: BlackoutConfig) {
        *self.config.write().unwrap_or_else(|p| p.into_inner()) = config;
    }

    pub fn sync_params(&self, params: PrivacyBlackoutSyncParams) {
        self.update_config(BlackoutConfig::from(params));
    }

    pub fn mode(&self) -> BlackoutMode {
        self.config.read().unwrap_or_else(|p| p.into_inner()).mode
    }

    pub fn is_active(&self) -> bool {
        self.config.read().unwrap_or_else(|p| p.into_inner()).is_active()
    }

    pub fn matches_app(&self, app_name: &str) -> bool {
        self.config
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .matches_app(app_name)
    }

    /// Combine caller-supplied dynamic sensitive window regions with static
    /// `custom_rects` from the active [`BlackoutConfig`].
    pub fn combined_regions(
        &self,
        dynamic_regions: &[BlackoutRegion],
        frame_width: u32,
        frame_height: u32,
        display_id: Option<u32>,
    ) -> Vec<BlackoutRegion> {
        let cfg = self.config.read().unwrap_or_else(|p| p.into_inner());
        if !cfg.should_mask_pixels() {
            return Vec::new();
        }
        let mut out = cfg.resolve_custom_regions(frame_width, frame_height, display_id);
        out.extend_from_slice(dynamic_regions);
        out
    }

    /// Mask BGRA8 buffer in-place if the configured mode enables pixel masking.
    pub fn mask_bgra(
        &self,
        buf: &mut [u8],
        width: u32,
        height: u32,
        stride_bytes: usize,
        regions: &[BlackoutRegion],
        display_id: Option<u32>,
    ) -> usize {
        let all = self.combined_regions(regions, width, height, display_id);
        mask_bgra_in_place(buf, width, height, stride_bytes, &all)
    }

    /// Mask RGBA8 buffer in-place if the configured mode enables pixel masking.
    pub fn mask_rgba(
        &self,
        buf: &mut [u8],
        width: u32,
        height: u32,
        stride_bytes: usize,
        regions: &[BlackoutRegion],
        display_id: Option<u32>,
    ) -> usize {
        let all = self.combined_regions(regions, width, height, display_id);
        mask_rgba_in_place(buf, width, height, stride_bytes, &all)
    }

    /// Mask an [`RgbaFrame`] in-place before PNG/JPEG encoding.
    pub fn mask_rgba_frame(&self, frame: &mut RgbaFrame, regions: &[BlackoutRegion], display_id: Option<u32>) -> usize {
        let stride = (frame.width as usize).saturating_mul(4);
        self.mask_rgba(&mut frame.rgba, frame.width, frame.height, stride, regions, display_id)
    }

    /// Mask strided NV12 planes in-place if the configured mode enables pixel masking.
    #[allow(clippy::too_many_arguments)]
    pub fn mask_nv12_planes(
        &self,
        y_plane: &mut [u8],
        y_stride: usize,
        uv_plane: &mut [u8],
        uv_stride: usize,
        width: u32,
        height: u32,
        regions: &[BlackoutRegion],
        display_id: Option<u32>,
    ) -> usize {
        let all = self.combined_regions(regions, width, height, display_id);
        mask_nv12_planes_in_place(y_plane, y_stride, uv_plane, uv_stride, width, height, &all)
    }

    /// Mask contiguous NV12 buffer in-place if the configured mode enables pixel masking.
    pub fn mask_nv12_contiguous(
        &self,
        buf: &mut [u8],
        width: u32,
        height: u32,
        regions: &[BlackoutRegion],
        display_id: Option<u32>,
    ) -> usize {
        let all = self.combined_regions(regions, width, height, display_id);
        mask_nv12_contiguous_in_place(buf, width, height, &all)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed_bgra_pixels() -> [[u8; 4]; 3] {
        [
            PixelFormat4Bpp::Bgra8.encode(BLACKOUT_FILL_RGBA),
            PixelFormat4Bpp::Bgra8.encode(BLACKOUT_HATCH_RGBA),
            PixelFormat4Bpp::Bgra8.encode(BLACKOUT_BORDER_RGBA),
        ]
    }

    fn allowed_rgba_pixels() -> [[u8; 4]; 3] {
        [BLACKOUT_FILL_RGBA, BLACKOUT_HATCH_RGBA, BLACKOUT_BORDER_RGBA]
    }

    #[test]
    fn bgra_masking_physically_destroys_every_sensitive_pixel_and_preserves_surroundings() {
        let width = 80u32;
        let height = 60u32;
        let stride = (width as usize) * 4 + 16; // explicit row padding
        let secret_px = [0xFE, 0x12, 0xAB, 0xFF];
        let mut buf = vec![0u8; stride * (height as usize)];
        for y in 0..height as usize {
            for x in 0..width as usize {
                let off = y * stride + x * 4;
                buf[off..off + 4].copy_from_slice(&secret_px);
            }
        }

        let region = BlackoutRegion::new(10, 12, 30, 24, Some("1Password".into()));
        let masker = BlackoutMasker::default();
        let written = masker.mask_bgra(&mut buf, width, height, stride, &[region], None);
        assert_eq!(written, 30 * 24);

        let allowed = allowed_bgra_pixels();
        let mut saw_fill = false;
        let mut saw_hatch = false;
        let mut saw_border = false;
        let mut sensitive_survived = 0usize;

        for y in 0..height {
            for x in 0..width {
                let off = (y as usize) * stride + (x as usize) * 4;
                let px: [u8; 4] = buf[off..off + 4].try_into().unwrap();
                let inside = (10..40).contains(&x) && (12..36).contains(&y);
                if inside {
                    if px == secret_px || !allowed.contains(&px) {
                        sensitive_survived += 1;
                    }
                    if px == allowed[0] {
                        saw_fill = true;
                    } else if px == allowed[1] {
                        saw_hatch = true;
                    } else if px == allowed[2] {
                        saw_border = true;
                    }
                } else {
                    assert_eq!(
                        px, secret_px,
                        "pixel outside blackout region ({x},{y}) must stay intact"
                    );
                }
            }
        }

        assert_eq!(
            sensitive_survived, 0,
            "0 sensitive pixels may survive in masked BGRA region"
        );
        assert!(
            saw_fill && saw_hatch && saw_border,
            "charcoal fill, hatch, and border must all be rendered"
        );
    }

    #[test]
    fn rgba_frame_masking_destroys_all_sensitive_pixels_with_correct_channel_order() {
        let width = 64u32;
        let height = 48u32;
        let secret_px = [0xEE, 0x33, 0x99, 0xFF];
        let mut frame = RgbaFrame {
            width,
            height,
            rgba: secret_px.repeat((width * height) as usize),
        };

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
                label: Some("custom".into()),
            }],
        });

        let written = masker.mask_rgba_frame(&mut frame, &[], Some(1));
        assert_eq!(written, 32 * 24);

        let allowed = allowed_rgba_pixels();
        let mut survived = 0usize;
        for y in 0..height {
            for x in 0..width {
                let off = ((y * width + x) as usize) * 4;
                let px: [u8; 4] = frame.rgba[off..off + 4].try_into().unwrap();
                let inside = (16..48).contains(&x) && (12..36).contains(&y);
                if inside {
                    if !allowed.contains(&px) {
                        survived += 1;
                    }
                } else {
                    assert_eq!(px, secret_px);
                }
            }
        }
        assert_eq!(survived, 0);
    }

    #[test]
    fn nv12_masking_destroys_all_luma_and_overlapping_chroma_including_odd_boundaries() {
        let width = 64u32;
        let height = 48u32;
        let y_stride = 72usize; // padded luma stride
        let uv_stride = 72usize; // padded chroma stride
        let secret_y = 220u8;
        let secret_u = 42u8;
        let secret_v = 211u8;

        let mut y_plane = vec![secret_y; y_stride * (height as usize)];
        let mut uv_plane = vec![0u8; uv_stride * ((height as usize) / 2)];
        for cy in 0..(height as usize) / 2 {
            for cx in 0..(width as usize) / 2 {
                let off = cy * uv_stride + cx * 2;
                uv_plane[off] = secret_u;
                uv_plane[off + 1] = secret_v;
            }
        }

        // Deliberately odd coordinates [11..39) x [13..35) to verify 4:2:0 UV edge coverage!
        let region = BlackoutRegion::new(11, 13, 28, 22, Some("vault".into()));
        let masker = BlackoutMasker::default();
        let written = masker.mask_nv12_planes(
            &mut y_plane,
            y_stride,
            &mut uv_plane,
            uv_stride,
            width,
            height,
            &[region],
            None,
        );
        assert_eq!(written, 28 * 22);

        let allowed_y = [BLACKOUT_FILL_Y, BLACKOUT_HATCH_Y, BLACKOUT_BORDER_Y];
        let mut luma_survived = 0usize;
        for y in 0..height {
            for x in 0..width {
                let val = y_plane[(y as usize) * y_stride + (x as usize)];
                let inside = (11..39).contains(&x) && (13..35).contains(&y);
                if inside {
                    if val == secret_y || !allowed_y.contains(&val) {
                        luma_survived += 1;
                    }
                } else {
                    assert_eq!(val, secret_y, "Y pixel outside masked rect ({x},{y}) altered");
                }
            }
        }
        assert_eq!(
            luma_survived, 0,
            "0 sensitive Y pixels may survive in masked NV12 region"
        );

        // Every chroma block overlapping [11..39) x [13..35) covers cx in 5..20, cy in 6..18.
        let mut chroma_survived = 0usize;
        for cy in 0..(height / 2) {
            for cx in 0..(width / 2) {
                let off = (cy as usize) * uv_stride + (cx as usize) * 2;
                let uv = [uv_plane[off], uv_plane[off + 1]];
                let overlaps = (5..20).contains(&cx) && (6..18).contains(&cy);
                if overlaps {
                    if uv != BLACKOUT_CHROMA_UV {
                        chroma_survived += 1;
                    }
                } else {
                    assert_eq!(uv, [secret_u, secret_v], "UV block outside overlap ({cx},{cy}) altered");
                }
            }
        }
        assert_eq!(chroma_survived, 0, "0 sensitive UV samples may survive on NV12 overlap");
    }

    #[test]
    fn nv12_contiguous_off_mode_clamping_and_app_matching() {
        let width = 32u32;
        let height = 24u32;
        let mut buf = vec![200u8; (width * height * 3 / 2) as usize];

        let masker = BlackoutMasker::default();
        masker.sync_params(PrivacyBlackoutSyncParams {
            mode: BlackoutMode::Off,
            blocked_apps: vec!["1Password".into()],
            custom_rects: vec![],
        });
        assert!(!masker.is_active());
        assert!(!masker.matches_app("1Password"));

        let region = BlackoutRegion::new(20, 10, 100, 100, None); // extends past bounds
        assert_eq!(
            masker.mask_nv12_contiguous(&mut buf, width, height, std::slice::from_ref(&region), None),
            0
        );
        assert!(buf.iter().all(|&b| b == 200));

        masker.sync_params(PrivacyBlackoutSyncParams {
            mode: BlackoutMode::ExcludeAndMask,
            blocked_apps: vec!["1Password".into(), "Bitwarden".into()],
            custom_rects: vec![],
        });
        assert!(masker.matches_app("1password 8"));
        assert!(masker.matches_app("com.bitwarden.desktop"));
        assert!(!masker.matches_app("Safari"));

        let written = masker.mask_nv12_contiguous(&mut buf, width, height, &[region], None);
        assert_eq!(written, 12 * 14);
        // Check clamped region Y bytes destroyed.
        for y in 10..24 {
            for x in 20..32 {
                assert_ne!(buf[(y * width + x) as usize], 200);
            }
        }
    }
}
