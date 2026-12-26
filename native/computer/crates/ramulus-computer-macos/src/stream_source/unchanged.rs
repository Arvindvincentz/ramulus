// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! ScreenCaptureKit can send a complete surface every refresh for an unchanged
//! window. Only skip a paced sample when all visible, already masked bytes match.
//! Damage hints and sparse vision hashes alone can miss caret or chroma changes.

use std::time::{Duration, Instant};

use screencapturekit::CVPixelBuffer;

use super::WindowSample;

#[derive(Default)]
pub(super) struct UnchangedFrames {
    reference: Option<WindowSample>,
    probe_after: Option<Instant>,
}

impl UnchangedFrames {
    /// Keep at most one surface per rendition. During motion leave the GPU path
    /// alone between probes. While quiet, test every candidate so the first
    /// changed frame goes through without waiting for an idle timer.
    pub(super) fn skip(&mut self, sample: &WindowSample, now: Instant, required: bool) -> bool {
        if required {
            *self = Self::default();
        }
        if self.probe_after.is_some_and(|deadline| now < deadline) {
            return false;
        }
        let previous = self.reference.replace(sample.clone());
        let Some(previous) = previous else {
            return false;
        };
        if previous.geometry_epoch == sample.geometry_epoch
            && previous.blackout_gen == sample.blackout_gen
            && same_pixels(&previous.buffer, &sample.buffer)
        {
            return true;
        }
        self.reference = None;
        self.probe_after = Some(now + Duration::from_millis(80));
        false
    }
}

fn same_pixels(a: &CVPixelBuffer, b: &CVPixelBuffer) -> bool {
    let format = a.pixel_format();
    let width = a.width();
    let height = a.height();
    if width == 0 || height == 0 || format != b.pixel_format() || width != b.width() || height != b.height() {
        return false;
    }
    let (Ok(a), Ok(b)) = (a.lock_read_only(), b.lock_read_only()) else {
        return false;
    };
    if format == u32::from_be_bytes(*b"BGRA") && a.plane_count() == 0 && b.plane_count() == 0 {
        return rows_match(
            a.as_slice(),
            a.bytes_per_row(),
            b.as_slice(),
            b.bytes_per_row(),
            width * 4,
            height,
        );
    }
    if format != super::K_CV_PIXEL_FORMAT_420F || a.plane_count() != 2 || b.plane_count() != 2 {
        return false;
    }
    for (plane, bytes, rows) in [(0, width, height), (1, width.div_ceil(2) * 2, height.div_ceil(2))] {
        let (Some(left), Some(right)) = (a.plane_data(plane), b.plane_data(plane)) else {
            return false;
        };
        if !rows_match(
            left,
            a.bytes_per_row_of_plane(plane),
            right,
            b.bytes_per_row_of_plane(plane),
            bytes,
            rows,
        ) {
            return false;
        }
    }
    true
}

