// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use ramulus_computer_core::video::{VideoBackend, VideoMetadata, VideoOptions, VideoStats, VideoTarget};
use screencapturekit::cm::SCFrameStatus;
use screencapturekit::prelude::{
    CMSampleBuffer, CMSampleBufferExt, CMSampleBufferSCExt, CMTime, ErrorHandler, PixelFormat, SCContentFilter,
    SCShareableContent, SCStream, SCStreamConfiguration, SCStreamOutputType,
};
use screencapturekit::stream::configuration::SCCaptureResolutionType;
use screencapturekit::CVPixelBuffer;

use super::studio::{ApplicationAudio, Studio};
use super::writer::Writer;
use crate::stream_source::{
    blackout_generation, build_recording_display_filter, global_blackout_masker, CapturePacer, CapturePrivacy,
    DisplayCrop,
};
use screencapturekit::cg::CGRect;

pub(super) struct TargetedRecording {
    stream: Arc<SCStream>,
    watchdog: Option<Watchdog>,
    output_path: PathBuf,
    capture: Arc<Mutex<Option<Capture>>>,
}

/// Stills may not generate another video callback. Keep watching the selected
/// target and microphone independently, releasing devices even if the Host has
/// not yet sent stop. Never synchronously stop SCK on its own callback queue.
struct Watchdog {
    stop: mpsc::Sender<()>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Watchdog {
    fn start(stream: Arc<SCStream>, capture: Arc<Mutex<Option<Capture>>>, target: VideoTarget) -> Result<Self> {
        let (stop, rx) = mpsc::channel();
        let worker = std::thread::Builder::new().name("studio-guard".into()).spawn(move || {
            while matches!(
                rx.recv_timeout(Duration::from_millis(180)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                let visible = match target {
                    VideoTarget::Window { window_id, pid } => crate::windows::describe_window(window_id)
                        .is_some_and(|window| window.pid == pid && window.is_on_screen),
                    VideoTarget::Display { display_id } => {
                        crate::display::input_display_geometry(Some(display_id)).is_some()
                    }
                };
                {
                    let mut state = capture.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(active) = state.as_mut() else { return };
                    if !visible {
                        active.fail("Studio recording target unavailable".into());
                    }
                    if let Some(last) = active.last_mic {
                        if last.elapsed() > Duration::from_secs(1) {
                            active.fail("microphone stopped delivering samples".into());
                        }
                    }
                    if let Some(studio) = &active.studio {
                        if let Err(error) = studio.verify_scope() {
                            active.fail(error.to_string());
                        }
                    }
                    if active.error.is_none() {
                        continue;
                    }
                    if let Some(studio) = &mut active.studio {
                        let _ = studio.stop_cursor();
                    }
                }
                let _ = stream.stop_capture();
                return;
            }
        })?;
        Ok(Self {
            stop,
            worker: Some(worker),
        })
    }
}

impl Drop for Watchdog {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

struct Capture {
    last_mic: Option<Instant>,
    writer: Writer,
    studio: Option<Studio>,
    pacer: CapturePacer,
    source_frames: u64,
    origin: Option<(f64, Instant)>,
    deferred: Option<(CVPixelBuffer, f64, u64)>,
    privacy: CapturePrivacy,
    first_frame: Option<mpsc::Sender<Result<()>>>,
    error: Option<String>,
}

impl Capture {
    fn new(writer: Writer, fps: u32, first_frame: mpsc::Sender<Result<()>>, privacy: CapturePrivacy) -> Self {
        Self {
            privacy,
            writer,
            studio: None,
            last_mic: None,
            pacer: CapturePacer::new(fps),
            source_frames: 0,
            origin: None,
            deferred: None,
            first_frame: Some(first_frame),
            error: None,
        }
    }

    fn fail(&mut self, message: String) {
        if let Some(first) = self.first_frame.take() {
            let _ = first.send(Err(anyhow!(message.clone())));
        }
        self.error.get_or_insert(message);
    }

    // A paced-out UI change can be the final change before a long pause.
    // Keep it when the next frame (or stop) is nearer the following slot.
    // Waiting a whole interval loses it on even slight negative jitter
    // (e.g. 0, 25, 58 ms at 30 FPS).
    fn flush_deferred(&mut self, until: f64) -> Result<()> {
        if let Some((buffer, deadline, generation)) = self.deferred.take() {
            if generation == blackout_generation()
                && until >= deadline + self.pacer.interval() * 0.5
                && self.pacer.accepts(deadline)
            {
                self.writer.push(buffer, deadline)?;
            }
        }
        Ok(())
    }

    fn ready(&mut self) {
        if self.studio.as_ref().is_none_or(Studio::ready) {
            if let Some(first) = self.first_frame.take() {
                let _ = first.send(Ok(()));
            }
        }
    }

    fn audio(&mut self, sample: &CMSampleBuffer, ty: SCStreamOutputType) {
        if self.error.is_some() {
            return;
        }
        // Ignore pre-roll. Every track thereafter uses exactly the video PTS origin.
        let Some((origin, _)) = self.origin else {
            return;
        };
        if let Some(studio) = self.studio.as_mut() {
            if matches!(ty, SCStreamOutputType::Microphone) {
                self.last_mic = Some(Instant::now());
            }
            if let Err(err) = studio.audio(sample, ty, origin) {
                self.fail(err.to_string());
                return;
            }
            self.ready();
        }
    }

    fn receive(&mut self, sample: CMSampleBuffer) {
        if self.error.is_some() || sample.frame_status().is_some_and(|s| s != SCFrameStatus::Complete) {
            return;
        }
        let generation = blackout_generation();
        let Some(buffer) = sample.image_buffer() else { return };
        let Some(pts) = sample.presentation_timestamp().as_seconds().filter(|t| t.is_finite()) else {
            return;
        };
        if let Some(studio) = self.studio.as_ref() {
            if let Err(err) = studio.verify_scope() {
                self.fail(err.to_string());
                return;
            }
        }
        let (start, _) = self.origin.unwrap_or_else(|| (pts, Instant::now()));
        let seconds = pts - start;
        if seconds < 0.0 {
            return;
        }
        // Both the immediate and deferred paths feed the writer. Never queue a
        // raw surface or encode a frame retained under an older privacy policy.
        if !self.privacy.protect(&buffer, generation) {
            return;
        }
        self.source_frames += 1;
        if let Err(error) = self.flush_deferred(seconds) {
            self.fail(error.to_string());
            return;
        }
        if !self.pacer.accepts(seconds) {
            self.deferred = Some((buffer, self.pacer.next_deadline().unwrap_or(seconds), generation));
            return;
        }
        if generation != blackout_generation() {
            return;
        }
        if let Err(error) = self.writer.push(buffer, seconds) {
            self.fail(error.to_string());
        } else if self.origin.is_none() {
            let now = Instant::now();
            self.origin = Some((start, now));
            if let Some(studio) = self.studio.as_mut() {
                if let Err(err) = studio.first_screen(now) {
                    self.fail(err.to_string());
                    return;
                }
            }
            self.ready();
        }
    }
}

fn recording_size(width: f64, height: f64, scale: f64) -> anyhow::Result<(u32, u32)> {
    // The filter reports logical points. Both MP4 encoders need even dimensions.
    let dimension = |points: f64, label| crate::capture::rounded_pixel_dim(points * scale, label).map(|n| (n + 1) & !1);
    Ok((dimension(width, "width")?, dimension(height, "height")?))
}

fn check_start_deadline(deadline: Instant) -> Result<()> {
    anyhow::ensure!(Instant::now() < deadline, "recording startup timed out");
    Ok(())
}

fn wait_for_first_frame(rx: mpsc::Receiver<Result<()>>, deadline: Instant) -> Result<()> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    rx.recv_timeout(remaining.min(Duration::from_secs(5)))
        .map_err(|_| anyhow!("no video frame arrived before the recording start timeout"))??;
    // A queued success can be received even after recv_timeout's budget expires.
    check_start_deadline(deadline)
}

impl TargetedRecording {
    pub(super) fn start(output_path: &Path, options: VideoOptions) -> Result<Self> {
        // A blocked display service can resume after the 30 s Host RPC is
        // gone. Never leave an unowned stream running on a late start.
        let deadline = Instant::now() + Duration::from_secs(25);
        let fps = options.fps;
        let target = options.target;
        if let Some(studio) = &options.studio {
            anyhow::ensure!(super::supports_studio_recording(), "Studio requires macOS 15 or later");
            studio.validate(target).map_err(|msg| anyhow!(msg))?;
        }
        let settings = options.studio.as_ref().cloned().unwrap_or_default();
        let content = SCShareableContent::get().map_err(|e| anyhow::anyhow!("SCShareableContent::get failed: {e}"))?;
        let mut application = None;
        let (filter, mut privacy, display_frame) = match target {
            VideoTarget::Window { window_id, pid } => {
                let window = content
                    .windows()
                    .into_iter()
                    .find(|w| {
                        w.window_id() == window_id && w.owning_application().is_some_and(|app| app.process_id() == pid)
                    })
                    .ok_or_else(|| anyhow::anyhow!("recording window {window_id} for pid {pid} unavailable"))?;
                if settings.application_audio {
                    let app = window
                        .owning_application()
                        .ok_or_else(|| anyhow!("missing application audio owner"))?;
                    anyhow::ensure!(app.process_id() == pid, "application audio owner changed");
                    application = Some(ApplicationAudio::new(
                        window_id,
                        pid,
                        app.application_name(),
                        app.bundle_identifier(),
                    ));
                }
                (
                    SCContentFilter::create().with_window(&window).build(),
                    CapturePrivacy::window(window_id, Some(i64::from(pid))),
                    None,
                )
            }
            VideoTarget::Display { display_id } => {
                let (filter, rect) = build_recording_display_filter(
                    &content,
                    display_id,
                    true,
                    &global_blackout_masker().config(),
                    &settings.excluded_window_ids,
                )?;
                (
                    filter,
                    CapturePrivacy::display(
                        display_id,
                        (rect.origin.x, rect.origin.y, rect.size.width, rect.size.height),
                    ),
                    Some(rect),
                )
            }
        };
        // SCK's sourceRect is in display-local logical points, while blocked-app
        // projection and the display-change guard need the global display frame.
        let rect = display_frame.unwrap_or_else(|| filter.content_rect());
        let scale = f64::from(filter.point_pixel_scale());
        let full_pixels = recording_size(rect.size.width, rect.size.height, scale)?;
        let mut source_rect = None;
        let (pixel_width, pixel_height) =
            if let (VideoTarget::Display { display_id }, Some(r)) = (target, settings.region) {
                let region = CGRect::new(f64::from(r.x), f64::from(r.y), f64::from(r.width), f64::from(r.height));
                anyhow::ensure!(
                    region.origin.x + region.size.width <= rect.size.width
                        && region.origin.y + region.size.height <= rect.size.height,
                    "recording region is outside selected display"
                );
                source_rect = Some(region);
                privacy = CapturePrivacy::display(
                    display_id,
                    (
                        rect.origin.x + region.origin.x,
                        rect.origin.y + region.origin.y,
                        region.size.width,
                        region.size.height,
                    ),
                );
                privacy.display_crop = Some(DisplayCrop {
                    full_pixels,
                    source_pixels: (
                        region.origin.x * scale,
                        region.origin.y * scale,
                        region.size.width * scale,
                        region.size.height * scale,
                    ),
                });
                recording_size(region.size.width, region.size.height, scale)?
            } else {
                full_pixels
            };
        // A second 30 Hz timer in SCK drifts against window updates. Take
        // window changes at source cadence and pace once using their PTS.
        // Keep the lower capture budget for 30 FPS full displays.
        let native_cadence = fps >= 60 || matches!(target, VideoTarget::Window { .. });
        let frame_interval = if native_cadence {
            CMTime::new(0, 1)
        } else {
            CMTime::new(1, fps as i32)
        };
        let mut config = SCStreamConfiguration::new()
            .with_width(pixel_width)
            .with_height(pixel_height)
            .with_pixel_format(PixelFormat::YCbCr_420f)
            .with_color_space_name("kCGColorSpaceSRGB")
            .with_color_matrix("ITU_R_709_2")
            .with_capture_resolution_type(SCCaptureResolutionType::Best)
            // Leave room for the writer's pending image, the deferred
            // change and frames still in flight in the hardware encoder.
            .with_queue_depth(if native_cadence { 6 } else { 4 })
            .with_minimum_frame_interval(&frame_interval)
            .with_shows_cursor(!settings.hide_cursor);
        if let Some(crop) = source_rect {
            config = config.with_source_rect(crop);
        }
        if settings.microphone {
            config = config.with_captures_microphone(true);
        }
        if settings.system_audio || settings.application_audio {
            config = config
                .with_captures_audio(true)
                .with_sample_rate(48000)
                .with_channel_count(2)
                .with_excludes_current_process_audio(true);
        }
        if matches!(target, VideoTarget::Window { .. }) {
            config = config
                .with_ignores_shadows_single_window(true)
                .with_should_be_opaque(true);
        }

        check_start_deadline(deadline)?;
        let studio = options
            .studio
            .as_ref()
            .map(|s| {
                Studio::prepare(
                    output_path,
                    s.clone(),
                    target,
                    rect,
                    (pixel_width, pixel_height),
                    application,
                )
            })
            .transpose()?;
        if let Some(s) = &studio {
            s.verify_scope()?;
        } else {
            super::prepare_output(output_path)?;
        }
        let (tx, rx) = mpsc::channel();
        let writer = Writer::new(output_path, pixel_width, pixel_height, options)?;
        let monitoring = studio.is_some();
        let mut state = Capture::new(writer, fps, tx, privacy);
        state.studio = studio;
        let capture = Arc::new(Mutex::new(Some(state)));
        let errors = capture.clone();
        let mut stream = SCStream::new_with_delegate(
            &filter,
            &config,
            ErrorHandler::new(move |error| {
                if let Some(active) = errors.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                    active.fail(format!("recording stream failed: {error}"));
                }
            }),
        );
        let frames = capture.clone();
        stream
            .add_output_handler(
                move |sample: CMSampleBuffer, ty: SCStreamOutputType| {
                    if matches!(ty, SCStreamOutputType::Screen) {
                        if let Some(active) = frames.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                            active.receive(sample);
                        }
                    }
                },
                SCStreamOutputType::Screen,
            )
            .ok_or_else(|| anyhow!("cannot attach screen recorder"))?;
        for (enabled, kind) in [
            (settings.microphone, SCStreamOutputType::Microphone),
            (
                settings.system_audio || settings.application_audio,
                SCStreamOutputType::Audio,
            ),
        ] {
            if !enabled {
                continue;
            }
            let audio = capture.clone();
            stream
                .add_output_handler(
                    move |sample: CMSampleBuffer, ty: SCStreamOutputType| {
                        if let Some(active) = audio.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                            active.audio(&sample, ty);
                        }
                    },
                    kind,
                )
                .ok_or_else(|| anyhow!("cannot attach requested audio output"))?;
        }
        check_start_deadline(deadline)?;
        stream
            .start_capture()
            .map_err(|e| anyhow!("cannot start recording: {e}"))?;
        if let Err(err) = wait_for_first_frame(rx, deadline) {
            capture.lock().unwrap_or_else(|e| e.into_inner()).take();
            let _ = stream.stop_capture();
            return Err(err);
        }
        let stream = Arc::new(stream);
        let watchdog = if monitoring {
            match Watchdog::start(stream.clone(), capture.clone(), target) {
                Ok(guard) => Some(guard),
                Err(err) => {
                    let _ = stream.stop_capture();
                    return Err(err);
                }
            }
        } else {
            None
        };
        Ok(Self {
            stream,
            watchdog,
            output_path: output_path.to_owned(),
            capture,
        })
    }
}

