// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Windows hardware-accelerated live video source (`WGC` -> `D3D11 VideoProcessor` -> `Media Foundation Hardware MFT`).
//!
//! - Uses the process-singleton [`ID3D11Device`](crate::wgc::SharedD3D11) (`SetMultithreadProtected(true)`).
//! - Persistent `Direct3D11CaptureFramePool::CreateFreeThreaded` + `FrameArrived` event
//!   notification (zero sleep polling).
//! - GPU BGRA -> NV12 scaling via `ID3D11VideoDevice` / `ID3D11VideoContext::VideoProcessorBlt`.
//! - Encodes NV12 -> H.264/HEVC Annex-B via Media Foundation Hardware MFT (`MFTEnumEx` NVENC/QuickSync/AMF),
//!   falling back cleanly to software MFT / WARP dirty-rect lossless PNG if hardware encoding is absent.
//! - Suppresses Win11 capture borders and system cursor (`SetIsBorderRequired(false)`,
//!   `SetIsCursorCaptureEnabled(false)`).

use std::borrow::Cow;
use std::io::Cursor;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
#[cfg(target_os = "windows")]
use std::time::Duration;

use anyhow::Result;
use async_trait::async_trait;
use image::{
    codecs::png::{CompressionType, FilterType, PngEncoder},
    ColorType, ImageEncoder,
};
use ramulus_computer_core::blackout::{mask_bgra_in_place, BlackoutConfig, BlackoutMasker};
#[cfg(target_os = "windows")]
use ramulus_computer_core::stream_engine::{encode_roi_payload, EncodedUnit, VideoSourceConfig};
use ramulus_computer_core::stream_engine::{NativeVideoSource, StreamPipelineStats, VideoSourceFactory};
use ramulus_media_core::{EncodedOpusFrame, OpusAudioEncoder, DEFAULT_OPUS_BITRATE_BPS};

static GLOBAL_BLACKOUT: OnceLock<Arc<BlackoutMasker>> = OnceLock::new();

/// Access the process-wide Windows [`BlackoutMasker`] shared across live video
/// streaming and lossless screenshot capture.
pub fn global_blackout_masker() -> &'static Arc<BlackoutMasker> {
    GLOBAL_BLACKOUT.get_or_init(|| Arc::new(BlackoutMasker::default()))
}

/// Synchronize the active [`BlackoutConfig`] on Windows capture pipelines.
pub fn sync_blackout_config(config: BlackoutConfig) {
    global_blackout_masker().update_config(config);
}

/// Apply active blackout regions in-place to a packed 4-bpp BGRA frame buffer.
pub fn mask_bgra_frame_in_place(bgra: &mut [u8], width: u32, height: u32, display_id: Option<u32>) -> usize {
    let regions = global_blackout_masker().combined_regions(&[], width, height, display_id);
    if regions.is_empty() {
        return 0;
    }
    mask_bgra_in_place(bgra, width, height, (width as usize).saturating_mul(4), &regions)
}

/// Portable Windows pipeline telemetry counters (`StreamPipelineStats`).
#[derive(Default)]
pub struct WindowsPipelineCounters {
    pub captured: AtomicU64,
    pub submitted: AtomicU64,
    encoded: StdMutex<(u64, u64)>, // (count, total_encode_us)
}

impl WindowsPipelineCounters {
    pub fn record_captured(&self) {
        self.captured.fetch_add(1, AtomicOrdering::Relaxed);
    }

    pub fn record_submitted(&self) {
        self.submitted.fetch_add(1, AtomicOrdering::Relaxed);
    }

    pub fn record_encoded(&self, encode_us: u64) {
        let mut g = self.encoded.lock().unwrap_or_else(|p| p.into_inner());
        g.0 = g.0.saturating_add(1);
        g.1 = g.1.saturating_add(encode_us);
    }

    pub fn take_stats(&self, seconds: f64) -> StreamPipelineStats {
        let secs = seconds.max(0.001);
        let (count, total_us) = std::mem::take(&mut *self.encoded.lock().unwrap_or_else(|p| p.into_inner()));
        StreamPipelineStats {
            capture_fps: self.captured.swap(0, AtomicOrdering::Relaxed) as f64 / secs,
            submitted_fps: self.submitted.swap(0, AtomicOrdering::Relaxed) as f64 / secs,
            encoded_fps: count as f64 / secs,
            encode_latency_us: total_us.checked_div(count).unwrap_or(0),
        }
    }
}

/// Pure-Rust WASAPI Loopback -> 48 kHz stereo Opus (64 kbps + DTX) bridge.
pub struct WasapiOpusBridge {
    encoder: OpusAudioEncoder,
}

impl WasapiOpusBridge {
    pub fn new(bitrate_bps: i32) -> Result<Self> {
        Ok(Self {
            encoder: OpusAudioEncoder::new(bitrate_bps, true)?,
        })
    }

    pub fn default_stream() -> Result<Self> {
        Self::new(DEFAULT_OPUS_BITRATE_BPS)
    }

    pub fn push_wasapi_f32_le(
        &mut self,
        interleaved_le: &[u8],
        channels: usize,
        capture_ts_us: u64,
    ) -> Result<Vec<EncodedOpusFrame>> {
        self.encoder
            .push_interleaved_f32_le(interleaved_le, channels, capture_ts_us)
    }

    pub fn compression_ratio(&self) -> f64 {
        self.encoder.compression_ratio()
    }
}

