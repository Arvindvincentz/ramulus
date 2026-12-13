// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Windows.Graphics.Capture (WGC) backend for window & monitor capture.
//!
//! Improvements over single-shot polling:
//! - Maintains process-singleton [`ID3D11Device`] + [`ID3D11DeviceContext`] +
//!   WinRT [`IDirect3DDevice`] (`OnceLock`) with `ID3D10Multithread::SetMultithreadProtected(true)`
//!   so `Direct3D11CaptureFramePool::CreateFreeThreaded`, `VideoProcessorBlt`,
//!   and Media Foundation hardware encoders safely share one device without
//!   ~50 ms per-capture device initialization churn.
//! - Uses `Direct3D11CaptureFramePool::CreateFreeThreaded` + `FrameArrived`
//!   event handler notifying a `tokio::sync::Notify` / `Condvar` (zero 50 ms
//!   sleep polling).
//! - Suppresses the Win11 capture border and system cursor (`SetIsBorderRequired(false)`,
//!   `SetIsCursorCaptureEnabled(false)`).

use anyhow::{bail, Context, Result};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

use windows::{
    core::{IInspectable, Interface},
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem},
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::HWND,
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP, D3D_FEATURE_LEVEL_11_0},
            Direct3D10::ID3D10Multithread,
            Direct3D11::{
                D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
                D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
            },
            Dxgi::IDXGIDevice,
            Gdi::HMONITOR,
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
        UI::WindowsAndMessaging::IsIconic,
    },
};

#[derive(Clone)]
pub struct SharedD3D11 {
    pub device: ID3D11Device,
    pub context: ID3D11DeviceContext,
    pub winrt_device: IDirect3DDevice,
}

unsafe impl Send for SharedD3D11 {}
unsafe impl Sync for SharedD3D11 {}

fn create_shared_d3d11(driver_type: D3D_DRIVER_TYPE) -> Result<SharedD3D11> {
    unsafe {
        let mut d3d_device: Option<ID3D11Device> = None;
        let mut d3d_context: Option<ID3D11DeviceContext> = None;
        D3D11CreateDevice(
            None,
            driver_type,
            windows::Win32::Foundation::HMODULE(std::ptr::null_mut()),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            Some(&[D3D_FEATURE_LEVEL_11_0]),
            D3D11_SDK_VERSION,
            Some(&mut d3d_device),
            None,
            Some(&mut d3d_context),
        )
        .with_context(|| format!("D3D11CreateDevice failed ({driver_type:?}, feature-level 11.0 + BGRA)"))?;
        let device = d3d_device.context("D3D11CreateDevice returned a None device")?;
        let context = d3d_context.context("D3D11CreateDevice returned a None context")?;

        if let Ok(mt) = device.cast::<ID3D10Multithread>() {
            let _ = mt.SetMultithreadProtected(true);
        }

        let dxgi_device: IDXGIDevice = device.cast().context("ID3D11Device -> IDXGIDevice cast")?;
        let inspectable = CreateDirect3D11DeviceFromDXGIDevice(&dxgi_device)
            .context("CreateDirect3D11DeviceFromDXGIDevice failed")?;
        let winrt_device: IDirect3DDevice = inspectable
            .cast()
            .context("CreateDirect3D11DeviceFromDXGIDevice -> IDirect3DDevice cast")?;

        Ok(SharedD3D11 {
            device,
            context,
            winrt_device,
        })
    }
}

pub fn shared_d3d11_hardware() -> Result<SharedD3D11> {
    static HW: OnceLock<std::result::Result<SharedD3D11, String>> = OnceLock::new();
    HW.get_or_init(|| create_shared_d3d11(D3D_DRIVER_TYPE_HARDWARE).map_err(|e| format!("{e:#}")))
        .clone()
        .map_err(|msg| anyhow::anyhow!(msg))
}

pub fn shared_d3d11_warp() -> Result<SharedD3D11> {
    static WARP: OnceLock<std::result::Result<SharedD3D11, String>> = OnceLock::new();
    WARP.get_or_init(|| create_shared_d3d11(D3D_DRIVER_TYPE_WARP).map_err(|e| format!("{e:#}")))
        .clone()
        .map_err(|msg| anyhow::anyhow!(msg))
}

pub fn create_capture_item_for_hwnd(hwnd: HWND) -> Result<GraphicsCaptureItem> {
    unsafe {
        let interop_factory: IGraphicsCaptureItemInterop =
            windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .context("IGraphicsCaptureItemInterop activation factory")?;
        interop_factory
            .CreateForWindow(hwnd)
            .context("IGraphicsCaptureItemInterop::CreateForWindow failed")
    }
}

pub fn create_capture_item_for_monitor(hmonitor: HMONITOR) -> Result<GraphicsCaptureItem> {
    unsafe {
        let interop_factory: IGraphicsCaptureItemInterop =
            windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .context("IGraphicsCaptureItemInterop activation factory")?;
        interop_factory
            .CreateForMonitor(hmonitor)
            .context("IGraphicsCaptureItemInterop::CreateForMonitor failed")
    }
}

/// Capture a window via WGC, returning BGRA pixels + (width, height).
pub fn screenshot_window_via_wgc(hwnd: u64) -> Result<(Vec<u8>, u32, u32)> {
    unsafe { wgc_capture_impl(HWND(hwnd as *mut _), false) }
}

