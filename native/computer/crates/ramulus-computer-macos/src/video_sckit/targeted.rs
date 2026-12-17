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

use super::writer::Writer;
use crate::stream_source::{
    blackout_generation, build_display_content_filter, global_blackout_masker, CapturePacer, CapturePrivacy,
};

pub(super) struct TargetedRecording {
    stream: SCStream,
    output_path: PathBuf,
    capture: Arc<Mutex<Option<Capture>>>,
}

struct Capture {
    writer: Writer,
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
    // Preserve it if no newer frame arrived for the next time slot.
    fn flush_deferred(&mut self, until: f64) -> Result<()> {
        if let Some((buffer, deadline, generation)) = self.deferred.take() {
            if generation == blackout_generation()
                && until >= deadline + self.pacer.interval()
                && self.pacer.accepts(deadline)
            {
                self.writer.push(buffer, deadline)?;
            }
        }
        Ok(())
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
        let (start, _) = *self.origin.get_or_insert_with(|| (pts, Instant::now()));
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
        } else if let Some(first) = self.first_frame.take() {
            // The stream has produced an image and the writer owns the first frame.
            let _ = first.send(Ok(()));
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
        let content = SCShareableContent::get().map_err(|e| anyhow::anyhow!("SCShareableContent::get failed: {e}"))?;
        let (filter, privacy) = match target {
            VideoTarget::Window { window_id, pid } => {
                let window = content
                    .windows()
                    .into_iter()
                    .find(|w| {
                        w.window_id() == window_id && w.owning_application().is_some_and(|app| app.process_id() == pid)
                    })
                    .ok_or_else(|| anyhow::anyhow!("recording window {window_id} for pid {pid} unavailable"))?;
                (
                    SCContentFilter::create().with_window(&window).build(),
                    CapturePrivacy::window(window_id, Some(i64::from(pid))),
                )
            }
            VideoTarget::Display { display_id } => {
                let (filter, rect) =
                    build_display_content_filter(&content, display_id, true, &global_blackout_masker().config())?;
                (
                    filter,
                    CapturePrivacy::display(
                        display_id,
                        (rect.origin.x, rect.origin.y, rect.size.width, rect.size.height),
                    ),
                )
            }
        };
        let rect = filter.content_rect();
        let (pixel_width, pixel_height) =
            recording_size(rect.size.width, rect.size.height, f64::from(filter.point_pixel_scale()))?;
        // At high rates a minimum interval equal to the refresh period can
        // skip a refresh. Pace native timestamps just like the live viewer.
        let frame_interval = if fps >= 60 {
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
            .with_queue_depth(if fps >= 60 { 6 } else { 4 })
            .with_minimum_frame_interval(&frame_interval)
            .with_shows_cursor(true);
        if matches!(target, VideoTarget::Window { .. }) {
            config = config
                .with_ignores_shadows_single_window(true)
                .with_should_be_opaque(true);
        }

        check_start_deadline(deadline)?;
        super::prepare_output(output_path)?;
        let (tx, rx) = mpsc::channel();
        let writer = Writer::new(output_path, pixel_width, pixel_height, options)?;
        let capture = Arc::new(Mutex::new(Some(Capture::new(writer, fps, tx, privacy))));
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
        check_start_deadline(deadline)?;
        stream
            .start_capture()
            .map_err(|e| anyhow!("cannot start recording: {e}"))?;
        if let Err(err) = wait_for_first_frame(rx, deadline) {
            capture.lock().unwrap_or_else(|e| e.into_inner()).take();
            let _ = stream.stop_capture();
            return Err(err);
        }
        Ok(Self {
            stream,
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
        let stopped = self.stream.stop_capture();
        // Take exclusive ownership before finalization. Late callbacks only see None.
        let mut capture = self
            .capture
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| anyhow!("recording is already stopped"))?;
        if let Some(error) = capture.error {
            anyhow::bail!(error);
        }
        stopped.map_err(|e| anyhow!("cannot stop recording: {e}"))?;
        let (_, start) = capture.origin.ok_or_else(|| anyhow!("no frames to finalize"))?;
        let elapsed = stopped_at.saturating_duration_since(start);
        capture.flush_deferred(elapsed.as_secs_f64())?;
        let (stats, duration) = capture.writer.finish(elapsed, capture.source_frames)?;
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
    fn encodes_motion_at_high_cadence() {
        use ramulus_computer_core::video::{VideoCodec, VideoQuality};

        let dir = tempfile::tempdir().unwrap();
        for (codec, fps) in [(VideoCodec::H264, 60), (VideoCodec::Hevc, 120)] {
            let path = dir.path().join(format!("motion-{fps}.mp4"));
            let options = VideoOptions {
                target: VideoTarget::Display { display_id: 1 },
                fps,
                codec,
                quality: VideoQuality::High,
            };
            let writer = Writer::new(&path, 1920, 1080, options).unwrap();
            let (tx, rx) = mpsc::channel();
            let mut capture = Capture::new(writer, fps, tx, CapturePrivacy::display(1, (0.0, 0.0, 1920.0, 1080.0)));
            // Use the same bi-planar, full-range buffers as ScreenCaptureKit.
            let pool =
                screencapturekit::CVPixelBufferPool::create(1920, 1080, u32::from_be_bytes(*b"420f"), 6).unwrap();
            let start = Instant::now();
            // Feed 120 Hz into both profiles, including a non-zero clock origin.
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