pub fn bgra_to_png_roi_with_origin(
    bgra: &[u8],
    width: u32,
    height: u32,
    roi: Option<[f32; 4]>,
) -> std::result::Result<(Vec<u8>, u32, u32, u32, u32), String> {
    if width == 0 || height == 0 {
        return Err("empty frame dimensions".into());
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| "frame dimensions overflow".to_owned())?;
    if bgra.len() < expected {
        return Err(format!(
            "BGRA buffer too small: got {}, expected {}",
            bgra.len(),
            expected
        ));
    }

    let regions = global_blackout_masker().combined_regions(&[], width, height, None);
    let bgra_cow: Cow<'_, [u8]> = if regions.is_empty() {
        Cow::Borrowed(bgra)
    } else {
        let mut owned = bgra[..expected].to_vec();
        mask_bgra_in_place(&mut owned, width, height, (width as usize).saturating_mul(4), &regions);
        Cow::Owned(owned)
    };
    let bgra = bgra_cow.as_ref();

    let (crop_x, crop_y, crop_w, crop_h) = if let Some([nx, ny, nw, nh]) = roi {
        let nx = f64::from(nx).clamp(0.0, 1.0);
        let ny = f64::from(ny).clamp(0.0, 1.0);
        let nw = f64::from(nw).clamp(0.01, 1.0 - nx);
        let nh = f64::from(nh).clamp(0.01, 1.0 - ny);
        let x0 = ((nx * f64::from(width)).floor() as u32).min(width.saturating_sub(1));
        let y0 = ((ny * f64::from(height)).floor() as u32).min(height.saturating_sub(1));
        let cw = ((nw * f64::from(width)).round() as u32).max(1).min(width - x0);
        let ch = ((nh * f64::from(height)).round() as u32).max(1).min(height - y0);
        (x0, y0, cw, ch)
    } else {
        (0, 0, width, height)
    };

    let mut rgb = vec![0u8; (crop_w as usize) * (crop_h as usize) * 3];
    let stride = width as usize * 4;
    let cw = crop_w as usize;
    for dy in 0..crop_h as usize {
        let sy = crop_y as usize + dy;
        let row_start = sy * stride + crop_x as usize * 4;
        let src_row = &bgra[row_start..row_start + cw * 4];
        let dst_row = &mut rgb[dy * cw * 3..(dy + 1) * cw * 3];
        // 4-pixel unrolled BGRA -> RGB (auto-vectorizes to SSE2/AVX2 on Windows x64).
        let chunks = cw / 4;
        for c in 0..chunks {
            let si = c * 16;
            let di = c * 12;
            let s = &src_row[si..si + 16];
            let d = &mut dst_row[di..di + 12];
            d[0] = s[2];
            d[1] = s[1];
            d[2] = s[0];
            d[3] = s[6];
            d[4] = s[5];
            d[5] = s[4];
            d[6] = s[10];
            d[7] = s[9];
            d[8] = s[8];
            d[9] = s[14];
            d[10] = s[13];
            d[11] = s[12];
        }
        for dx in (chunks * 4)..cw {
            let si = dx * 4;
            let di = dx * 3;
            dst_row[di] = src_row[si + 2];
            dst_row[di + 1] = src_row[si + 1];
            dst_row[di + 2] = src_row[si];
        }
    }

    let mut png = Vec::with_capacity((crop_w as usize * crop_h as usize) / 4);
    PngEncoder::new_with_quality(Cursor::new(&mut png), CompressionType::Fast, FilterType::Sub)
        .write_image(&rgb, crop_w, crop_h, ColorType::Rgb8.into())
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    Ok((png, crop_x, crop_y, crop_w, crop_h))
}

