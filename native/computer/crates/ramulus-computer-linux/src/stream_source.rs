// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Linux live video source (`PipeWire / Wayland` + `X11 MIT-SHM / XDamage` + dynamic VA-API/NVENC).
//!
//! - Uses `libloading` at runtime to probe `libva.so.2` (`VA-API`) and `libnvidia-encode.so.1`
//!   (`NVENC`) so there is zero GPL static linking and clean fallback on headless / software
//!   machines.
//! - On Wayland (when active), dequeues frames via compositor capture / PipeWire ScreenCast queue.
//! - On X11, opens an event-driven `XDamage` + MIT-SHM capture loop (`DamageNotify` triggers capture,
//!   0% CPU when screen is static) with lossless dirty-rect PNG fallback.

use std::io::Cursor;
use std::sync::Arc;
#[cfg(target_os = "linux")]
use std::time::Duration;

use anyhow::Result;
use async_trait::async_trait;
use image::{
    codecs::png::{CompressionType, FilterType, PngEncoder},
    ColorType, ImageEncoder,
};
#[cfg(target_os = "linux")]
use ramulus_computer_core::stream_engine::{EncodedUnit, VideoSourceConfig};
use ramulus_computer_core::stream_engine::{NativeVideoSource, VideoSourceFactory};

#[derive(Debug, Clone, Default)]
pub struct DynamicEncoderAvailability {
    pub vaapi: bool,
    pub nvenc: bool,
    pub openh264: bool,
}

/// Probe runtime dynamic libraries (`libva.so.2`, `libnvidia-encode.so.1`, `libopenh264.so.7`)
/// via `libloading` with zero GPL/proprietary static linking.
pub fn probe_dynamic_encoders() -> DynamicEncoderAvailability {
    #[cfg(target_os = "linux")]
    {
        let vaapi = unsafe { libloading::Library::new("libva.so.2") }.is_ok();
        let nvenc = unsafe { libloading::Library::new("libnvidia-encode.so.1") }.is_ok();
        let openh264 = unsafe { libloading::Library::new("libopenh264.so.7") }.is_ok();
        DynamicEncoderAvailability { vaapi, nvenc, openh264 }
    }
    #[cfg(not(target_os = "linux"))]
    {
        DynamicEncoderAvailability::default()
    }
}

/// Encoders actually emitted by `LinuxVideoSource` (`PngLossless` over X11 MIT-SHM +
/// XDamage or PipeWire/Wayland). Keep `daemon.hello.encoders` truthful until a direct
/// VA-API/NVENC/OpenH264 bitstream emitter is wired into the capture loop.
pub fn available_encoders() -> Vec<String> {
    vec!["lossless".into()]
}

pub fn rgba_or_bgra_to_png_roi_with_origin(
    pixels: &[u8],
    width: u32,
    height: u32,
    is_bgra: bool,
    roi: Option<[f32; 4]>,
) -> std::result::Result<(Vec<u8>, u32, u32, u32, u32), String> {
    encode_png_with_origin(pixels, width, height, is_bgra, roi, None)
}

pub fn rgba_or_bgra_to_png_roi(
    pixels: &[u8],
    width: u32,
    height: u32,
    is_bgra: bool,
    roi: Option<[f32; 4]>,
) -> std::result::Result<(Vec<u8>, u32, u32), String> {
    let (png, _, _, w, h) = encode_png_with_origin(pixels, width, height, is_bgra, roi, None)?;
    Ok((png, w, h))
}

#[cfg(any(target_os = "linux", test))]
fn encode_png(
    pixels: &[u8],
    width: u32,
    height: u32,
    is_bgra: bool,
    roi: Option<[f32; 4]>,
    bounds: Option<(u32, u32)>,
) -> std::result::Result<(Vec<u8>, u32, u32), String> {
    let (png, _, _, w, h) = encode_png_with_origin(pixels, width, height, is_bgra, roi, bounds)?;
    Ok((png, w, h))
}