fn rows_match(a: &[u8], stride_a: usize, b: &[u8], stride_b: usize, bytes: usize, height: usize) -> bool {
    if stride_a < bytes || stride_b < bytes || a.len() != stride_a * height || b.len() != stride_b * height {
        return false;
    }
    // Most surfaces have matching strides and padding. Use one vectorized comparison.
    if stride_a == stride_b && a == b {
        return true;
    }
    if stride_a == bytes && stride_b == bytes {
        return false;
    }
    a.chunks_exact(stride_a)
        .zip(b.chunks_exact(stride_b))
        .all(|(a, b)| a[..bytes] == b[..bytes])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stream_source::K_CV_PIXEL_FORMAT_420F;

    fn sample(format: u32) -> WindowSample {
        surface(format, 64, 48)
    }

    fn surface(format: u32, width: usize, height: usize) -> WindowSample {
        let buffer = CVPixelBuffer::create(width, height, format).unwrap();
        {
            let mut lock = buffer.lock_read_write().unwrap();
            if format == K_CV_PIXEL_FORMAT_420F {
                for i in 0..2 {
                    let len = lock.plane_data(i).unwrap().len();
                    // SAFETY: both lengths come from the locked, writable plane.
                    unsafe { lock.base_address_of_plane_mut(i).unwrap().write_bytes(128, len) };
                }
            } else {
                lock.as_slice_mut().unwrap().fill(128);
            }
        }
        WindowSample {
            buffer,
            geometry_epoch: 1,
            blackout_gen: 1,
            capture_ts_us: 0,
        }
    }

    #[test]
    fn skips_static_frames_but_wakes_for_single_pixels_privacy_geometry_and_keyframes() {
        for format in [K_CV_PIXEL_FORMAT_420F, u32::from_be_bytes(*b"BGRA")] {
            let first = sample(format);
            let mut next = sample(format);
            let mut filter = UnchangedFrames::default();
            let now = Instant::now();
            assert!(!filter.skip(&first, now, false));
            for i in 1..=120 {
                next.capture_ts_us = i * 8_333;
                assert!(filter.skip(&next, now + Duration::from_micros(next.capture_ts_us), false));
            }
            let now = now + Duration::from_secs(1);
            assert!(!filter.skip(&next, now, true));
            next.geometry_epoch += 1;
            assert!(!filter.skip(&next, now, false));
            let now = now + Duration::from_millis(100);
            assert!(!filter.skip(&next, now, false));
            next.blackout_gen += 1;
            assert!(!filter.skip(&next, now, false));
            let now = now + Duration::from_millis(100);
            assert!(!filter.skip(&next, now, false));
            let changed = sample(format);
            {
                let mut lock = changed.buffer.lock_read_write().unwrap();
                if format == K_CV_PIXEL_FORMAT_420F {
                    let offset = 23 * lock.bytes_per_row_of_plane(1) + 63;
                    // SAFETY: last visible byte in the writable UV plane.
                    unsafe { lock.base_address_of_plane_mut(1).unwrap().add(offset).write(129) };
                } else {
                    let offset = 47 * lock.bytes_per_row() + 252;
                    lock.as_slice_mut().unwrap()[offset] = 129;
                }
            }
            assert!(!same_pixels(&next.buffer, &changed.buffer));
            let changed = WindowSample {
                buffer: changed.buffer,
                ..next.clone()
            };
            assert!(!filter.skip(&changed, now, false));
            assert!(filter.reference.is_none());
            assert!(!filter.skip(&next, now + Duration::from_millis(8), false));
            assert!(filter.reference.is_none());
        }
    }

    #[test]
    fn videotoolbox_skips_idle_duplicates_and_submits_every_changed_sample_at_120_hz() {
        use crate::stream_source::{EncodedCodec, PendingFrameMeta, PipelineState, VtEncoder};
        use std::sync::{atomic::Ordering, Arc};

        let (tx, mut rx) = tokio::sync::mpsc::channel(128);
        let pipeline = Arc::new(PipelineState::default());
        let mut encoder = VtEncoder::new(
            1280,
            864,
            EncodedCodec::H264AnnexB,
            12_000_000,
            120,
            false,
            tx,
            pipeline.clone(),
        )
        .unwrap();
        let a = surface(K_CV_PIXEL_FORMAT_420F, 1280, 864);
        let b = surface(K_CV_PIXEL_FORMAT_420F, 1280, 864);
        {
            let mut lock = b.buffer.lock_read_write().unwrap();
            // SAFETY: the first row of the writable Y plane contains 1280 visible bytes.
            unsafe { lock.base_address_of_plane_mut(0).unwrap().write_bytes(192, 1280) };
        }
        let mut send = |sample: &WindowSample, seq: u64, force: bool| {
            let pts = seq * 1_000_000 / 120;
            encoder
                .encode_live(
                    sample,
                    pts,
                    8_333,
                    force,
                    PendingFrameMeta {
                        width: 1280,
                        height: 864,
                        capture_ts_us: pts,
                        geometry_epoch: 1,
                        is_config_change: false,
                        submitted_at: Instant::now(),
                    },
                )
                .unwrap();
            // Bound hardware queue depth. This checks cadence and ordering,
            // independent of how quickly the test runner submits the samples.
            if seq % 8 == 7 {
                encoder.flush();
            }
        };
        send(&a, 0, true);
        for i in 1..=5 {
            send(&a, i, false);
        }
        assert_eq!(pipeline.submitted.load(Ordering::Relaxed), 1);
        send(&a, 6, true);
        for i in 7..127 {
            send(if i % 2 == 0 { &a } else { &b }, i, false);
        }
        encoder.flush();
        assert_eq!(pipeline.submitted.load(Ordering::Relaxed), 122);
        assert!(rx.try_recv().unwrap().is_keyframe);
        assert!(rx.try_recv().unwrap().is_keyframe);
        for i in 7..127 {
            assert_eq!(rx.try_recv().unwrap().capture_ts_us, i * 1_000_000 / 120);
        }
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn ignores_padding_but_never_suppresses_an_incomplete_surface() {
        assert!(rows_match(&[1, 2, 0, 3, 4, 0], 3, &[1, 2, 3, 4], 2, 2, 2));
        assert!(!rows_match(&[1, 2, 0, 3, 5, 0], 3, &[1, 2, 3, 4], 2, 2, 2));
        assert!(!rows_match(&[], 2, &[], 2, 2, 2));
        assert!(!same_pixels(
            &sample(K_CV_PIXEL_FORMAT_420F).buffer,
            &sample(u32::from_be_bytes(*b"BGRA")).buffer
        ));
    }
}