pub fn bgra_to_png_roi(
    bgra: &[u8],
    width: u32,
    height: u32,
    roi: Option<[f32; 4]>,
) -> std::result::Result<(Vec<u8>, u32, u32), String> {
    let (png, _, _, cw, ch) = bgra_to_png_roi_with_origin(bgra, width, height, roi)?;
    Ok((png, cw, ch))
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Condvar, Mutex};
    use std::time::Instant;

    use anyhow::anyhow;
    use ramulus_computer_core::stream_engine::{monotonic_now_us, EncodedCodec};
    use tokio::sync::mpsc;
    use windows::{
        core::{IInspectable, Interface},
        Foundation::TypedEventHandler,
        Graphics::{
            Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession},
            DirectX::DirectXPixelFormat,
            SizeInt32,
        },
        Win32::{
            Foundation::{HWND, LPARAM, POINT, RECT},
            Graphics::{
                Direct3D11::{
                    ID3D11Texture2D, ID3D11VideoContext, ID3D11VideoDevice, ID3D11VideoProcessor,
                    ID3D11VideoProcessorEnumerator, ID3D11VideoProcessorInputView, ID3D11VideoProcessorOutputView,
                    D3D11_BIND_RENDER_TARGET, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
                    D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE, D3D11_VIDEO_PROCESSOR_CONTENT_DESC,
                    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0,
                    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0,
                    D3D11_VIDEO_PROCESSOR_STREAM, D3D11_VIDEO_USAGE_OPTIMAL_QUALITY, D3D11_VPIV_DIMENSION_TEXTURE2D,
                    D3D11_VPOV_DIMENSION_TEXTURE2D,
                },
                Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC},
                Gdi::{EnumDisplayMonitors, MonitorFromPoint, HDC, HMONITOR, MONITOR_DEFAULTTOPRIMARY},
            },
            Media::MediaFoundation::{
                CODECAPI_AVEncMPVDefaultBPictureCount, CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVLowLatencyMode,
                ICodecAPI, IMFActivate, IMFDXGIDeviceManager, IMFTransform, MFCreateDXGIDeviceManager,
                MFCreateDXGISurfaceBuffer, MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample, MFMediaType_Video,
                MFSampleExtension_CleanPoint, MFStartup, MFTEnumEx, MFVideoFormat_H264, MFVideoFormat_HEVC,
                MFVideoFormat_NV12, MFVideoInterlace_Progressive, MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_ASYNCMFT,
                MFT_ENUM_FLAG_HARDWARE, MFT_ENUM_FLAG_SORTANDFILTER, MFT_ENUM_FLAG_SYNCMFT, MFT_MESSAGE_COMMAND_FLUSH,
                MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, MFT_MESSAGE_SET_D3D_MANAGER, MFT_OUTPUT_DATA_BUFFER,
                MFT_REGISTER_TYPE_INFO, MF_E_TRANSFORM_NEED_MORE_INPUT, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE,
                MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_TRANSFORM_ASYNC_UNLOCK,
                MF_VERSION,
            },
            System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED},
            System::Variant::VARIANT,
            System::WinRT::Direct3D11::IDirect3DDxgiInterfaceAccess,
        },
    };

    use crate::wgc::{
        create_capture_item_for_hwnd, create_capture_item_for_monitor, read_bgra_texture_to_vec, shared_d3d11_hardware,
        shared_d3d11_warp, SharedD3D11,
    };

    #[derive(Clone, Copy)]
    enum WinTarget {
        Monitor(isize),
        Window(isize),
    }

    fn resolve_win_target(target_id: &str) -> Result<WinTarget> {
        if target_id == "primary" || target_id == "display:primary" {
            let hmon = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
            return Ok(WinTarget::Monitor(hmon.0 as isize));
        }
        if let Some(rest) = target_id.strip_prefix("display:") {
            let idx = rest
                .parse::<usize>()
                .map_err(|_| anyhow!("invalid Windows display id '{target_id}'"))?;
            let monitors = list_monitors();
            let hmon = monitors
                .get(idx)
                .copied()
                .or_else(|| monitors.first().copied())
                .ok_or_else(|| anyhow!("no displays enumerated"))?;
            return Ok(WinTarget::Monitor(hmon));
        }
        if let Some(rest) = target_id.strip_prefix("window:") {
            let hwnd = rest
                .parse::<usize>()
                .map_err(|_| anyhow!("invalid Windows hwnd id '{target_id}'"))?;
            return Ok(WinTarget::Window(hwnd as isize));
        }
        if let Ok(hwnd) = target_id.parse::<usize>() {
            return Ok(WinTarget::Window(hwnd as isize));
        }
        Err(anyhow!("unsupported Windows target '{target_id}'"))
    }

    fn list_monitors() -> Vec<isize> {
        unsafe extern "system" fn cb(hmon: HMONITOR, _hdc: HDC, _rect: *mut RECT, data: LPARAM) -> windows::core::BOOL {
            let out = &mut *(data.0 as *mut Vec<isize>);
            out.push(hmon.0 as isize);
            true.into()
        }
        let mut out: Vec<isize> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(cb), LPARAM(&mut out as *mut Vec<isize> as isize));
        }
        out
    }

    struct VideoScaler {
        vdev: ID3D11VideoDevice,
        vctx: ID3D11VideoContext,
        enumerator: ID3D11VideoProcessorEnumerator,
        processor: ID3D11VideoProcessor,
        nv12_ring: [ID3D11Texture2D; 2],
        out_views: [ID3D11VideoProcessorOutputView; 2],
        ring_idx: usize,
        in_w: u32,
        in_h: u32,
        out_w: u32,
        out_h: u32,
    }

    impl VideoScaler {
        fn new(d3d: &SharedD3D11, in_w: u32, in_h: u32, out_w: u32, out_h: u32) -> Result<Self> {
            unsafe {
                let vdev: ID3D11VideoDevice = d3d.device.cast()?;
                let vctx: ID3D11VideoContext = d3d.context.cast()?;
                let content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                    InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    InputWidth: in_w.max(2),
                    InputHeight: in_h.max(2),
                    OutputWidth: out_w.max(2),
                    OutputHeight: out_h.max(2),
                    Usage: D3D11_VIDEO_USAGE_OPTIMAL_QUALITY,
                    ..Default::default()
                };
                let enumerator = vdev.CreateVideoProcessorEnumerator(&content_desc)?;
                let processor = vdev.CreateVideoProcessor(&enumerator, 0)?;

                let tex_desc = D3D11_TEXTURE2D_DESC {
                    Width: out_w.max(2) & !1,
                    Height: out_h.max(2) & !1,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_NV12,
                    SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                    ..Default::default()
                };
                let out_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                        Texture2D: Default::default(),
                    },
                };
                let make_slot = || -> Result<(ID3D11Texture2D, ID3D11VideoProcessorOutputView)> {
                    let mut tex = None;
                    d3d.device.CreateTexture2D(&tex_desc, None, Some(&mut tex))?;
                    let tex = tex.ok_or_else(|| anyhow!("CreateTexture2D(NV12) None"))?;
                    let mut view = None;
                    vdev.CreateVideoProcessorOutputView(&tex, &enumerator, &out_desc, Some(&mut view))?;
                    let view = view.ok_or_else(|| anyhow!("CreateVideoProcessorOutputView None"))?;
                    Ok((tex, view))
                };
                let (t0, v0) = make_slot()?;
                let (t1, v1) = make_slot()?;

                Ok(Self {
                    vdev,
                    vctx,
                    enumerator,
                    processor,
                    nv12_ring: [t0, t1],
                    out_views: [v0, v1],
                    ring_idx: 0,
                    in_w: in_w.max(2),
                    in_h: in_h.max(2),
                    out_w: tex_desc.Width,
                    out_h: tex_desc.Height,
                })
            }
        }

        fn bgra_to_nv12(&mut self, src_tex: &ID3D11Texture2D) -> Result<ID3D11Texture2D> {
            unsafe {
                let slot = self.ring_idx & 1;
                self.ring_idx = self.ring_idx.wrapping_add(1);
                let in_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                    FourCC: 0,
                    ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                        Texture2D: Default::default(),
                    },
                };
                let mut in_view: Option<ID3D11VideoProcessorInputView> = None;
                self.vdev
                    .CreateVideoProcessorInputView(src_tex, &self.enumerator, &in_desc, Some(&mut in_view))?;
                let in_view = in_view.ok_or_else(|| anyhow!("CreateVideoProcessorInputView None"))?;

                let mut stream = [D3D11_VIDEO_PROCESSOR_STREAM {
                    Enable: true.into(),
                    pInputSurface: std::mem::ManuallyDrop::new(Some(in_view)),
                    ..Default::default()
                }];
                let res = self
                    .vctx
                    .VideoProcessorBlt(&self.processor, &self.out_views[slot], 0, &stream);
                std::mem::ManuallyDrop::drop(&mut stream[0].pInputSurface);
                res?;
                Ok(self.nv12_ring[slot].clone())
            }
        }
    }

    struct MfHardwareEncoder {
        mft: IMFTransform,
        codec_api: Option<ICodecAPI>,
        codec: EncodedCodec,
        width: u32,
        height: u32,
        bitrate_bps: u32,
        max_fps: u32,
        _dxgi_mgr: IMFDXGIDeviceManager,
    }

    impl MfHardwareEncoder {
        fn new(
            d3d: &SharedD3D11,
            width: u32,
            height: u32,
            codec: EncodedCodec,
            bitrate_bps: u32,
            max_fps: u32,
        ) -> Result<Self> {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                MFStartup(MF_VERSION, 0)?;

                let mut reset_token = 0u32;
                let mut mgr: Option<IMFDXGIDeviceManager> = None;
                MFCreateDXGIDeviceManager(&mut reset_token, &mut mgr)?;
                let mgr = mgr.ok_or_else(|| anyhow!("MFCreateDXGIDeviceManager None"))?;
                mgr.ResetDevice(&d3d.device, reset_token)?;

                let norm_codec = match codec {
                    EncodedCodec::HevcAnnexB => EncodedCodec::HevcAnnexB,
                    _ => EncodedCodec::H264AnnexB,
                };
                let out_subtype = match norm_codec {
                    EncodedCodec::HevcAnnexB => MFVideoFormat_HEVC,
                    _ => MFVideoFormat_H264,
                };
                let out_info = MFT_REGISTER_TYPE_INFO {
                    guidMajorType: MFMediaType_Video,
                    guidSubtype: out_subtype,
                };
                let in_info = MFT_REGISTER_TYPE_INFO {
                    guidMajorType: MFMediaType_Video,
                    guidSubtype: MFVideoFormat_NV12,
                };

                let mut activates_ptr: *mut Option<IMFActivate> = std::ptr::null_mut();
                let mut count = 0u32;
                let flags = MFT_ENUM_FLAG_HARDWARE
                    | MFT_ENUM_FLAG_SYNCMFT
                    | MFT_ENUM_FLAG_ASYNCMFT
                    | MFT_ENUM_FLAG_SORTANDFILTER;
                MFTEnumEx(
                    MFT_CATEGORY_VIDEO_ENCODER,
                    flags,
                    Some(&in_info),
                    Some(&out_info),
                    &mut activates_ptr,
                    &mut count,
                )?;

                let mut chosen: Option<IMFTransform> = None;
                if !activates_ptr.is_null() && count > 0 {
                    let slice = std::slice::from_raw_parts_mut(activates_ptr, count as usize);
                    for slot in slice {
                        if let Some(act) = slot.take() {
                            if let Ok(mft) = act.ActivateObject::<IMFTransform>() {
                                chosen = Some(mft);
                                break;
                            }
                        }
                    }
                    CoTaskMemFree(Some(activates_ptr as *const _));
                }
                let mft = chosen.ok_or_else(|| anyhow!("no Media Foundation encoder MFT found"))?;

                // Unlock async hardware MFTs (NVENC / QuickSync / AMF) and bind the D3D11 device manager.
                if let Ok(attrs) = mft.GetAttributes() {
                    let _ = attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1);
                }
                let _ = mft.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, mgr.as_raw() as usize);

                let out_type = MFCreateMediaType()?;
                out_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
                out_type.SetGUID(&MF_MT_SUBTYPE, &out_subtype)?;
                out_type.SetUINT32(&MF_MT_AVG_BITRATE, bitrate_bps.clamp(100_000, 100_000_000))?;
                let frame_size = ((width as u64) << 32) | (height as u64);
                out_type.SetUINT64(&MF_MT_FRAME_SIZE, frame_size)?;
                let fps_packed = ((max_fps.clamp(1, 120) as u64) << 32) | 1u64;
                out_type.SetUINT64(&MF_MT_FRAME_RATE, fps_packed)?;
                out_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
                mft.SetOutputType(0, &out_type, 0)?;

                let in_type = MFCreateMediaType()?;
                in_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
                in_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
                in_type.SetUINT64(&MF_MT_FRAME_SIZE, frame_size)?;
                in_type.SetUINT64(&MF_MT_FRAME_RATE, fps_packed)?;
                in_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
                mft.SetInputType(0, &in_type, 0)?;

                let codec_api = mft.cast::<ICodecAPI>().ok();
                if let Some(ref api) = codec_api {
                    let low_lat = VARIANT::from(true);
                    let _ = api.SetValue(&CODECAPI_AVLowLatencyMode, &low_lat);
                    let no_b = VARIANT::from(0u32);
                    let _ = api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &no_b);
                }
                let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
                let _ = mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
                Ok(Self {
                    mft,
                    codec_api,
                    codec: norm_codec,
                    width,
                    height,
                    bitrate_bps: bitrate_bps.clamp(100_000, 100_000_000),
                    max_fps: max_fps.clamp(1, 120),
                    _dxgi_mgr: mgr,
                })
            }
        }

        fn force_keyframe(&self) {
            if let Some(ref api) = self.codec_api {
                unsafe {
                    let val = VARIANT::from(1u32);
                    let _ = api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &val);
                }
            }
        }

        fn encode_nv12(&self, nv12_tex: &ID3D11Texture2D, ts_us: u64) -> Result<Option<(Vec<u8>, bool)>> {
            unsafe {
                let sample = MFCreateSample()?;
                let buf = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, nv12_tex, 0, false)?;
                sample.AddBuffer(&buf)?;
                let _ = sample.SetSampleTime((ts_us * 10) as i64);
                self.mft.ProcessInput(0, &sample, 0)?;

                let info = self.mft.GetOutputStreamInfo(0)?;
                let mut out_sample = MFCreateSample().ok();
                if info.dwFlags & 0x100 == 0 {
                    if let Some(ref s) = out_sample {
                        let out_buf = MFCreateMemoryBuffer(info.cbSize.max(512 * 1024))?;
                        let _ = s.AddBuffer(&out_buf);
                    }
                }
                let mut out_bufs = [MFT_OUTPUT_DATA_BUFFER {
                    dwStreamID: 0,
                    pSample: std::mem::ManuallyDrop::new(out_sample.take()),
                    dwStatus: 0,
                    pEvents: std::mem::ManuallyDrop::new(None),
                }];
                let mut status = 0u32;
                let res = self.mft.ProcessOutput(0, &mut out_bufs, &mut status);
                // Always reclaim ManuallyDrop COM slots regardless of ProcessOutput outcome.
                let out_sample = std::mem::ManuallyDrop::take(&mut out_bufs[0].pSample);
                let _out_events = std::mem::ManuallyDrop::take(&mut out_bufs[0].pEvents);
                match res {
                    Ok(()) => {
                        let Some(s) = out_sample else {
                            return Ok(None);
                        };
                        let buf = s.ConvertToContiguousBuffer()?;
                        let mut ptr: *mut u8 = std::ptr::null_mut();
                        let mut len = 0u32;
                        buf.Lock(&mut ptr, None, Some(&mut len))?;
                        let bytes = std::slice::from_raw_parts(ptr, len as usize).to_vec();
                        let _ = buf.Unlock();
                        let clean_point = s.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0;
                        Ok(Some((bytes, clean_point)))
                    }
                    Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => Ok(None),
                    Err(e) => Err(e.into()),
                }
            }
        }
    }

    struct ActiveSession {
        d3d: SharedD3D11,
        _item: GraphicsCaptureItem,
        pool: Direct3D11CaptureFramePool,
        session: GraphicsCaptureSession,
        config: Arc<Mutex<VideoSourceConfig>>,
        latest_tex: Arc<Mutex<Option<ID3D11Texture2D>>>,
        geometry_epoch: Arc<AtomicU32>,
        force_idr: Arc<AtomicBool>,
        stop_flag: Arc<AtomicBool>,
        arrived_gate: Arc<(Mutex<bool>, Condvar)>,
        unit_rx: mpsc::Receiver<EncodedUnit>,
        observer_unit_rx: mpsc::Receiver<EncodedUnit>,
        counters: Arc<WindowsPipelineCounters>,
        worker: Option<std::thread::JoinHandle<()>>,
    }

    pub struct WindowsVideoSource {
        target: WinTarget,
        active: Option<ActiveSession>,
    }

    impl WindowsVideoSource {
        pub fn new(target_id: &str) -> Result<Self> {
            Ok(Self {
                target: resolve_win_target(target_id)?,
                active: None,
            })
        }

        fn start_sync(&mut self, mut config: VideoSourceConfig) -> Result<()> {
            if self.active.is_some() {
                return self.reconfigure_sync(config);
            }
            config.width = (config.width.max(2) & !1).min(7680);
            config.height = (config.height.max(2) & !1).min(7680);
            config.max_fps = config.max_fps.clamp(1, 120);

            let d3d = shared_d3d11_hardware().or_else(|_| shared_d3d11_warp())?;
            let item = match self.target {
                WinTarget::Monitor(hmon) => create_capture_item_for_monitor(HMONITOR(hmon as *mut _))?,
                WinTarget::Window(hwnd) => create_capture_item_for_hwnd(HWND(hwnd as *mut _))?,
            };
            let item_size = item.Size()?;

            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                &d3d.winrt_device,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                2,
                item_size,
            )?;
            let session = pool.CreateCaptureSession(&item)?;
            let _ = session.SetIsBorderRequired(false);
            let _ = session.SetIsCursorCaptureEnabled(!config.hide_system_cursor);

            let arrived_gate = Arc::new((Mutex::new(false), Condvar::new()));
            let gate_cb = Arc::clone(&arrived_gate);
            let token = pool.FrameArrived(&TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
                move |_, _| {
                    let (lock, cv) = &*gate_cb;
                    if let Ok(mut ready) = lock.lock() {
                        *ready = true;
                        cv.notify_all();
                    }
                    Ok(())
                },
            ))?;
            session.StartCapture()?;

            let (unit_tx, unit_rx) = mpsc::channel(32);
            let (observer_unit_tx, observer_unit_rx) = mpsc::channel(12);
            let counters = Arc::new(WindowsPipelineCounters::default());
            let cfg_arc = Arc::new(Mutex::new(config.clone()));
            let latest_tex = Arc::new(Mutex::new(None::<ID3D11Texture2D>));
            let geometry_epoch = Arc::new(AtomicU32::new(1));
            let force_idr = Arc::new(AtomicBool::new(true));
            let stop_flag = Arc::new(AtomicBool::new(false));

            let worker = {
                let pool_w = pool.clone();
                let d3d_w = d3d.clone();
                let cfg_w = Arc::clone(&cfg_arc);
                let latest_w = Arc::clone(&latest_tex);
                let epoch_w = Arc::clone(&geometry_epoch);
                let idr_w = Arc::clone(&force_idr);
                let stop_w = Arc::clone(&stop_flag);
                let gate_w = Arc::clone(&arrived_gate);
                let counters_w = Arc::clone(&counters);

                std::thread::Builder::new()
                    .name("ramulus-wgc-stream".into())
                    .spawn(move || {
                        let start = Instant::now();
                        let mut scaler = VideoScaler::new(
                            &d3d_w,
                            item_size.Width.max(2) as u32,
                            item_size.Height.max(2) as u32,
                            config.width,
                            config.height,
                        )
                        .ok();
                        let mut mf_enc = MfHardwareEncoder::new(
                            &d3d_w,
                            config.width,
                            config.height,
                            config.preferred_codec,
                            config.max_bitrate_bps,
                            config.max_fps,
                        )
                        .ok();
                        let mut obs_slot: Option<(
                            ramulus_computer_core::stream_engine::SecondaryRenditionConfig,
                            VideoScaler,
                            MfHardwareEncoder,
                            Instant,
                        )> = None;
                        let mut last_size: Option<SizeInt32> = Some(item_size);
                        let mut last_emit = Instant::now() - Duration::from_secs(1);

                        while !stop_w.load(Ordering::Acquire) {
                            let Some(frame) = pool_w.TryGetNextFrame().ok() else {
                                let (lock, cv) = &*gate_w;
                                if let Ok(mut ready) = lock.lock() {
                                    if !*ready {
                                        let (guard, _) = cv
                                            .wait_timeout(ready, Duration::from_millis(250))
                                            .unwrap_or_else(|e| e.into_inner());
                                        ready = guard;
                                    }
                                    *ready = false;
                                }
                                continue;
                            };

                            let mut cfg_changed = false;
                            if let Ok(sz) = frame.ContentSize() {
                                if last_size.is_some_and(|p| p.Width != sz.Width || p.Height != sz.Height) {
                                    let _ = pool_w.Recreate(
                                        &d3d_w.winrt_device,
                                        DirectXPixelFormat::B8G8R8A8UIntNormalized,
                                        2,
                                        sz,
                                    );
                                    epoch_w.fetch_add(1, Ordering::AcqRel);
                                    cfg_changed = true;
                                }
                                last_size = Some(sz);
                            }

                            if let Ok(surface) = frame.Surface() {
                                if let Ok(access) = surface.cast::<IDirect3DDxgiInterfaceAccess>() {
                                    if let Ok(tex) = unsafe { access.GetInterface::<ID3D11Texture2D>() } {
                                        counters_w.record_captured();
                                        *latest_w.lock().unwrap_or_else(|p| p.into_inner()) = Some(tex.clone());
                                        let cfg_snap = cfg_w.lock().unwrap_or_else(|p| p.into_inner()).clone();
                                        let min_interval = Duration::from_nanos(
                                            1_000_000_000 / u64::from(cfg_snap.max_fps.clamp(1, 120)),
                                        );
                                        let force_kf = idr_w.swap(false, Ordering::AcqRel);
                                        if !force_kf && !cfg_changed && last_emit.elapsed() < min_interval {
                                            continue;
                                        }
                                        let pts_us = start.elapsed().as_micros() as u64;
                                        let ts_us = monotonic_now_us();
                                        let cur_epoch = epoch_w.load(Ordering::Acquire);
                                        let in_w = last_size.map(|s| s.Width.max(2) as u32).unwrap_or(cfg_snap.width);
                                        let in_h = last_size.map(|s| s.Height.max(2) as u32).unwrap_or(cfg_snap.height);

                                        if let (Some(ref mut sc), Some(ref mut enc)) = (&mut scaler, &mut mf_enc) {
                                            if sc.in_w != in_w
                                                || sc.in_h != in_h
                                                || sc.out_w != cfg_snap.width
                                                || sc.out_h != cfg_snap.height
                                            {
                                                if let Ok(new_sc) = VideoScaler::new(
                                                    &d3d_w,
                                                    in_w,
                                                    in_h,
                                                    cfg_snap.width,
                                                    cfg_snap.height,
                                                ) {
                                                    *sc = new_sc;
                                                }
                                            }
                                            if enc.width != cfg_snap.width
                                                || enc.height != cfg_snap.height
                                                || enc.codec != cfg_snap.preferred_codec
                                                || enc.bitrate_bps
                                                    != cfg_snap.max_bitrate_bps.clamp(100_000, 100_000_000)
                                                || enc.max_fps != cfg_snap.max_fps.clamp(1, 120)
                                            {
                                                if let Ok(new_enc) = MfHardwareEncoder::new(
                                                    &d3d_w,
                                                    cfg_snap.width,
                                                    cfg_snap.height,
                                                    cfg_snap.preferred_codec,
                                                    cfg_snap.max_bitrate_bps,
                                                    cfg_snap.max_fps,
                                                ) {
                                                    *enc = new_enc;
                                                    cfg_changed = true;
                                                }
                                            }
                                            if force_kf || cfg_changed {
                                                enc.force_keyframe();
                                            }
                                            let enc_started = Instant::now();
                                            counters_w.record_submitted();
                                            if let Ok(nv12) = sc.bgra_to_nv12(&tex) {
                                                match enc.encode_nv12(&nv12, pts_us) {
                                                    Ok(Some((bytes, kf))) => {
                                                        last_emit = Instant::now();
                                                        let encode_us = enc_started.elapsed().as_micros() as u64;
                                                        counters_w.record_encoded(encode_us);
                                                        if unit_tx
                                                            .try_send(EncodedUnit {
                                                                codec: enc.codec,
                                                                is_keyframe: kf,
                                                                is_config_change: cfg_changed,
                                                                is_roi: false,
                                                                width: enc.width.min(u16::MAX as u32) as u16,
                                                                height: enc.height.min(u16::MAX as u32) as u16,
                                                                capture_ts_us: ts_us,
                                                                encode_us,
                                                                geometry_epoch: cur_epoch,
                                                                data: bytes,
                                                            })
                                                            .is_err()
                                                        {
                                                            // Dropped delta breaks prediction chain -> request clean IDR.
                                                            idr_w.store(true, Ordering::Release);
                                                        }
                                                        // Dual-rendition single-texture GPU scaling for slow observers (T14).
                                                        match (&cfg_snap.secondary_rendition, &mut obs_slot) {
                                                            (Some(spec), slot) => {
                                                                let rebuild =
                                                                    slot.as_ref().is_none_or(|(s, sc2, _, _)| {
                                                                        s != spec
                                                                            || sc2.in_w != in_w
                                                                            || sc2.in_h != in_h
                                                                    });
                                                                if rebuild {
                                                                    *slot = VideoScaler::new(
                                                                        &d3d_w,
                                                                        in_w,
                                                                        in_h,
                                                                        spec.width,
                                                                        spec.height,
                                                                    )
                                                                    .ok()
                                                                    .and_then(|sc2| {
                                                                        MfHardwareEncoder::new(
                                                                            &d3d_w,
                                                                            spec.width,
                                                                            spec.height,
                                                                            spec.preferred_codec,
                                                                            spec.max_bitrate_bps,
                                                                            spec.max_fps,
                                                                        )
                                                                        .ok()
                                                                        .map(|e2| {
                                                                            (
                                                                                spec.clone(),
                                                                                sc2,
                                                                                e2,
                                                                                Instant::now() - Duration::from_secs(1),
                                                                            )
                                                                        })
                                                                    });
                                                                }
                                                                if let Some((s, sc2, e2, last_obs)) = slot.as_mut() {
                                                                    let obs_iv = Duration::from_nanos(
                                                                        1_000_000_000
                                                                            / u64::from(s.max_fps.clamp(1, 120)),
                                                                    );
                                                                    if last_obs.elapsed() >= obs_iv {
                                                                        if force_kf {
                                                                            e2.force_keyframe();
                                                                        }
                                                                        let o_start = Instant::now();
                                                                        if let Ok(o_nv12) = sc2.bgra_to_nv12(&tex) {
                                                                            if let Ok(Some((o_bytes, o_kf))) =
                                                                                e2.encode_nv12(&o_nv12, pts_us)
                                                                            {
                                                                                *last_obs = Instant::now();
                                                                                let _ = observer_unit_tx.try_send(
                                                                                    EncodedUnit {
                                                                                        codec: e2.codec,
                                                                                        is_keyframe: o_kf,
                                                                                        is_config_change: false,
                                                                                        is_roi: false,
                                                                                        width: e2
                                                                                            .width
                                                                                            .min(u16::MAX as u32)
                                                                                            as u16,
                                                                                        height: e2
                                                                                            .height
                                                                                            .min(u16::MAX as u32)
                                                                                            as u16,
                                                                                        capture_ts_us: ts_us,
                                                                                        encode_us: o_start
                                                                                            .elapsed()
                                                                                            .as_micros()
                                                                                            as u64,
                                                                                        geometry_epoch: cur_epoch,
                                                                                        data: o_bytes,
                                                                                    },
                                                                                );
                                                                            }
                                                                        }
                                                                    }
                                                                }
                                                            }
                                                            (None, slot) => {
                                                                *slot = None;
                                                            }
                                                        }
                                                        continue;
                                                    }
                                                    Ok(None) => {
                                                        // Hardware MFT primed (`NEED_MORE_INPUT`); do NOT fall back
                                                        // to slow CPU PNG while the HW pipeline is warming up.
                                                        continue;
                                                    }
                                                    Err(_) => {}
                                                }
                                            }
                                        }

                                        let png_started = Instant::now();
                                        if let Ok((bgra, w, h)) = read_bgra_texture_to_vec(&d3d_w, &tex) {
                                            if let Ok((png, pw, ph)) = bgra_to_png_roi(&bgra, w, h, None) {
                                                last_emit = Instant::now();
                                                let _ = unit_tx.try_send(EncodedUnit {
                                                    codec: EncodedCodec::PngLossless,
                                                    is_keyframe: true,
                                                    is_config_change: cfg_changed,
                                                    is_roi: false,
                                                    width: pw.min(u16::MAX as u32) as u16,
                                                    height: ph.min(u16::MAX as u32) as u16,
                                                    capture_ts_us: ts_us,
                                                    encode_us: png_started.elapsed().as_micros() as u64,
                                                    geometry_epoch: cur_epoch,
                                                    data: png,
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        let _ = pool_w.RemoveFrameArrived(token);
                    })?
            };

            self.active = Some(ActiveSession {
                d3d,
                _item: item,
                pool,
                session,
                config: cfg_arc,
                latest_tex,
                geometry_epoch,
                force_idr,
                stop_flag,
                arrived_gate,
                unit_rx,
                observer_unit_rx,
                counters,
                worker: Some(worker),
            });
            Ok(())
        }

        fn reconfigure_sync(&mut self, mut config: VideoSourceConfig) -> Result<()> {
            let Some(active) = &self.active else {
                return self.start_sync(config);
            };
            config.width = (config.width.max(2) & !1).min(7680);
            config.height = (config.height.max(2) & !1).min(7680);
            config.max_fps = config.max_fps.clamp(1, 120);
            *active.config.lock().unwrap_or_else(|p| p.into_inner()) = config;
            active.force_idr.store(true, Ordering::Release);
            Ok(())
        }

        fn stop_sync(&mut self) {
            if let Some(mut active) = self.active.take() {
                active.stop_flag.store(true, Ordering::Release);
                let (lock, cv) = &*active.arrived_gate;
                if let Ok(mut ready) = lock.lock() {
                    *ready = true;
                    cv.notify_all();
                }
                let _ = active.session.Close();
                let _ = active.pool.Close();
                if let Some(w) = active.worker.take() {
                    let _ = w.join();
                }
            }
        }
    }

    #[async_trait]
    impl NativeVideoSource for WindowsVideoSource {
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
            let capture_ts_us = monotonic_now_us();
            let started = Instant::now();
            let epoch = self.current_geometry_epoch();
            if let Some(active) = &self.active {
                if let Some(tex) = active.latest_tex.lock().unwrap_or_else(|p| p.into_inner()).clone() {
                    let (bgra, w, h) = read_bgra_texture_to_vec(&active.d3d, &tex)?;
                    let (png, cx, cy, pw, ph) =
                        bgra_to_png_roi_with_origin(&bgra, w, h, roi).map_err(|e| anyhow!(e))?;
                    let data = if roi.is_some() {
                        encode_roi_payload(
                            cx.min(u16::MAX as u32) as u16,
                            cy.min(u16::MAX as u32) as u16,
                            w.min(u16::MAX as u32) as u16,
                            h.min(u16::MAX as u32) as u16,
                            &png,
                        )
                    } else {
                        png
                    };
                    return Ok(EncodedUnit {
                        codec: EncodedCodec::PngLossless,
                        is_keyframe: true,
                        is_config_change: false,
                        is_roi: roi.is_some(),
                        width: pw.min(u16::MAX as u32) as u16,
                        height: ph.min(u16::MAX as u32) as u16,
                        capture_ts_us,
                        encode_us: started.elapsed().as_micros() as u64,
                        geometry_epoch: epoch,
                        data,
                    });
                }
            }
            if let WinTarget::Window(hwnd) = self.target {
                let (bgra, w, h) = crate::wgc::screenshot_window_via_wgc(hwnd as u64)?;
                let (png, cx, cy, pw, ph) = bgra_to_png_roi_with_origin(&bgra, w, h, roi).map_err(|e| anyhow!(e))?;
                let data = if roi.is_some() {
                    encode_roi_payload(
                        cx.min(u16::MAX as u32) as u16,
                        cy.min(u16::MAX as u32) as u16,
                        w.min(u16::MAX as u32) as u16,
                        h.min(u16::MAX as u32) as u16,
                        &png,
                    )
                } else {
                    png
                };
                return Ok(EncodedUnit {
                    codec: EncodedCodec::PngLossless,
                    is_keyframe: true,
                    is_config_change: false,
                    is_roi: roi.is_some(),
                    width: pw.min(u16::MAX as u32) as u16,
                    height: ph.min(u16::MAX as u32) as u16,
                    capture_ts_us,
                    encode_us: started.elapsed().as_micros() as u64,
                    geometry_epoch: epoch,
                    data,
                });
            }
            Err(anyhow!(
                "no cached desktop frame available yet for Windows lossless capture"
            ))
        }

        fn request_keyframe(&mut self) {
            if let Some(active) = &self.active {
                active.force_idr.store(true, Ordering::Release);
                let (lock, cv) = &*active.arrived_gate;
                if let Ok(mut ready) = lock.lock() {
                    *ready = true;
                    cv.notify_all();
                }
            }
        }

        fn current_geometry_epoch(&self) -> u32 {
            self.active
                .as_ref()
                .map(|a| a.geometry_epoch.load(Ordering::Acquire))
                .unwrap_or(1)
        }

        fn try_recv_observer_unit(&mut self) -> Option<EncodedUnit> {
            self.active.as_mut()?.observer_unit_rx.try_recv().ok()
        }

        fn take_pipeline_stats(&mut self, seconds: f64) -> Option<StreamPipelineStats> {
            Some(self.active.as_ref()?.counters.take_stats(seconds))
        }

        async fn stop(&mut self) -> Result<()> {
            self.stop_sync();
            Ok(())
        }
    }

    impl Drop for WindowsVideoSource {
        fn drop(&mut self) {
            self.stop_sync();
        }
    }
}

pub struct WindowsVideoSourceFactory;

#[async_trait]
impl VideoSourceFactory for WindowsVideoSourceFactory {
    async fn open_source(&self, target_id: &str) -> Result<Box<dyn NativeVideoSource>> {
        #[cfg(target_os = "windows")]
        {
            let src = imp::WindowsVideoSource::new(target_id)?;
            Ok(Box::new(src))
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = target_id;
            anyhow::bail!("WindowsVideoSource is only supported on Windows")
        }
    }
}

pub fn video_source_factory() -> Arc<dyn VideoSourceFactory> {
    Arc::new(WindowsVideoSourceFactory)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bgra_to_png_roi_converts_and_crops() {
        let mut bgra = vec![0u8; 4 * 4 * 4];
        for y in 0..4usize {
            for x in 0..4usize {
                let idx = (y * 4 + x) * 4;
                bgra[idx] = 200;
                bgra[idx + 1] = (x * 40) as u8;
                bgra[idx + 2] = (y * 50) as u8;
                bgra[idx + 3] = 255;
            }
        }
        let (full_png, fw, fh) = bgra_to_png_roi(&bgra, 4, 4, None).unwrap();
        assert_eq!((fw, fh), (4, 4));
        assert!(full_png.starts_with(b"\x89PNG\r\n\x1a\n"));

        let (roi_png, rw, rh) = bgra_to_png_roi(&bgra, 4, 4, Some([0.5, 0.5, 0.5, 0.5])).unwrap();
        assert_eq!((rw, rh), (2, 2));
        assert!(roi_png.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn windows_pipeline_stats_and_wasapi_opus_bridge_work() {
        let counters = WindowsPipelineCounters::default();
        for _ in 0..60 {
            counters.record_captured();
            counters.record_submitted();
            counters.record_encoded(2_400);
        }
        let stats = counters.take_stats(1.0);
        assert_eq!(stats.capture_fps, 60.0);
        assert_eq!(stats.submitted_fps, 60.0);
        assert_eq!(stats.encoded_fps, 60.0);
        assert_eq!(stats.encode_latency_us, 2_400);

        let mut audio = WasapiOpusBridge::default_stream().expect("wasapi opus");
        let total = ramulus_media_core::OPUS_FRAME_SAMPLES * 4;
        let mut f32_le = Vec::with_capacity(total * 8);
        for i in 0..total {
            let t = i as f32 / ramulus_media_core::OPUS_SAMPLE_RATE as f32;
            let v = (2.0 * std::f32::consts::PI * 520.0 * t).sin() * 0.4;
            f32_le.extend_from_slice(&v.to_le_bytes());
            f32_le.extend_from_slice(&v.to_le_bytes());
        }
        let frames = audio.push_wasapi_f32_le(&f32_le, 2, 10_000).expect("encode");
        assert_eq!(frames.len(), 4);
        assert!(audio.compression_ratio() > 20.0);
    }
}
