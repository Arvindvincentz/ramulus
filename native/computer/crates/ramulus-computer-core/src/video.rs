// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Cross-platform video-capture abstraction.
//!
//! The recording session calls into a single `VideoBackend` trait; the
//! concrete implementation is installed during platform tool registration.
//! Today:
//!
//! - **macOS:** native ScreenCaptureKit via `ramulus_computer_macos::video_sckit`
//!   (no extra TCC grant — inherits cua-driver's own Screen Recording
//!   permission, no subprocess).
//! - **Windows + Linux X11:** ffmpeg subprocess via `video_ffmpeg`
//!   (`gdigrab` / `x11grab` input + libx264 encode).
//! - **Linux Wayland:** compositor-routed capture via
//!   `ramulus_computer_linux::video_wayland` (GNOME Shell helper frames, wlroots
//!   `wf-recorder`, or xdg-desktop-portal ScreenCast over PipeWire),
//!   selected when capture starts.
//!
//! The factory is registered with `set_video_backend_factory` during platform
//! tool registration, alongside the recording callbacks in `recording.rs`.
//!
//! `VideoMetadata` is the shape `RecordingSession` stamps into
//! `session.json` after `stop()` — kept identical to the prior concrete
//! `VideoRecorder::stop` return so the on-disk schema is unchanged.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Finalized metadata returned by `VideoBackend::stop`. Mirrors the
/// Swift impl's `FinalMetadata` so `session.json` carries the same
/// shape across all backends.
#[derive(Debug, Clone)]
pub struct VideoMetadata {
    pub path: PathBuf,
    /// Wall-clock duration the recorder was active.
    pub duration_ms: u64,
    /// Whether the backend finalized the mp4 cleanly (playable file).
    pub finalized: bool,
}

/// One active capture session. Owned by `RecordingSession` for the
/// session's lifetime; `stop()` consumes it and finalizes the file.
pub trait VideoBackend: Send {
    fn stop(self: Box<Self>) -> anyhow::Result<VideoMetadata>;

    fn stop_with_stats(self: Box<Self>) -> anyhow::Result<(VideoMetadata, Option<VideoStats>)> {
        self.stop().map(|metadata| (metadata, None))
    }
}

/// Actual frames submitted to the finalized movie. Idle intervals stay on
/// the source timeline even when the display supplies no new images.
#[derive(Clone, Copy, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoStats {
    pub width: u32,
    pub height: u32,
    pub target_fps: u32,
    pub codec: VideoCodec,
    pub quality: VideoQuality,
    pub target_bitrate: u32,
    /// Complete source images received before pacing and encoder backpressure.
    pub source_frames: u64,
    pub frames: u64,
    pub average_fps: f64,
    pub dropped_frames: u64,
}

/// A targeted request must never fall back to the default display.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VideoOptions {
    pub target: VideoTarget,
    pub fps: u32,
    pub codec: VideoCodec,
    #[serde(default)]
    pub quality: VideoQuality,
}

#[derive(Clone, Copy, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoQuality {
    #[default]
    Standard,
    High,
}

#[derive(Clone, Copy, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoCodec {
    H264,
    Hevc,
}

#[derive(Clone, Copy, Debug, serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum VideoTarget {
    Display { display_id: u32 },
    Window { window_id: u32, pid: i32 },
}

impl VideoOptions {
    /// The prompt and the capture must refer to the same validated surface.
    pub(crate) fn parse(value: &serde_json::Value) -> Result<Self, &'static str> {
        let options: Self = serde_json::from_value(value.clone()).map_err(|_| {
            "Invalid video_options: expected a display or window, FPS, h264/hevc and standard/high quality"
        })?;
        let valid = match options.target {
            VideoTarget::Display { display_id } => display_id > 0,
            VideoTarget::Window { window_id, pid } => window_id > 0 && pid > 0,
        };
        if !valid {
            return Err("video_options requires positive target identifiers");
        }
        if !matches!(options.fps, 30 | 60 | 120) {
            return Err("video_options.fps must be 30, 60 or 120");
        }
        Ok(options)
    }
}

/// Spawns a fresh `VideoBackend` writing to `output_path`. Registered
/// once at startup via `set_video_backend_factory`.
pub trait VideoBackendFactory: Send + Sync {
    fn start(&self, output_path: &Path) -> anyhow::Result<Box<dyn VideoBackend>>;

    fn start_targeted(&self, _output_path: &Path, _options: VideoOptions) -> anyhow::Result<Box<dyn VideoBackend>> {
        anyhow::bail!("targeted video recording requires macOS")
    }
}

static VIDEO_BACKEND_FACTORY: OnceLock<Box<dyn VideoBackendFactory>> = OnceLock::new();

/// Register the platform's video backend. Idempotent — subsequent calls
/// are silently ignored, matching the other recording-callback setters.
pub fn set_video_backend_factory(factory: Box<dyn VideoBackendFactory>) {
    let _ = VIDEO_BACKEND_FACTORY.set(factory);
}

/// Start a video capture using the registered backend. Returns an error
/// when no backend has been registered for this platform (treated by
/// `RecordingSession` as "video failed to start" — the per-turn pipeline
/// keeps running).
pub fn start_video(output_path: &Path) -> anyhow::Result<Box<dyn VideoBackend>> {
    start_with_options(output_path, None)
}

pub(crate) fn start_with_options(
    output_path: &Path,
    options: Option<VideoOptions>,
) -> anyhow::Result<Box<dyn VideoBackend>> {
    let factory = VIDEO_BACKEND_FACTORY
        .get()
        .ok_or_else(|| anyhow::anyhow!("no video backend registered for this platform"))?;
    match options {
        Some(request) => factory.start_targeted(output_path, request),
        None => factory.start(output_path),
    }
}