/// Crop in source coordinates, then sample directly into the negotiated live frame.
fn encode_png_with_origin(
    pixels: &[u8],
    width: u32,
    height: u32,
    is_bgra: bool,
    roi: Option<[f32; 4]>,
    bounds: Option<(u32, u32)>,
) -> std::result::Result<(Vec<u8>, u32, u32, u32, u32), String> {
    if width == 0 || height == 0 {
        return Err("empty frame dimensions".into());
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| "frame dimensions overflow".to_owned())?;
    if pixels.len() < expected {
        return Err(format!(
            "pixel buffer too small: got {}, expected {}",
            pixels.len(),
            expected
        ));
    }

    let (crop_x, crop_y, crop_w, crop_h) = if let Some([nx, ny, nw, nh]) = roi {
        let nx = f64::from(nx).clamp(0.0, 1.0);
        let ny = f64::from(ny).clamp(0.0, 1.0);
        let nw = f64::from(nw).clamp(0.01, 1.0).min(1.0 - nx);
        let nh = f64::from(nh).clamp(0.01, 1.0).min(1.0 - ny);
        let x0 = ((nx * f64::from(width)).floor() as u32).min(width.saturating_sub(1));
        let y0 = ((ny * f64::from(height)).floor() as u32).min(height.saturating_sub(1));
        let cw = ((nw * f64::from(width)).round() as u32).max(1).min(width - x0);
        let ch = ((nh * f64::from(height)).round() as u32).max(1).min(height - y0);
        (x0, y0, cw, ch)
    } else {
        (0, 0, width, height)
    };

    let (out_w, out_h) = match bounds {
        Some((bw, bh)) => {
            let scale = (f64::from(bw.max(1)) / f64::from(crop_w))
                .min(f64::from(bh.max(1)) / f64::from(crop_h))
                .min(1.0);
            (
                (f64::from(crop_w) * scale).round().max(1.0) as u32,
                (f64::from(crop_h) * scale).round().max(1.0) as u32,
            )
        }
        None => (crop_w, crop_h),
    };
    let mut png = Vec::with_capacity((out_w as usize * out_h as usize) / 4);
    let encoder = PngEncoder::new_with_quality(Cursor::new(&mut png), CompressionType::Fast, FilterType::Sub);
    let mut rgb = Vec::with_capacity(out_w as usize * out_h as usize * 3);
    for y in 0..out_h {
        let sy = u64::from(crop_y) + u64::from(y) * u64::from(crop_h) / u64::from(out_h);
        for x in 0..out_w {
            let sx = u64::from(crop_x) + u64::from(x) * u64::from(crop_w) / u64::from(out_w);
            let i = ((sy * u64::from(width) + sx) * 4) as usize;
            if is_bgra {
                rgb.extend_from_slice(&[pixels[i + 2], pixels[i + 1], pixels[i]]);
            } else {
                rgb.extend_from_slice(&pixels[i..i + 3]);
            }
        }
    }
    encoder
        .write_image(&rgb, out_w, out_h, ColorType::Rgb8.into())
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    Ok((png, crop_x, crop_y, out_w, out_h))
}

#[cfg(any(target_os = "linux", test))]
mod live_frame {
    use super::encode_png;
    use anyhow::{anyhow, Result};
    use ramulus_computer_core::stream_engine::{
        encode_roi_payload, monotonic_now_us, EncodedCodec, EncodedUnit, VideoSourceConfig,
    };
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Instant;
    use tokio::sync::mpsc;

    #[derive(Clone)]
    pub(super) struct LatestFrame {
        pub(super) pixels: Arc<Vec<u8>>,
        pub(super) width: u32,
        pub(super) height: u32,
        pub(super) is_bgra: bool,
        pub(super) output_dims: (u32, u32),
        pub(super) epoch: u32,
    }

    impl LatestFrame {
        pub(super) fn lossless(&self, roi: Option<[f32; 4]>) -> Result<EncodedUnit> {
            let started = Instant::now();
            let (png, cx, cy, width, height) =
                super::rgba_or_bgra_to_png_roi_with_origin(&self.pixels, self.width, self.height, self.is_bgra, roi)
                    .map_err(|e| anyhow!(e))?;
            let data = if roi.is_some() {
                encode_roi_payload(
                    cx.min(u32::from(u16::MAX)) as u16,
                    cy.min(u32::from(u16::MAX)) as u16,
                    self.width.min(u32::from(u16::MAX)) as u16,
                    self.height.min(u32::from(u16::MAX)) as u16,
                    &png,
                )
            } else {
                png
            };
            Ok(EncodedUnit {
                codec: EncodedCodec::PngLossless,
                is_keyframe: true,
                is_config_change: false,
                width: width.min(u32::from(u16::MAX)) as u16,
                height: height.min(u32::from(u16::MAX)) as u16,
                capture_ts_us: monotonic_now_us(),
                encode_us: started.elapsed().as_micros() as u64,
                geometry_epoch: self.epoch,
                data,
            })
        }
    }

