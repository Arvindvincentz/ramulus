// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! AVFoundation MP4 output for ScreenCaptureKit's native CVPixelBuffers.
//! Unlike SCRecordingOutput this exposes the encoder bitrate and source
//! cadence, and lets us report frame counts without decoding the movie.

use std::path::Path;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, ensure, Result};
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send, Encode, Encoding};
use objc2_foundation::{NSDictionary, NSError, NSNumber, NSObject, NSString, NSURL};
use ramulus_computer_core::video::{VideoCodec, VideoOptions, VideoQuality, VideoStats};
use screencapturekit::prelude::{CMSampleBuffer, CMSampleBufferExt, CMTime};
use screencapturekit::CVPixelBuffer;

#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVMediaTypeVideo: &'static NSString;
    static AVFileTypeMPEG4: &'static NSString;
    static AVVideoCodecKey: &'static NSString;
    static AVVideoCodecTypeH264: &'static NSString;
    static AVVideoCodecTypeHEVC: &'static NSString;
    static AVVideoWidthKey: &'static NSString;
    static AVVideoHeightKey: &'static NSString;
    static AVVideoCompressionPropertiesKey: &'static NSString;
    static AVVideoAverageBitRateKey: &'static NSString;
    static AVVideoExpectedSourceFrameRateKey: &'static NSString;
    static AVVideoMaxKeyFrameIntervalKey: &'static NSString;
    static AVVideoAllowFrameReorderingKey: &'static NSString;
}

// SAFETY: The underlying repr(C) types match CMTime.h, CMSampleBuffer.h and CVBuffer.h.
// The sample remains owned by the caller until append returns.
#[repr(transparent)]
#[derive(Clone, Copy)]
struct MediaTime(CMTime);
unsafe impl Encode for MediaTime {
    const ENCODING: Encoding = Encoding::Struct("?", &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING]);
}

#[repr(transparent)]
#[derive(Clone, Copy)]
struct SampleRef(*mut std::ffi::c_void);
unsafe impl Encode for SampleRef {
    const ENCODING: Encoding = Encoding::Pointer(&Encoding::Struct("opaqueCMSampleBuffer", &[]));
}

#[repr(transparent)]
#[derive(Clone, Copy)]
struct PixelRef(*mut std::ffi::c_void);
unsafe impl Encode for PixelRef {
    const ENCODING: Encoding = Encoding::Pointer(&Encoding::Struct("__CVBuffer", &[]));
}

fn media_time(seconds: f64) -> MediaTime {
    const TIMESCALE: i32 = 60_000;
    MediaTime(CMTime::new((seconds * f64::from(TIMESCALE)).round() as i64, TIMESCALE))
}

fn target_bitrate(width: u32, height: u32, options: &VideoOptions) -> u32 {
    // Bits per pixel per frame, in hundredths. Preserve text detail during
    // scrolling while bounding memory/disk bandwidth on very large displays.
    let rate = match (options.codec, options.quality) {
        (VideoCodec::H264, VideoQuality::Standard) => 9,
        (VideoCodec::H264, VideoQuality::High) => 20,
        (VideoCodec::Hevc, VideoQuality::Standard) => 6,
        (VideoCodec::Hevc, VideoQuality::High) => 14,
    };
    let pixels = u64::from(width) * u64::from(height);
    (pixels * u64::from(options.fps) * rate / 100).clamp(1_000_000, 160_000_000) as u32
}

/// All access is serialized by the stream callback mutex until stop takes
/// exclusive ownership. AVAssetWriter does not require main-thread affinity.
pub(super) struct Writer {
    writer: Retained<AnyObject>,
    input: Retained<AnyObject>,
    adaptor: Retained<AnyObject>,
    stats: VideoStats,
    // Keep one frame until its real duration is known, including idle time.
    pending: Option<(CVPixelBuffer, f64)>,
}