/// WARP isolates capture/readback from a broken virtual or hardware D3D driver.
pub fn screenshot_window_via_wgc_software(hwnd: u64) -> Result<(Vec<u8>, u32, u32)> {
    unsafe { wgc_capture_impl(HWND(hwnd as *mut _), true) }
}

unsafe fn wgc_capture_impl(hwnd: HWND, warp: bool) -> Result<(Vec<u8>, u32, u32)> {
    if IsIconic(hwnd).as_bool() {
        bail!(
            "WGC cannot capture a minimized window (no rendered content). \
             Call bring_to_front with this window_id to restore it first. \
             `get_window_state` still returns the UIA tree for a minimized window."
        );
    }

    let d3d = if warp {
        shared_d3d11_warp()?
    } else {
        shared_d3d11_hardware()?
    };

    let item = create_capture_item_for_hwnd(hwnd)?;
    let item_size = item.Size().context("GraphicsCaptureItem::Size")?;
    if item_size.Width <= 0 || item_size.Height <= 0 {
        bail!(
            "WGC item size is {}x{} — target may be hidden/cloaked.",
            item_size.Width,
            item_size.Height
        );
    }

    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &d3d.winrt_device,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        2,
        item_size,
    )
    .context("Direct3D11CaptureFramePool::CreateFreeThreaded")?;
    let session = pool
        .CreateCaptureSession(&item)
        .context("Direct3D11CaptureFramePool::CreateCaptureSession")?;

    let _ = session.SetIsBorderRequired(false);
    let _ = session.SetIsCursorCaptureEnabled(false);

    // Event-driven FrameArrived signal (eliminates 50 ms sleep polling).
    let arrived_gate = Arc::new((Mutex::new(false), Condvar::new()));
    let arrived_notify = Arc::new(tokio::sync::Notify::new());
    let gate_cb = Arc::clone(&arrived_gate);
    let notify_cb = Arc::clone(&arrived_notify);
    let token = pool
        .FrameArrived(&TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
            move |_pool, _args| {
                let (lock, cv) = &*gate_cb;
                if let Ok(mut ready) = lock.lock() {
                    *ready = true;
                    cv.notify_all();
                }
                notify_cb.notify_waiters();
                Ok(())
            },
        ))
        .context("Direct3D11CaptureFramePool::FrameArrived")?;

    session.StartCapture().context("GraphicsCaptureSession::StartCapture")?;

    let deadline = std::time::Instant::now() + Duration::from_millis(1500);
    let mut frame_opt = pool.TryGetNextFrame().ok();
    while frame_opt.is_none() {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        let rem = deadline.saturating_duration_since(now);
        let (lock, cv) = &*arrived_gate;
        if let Ok(mut ready) = lock.lock() {
            if !*ready {
                let (guard, _) = cv.wait_timeout(ready, rem).unwrap_or_else(|e| e.into_inner());
                ready = guard;
            }
            *ready = false;
        }
        frame_opt = pool.TryGetNextFrame().ok();
    }

    let _ = pool.RemoveFrameArrived(token);

    let frame = frame_opt.ok_or_else(|| {
        anyhow::anyhow!(
            "WGC FrameArrived/TryGetNextFrame returned no frame within 1500 ms — \
             DWM may not be compositing this window."
        )
    })?;

    let surface = frame.Surface().context("frame.Surface")?;
    let access: IDirect3DDxgiInterfaceAccess = surface
        .cast()
        .context("IDirect3DSurface -> IDirect3DDxgiInterfaceAccess cast")?;
    let frame_texture: ID3D11Texture2D = access
        .GetInterface()
        .context("IDirect3DDxgiInterfaceAccess::GetInterface(ID3D11Texture2D)")?;

    let bgra = read_bgra_texture_to_vec(&d3d, &frame_texture)?;

    let _ = session.Close();
    let _ = pool.Close();

    Ok(bgra)
}

pub fn read_bgra_texture_to_vec(d3d: &SharedD3D11, frame_texture: &ID3D11Texture2D) -> Result<(Vec<u8>, u32, u32)> {
    unsafe {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        frame_texture.GetDesc(&mut desc);
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        desc.MiscFlags = 0;
        let mut staging: Option<ID3D11Texture2D> = None;
        d3d.device
            .CreateTexture2D(&desc, None, Some(&mut staging))
            .context("CreateTexture2D(staging)")?;
        let staging = staging.context("CreateTexture2D returned a None texture")?;
        d3d.context.CopyResource(&staging, frame_texture);

        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        d3d.context
            .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
            .context("ID3D11DeviceContext::Map")?;
        let width = desc.Width as usize;
        let height = desc.Height as usize;
        let stride = mapped.RowPitch as usize;
        let mut bgra = vec![0u8; width * height * 4];
        let src_base = mapped.pData as *const u8;
        for row in 0..height {
            std::ptr::copy_nonoverlapping(
                src_base.add(row * stride),
                bgra.as_mut_ptr().add(row * width * 4),
                width * 4,
            );
        }
        d3d.context.Unmap(&staging, 0);
        Ok((bgra, desc.Width, desc.Height))
    }
}