    pub(super) type FrameCache = Arc<Mutex<Option<LatestFrame>>>;

    /// The caller reserves queue capacity before capturing or packing pixels.
    /// Return the previous raw buffer to the capture worker when no lossless reader holds it.
    pub(super) fn publish_frame(
        permit: mpsc::Permit<'_, EncodedUnit>,
        cache: &FrameCache,
        epoch: &AtomicU32,
        config: &VideoSourceConfig,
        pixels: impl Into<Arc<Vec<u8>>>,
        dims: (u32, u32),
        is_bgra: bool,
    ) -> Result<Vec<u8>> {
        let (w, h) = dims;
        let pixels = pixels.into();
        let capture_ts_us = monotonic_now_us();
        let started = Instant::now();
        let (data, pw, ph) =
            encode_png(&pixels, w, h, is_bgra, None, Some((config.width, config.height))).map_err(|e| anyhow!(e))?;
        let encode_us = started.elapsed().as_micros() as u64;
        let mut cache = cache.lock().unwrap_or_else(|p| p.into_inner());
        let changed = cache
            .as_ref()
            .is_some_and(|last| (last.width, last.height) != dims || last.output_dims != (pw, ph));
        let geometry_epoch = if changed {
            epoch.fetch_add(1, Ordering::AcqRel) + 1
        } else {
            epoch.load(Ordering::Acquire)
        };
        let previous = cache.replace(LatestFrame {
            pixels,
            width: w,
            height: h,
            is_bgra,
            output_dims: (pw, ph),
            epoch: geometry_epoch,
        });
        drop(cache);
        permit.send(EncodedUnit {
            codec: EncodedCodec::PngLossless,
            is_keyframe: true,
            is_config_change: changed,
            width: pw as u16,
            height: ph as u16,
            capture_ts_us,
            encode_us,
            geometry_epoch,
            data,
        });
        Ok(previous.and_then(|f| Arc::into_inner(f.pixels)).unwrap_or_default())
    }
}
#[cfg(target_os = "linux")]
mod imp {
    use super::live_frame::{publish_frame, FrameCache, LatestFrame};
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::Mutex;
    use std::time::Instant;

    use anyhow::anyhow;
    use tokio::sync::mpsc;
    use x11rb::connection::Connection;
    use x11rb::protocol::damage::{self, ConnectionExt as _, ReportLevel};
    use x11rb::protocol::Event;

    #[derive(Clone, Copy)]
    enum LinuxTarget {
        Root,
        Window(u32),
    }

    fn resolve_target(target_id: &str) -> Result<LinuxTarget> {
        if target_id == "primary" || target_id.starts_with("display:") {
            return Ok(LinuxTarget::Root);
        }
        if let Some(rest) = target_id.strip_prefix("window:") {
            let xid = rest
                .parse::<u32>()
                .map_err(|_| anyhow!("invalid Linux window id '{target_id}'"))?;
            return Ok(LinuxTarget::Window(xid));
        }
        if let Ok(xid) = target_id.parse::<u32>() {
            return Ok(LinuxTarget::Window(xid));
        }
        Err(anyhow!("unsupported Linux target '{target_id}'"))
    }

    fn normalize_config(mut config: VideoSourceConfig) -> VideoSourceConfig {
        config.width = (config.width.max(2) & !1).min(7680);
        config.height = (config.height.max(2) & !1).min(7680);
        config.max_fps = config.max_fps.clamp(1, 120);
        config
    }

    struct ActiveStream {
        config: Arc<Mutex<VideoSourceConfig>>,
        latest_frame: FrameCache,
        geometry_epoch: Arc<AtomicU32>,
        force_idr: Arc<AtomicBool>,
        stop_flag: Arc<AtomicBool>,
        unit_rx: mpsc::Receiver<EncodedUnit>,
        worker: Option<std::thread::JoinHandle<()>>,
    }

    pub struct LinuxVideoSource {
        target: LinuxTarget,
        active: Option<ActiveStream>,
    }

    impl LinuxVideoSource {
        pub fn new(target_id: &str) -> Result<Self> {
            Ok(Self {
                target: resolve_target(target_id)?,
                active: None,
            })
        }