// SAFETY: See above. The handles never escape and Writer is not Sync.
unsafe impl Send for Writer {}

fn writer_error(writer: &AnyObject) -> anyhow::Error {
    let err: Option<Retained<NSError>> = unsafe { msg_send![writer, error] };
    anyhow!("AVAssetWriter failed: {err:?}")
}

impl Writer {
    pub(super) fn new(path: &Path, width: u32, height: u32, options: VideoOptions) -> Result<Self> {
        let bitrate = target_bitrate(width, height, &options);
        let path = NSString::from_str(path.to_str().ok_or_else(|| anyhow!("invalid MP4 path"))?);
        // SAFETY: AVFoundation keys are framework-owned NSString constants.
        // Objects used by the capture callback are retained for its lifetime.
        unsafe {
            let codec = match options.codec {
                VideoCodec::H264 => AVVideoCodecTypeH264,
                VideoCodec::Hevc => AVVideoCodecTypeHEVC,
            };
            let compression = NSDictionary::from_retained_objects(
                &[
                    AVVideoAverageBitRateKey,
                    AVVideoExpectedSourceFrameRateKey,
                    AVVideoMaxKeyFrameIntervalKey,
                    AVVideoAllowFrameReorderingKey,
                ],
                &[
                    NSNumber::new_u32(bitrate),
                    NSNumber::new_u32(options.fps),
                    NSNumber::new_u32(options.fps * 2),
                    NSNumber::new_bool(false),
                ],
            );
            let settings = NSDictionary::<NSString, NSObject>::from_retained_objects(
                &[
                    AVVideoCodecKey,
                    AVVideoWidthKey,
                    AVVideoHeightKey,
                    AVVideoCompressionPropertiesKey,
                ],
                &[
                    Retained::retain((codec as *const NSString).cast_mut().cast::<NSObject>())
                        .expect("AVFoundation codec constant"),
                    NSNumber::new_u32(width).into_super().into_super(),
                    NSNumber::new_u32(height).into_super().into_super(),
                    compression.into_super(),
                ],
            );
            let url = NSURL::fileURLWithPath(&path);
            let mut error: *mut NSError = std::ptr::null_mut();
            let writer: Option<Retained<AnyObject>> = msg_send![
                msg_send![class!(AVAssetWriter), alloc],
                initWithURL: &*url, fileType: AVFileTypeMPEG4, error: &mut error as *mut _
            ];
            let writer = writer.ok_or_else(|| anyhow!("cannot create MP4 writer: {:?}", error.as_ref()))?;
            let supported: bool =
                msg_send![&*writer, canApplyOutputSettings: &*settings, forMediaType: AVMediaTypeVideo];
            ensure!(
                supported,
                "unsupported {:?} MP4 configuration: {width}x{height} at {} FPS",
                options.codec,
                options.fps
            );
            let input: Retained<AnyObject> = msg_send![class!(AVAssetWriterInput),
                assetWriterInputWithMediaType: AVMediaTypeVideo, outputSettings: &*settings];
            let _: () = msg_send![&*input, setExpectsMediaDataInRealTime: true];
            let _: () = msg_send![&*input, setMediaTimeScale: 60_000i32];
            let adaptor: Retained<AnyObject> = msg_send![class!(AVAssetWriterInputPixelBufferAdaptor),
                assetWriterInputPixelBufferAdaptorWithAssetWriterInput: &*input,
                sourcePixelBufferAttributes: std::ptr::null::<AnyObject>()];
            let can_add: bool = msg_send![&*writer, canAddInput: &*input];
            ensure!(can_add, "cannot add video input to MP4");
            let _: () = msg_send![&*writer, addInput: &*input];
            let _: () = msg_send![&*writer, setMovieFragmentInterval: media_time(2.0)];
            let _: () = msg_send![&*writer, setInitialMovieFragmentInterval: media_time(1.0)];
            let started: bool = msg_send![&*writer, startWriting];
            if !started {
                return Err(writer_error(&writer));
            }
            let _: () = msg_send![&*writer, startSessionAtSourceTime: media_time(0.0)];
            Ok(Self {
                writer,
                input,
                adaptor,
                stats: VideoStats {
                    width,
                    height,
                    target_fps: options.fps,
                    codec: options.codec,
                    quality: options.quality,
                    target_bitrate: bitrate,
                    source_frames: 0,
                    frames: 0,
                    average_fps: 0.0,
                    dropped_frames: 0,
                },
                pending: None,
            })
        }
    }

