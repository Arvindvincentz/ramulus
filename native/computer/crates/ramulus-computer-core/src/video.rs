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
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VideoOptions {
    pub target: VideoTarget,
    pub fps: u32,
    pub codec: VideoCodec,
    #[serde(default)]
    pub quality: VideoQuality,
    #[serde(default)]
    pub studio: Option<StudioOptions>,
}

/// Opt-in sidecars for human demonstrations. Scope is deliberately narrower
/// than the legacy desktop trajectory recorder, even with cursor events on.
#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct StudioOptions {
    pub microphone: bool,
    pub system_audio: bool,
    /// With a single-window filter, ScreenCaptureKit records the whole owning app.
    pub application_audio: bool,
    pub region: Option<RecordingRegion>,
    pub excluded_window_ids: Vec<u32>,
    pub cursor_events: bool,
    pub hide_cursor: bool,
}

/// Integer points relative to the top left of the selected display.
#[derive(Clone, Copy, Debug, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct RecordingRegion {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl StudioOptions {
    pub fn validate(&self, target: VideoTarget) -> Result<(), &'static str> {
        if self.application_audio && !matches!(target,VideoTarget::Window{window_id,pid} if window_id>0 && pid>0) {
            return Err("Application audio requires a verified window and owner");
        }
        if self.excluded_window_ids.len() > 32 || self.excluded_window_ids.contains(&0) {
            return Err("Expected at most 32 positive excluded window IDs");
        }
        if self.hide_cursor && !self.cursor_events {
            return Err("Separate cursor rendering requires cursor events");
        }
        match target {
            VideoTarget::Window { .. }
                if self.system_audio || self.region.is_some() || !self.excluded_window_ids.is_empty() =>
            {
                return Err("System audio, crop and excluded windows require an explicit display target");
            }
            VideoTarget::Display { .. } if self.cursor_events => {
                return Err("Pointer events require a verified window")
            }
            _ => {}
        }
        if let Some(region) = self.region {
            if self.system_audio {
                return Err("System audio is unavailable for region captures");
            }
            if region.width < 2
                || region.height < 2
                || region.x.checked_add(region.width).is_none()
                || region.y.checked_add(region.height).is_none()
            {
                return Err("Invalid display region");
            }
        }
        Ok(())
    }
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
        if let Some(studio) = &options.studio {
            studio.validate(options.target)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn studio_rejects_scope_expansion_and_unsupported_combinations() {
        let window = json!({"kind":"window","window_id":1,"pid":5});
        let display = json!({"kind":"display","display_id":2});
        let region = json!({"x":10,"y":20,"width":120,"height":160});
        let parse = |target: &serde_json::Value, studio: serde_json::Value| {
            VideoOptions::parse(&json!({"target":target,"fps":60,"codec":"h264","studio":studio}))
        };
        assert!(parse(&window, json!({"system_audio":true})).is_err());
        assert!(!parse(&window, json!({})).unwrap().studio.unwrap().application_audio);
        assert!(parse(&window, json!({"application_audio":true, "microphone":true})).is_ok());
        assert!(parse(&window, json!({"application_audio":true, "system_audio":true})).is_err());
        assert!(parse(&window, json!({"application_audio":true, "region":region})).is_err());
        assert!(parse(&window, json!({"application_audio":true, "excluded_window_ids":[5]})).is_err());
        assert!(parse(&display, json!({"application_audio":true})).is_err());
        assert!(parse(&display, json!({"system_audio":true})).is_ok());
        assert!(parse(
            &json!({"kind":"window","window_id":1,"pid":0}),
            json!({"application_audio":true})
        )
        .is_err());
        assert!(parse(
            &window,
            json!({"cursor_events":true,"hide_cursor":true,"microphone":true})
        )
        .is_ok());
        assert!(parse(&display, json!({"cursor_events":true})).is_err());
        assert!(parse(&window, json!({"hide_cursor":true})).is_err());
        assert!(parse(&display, json!({"excluded_window_ids":[0]})).is_err());
        assert!(parse(&display, json!({"excluded_window_ids":vec![3;33]})).is_err());
        assert!(parse(&display, json!({"systemAudio":true})).is_err());
        assert!(parse(&display, json!({"system_audio":true,"region":region})).is_err());
        assert!(parse(&window, json!({"region":region})).is_err());
        assert!(parse(&display, json!({"region":{"x":u32::MAX,"y":0,"width":4,"height":4}})).is_err());
        assert!(parse(&display, json!({"region":region,"excluded_window_ids":[123]})).is_ok());
        let legacy = VideoOptions::parse(&json!({"target":window,"fps":30,"codec":"h264"})).unwrap();
        assert!(legacy.studio.is_none());
    }
}
