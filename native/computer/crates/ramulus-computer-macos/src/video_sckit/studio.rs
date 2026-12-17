// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Optional Studio sidecars for the targeted screen recorder. The video remains
//! a normal silent MP4. The manifest is committed only after all tracks close.

mod audio;
mod pointer;

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, ensure, Result};
use ramulus_computer_core::blackout::BlackoutConfig;
use ramulus_computer_core::video::{StudioOptions, VideoTarget};
use screencapturekit::cg::CGRect;
use screencapturekit::prelude::{CMSampleBuffer, SCStreamOutputType};
use serde_json::json;

use crate::stream_source::{blackout_generation, global_blackout_masker};

// A desktop-independent window filter scopes frames to one window but sound to
// its entire owning application. No screen geometry can redact that audio.
pub(super) struct ApplicationAudio {
    window_id: u32,
    pid: i32,
    application: String,
    bundle: String,
}

impl ApplicationAudio {
    pub(super) fn new(window_id: u32, pid: i32, application: String, bundle: String) -> Self {
        Self {
            window_id,
            pid,
            application,
            bundle,
        }
    }

    fn validate(&self, desc: &crate::windows::WindowDescription, cfg: &BlackoutConfig) -> Result<()> {
        ensure!(
            self.window_id > 0
                && self.pid > 0
                && desc.window_id == self.window_id
                && desc.pid == self.pid
                && desc.is_on_screen
                && desc.layer == 0
                && desc.alpha > 0.0
                && !desc.app_name.trim().is_empty()
                && !self.application.trim().is_empty(),
            "application audio requires a verified visible window owner"
        );
        ensure!(
            (!cfg.is_active() || cfg.custom_rects.is_empty())
                && !cfg.matches_app(&desc.app_name)
                && !cfg.matches_app(&self.application)
                && !cfg.matches_app(&self.bundle),
            "application audio is unavailable on a protected window"
        );
        Ok(())
    }

    fn verify(&self) -> Result<()> {
        let desc =
            crate::windows::describe_window(self.window_id).ok_or_else(|| anyhow!("recording window disappeared"))?;
        self.validate(&desc, &global_blackout_masker().config())
    }
}

pub(super) struct Studio {
    root: PathBuf,
    mic: Option<audio::Track>,
    system: Option<audio::Track>,
    application: Option<ApplicationAudio>,
    cursor: Option<pointer::Sampler>,
    pending_cursor: Option<(File, pointer::Window)>,
    options: StudioOptions,
    generation: u64,
    first_screen_ms: Option<u64>,
    geometry: Option<(u32, CGRect)>,
}

fn create(path: &Path) -> Result<File> {
    Ok(OpenOptions::new().create_new(true).write(true).mode(0o600).open(path)?)
}