    pub(super) fn push(&mut self, buffer: CVPixelBuffer, seconds: f64) -> Result<()> {
        ensure!(seconds.is_finite() && seconds >= 0.0, "invalid sample timestamp");
        if let Some((_, last)) = &self.pending {
            if seconds <= *last {
                return Ok(());
            }
            if !self.ready()? {
                self.stats.dropped_frames += 1;
                return Ok(());
            }
            // The next timestamp defines the previous frame's duration, so
            // forward the native pixel buffer without creating sample metadata.
            let (frame, pts) = self.pending.take().unwrap();
            let appended: bool = unsafe {
                msg_send![&*self.adaptor,
                appendPixelBuffer: PixelRef(frame.as_ptr()), withPresentationTime: media_time(pts)]
            };
            if !appended {
                return Err(writer_error(&self.writer));
            }
            self.stats.frames += 1;
        }
        self.pending = Some((buffer, seconds));
        Ok(())
    }

    fn ensure_writing(&self) -> Result<()> {
        let status: isize = unsafe { msg_send![&*self.writer, status] };
        if status != 1 {
            return Err(writer_error(&self.writer));
        }
        Ok(())
    }

    fn ready(&self) -> Result<bool> {
        self.ensure_writing()?;
        Ok(unsafe { msg_send![&*self.input, isReadyForMoreMediaData] })
    }

    fn write_final_frame(&mut self, end: f64) -> Result<()> {
        let (buffer, pts) = self.pending.take().ok_or_else(|| anyhow!("missing recording frame"))?;
        // AVAssetWriter would otherwise infer the last sample's duration from
        // its predecessor, truncating stationary screens to a few milliseconds.
        let sample = CMSampleBuffer::create_for_image_buffer(&buffer, media_time(pts).0, media_time(end - pts).0)
            .map_err(|status| anyhow!("cannot time recording frame: {status}"))?;
        // SAFETY: The sample owns its image buffer until append returns.
        let appended: bool = unsafe { msg_send![&*self.input, appendSampleBuffer: SampleRef(sample.as_ptr())] };
        if !appended {
            return Err(writer_error(&self.writer));
        }
        self.stats.frames += 1;
        Ok(())
    }

    pub(super) fn finish(mut self, elapsed: Duration, source_frames: u64) -> Result<(VideoStats, Duration)> {
        let Some((_, last_pts)) = &self.pending else {
            bail!("no frames received from the recording target");
        };
        let end = elapsed
            .as_secs_f64()
            .max(last_pts + 1.0 / f64::from(self.stats.target_fps));
        let deadline = Instant::now() + Duration::from_secs(1);
        while !self.ready()? {
            ensure!(Instant::now() < deadline, "MP4 encoder stalled on final frame");
            std::thread::sleep(Duration::from_millis(2));
        }
        self.write_final_frame(end)?;
        unsafe {
            let _: () = msg_send![&*self.writer, endSessionAtSourceTime: media_time(end)];
        }
        self.complete()?;
        self.stats.source_frames = source_frames;
        self.stats.average_fps = self.stats.frames as f64 / end;
        Ok((self.stats, Duration::from_secs_f64(end)))
    }

    pub(super) fn finish_interrupted(self) -> Result<()> {
        if self.stats.frames > 0 {
            self.ensure_writing()?;
            self.complete()?;
        }
        Ok(())
    }