impl VideoBackend for TargetedRecording {
    fn stop(self: Box<Self>) -> Result<VideoMetadata> {
        self.stop_with_stats().map(|(metadata, _)| metadata)
    }

    fn stop_with_stats(self: Box<Self>) -> Result<(VideoMetadata, Option<VideoStats>)> {
        let stopped_at = Instant::now();
        drop(self.watchdog);
        let cursor = {
            let mut active = self.capture.lock().unwrap_or_else(|e| e.into_inner());
            active
                .as_mut()
                .and_then(|c| c.studio.as_mut())
                .map(Studio::stop_cursor)
                .transpose()
        };
        let stopped = self.stream.stop_capture();
        // Take exclusive ownership before finalization. Late callbacks only see None.
        let mut capture = self
            .capture
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| anyhow!("recording is already stopped"))?;
        if let Some(error) = capture
            .error
            .take()
            .or_else(|| stopped.err().map(|err| format!("cannot stop recording: {err}")))
        {
            if let Err(err) = capture.writer.finish_interrupted() {
                tracing::warn!(target: "recording", %err, "could not finalize interrupted recording");
            }
            anyhow::bail!(error);
        }
        let (_, start) = capture.origin.ok_or_else(|| anyhow!("no frames to finalize"))?;
        let elapsed = stopped_at.saturating_duration_since(start);
        capture.flush_deferred(elapsed.as_secs_f64())?;
        let (stats, duration) = capture.writer.finish(elapsed, capture.source_frames)?;
        if let Some(studio) = capture.studio {
            studio.finish(duration, cursor?.unwrap_or(0))?;
        }
        Ok((
            VideoMetadata {
                path: self.output_path,
                duration_ms: duration.as_millis() as u64,
                finalized: true,
            },
            Some(stats),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_to_record_a_surface_from_an_outdated_privacy_generation() {
        let pool = screencapturekit::CVPixelBufferPool::create(64, 64, u32::from_be_bytes(*b"420f"), 2).unwrap();
        let buffer = super::super::tests::test_frame(&pool, 0);
        let protection = CapturePrivacy::display(1, (0.0, 0.0, 64.0, 64.0));
        let generation = blackout_generation();
        assert!(protection.protect(&buffer, generation));
        assert!(!protection.protect(&buffer, generation.wrapping_sub(1)));
    }

    #[test]
    fn late_display_response_cannot_enable_recording_after_timeout() {
        let expired = Instant::now();
        let (tx, rx) = mpsc::channel();
        tx.send(Ok(())).unwrap();
        assert!(wait_for_first_frame(rx, expired).is_err());

        let (tx, rx) = mpsc::channel();
        tx.send(Err(anyhow!("target disappeared"))).unwrap();
        let err = wait_for_first_frame(rx, Instant::now() + Duration::from_secs(5)).unwrap_err();
        assert_eq!(err.to_string(), "target disappeared");
    }

    #[test]
    fn chooses_even_backing_pixels_without_truncating_the_content() {
        assert_eq!(recording_size(1280.0, 720.0, 2.0).unwrap(), (2560, 1440));
        assert_eq!(recording_size(1511.0, 949.0, 1.0).unwrap(), (1512, 950));
        assert_eq!(recording_size(2560.0, 1440.0, 2.0).unwrap(), (5120, 2880));
        for invalid in [f64::NAN, f64::INFINITY, -1.0, 0.0, 32768.0] {
            assert!(recording_size(invalid, 720.0, 2.0).is_err());
            assert!(recording_size(1280.0, 720.0, invalid).is_err());
        }
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn preserves_early_window_changes_across_jitter_and_stop() {
        use ramulus_computer_core::video::{VideoCodec, VideoQuality};

        let dir = tempfile::tempdir().unwrap();
        let options = VideoOptions {
            target: VideoTarget::Window { window_id: 1, pid: 1 },
            fps: 30,
            codec: VideoCodec::H264,
            quality: VideoQuality::High,
            studio: None,
        };
        let writer = Writer::new(&dir.path().join("jitter.mp4"), 512, 512, options).unwrap();
        let (tx, rx) = mpsc::channel();
        let mut capture = Capture::new(writer, 30, tx, CapturePrivacy::window(1, Some(1)));
        let pool = screencapturekit::CVPixelBufferPool::create(512, 512, u32::from_be_bytes(*b"420f"), 6).unwrap();
        // Changes arrive one 120 Hz refresh early. Keep only the latest
        // change for each slot, including the one just before stop.
        for (index, ms) in [0, 8, 25, 58, 92].into_iter().enumerate() {
            let buffer = super::super::tests::test_frame(&pool, index);
            let sample =
                CMSampleBuffer::create_for_image_buffer(&buffer, CMTime::new(ms, 1000), CMTime::new(8, 1000)).unwrap();
            capture.receive(sample);
        }
        rx.try_recv().unwrap().unwrap();
        assert!(capture.error.is_none(), "{:?}", capture.error);
        let elapsed = Duration::from_millis(125);
        capture.flush_deferred(elapsed.as_secs_f64()).unwrap();
        let (stats, _) = capture.writer.finish(elapsed, capture.source_frames).unwrap();
        assert_eq!(stats.source_frames, 5);
        assert_eq!(stats.frames, 4);
        assert_eq!(stats.dropped_frames, 0);
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn encodes_motion_at_high_cadence() {
        use ramulus_computer_core::video::{VideoCodec, VideoQuality};

        let dir = tempfile::tempdir().unwrap();
        for (codec, fps) in [(VideoCodec::H264, 30), (VideoCodec::H264, 60), (VideoCodec::Hevc, 120)] {
            let path = dir.path().join(format!("motion-{fps}.mp4"));
            let options = VideoOptions {
                target: VideoTarget::Display { display_id: 1 },
                fps,
                codec,
                quality: VideoQuality::High,
                studio: None,
            };
            let writer = Writer::new(&path, 1920, 1080, options).unwrap();
            let (tx, rx) = mpsc::channel();
            let mut capture = Capture::new(writer, fps, tx, CapturePrivacy::display(1, (0.0, 0.0, 1920.0, 1080.0)));
            // Use the same bi-planar, full-range buffers as ScreenCaptureKit.
            let pool =
                screencapturekit::CVPixelBufferPool::create(1920, 1080, u32::from_be_bytes(*b"420f"), 6).unwrap();
            let start = Instant::now();
            // Feed 120 Hz into each profile, including a non-zero clock origin.
            for n in 0..240 {
                let seconds = f64::from(n) / 120.0;
                std::thread::sleep(Duration::from_secs_f64(seconds).saturating_sub(start.elapsed()));
                let buffer = super::super::tests::test_frame(&pool, n as usize);
                let sample = CMSampleBuffer::create_for_image_buffer(
                    &buffer,
                    CMTime::new(12_000 + i64::from(n), 120),
                    CMTime::new(1, 120),
                )
                .unwrap();
                capture.receive(sample);
            }
            rx.try_recv().unwrap().unwrap();
            assert!(capture.error.is_none(), "{:?}", capture.error);
            capture.flush_deferred(2.0).unwrap();
            let (stats, _) = capture
                .writer
                .finish(Duration::from_secs(2), capture.source_frames)
                .unwrap();
            assert_eq!(stats.source_frames, 240);
            assert!(stats.frames <= u64::from(fps) * 2);
            eprintln!("{stats:?}");
            assert!(path.metadata().unwrap().len() > 1024);
            assert!(stats.average_fps >= f64::from(fps) * 0.95);
        }
    }
}