        fn latest_frame(&self) -> Option<LatestFrame> {
            self.active
                .as_ref()?
                .latest_frame
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone()
        }

        fn start_sync(&mut self, config: VideoSourceConfig) -> Result<()> {
            if self.active.is_some() {
                return self.reconfigure_sync(config);
            }
            let (unit_tx, unit_rx) = mpsc::channel(2);
            let cfg_arc = Arc::new(Mutex::new(normalize_config(config)));
            let latest_frame = Arc::new(Mutex::new(None));
            let geometry_epoch = Arc::new(AtomicU32::new(1));
            let force_idr = Arc::new(AtomicBool::new(true));
            let stop_flag = Arc::new(AtomicBool::new(false));

            let cfg_w = Arc::clone(&cfg_arc);
            let latest_w = Arc::clone(&latest_frame);
            let epoch_w = Arc::clone(&geometry_epoch);
            let idr_w = Arc::clone(&force_idr);
            let stop_w = Arc::clone(&stop_flag);
            let target = self.target;

            let worker = std::thread::Builder::new()
                .name("ramulus-linux-stream".into())
                .spawn(move || {
                    if crate::wayland::is_wayland() {
                        run_wayland_loop(target, cfg_w, latest_w, epoch_w, idr_w, stop_w, unit_tx);
                    } else {
                        run_x11_xdamage_loop(target, cfg_w, latest_w, epoch_w, idr_w, stop_w, unit_tx);
                    }
                })?;

            self.active = Some(ActiveStream {
                config: cfg_arc,
                latest_frame,
                geometry_epoch,
                force_idr,
                stop_flag,
                unit_rx,
                worker: Some(worker),
            });
            Ok(())
        }

        fn reconfigure_sync(&mut self, config: VideoSourceConfig) -> Result<()> {
            let Some(active) = &self.active else {
                return self.start_sync(config);
            };
            *active.config.lock().unwrap_or_else(|p| p.into_inner()) = normalize_config(config);
            active.force_idr.store(true, Ordering::Release);
            Ok(())
        }

        fn stop_sync(&mut self) {
            if let Some(mut active) = self.active.take() {
                active.stop_flag.store(true, Ordering::Release);
                if let Some(w) = active.worker.take() {
                    let _ = w.join();
                }
            }
        }
    }

    fn run_x11_xdamage_loop(
        target: LinuxTarget,
        config: Arc<Mutex<VideoSourceConfig>>,
        latest_frame: FrameCache,
        geometry_epoch: Arc<AtomicU32>,
        force_idr: Arc<AtomicBool>,
        stop_flag: Arc<AtomicBool>,
        unit_tx: mpsc::Sender<EncodedUnit>,
    ) {
        let Ok((conn, screen_num)) = x11rb::connect(None) else {
            return;
        };
        let screen = &conn.setup().roots[screen_num];
        let drawable = match target {
            LinuxTarget::Root => screen.root,
            LinuxTarget::Window(xid) => xid,
        };

        // Queueing an X11 request does not prove the server supports the extension.
        let damage_id = (|| {
            damage::query_version(&conn, 1, 1).ok()?.reply().ok()?;
            let id = conn.generate_id().ok()?;
            conn.damage_create(id, drawable, ReportLevel::RAW_RECTANGLES)
                .ok()?
                .check()
                .ok()?;
            Some(id)
        })();

        let mut last_dims: Option<(u32, u32)> = None;
        let mut last_hash: u64 = 0;
        let mut last_capture = Instant::now() - Duration::from_secs(1);
        let mut forced = false;
        let mut damaged = false;

        while !stop_flag.load(Ordering::Acquire) {
            // Preserve requests and events until a frame can be captured at the configured cadence.
            forced |= force_idr.swap(false, Ordering::AcqRel);

            while let Ok(Some(ev)) = conn.poll_for_event() {
                match ev {
                    Event::DamageNotify(_) => {
                        damaged = true;
                        if let Some(did) = damage_id {
                            let _ = conn.damage_subtract(did, 0u32, 0u32);
                        }
                    }
                    Event::ConfigureNotify(_) => damaged = true,
                    _ => {}
                }
            }

            let cfg = config.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let fps = cfg.max_fps.clamp(1, 120);
            let min_interval = Duration::from_nanos(1_000_000_000 / u64::from(fps));

            if (forced || damaged || damage_id.is_none()) && last_capture.elapsed() >= min_interval {
                last_capture = Instant::now();
                let Ok(permit) = unit_tx.try_reserve() else {
                    std::thread::sleep(Duration::from_millis(8));
                    continue;
                };
                let captured = match target {
                    LinuxTarget::Root => crate::capture::capture_screen_rgba_raw(),
                    LinuxTarget::Window(xid) => crate::capture::capture_window_rgba_raw(u64::from(xid)),
                };
                if let Ok((rgba, w, h)) = captured {
                    let frame_hash = fnv1a_sample_hash(&rgba);
                    if !forced && damage_id.is_none() && last_dims == Some((w, h)) && frame_hash == last_hash {
                        continue;
                    }
                    if publish_frame(permit, &latest_frame, &geometry_epoch, &cfg, rgba, (w, h), false).is_ok() {
                        last_dims = Some((w, h));
                        last_hash = frame_hash;
                        forced = false;
                        damaged = false;
                    }
                }
            } else {
                std::thread::sleep(Duration::from_millis(8));
            }
        }
    }