impl Studio {
    pub fn prepare(
        output: &Path,
        options: StudioOptions,
        target: VideoTarget,
        frame: CGRect,
        pixels: (u32, u32),
        application: Option<ApplicationAudio>,
    ) -> Result<Self> {
        options.validate(target).map_err(|msg| anyhow!(msg))?;
        ensure!(
            options.application_audio == application.is_some(),
            "application audio filter missing"
        );
        if let Some(owner) = &application {
            ensure!(
                matches!(target, VideoTarget::Window { window_id,pid } if window_id == owner.window_id && pid == owner.pid),
                "application audio owner mismatch"
            );
        }
        let root = output
            .parent()
            .ok_or_else(|| anyhow!("Studio needs an output directory"))?
            .to_owned();
        for name in [
            "studio.json",
            "studio.json.partial",
            "recording.mp4",
            "cursor.jsonl",
            "mic.wav",
            "system.wav",
        ] {
            ensure!(
                !root.join(name).try_exists()?,
                "Studio needs a fresh recording directory"
            );
        }
        let generation = blackout_generation();
        let cfg = global_blackout_masker().config();
        if let Some(owner) = &application {
            owner.verify()?;
        }
        if options.system_audio {
            ensure!(
                !cfg.is_active() || (cfg.custom_rects.is_empty() && cfg.blocked_apps.is_empty()),
                "system audio cannot be isolated on a protected display"
            );
        }
        let mut pending_cursor = None;
        let mut geometry = None;
        match target {
            VideoTarget::Window { window_id, pid } if options.cursor_events => {
                ensure!(
                    cfg.resolve_custom_regions(pixels.0, pixels.1, None).is_empty(),
                    "cursor events are unavailable on a masked window"
                );
                let desc = crate::windows::describe_window(window_id)
                    .ok_or_else(|| anyhow!("recording window disappeared"))?;
                ensure!(
                    desc.pid == pid && desc.is_on_screen && desc.layer == 0 && !cfg.matches_app(&desc.app_name),
                    "window cursor sampling unavailable"
                );
                ensure!(
                    (desc.bounds.width - frame.size.width).abs() <= 0.5
                        && (desc.bounds.height - frame.size.height).abs() <= 0.5,
                    "ambiguous window geometry"
                );
                let source = pointer::Window {
                    id: window_id,
                    pid,
                    width: frame.size.width,
                    height: frame.size.height,
                    pixels,
                };
                pending_cursor = Some((create(&root.join("cursor.jsonl"))?, source));
            }
            VideoTarget::Display { display_id } if options.region.is_some() => geometry = Some((display_id, frame)),
            _ => {}
        }
        let mic = if options.microphone {
            Some(audio::Track::new(create(&root.join("mic.wav"))?, true)?)
        } else {
            None
        };
        let system = if options.system_audio || options.application_audio {
            Some(audio::Track::new(create(&root.join("system.wav"))?, false)?)
        } else {
            None
        };
        Ok(Self {
            root,
            mic,
            system,
            application,
            cursor: None,
            pending_cursor,
            options,
            generation,
            first_screen_ms: None,
            geometry,
        })
    }

    pub fn verify_scope(&self) -> Result<()> {
        if self.system.is_some() || self.options.cursor_events {
            ensure!(
                self.generation == blackout_generation(),
                "recording protection policy changed"
            );
        }
        if let Some(owner) = &self.application {
            owner.verify()?;
        }
        if let Some((id, frame)) = self.geometry {
            let geom =
                crate::display::input_display_geometry(Some(id)).ok_or_else(|| anyhow!("display disappeared"))?;
            ensure!(
                (geom.x, geom.y, geom.width, geom.height)
                    == (frame.origin.x, frame.origin.y, frame.size.width, frame.size.height),
                "display geometry changed during region capture"
            );
        }
        Ok(())
    }