    fn complete(&self) -> Result<()> {
        let (tx, rx) = mpsc::channel();
        let done = RcBlock::new(move || {
            let _ = tx.send(());
        });
        unsafe {
            let _: () = msg_send![&*self.input, markAsFinished];
            let _: () = msg_send![&*self.writer, finishWritingWithCompletionHandler: &*done];
        }
        rx.recv_timeout(super::FINISH_TIMEOUT)
            .map_err(|_| anyhow!("MP4 finalization timed out"))?;
        let status: isize = unsafe { msg_send![&*self.writer, status] };
        if status != 2 {
            return Err(writer_error(&self.writer));
        }
        Ok(())
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        // A failed stream startup or a lost target must not leave an encoder running.
        unsafe {
            let status: isize = msg_send![&*self.writer, status];
            if status == 1 {
                let _: () = msg_send![&*self.writer, cancelWriting];
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ramulus_computer_core::video::VideoTarget;

    fn options(fps: u32, codec: VideoCodec) -> VideoOptions {
        VideoOptions {
            target: VideoTarget::Display { display_id: 1 },
            fps,
            codec,
            quality: VideoQuality::High,
            studio: None,
        }
    }

    #[test]
    fn high_quality_scales_with_pixels_and_motion_and_has_a_ceiling() {
        for codec in [VideoCodec::Hevc, VideoCodec::H264] {
            let high = options(60, codec);
            let standard = VideoOptions {
                quality: VideoQuality::Standard,
                ..high.clone()
            };
            let rate = target_bitrate(1920, 1080, &high);
            assert!(rate > target_bitrate(1920, 1080, &standard));
            assert_eq!(target_bitrate(1920, 1080, &options(120, codec)), 2 * rate);
            assert_eq!(target_bitrate(3840, 2160, &high), 4 * rate);
            assert_eq!(target_bitrate(7680, 4320, &options(120, codec)), 160_000_000);
        }
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn interrupted_recording_has_readable_fragments_before_stop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("capture.mp4");
        let snapshot = dir.path().join("partial.mp4");
        let mut writer = Writer::new(&path, 512, 512, options(30, VideoCodec::H264)).unwrap();
        let pool = screencapturekit::CVPixelBufferPool::create(512, 512, u32::from_be_bytes(*b"420f"), 3).unwrap();
        for index in 0..180 {
            writer
                .push(super::super::tests::test_frame(&pool, index % 64), index as f64 / 30.0)
                .unwrap();
            std::thread::sleep(Duration::from_millis(5));
        }
        std::fs::copy(&path, &snapshot).unwrap();
        writer.finish_interrupted().unwrap();
        assert!(asset_duration(&snapshot) >= 1.0);
        assert!(asset_duration(&path) > asset_duration(&snapshot));
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn static_recording_preserves_the_entire_pause() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("still.mp4");
        let mut writer = Writer::new(&path, 512, 512, options(60, VideoCodec::H264)).unwrap();
        let pool = screencapturekit::CVPixelBufferPool::create(512, 512, u32::from_be_bytes(*b"420f"), 1).unwrap();
        let buffer = super::super::tests::test_frame(&pool, 0);
        writer.push(buffer, 0.0).unwrap();
        let (stats, _) = writer.finish(Duration::from_secs(3), 1).unwrap();
        assert_eq!(stats.frames, 1);
        assert!((asset_duration(&path) - 3.0).abs() < 0.005);
    }

    fn asset_duration(path: &Path) -> f64 {
        let path = NSString::from_str(path.to_str().unwrap());
        let duration: MediaTime = unsafe {
            let url = NSURL::fileURLWithPath(&path);
            let asset: Retained<AnyObject> =
                msg_send![class!(AVURLAsset), URLAssetWithURL: &*url, options: std::ptr::null::<AnyObject>()];
            msg_send![&*asset, duration]
        };
        duration.0.as_seconds().unwrap()
    }
}