    fn fnv1a_sample_hash(bytes: &[u8]) -> u64 {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        // Sample 64-byte stride (up to ~64K samples on 1080p) so small caret/text edits are caught.
        let step = (bytes.len() / 65_536).max(64);
        for chunk in bytes.chunks(step) {
            let b0 = chunk[0];
            let b_mid = chunk[chunk.len() / 2];
            h ^= u64::from(b0) | (u64::from(b_mid) << 8);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        h
    }

    #[cfg(feature = "portal-capture")]
    struct PipeWireFrameSink {
        config: Arc<Mutex<VideoSourceConfig>>,
        latest_frame: FrameCache,
        geometry_epoch: Arc<AtomicU32>,
        force_idr: Arc<AtomicBool>,
        stop_flag: Arc<AtomicBool>,
        unit_tx: mpsc::Sender<EncodedUnit>,
        scratch: Vec<u8>,
        last_dims: Option<(u32, u32)>,
        last_hash: u64,
        last_emit: Instant,
    }

    #[cfg(feature = "portal-capture")]
    impl crate::wayland::portal_screencast::FrameSink for PipeWireFrameSink {
        fn frame(
            &mut self,
            frame: crate::wayland::portal_screencast::Frame<'_>,
        ) -> anyhow::Result<crate::wayland::portal_screencast::FrameFlow> {
            use crate::wayland::portal_screencast::{FrameFlow, RawFormat};
            if self.stop_flag.load(Ordering::Acquire) {
                return Ok(FrameFlow::Stop);
            }
            let Ok(permit) = self.unit_tx.try_reserve() else {
                return Ok(FrameFlow::Continue);
            };
            let forced = self.force_idr.swap(false, Ordering::AcqRel);
            let cfg = self.config.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let fps = cfg.max_fps.clamp(1, 120);
            let min_interval = Duration::from_nanos(1_000_000_000 / u64::from(fps));

            if !forced && self.last_emit.elapsed() < min_interval {
                return Ok(FrameFlow::Continue);
            }
            let dims = (frame.width(), frame.height());
            frame.pack_rows(&mut self.scratch);
            let is_bgra = matches!(frame.format(), RawFormat::Bgrx | RawFormat::Bgra);
            let frame_hash = fnv1a_sample_hash(&self.scratch);
            if !forced && self.last_dims == Some(dims) && frame_hash == self.last_hash {
                return Ok(FrameFlow::Continue);
            }
            self.scratch = publish_frame(
                permit,
                &self.latest_frame,
                &self.geometry_epoch,
                &cfg,
                std::mem::take(&mut self.scratch),
                dims,
                is_bgra,
            )?;
            self.last_hash = frame_hash;
            self.last_dims = Some(dims);
            self.last_emit = Instant::now();
            Ok(FrameFlow::Continue)
        }

        fn tick(&mut self) -> anyhow::Result<crate::wayland::portal_screencast::FrameFlow> {
            use crate::wayland::portal_screencast::FrameFlow;
            if self.stop_flag.load(Ordering::Acquire) {
                return Ok(FrameFlow::Stop);
            }
            // Static compositors may not deliver another frame after a resize or keyframe request.
            if self.force_idr.load(Ordering::Acquire) {
                if let Ok(permit) = self.unit_tx.try_reserve() {
                    let cached = self.latest_frame.lock().unwrap_or_else(|p| p.into_inner()).clone();
                    if let Some(frame) = cached {
                        self.force_idr.swap(false, Ordering::AcqRel);
                        let cfg = self.config.lock().unwrap_or_else(|p| p.into_inner()).clone();
                        publish_frame(
                            permit,
                            &self.latest_frame,
                            &self.geometry_epoch,
                            &cfg,
                            frame.pixels,
                            (frame.width, frame.height),
                            frame.is_bgra,
                        )?;
                        self.last_emit = Instant::now();
                    }
                }
            }
            Ok(FrameFlow::Continue)
        }
    }

    #[cfg(all(test, feature = "portal-capture"))]
    #[test]
    fn static_pipewire_resize_survives_a_full_queue_without_another_compositor_frame() {
        use crate::wayland::portal_screencast::{Frame, FrameSink};
        use libspa::param::video::VideoFormat;
        let (tx, mut rx) = mpsc::channel(1);
        let config = VideoSourceConfig {
            width: 4,
            height: 4,
            ..Default::default()
        };
        let mut sink = PipeWireFrameSink {
            config: Arc::new(Mutex::new(config)),
            latest_frame: Arc::new(Mutex::new(None)),
            geometry_epoch: Arc::new(AtomicU32::new(1)),
            force_idr: Arc::new(AtomicBool::new(true)),
            stop_flag: Arc::new(AtomicBool::new(false)),
            unit_tx: tx,
            scratch: Vec::new(),
            last_dims: None,
            last_hash: 0,
            last_emit: Instant::now(),
        };
        sink.frame(Frame::new(4, 4, 16, VideoFormat::BGRx, &[17; 64]).unwrap())
            .unwrap();
        sink.config.lock().unwrap().width = 2;
        sink.force_idr.store(true, Ordering::Release);
        sink.tick().unwrap();
        assert!(sink.force_idr.load(Ordering::Acquire));
        assert_eq!(rx.try_recv().unwrap().width, 4);
        sink.tick().unwrap();
        let resized = rx.try_recv().unwrap();
        assert_eq!((resized.width, resized.height, resized.geometry_epoch), (2, 2, 2));
        assert!(resized.is_keyframe && resized.is_config_change);
        sink.tick().unwrap();
        assert!(rx.try_recv().is_err());
    }

    fn run_wayland_loop(
        target: LinuxTarget,
        config: Arc<Mutex<VideoSourceConfig>>,
        latest_frame: FrameCache,
        geometry_epoch: Arc<AtomicU32>,
        force_idr: Arc<AtomicBool>,
        stop_flag: Arc<AtomicBool>,
        unit_tx: mpsc::Sender<EncodedUnit>,
    ) {
        // Prefer persistent PipeWire ScreenCast stream for desktop targets when
        // `portal-capture` and `libpipewire` are available.
        #[cfg(feature = "portal-capture")]
        {
            if matches!(target, LinuxTarget::Root) && crate::wayland::libpipewire::libpipewire().is_ok() {
                if let Ok(session) = crate::wayland::portal_screencast::ScreencastSession::open(
                    ashpd::desktop::screencast::SourceType::Monitor.into(),
                    None,
                    Duration::from_secs(10),
                ) {
                    if let (Ok(fd), Ok(node_id)) = (session.pipewire_fd(), session.node_id()) {
                        let sink = PipeWireFrameSink {
                            config: Arc::clone(&config),
                            latest_frame: Arc::clone(&latest_frame),
                            geometry_epoch: Arc::clone(&geometry_epoch),
                            force_idr: Arc::clone(&force_idr),
                            stop_flag: Arc::clone(&stop_flag),
                            unit_tx: unit_tx.clone(),
                            scratch: Vec::new(),
                            last_dims: None,
                            last_hash: 0,
                            last_emit: Instant::now() - Duration::from_secs(1),
                        };
                        let _ = crate::wayland::portal_screencast::run_frame_stream(
                            fd,
                            node_id,
                            crate::wayland::portal_screencast::StreamOptions {
                                first_frame_timeout: Duration::from_secs(5),
                                tick_interval: Duration::from_millis(25),
                            },
                            sink,
                        );
                        session.close();
                        if stop_flag.load(Ordering::Acquire) {
                            return;
                        }
                    } else {
                        session.close();
                    }
                }
            }
        }

        let mut last_dims: Option<(u32, u32)> = None;
        let mut last_hash: u64 = 0;
        while !stop_flag.load(Ordering::Acquire) {
            let Ok(permit) = unit_tx.try_reserve() else {
                std::thread::sleep(Duration::from_millis(8));
                continue;
            };
            let forced = force_idr.swap(false, Ordering::AcqRel);
            let cfg = config.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let fps = cfg.max_fps.clamp(1, 60);

            let captured = match target {
                LinuxTarget::Root => crate::capture::capture_screen_rgba_raw(),
                LinuxTarget::Window(xid) => crate::capture::capture_window_rgba_raw(u64::from(xid)),
            };
            if let Ok((rgba, w, h)) = captured {
                let frame_hash = fnv1a_sample_hash(&rgba);
                if (forced || last_dims != Some((w, h)) || frame_hash != last_hash)
                    && publish_frame(permit, &latest_frame, &geometry_epoch, &cfg, rgba, (w, h), false).is_ok()
                {
                    last_dims = Some((w, h));
                    last_hash = frame_hash;
                }
            }
            std::thread::sleep(Duration::from_millis((1000 / fps.max(1)) as u64));
        }
    }

    #[async_trait]
    impl NativeVideoSource for LinuxVideoSource {
        async fn start(&mut self, config: VideoSourceConfig) -> Result<()> {
            self.start_sync(config)
        }

        async fn reconfigure(&mut self, config: VideoSourceConfig) -> Result<()> {
            self.reconfigure_sync(config)
        }

        async fn next_unit(&mut self, timeout: Duration) -> Result<Option<EncodedUnit>> {
            let Some(active) = &mut self.active else {
                return Ok(None);
            };
            match tokio::time::timeout(timeout, active.unit_rx.recv()).await {
                Ok(Some(unit)) => Ok(Some(unit)),
                Ok(None) | Err(_) => Ok(None),
            }
        }

        async fn capture_lossless(&mut self, roi: Option<[f32; 4]>) -> Result<EncodedUnit> {
            let latest = self.latest_frame();
            let target = self.target;
            let epoch = self.current_geometry_epoch();
            tokio::task::spawn_blocking(move || {
                if let Some(latest) = latest {
                    return latest.lossless(roi);
                }
                let (pixels, width, height) = match target {
                    LinuxTarget::Root => crate::capture::capture_screen_rgba_raw(),
                    LinuxTarget::Window(xid) => crate::capture::capture_window_rgba_raw(u64::from(xid)),
                }?;
                LatestFrame {
                    pixels: Arc::new(pixels),
                    width,
                    height,
                    is_bgra: false,
                    output_dims: (width, height),
                    epoch,
                }
                .lossless(roi)
            })
            .await?
        }

        fn start_lossless_refresh(
            &self,
            roi: Option<[f32; 4]>,
        ) -> Option<tokio::task::JoinHandle<Result<EncodedUnit>>> {
            let frame = self.latest_frame()?;
            Some(tokio::task::spawn_blocking(move || frame.lossless(roi)))
        }

        fn request_keyframe(&mut self) {
            if let Some(active) = &self.active {
                active.force_idr.store(true, Ordering::Release);
            }
        }

        fn current_geometry_epoch(&self) -> u32 {
            self.active
                .as_ref()
                .map(|a| a.geometry_epoch.load(Ordering::Acquire))
                .unwrap_or(1)
        }

        async fn stop(&mut self) -> Result<()> {
            self.stop_sync();
            Ok(())
        }
    }

    impl Drop for LinuxVideoSource {
        fn drop(&mut self) {
            self.stop_sync();
        }
    }
}

pub struct LinuxVideoSourceFactory;

#[async_trait]
impl VideoSourceFactory for LinuxVideoSourceFactory {
    async fn open_source(&self, target_id: &str) -> Result<Box<dyn NativeVideoSource>> {
        #[cfg(target_os = "linux")]
        {
            let src = imp::LinuxVideoSource::new(target_id)?;
            Ok(Box::new(src))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = target_id;
            anyhow::bail!("LinuxVideoSource is only supported on Linux")
        }
    }
}

pub fn video_source_factory() -> Arc<dyn VideoSourceFactory> {
    Arc::new(LinuxVideoSourceFactory)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgba_and_bgra_png_roi_crop_accurately() {
        let mut rgba = vec![0u8; 8 * 8 * 4];
        for px in rgba.as_chunks_mut::<4>().0 {
            px.copy_from_slice(&[47, 107, 85, 255]);
        }
        let (full, fw, fh) = rgba_or_bgra_to_png_roi(&rgba, 8, 8, false, None).unwrap();
        assert_eq!((fw, fh), (8, 8));
        assert!(full.starts_with(b"\x89PNG\r\n\x1a\n"));

        let (roi, rw, rh) = rgba_or_bgra_to_png_roi(&rgba, 8, 8, true, Some([0.25, 0.25, 0.5, 0.5])).unwrap();
        assert_eq!((rw, rh), (4, 4));
        assert!(roi.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn live_png_fits_the_negotiated_box_without_upscaling_or_losing_channel_order() {
        let pixels: Vec<u8> = (0..8u8).flat_map(|x| [x, 40, 80, 0]).collect();
        let (png, w, h) = encode_png(&pixels, 4, 2, true, None, Some((2, 2))).unwrap();
        assert_eq!((w, h), (2, 1));
        assert_eq!(
            image::load_from_memory(&png).unwrap().to_rgba8().into_raw(),
            [80, 40, 0, 255, 80, 40, 2, 255]
        );
        let (_, w, h) = encode_png(&pixels, 4, 2, false, None, Some((8, 8))).unwrap();
        assert_eq!((w, h), (4, 2));
        let (png, w, h) = rgba_or_bgra_to_png_roi(&pixels, 4, 2, false, Some([1.0, 1.0, 0.1, 0.1])).unwrap();
        assert_eq!((w, h), (1, 1));
        assert_eq!(
            image::load_from_memory(&png).unwrap().to_rgba8().into_raw(),
            [7, 40, 80, 255]
        );
    }

    #[test]
    fn publishing_keeps_original_roi_and_advances_epoch_when_stream_size_changes() {
        use ramulus_computer_core::stream_engine::VideoSourceConfig;
        use std::sync::{atomic::AtomicU32, Mutex};
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let cache = Arc::new(Mutex::new(None));
        let epoch = AtomicU32::new(1);
        let mut config = VideoSourceConfig {
            width: 2,
            height: 2,
            ..Default::default()
        };
        let frame: Vec<u8> = (0..8u8).flat_map(|x| [x, 20, 30, 0]).collect();
        live_frame::publish_frame(
            tx.try_reserve().unwrap(),
            &cache,
            &epoch,
            &config,
            frame.clone(),
            (4, 2),
            true,
        )
        .unwrap();
        assert!(tx.try_reserve().is_err());
        let first = rx.try_recv().unwrap();
        assert_eq!((first.width, first.height, first.geometry_epoch), (2, 1, 1));
        assert!(!first.is_config_change);
        let original = cache.lock().unwrap().as_ref().unwrap().clone();
        let (roi, w, h) = rgba_or_bgra_to_png_roi(
            &original.pixels,
            original.width,
            original.height,
            original.is_bgra,
            Some([0.75, 0.5, 0.25, 0.5]),
        )
        .unwrap();
        assert_eq!((w, h, original.epoch), (1, 1, 1));
        assert_eq!(image::load_from_memory(&roi).unwrap().to_rgb8().into_raw(), [30, 20, 7]);
        let full = original.lossless(None).unwrap();
        assert_eq!((full.width, full.height, full.geometry_epoch), (4, 2, 1));
        config.width = 4;
        // A static PipeWire source can satisfy a resize from its retained source buffer.
        live_frame::publish_frame(
            tx.try_reserve().unwrap(),
            &cache,
            &epoch,
            &config,
            Arc::clone(&original.pixels),
            (original.width, original.height),
            original.is_bgra,
        )
        .unwrap();
        assert!(Arc::ptr_eq(
            &original.pixels,
            &cache.lock().unwrap().as_ref().unwrap().pixels
        ));
        let next = rx.try_recv().unwrap();
        assert_eq!((next.width, next.height, next.geometry_epoch), (4, 2, 2));
        assert!(next.is_config_change);
    }

    #[test]
    fn dynamic_encoder_probe_always_exposes_lossless() {
        let encs = available_encoders();
        assert!(encs.contains(&"lossless".to_owned()));
    }
}