    pub fn first_screen(&mut self, start: Instant) -> Result<()> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?;
        self.first_screen_ms = Some(now.saturating_sub(start.elapsed()).as_millis() as u64);
        if let Some((file, window)) = self.pending_cursor.take() {
            self.cursor = Some(pointer::Sampler::start(file, start, window)?);
        }
        Ok(())
    }

    pub fn ready(&self) -> bool {
        self.first_screen_ms.is_some()
            && self.mic.as_ref().is_none_or(audio::Track::started)
            && self.system.as_ref().is_none_or(audio::Track::started)
    }

    pub fn audio(&mut self, sample: &CMSampleBuffer, ty: SCStreamOutputType, origin: f64) -> Result<()> {
        self.verify_scope()?;
        let track = match ty {
            SCStreamOutputType::Microphone => self.mic.as_mut(),
            SCStreamOutputType::Audio => self.system.as_mut(),
            _ => None,
        };
        track
            .ok_or_else(|| anyhow!("unexpected audio output"))?
            .push(sample, origin)
    }

    pub fn stop_cursor(&mut self) -> Result<u64> {
        let count = if let Some(mut task) = self.cursor.take() {
            task.end()?
        } else {
            0
        };
        if self.options.cursor_events && count == 0 {
            std::fs::remove_file(self.root.join("cursor.jsonl"))?;
            ensure!(
                !self.options.hide_cursor,
                "no verified window cursor samples for separate rendering"
            );
        }
        Ok(count)
    }

    pub fn finish(self, duration: Duration, count: u64) -> Result<()> {
        self.verify_scope()?;
        let mic = self.mic.map(|t| t.finish(duration.as_secs_f64())).transpose()?;
        let system = self.system.map(|t| t.finish(duration.as_secs_f64())).transpose()?;
        let manifest = json!({"version":1,"screenStartedAtMs":self.first_screen_ms,"durationMs":duration.as_millis() as u64,
            "mic":mic,"system":system,"applicationAudio":self.options.application_audio,"cursorEvents":count,"cursorEmbedded":!self.options.hide_cursor,"region":self.options.region});
        let tmp = self.root.join("studio.json.partial");
        let mut file = create(&tmp)?;
        writeln!(file, "{manifest}")?;
        file.sync_all()?;
        std::fs::rename(tmp, self.root.join("studio.json"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn studio_application_audio_rejects_masks_owner_changes_and_inactive_windows() {
        use crate::windows::{WindowBounds, WindowDescription};
        use ramulus_computer_core::blackout::BlackoutRect;
        let source = ApplicationAudio::new(7, 11, "Sample App".into(), "com.example.sample".into());
        let window = WindowDescription {
            window_id: 7,
            pid: 11,
            app_name: "Example Window Owner".into(),
            title: String::new(),
            bounds: WindowBounds {
                x: 0.,
                y: 0.,
                width: 100.,
                height: 80.,
            },
            layer: 0,
            is_on_screen: true,
            alpha: 1.,
        };
        let mut cfg = BlackoutConfig::default();
        assert!(source.validate(&window, &cfg).is_ok());
        for changed in [
            WindowDescription {
                pid: 22,
                ..window.clone()
            },
            WindowDescription {
                window_id: 12,
                ..window.clone()
            },
            WindowDescription {
                layer: 1,
                ..window.clone()
            },
            WindowDescription {
                is_on_screen: false,
                ..window.clone()
            },
            WindowDescription {
                alpha: 0.,
                ..window.clone()
            },
            WindowDescription {
                app_name: String::new(),
                ..window.clone()
            },
        ] {
            assert!(source.validate(&changed, &cfg).is_err());
        }
        for blocked in ["com.example.sample", "Sample App", "Example Window Owner"] {
            cfg.blocked_apps = vec![blocked.into()];
            assert!(source.validate(&window, &cfg).is_err());
        }
        cfg.blocked_apps = vec!["Other app".into()];
        assert!(source.validate(&window, &cfg).is_ok());
        cfg.custom_rects = vec![BlackoutRect {
            x: 0.,
            y: 0.,
            width: 20.,
            height: 20.,
            display_id: Some(9),
            normalized: false,
            label: None,
        }];
        assert!(source.validate(&window, &cfg).is_err());
    }

    #[test]
    fn studio_application_audio_cannot_start_without_a_matching_sck_filter() {
        let dir = tempfile::tempdir().unwrap();
        let screen = dir.path().join("recording.mp4");
        for owner in [
            None,
            Some(ApplicationAudio::new(7, 11, "App".into(), "com.example.app".into())),
        ] {
            assert!(Studio::prepare(
                &screen,
                StudioOptions {
                    application_audio: true,
                    ..Default::default()
                },
                VideoTarget::Window { window_id: 7, pid: 22 },
                CGRect::new(0., 0., 120., 120.),
                (240, 240),
                owner
            )
            .is_err());
        }
        assert!(!dir.path().join("system.wav").exists());
    }

    #[test]
    fn studio_publishes_only_complete_sidecars_and_refuses_existing_projects() {
        let dir = tempfile::tempdir().unwrap();
        let screen = dir.path().join("recording.mp4");
        let open = || {
            Studio::prepare(
                &screen,
                StudioOptions::default(),
                VideoTarget::Window { window_id: 42, pid: 23 },
                CGRect::new(0., 0., 120., 120.),
                (240, 240),
                None,
            )
        };
        let mut studio = open().unwrap();
        assert!(!studio.ready());
        studio.first_screen(Instant::now()).unwrap();
        assert!(studio.ready());
        assert!(!dir.path().join("studio.json").exists());
        studio.finish(Duration::from_millis(725), 0).unwrap();
        let data: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("studio.json")).unwrap()).unwrap();
        assert_eq!(data["durationMs"], 725);
        assert!(data["screenStartedAtMs"].is_u64());
        assert_eq!(data["cursorEmbedded"], true);
        assert!(data["mic"].is_null() && data["system"].is_null());
        assert!(!dir.path().join("cursor.jsonl").exists());
        assert!(open().is_err());
    }
}
