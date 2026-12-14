// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use core_foundation::base::{CFRelease, CFTypeRef};
use core_graphics::display::{CGDisplayBounds, CGMainDisplayID};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Sel};
use objc2::{msg_send, msg_send_id, sel};
use objc2_foundation::{NSArray, NSPoint, NSSize, NSString};

use crate::cursor_fence::{self, DisplayRect};

const MAX_DISPLAYS: usize = 8;
const MIN_EDGE: u32 = 640;
const MAX_EDGE: u32 = 7680;
const PIXELS_PER_INCH: f64 = 110.0;
const REFRESH_HZ: f64 = 60.0;
pub(crate) const HIGH_REFRESH_HZ: f64 = 120.0;
const VENDOR_ID: u32 = 0x0505;
const PRODUCT_ID: u32 = 0x5678;
const GLOBAL_QUEUE_PRIORITY_HIGH: isize = 2;
const CG_CONFIGURE_FOR_SESSION: u32 = 1;

/// Corner-parking policy for Ramulus virtual displays so they never shift
/// existing physical monitors or expose a full-length shared edge that traps
/// the user's physical mouse.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum VirtualDisplayPlacement {
    #[default]
    Auto,
    BottomRight,
    BottomLeft,
    TopRight,
    TopLeft,
}

impl VirtualDisplayPlacement {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "bottom_right" | "bottom-right" | "bottomright" => Some(Self::BottomRight),
            "bottom_left" | "bottom-left" | "bottomleft" => Some(Self::BottomLeft),
            "top_right" | "top-right" | "topright" => Some(Self::TopRight),
            "top_left" | "top-left" | "topleft" => Some(Self::TopLeft),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::BottomRight => "bottom_right",
            Self::BottomLeft => "bottom_left",
            Self::TopRight => "top_right",
            Self::TopLeft => "top_left",
        }
    }

    fn effective_corner(self) -> Self {
        match self {
            Self::Auto => Self::BottomRight,
            other => other,
        }
    }
}

extern "C" {
    fn CGDisplayIsOnline(display_id: u32) -> u32;
    fn CGGetOnlineDisplayList(max_displays: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn dispatch_get_global_queue(identifier: isize, flags: usize) -> *mut c_void;
    fn CGDisplayCopyDisplayMode(display: u32) -> CFTypeRef;
    fn CGDisplayCopyAllDisplayModes(display: u32, options: CFTypeRef) -> *const c_void;
    fn CGDisplayModeGetWidth(mode: CFTypeRef) -> usize;
    fn CGDisplayModeGetHeight(mode: CFTypeRef) -> usize;
    fn CGDisplayModeGetPixelWidth(mode: CFTypeRef) -> usize;
    fn CGDisplayModeGetRefreshRate(mode: CFTypeRef) -> f64;
    fn CGBeginDisplayConfiguration(config: *mut *mut c_void) -> i32;
    fn CGConfigureDisplayOrigin(config: *mut c_void, display: u32, x: i32, y: i32) -> i32;
    fn CGConfigureDisplayWithDisplayMode(config: *mut c_void, display: u32, mode: CFTypeRef, options: CFTypeRef)
        -> i32;
    fn CGCompleteDisplayConfiguration(config: *mut c_void, option: u32) -> i32;
    fn CGCancelDisplayConfiguration(config: *mut c_void) -> i32;
    fn CFArrayGetCount(the_array: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> CFTypeRef;
    fn CFDictionaryCreate(
        allocator: CFTypeRef,
        keys: *const CFTypeRef,
        values: *const CFTypeRef,
        num_values: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> CFTypeRef;
    static kCGDisplayShowDuplicateLowResolutionModes: CFTypeRef;
    static kCFBooleanTrue: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
}

struct Handle {
    display: Retained<AnyObject>,
    scale: f64,
}

unsafe impl Send for Handle {}

#[derive(Clone, Debug, PartialEq)]
pub struct DisplayInfo {
    pub display_id: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DisplayWindowEntry {
    pub pid: i32,
    pub window_id: u32,
    pub app_name: String,
    pub title: String,
    pub display_id: Option<u32>,
    pub bounds: crate::windows::WindowBounds,
}

static DISPLAYS: Mutex<Option<HashMap<u32, Handle>>> = Mutex::new(None);
static PLACEMENT: Mutex<VirtualDisplayPlacement> = Mutex::new(VirtualDisplayPlacement::Auto);
static PHYSICAL_LAYOUT_SNAPSHOT: Mutex<Option<Vec<DisplayInfo>>> = Mutex::new(None);
// macOS WindowServer persists per-display mode preferences across restarts keyed by
// (vendorID, productID, serialNum). Seed the counter per daemon process outside the
// legacy 0x6001.. range so a freshly created virtual display never inherits a stale
// pinned mode that blocks subsequent CGVirtualDisplay::applySettings: resizes.
static NEXT_SERIAL: OnceLock<AtomicU32> = OnceLock::new();

fn next_serial() -> u32 {
    let counter = NEXT_SERIAL.get_or_init(|| {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();
        let seed = ((nanos as u32) ^ ((nanos >> 32) as u32) ^ pid.wrapping_mul(0x9E37_79B9)) | 0x0001_0000;
        AtomicU32::new(seed)
    });
    let mut serial = counter.fetch_add(1, Ordering::Relaxed);
    if serial < 0x0001_0000 {
        serial = counter.fetch_add(1, Ordering::Relaxed) | 0x0001_0000;
    }
    serial
}

pub fn validate_size(width: u32, height: u32) -> Result<(), String> {
    for (label, edge) in [("width", width), ("height", height)] {
        if !(MIN_EDGE..=MAX_EDGE).contains(&edge) {
            return Err(format!(
                "{label} must be between {MIN_EDGE} and {MAX_EDGE} pixels, got {edge}"
            ));
        }
    }
    Ok(())
}

/// Input uses global logical coordinates, independent of the current mode's pixel density.
pub fn input_display_geometry(display_id: Option<u32>) -> Option<DisplayInfo> {
    let display_id = display_id.unwrap_or_else(|| unsafe { CGMainDisplayID() });
    if unsafe { CGDisplayIsOnline(display_id) } == 0 {
        return None;
    }
    let bounds = unsafe { CGDisplayBounds(display_id) };
    Some(DisplayInfo {
        display_id,
        x: bounds.origin.x,
        y: bounds.origin.y,
        width: bounds.size.width,
        height: bounds.size.height,
        scale: mode_scale_of(display_id),
    })
}

fn mode_scale_of(display_id: u32) -> f64 {
    unsafe {
        let mode = CGDisplayCopyDisplayMode(display_id);
        if mode.is_null() {
            return 1.0;
        }
        let mw = CGDisplayModeGetWidth(mode) as f64;
        let pw = CGDisplayModeGetPixelWidth(mode) as f64;
        CFRelease(mode);
        if mw > 0.0 && pw > 0.0 {
            (pw / mw).clamp(1.0, 4.0)
        } else {
            1.0
        }
    }
}

pub fn bounds_of(display_id: u32) -> DisplayInfo {
    let bounds = unsafe { CGDisplayBounds(display_id) };
    let (width, height, scale) = unsafe {
        let mode = CGDisplayCopyDisplayMode(display_id);
        if !mode.is_null() {
            let mw = CGDisplayModeGetWidth(mode) as f64;
            let mh = CGDisplayModeGetHeight(mode) as f64;
            let pw = CGDisplayModeGetPixelWidth(mode) as f64;
            CFRelease(mode);
            let sc = if mw > 0.0 && pw > 0.0 {
                (pw / mw).clamp(1.0, 4.0)
            } else {
                1.0
            };
            if mw > 0.0 && mh > 0.0 {
                (mw, mh, sc)
            } else {
                (bounds.size.width, bounds.size.height, sc)
            }
        } else {
            (bounds.size.width, bounds.size.height, 1.0)
        }
    };
    DisplayInfo {
        display_id,
        x: bounds.origin.x,
        y: bounds.origin.y,
        width,
        height,
        scale,
    }
}

/// Resolve which online display currently owns a window rect (by center or max overlap).
pub fn display_id_for_bounds(bounds: &crate::windows::WindowBounds) -> Option<u32> {
    let online = online_display_ids();
    if online.is_empty() {
        return None;
    }
    let cx = bounds.x + bounds.width * 0.5;
    let cy = bounds.y + bounds.height * 0.5;
    let mut best_overlap: Option<(u32, f64)> = None;
    for did in online {
        let cg = unsafe { CGDisplayBounds(did) };
        if cg.size.width <= 0.0 || cg.size.height <= 0.0 {
            continue;
        }
        if cx >= cg.origin.x
            && cx < cg.origin.x + cg.size.width
            && cy >= cg.origin.y
            && cy < cg.origin.y + cg.size.height
        {
            return Some(did);
        }
        let dbounds = crate::windows::WindowBounds {
            x: cg.origin.x,
            y: cg.origin.y,
            width: cg.size.width,
            height: cg.size.height,
        };
        let ov = crate::windows::overlap_area(bounds, &dbounds);
        if ov > 0.0 && best_overlap.is_none_or(|(_, best)| ov > best) {
            best_overlap = Some((did, ov));
        }
    }
    best_overlap.map(|(did, _)| did)
}

/// Enumerate visible layer-0 non-daemon windows currently positioned on `display_id`.
pub fn windows_on_display(display_id: u32) -> Vec<DisplayWindowEntry> {
    let own_pid = std::process::id() as i32;
    let mut out = Vec::new();
    for win in crate::windows::all_windows() {
        if win.layer != 0 || win.pid == own_pid || win.bounds.width < 80.0 || win.bounds.height <= 44.0 {
            continue;
        }
        if win.title.is_empty()
            && matches!(
                win.app_name.as_str(),
                "ramulus-computer" | "Cua Driver" | "Window Server" | "Dock" | "Spotlight"
            )
        {
            continue;
        }
        if display_id_for_bounds(&win.bounds) == Some(display_id) {
            out.push(DisplayWindowEntry {
                pid: win.pid,
                window_id: win.window_id,
                app_name: win.app_name,
                title: win.title,
                display_id: Some(display_id),
                bounds: win.bounds,
            });
        }
    }
    out
}

/// Move a specific window (`pid`, `window_id`) onto `target_display_id` (or primary if `target_display_id == 0`)
/// without stealing foreground focus.
pub fn move_window_to_display(
    pid: i32,
    window_id: u32,
    target_display_id: u32,
) -> Result<crate::windows::WindowBounds, String> {
    let dest_id = if target_display_id == 0 {
        unsafe { CGMainDisplayID() }
    } else {
        target_display_id
    };
    if unsafe { CGDisplayIsOnline(dest_id) } == 0 {
        return Err(format!("target display {dest_id} is not online"));
    }
    let dest_cg = unsafe { CGDisplayBounds(dest_id) };
    let dest = crate::windows::WindowBounds {
        x: dest_cg.origin.x,
        y: dest_cg.origin.y,
        width: dest_cg.size.width,
        height: dest_cg.size.height,
    };
    let current = crate::windows::all_windows()
        .into_iter()
        .find(|w| w.pid == pid && w.window_id == window_id)
        .ok_or_else(|| format!("window {window_id} (pid {pid}) not found"))?;
    let next_w = current.bounds.width.min((dest.width - 32.0).max(320.0)).max(240.0);
    let next_h = current.bounds.height.min((dest.height - 56.0).max(240.0)).max(200.0);
    let tx = dest.x + ((dest.width - next_w) * 0.5).max(16.0);
    let ty = dest.y + 36.0 + ((dest.height - 36.0 - next_h) * 0.35).max(0.0);

    unsafe {
        let app = crate::ax::bindings::AXUIElementCreateApplication(pid);
        if app.is_null() {
            return Err(format!("AXUIElementCreateApplication failed for pid {pid}"));
        }
        let _ = crate::ax::bindings::AXUIElementSetMessagingTimeout(app, 0.5);
        let ax_windows = crate::ax::bindings::copy_ax_windows_including(app, pid, window_id);
        let mut moved = false;
        for ax_win in ax_windows {
            if !moved && crate::ax::bindings::ax_get_window_id(ax_win) == Some(window_id) {
                let _ = crate::ax::bindings::AXUIElementSetMessagingTimeout(ax_win, 0.5);
                if crate::ax::bindings::set_point_attr(ax_win, "AXPosition", tx, ty)
                    == crate::ax::bindings::kAXErrorSuccess
                {
                    let _ = crate::ax::bindings::set_size_attr(ax_win, "AXSize", next_w, next_h);
                    let _ = crate::ax::bindings::set_point_attr(ax_win, "AXPosition", tx, ty);
                    moved = true;
                }
            }
            CFRelease(ax_win as CFTypeRef);
        }
        CFRelease(app as CFTypeRef);
        if !moved {
            return Err(format!("could not move window {window_id} via Accessibility API"));
        }
    }
    Ok(crate::windows::WindowBounds {
        x: tx,
        y: ty,
        width: next_w,
        height: next_h,
    })
}

/// Launch an application or URL in the background (`open -g`) without stealing focus,
/// wait briefly for its window to appear, and move that window onto `display_id`.
///
/// Wraps launch with [`crate::focus_steal::FocusStealPreventer`] (wildcard ->
/// targeted overlap, matching `LaunchAppTool`) plus a 2.5s detached watchdog so
/// apps like Chrome/Electron/Safari that call `NSApp.activate(ignoringOtherApps:)`
/// during `applicationDidFinishLaunching` never steal focus from the user.
pub fn launch_on_display(
    display_id: u32,
    app: Option<&str>,
    url: Option<&str>,
) -> Result<(Option<i32>, Option<u32>, bool), String> {
    if unsafe { CGDisplayIsOnline(display_id) } == 0 {
        return Err(format!("display {display_id} is not online"));
    }
    let before_ids: std::collections::HashSet<u32> = crate::windows::all_windows()
        .into_iter()
        .filter(|w| w.layer == 0)
        .map(|w| w.window_id)
        .collect();

    let prior_front = crate::apps::frontmost_pid();
    let prior_key_wid = prior_front.and_then(crate::input::skylight::key_window_of_pid);
    let watch = crate::focus_arbiter::UndoWatch::arm();
    let wildcard_lease = prior_front.map(|prior| {
        crate::focus_steal::FocusStealPreventer::begin_suppression_for_key_window(
            None,
            prior,
            prior_key_wid,
            "virtual_display.launch_on_display.pre",
            watch.clone(),
        )
    });

    let mut cmd = std::process::Command::new("/usr/bin/open");
    cmd.arg("-g"); // Background launch — never steal foreground focus from user
    if let Some(app_spec) = app.map(str::trim).filter(|s| !s.is_empty()) {
        if app_spec.contains('.') && !app_spec.ends_with(".app") && !app_spec.contains('/') {
            cmd.arg("-b").arg(app_spec);
        } else {
            cmd.arg("-a").arg(app_spec);
        }
    }
    if let Some(u) = url.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.arg(u);
    }
    let status = cmd.status().map_err(|e| format!("failed to launch via open: {e}"))?;
    if !status.success() {
        drop(wildcard_lease);
        return Err(format!("open exited with status {status}"));
    }

    let own_pid = std::process::id() as i32;
    let app_lower = app.map(|s| s.trim().to_ascii_lowercase());
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(3500);
    while std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(120));
        let wins = crate::windows::all_windows();
        // Prefer newly appeared layer-0 windows; fall back to matching app window not yet on display_id.
        let candidate = wins
            .iter()
            .find(|w| {
                w.layer == 0
                    && w.pid != own_pid
                    && w.bounds.width >= 120.0
                    && w.bounds.height > 44.0
                    && !before_ids.contains(&w.window_id)
                    && app_lower
                        .as_deref()
                        .is_none_or(|q| w.app_name.to_ascii_lowercase().contains(q) || q.contains('.'))
            })
            .or_else(|| {
                app_lower.as_deref().and_then(|q| {
                    wins.iter().find(|w| {
                        w.layer == 0
                            && w.pid != own_pid
                            && w.bounds.width >= 120.0
                            && w.bounds.height > 44.0
                            && w.app_name.to_ascii_lowercase().contains(q)
                            && display_id_for_bounds(&w.bounds) != Some(display_id)
                    })
                })
            });
        if let Some(win) = candidate {
            let moved = move_window_to_display(win.pid, win.window_id, display_id).is_ok();
            if let Some(prior) = prior_front.filter(|&p| p != win.pid) {
                let targeted_lease = crate::focus_steal::FocusStealPreventer::begin_suppression_for_key_window(
                    Some(win.pid),
                    prior,
                    prior_key_wid,
                    "virtual_display.launch_on_display.post",
                    watch.clone(),
                );
                drop(wildcard_lease);
                if crate::apps::frontmost_pid() == Some(win.pid)
                    && watch.decide_for(Some(win.pid), Some(prior)) == crate::focus_arbiter::Decision::Undo
                {
                    let _ = crate::input::skylight::restore_user_front_and_key(prior, prior_key_wid);
                }
                let launched_pid = win.pid;
                let _ = std::thread::Builder::new()
                    .name("ramulus-vd-launch-guard".into())
                    .spawn(move || {
                        let _lease = targeted_lease;
                        let until = std::time::Instant::now() + std::time::Duration::from_millis(2500);
                        while std::time::Instant::now() < until {
                            if !watch.epoch().is_current() || watch.has_left() {
                                break;
                            }
                            if crate::apps::frontmost_pid() == Some(launched_pid) {
                                if watch.decide_for(Some(launched_pid), Some(prior))
                                    == crate::focus_arbiter::Decision::Leave
                                {
                                    break;
                                }
                                let _ = crate::input::skylight::restore_user_front_and_key(prior, prior_key_wid);
                            }
                            std::thread::sleep(std::time::Duration::from_millis(150));
                        }
                    });
            } else {
                drop(wildcard_lease);
            }
            return Ok((Some(win.pid), Some(win.window_id), moved));
        }
    }
    // Even if no new window was matched (e.g. URL opened in an existing browser tab),
    // restore the user's prior app if launch stole focus.
    if let Some(prior) = prior_front {
        if let Some(current) = crate::apps::frontmost_pid().filter(|&p| p != prior) {
            if watch.decide_for(Some(current), Some(prior)) == crate::focus_arbiter::Decision::Undo {
                let _ = crate::input::skylight::restore_user_front_and_key(prior, prior_key_wid);
            }
        }
    }
    drop(wildcard_lease);
    Ok((None, None, false))
}

pub fn current_placement() -> VirtualDisplayPlacement {
    *PLACEMENT.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn set_placement(placement: VirtualDisplayPlacement) {
    {
        let mut p = PLACEMENT.lock().unwrap_or_else(|e| e.into_inner());
        if *p == placement {
            return;
        }
        *p = placement;
    }
    if !owned_display_ids().is_empty() {
        apply_isolated_layout();
    }
}

pub fn is_virtual_display(display_id: u32) -> bool {
    let guard = DISPLAYS.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().is_some_and(|map| map.contains_key(&display_id))
}

fn owned_display_ids() -> Vec<u32> {
    let guard = DISPLAYS.lock().unwrap_or_else(|e| e.into_inner());
    let mut ids: Vec<u32> = guard
        .as_ref()
        .map(|map| map.keys().copied().collect())
        .unwrap_or_default();
    ids.sort_unstable();
    ids
}

fn online_display_ids() -> Vec<u32> {
    let mut online = [0u32; 32];
    let mut count = 0u32;
    let status = unsafe { CGGetOnlineDisplayList(32, online.as_mut_ptr(), &mut count) };
    if status != 0 {
        return Vec::new();
    }
    online[..count as usize].to_vec()
}

/// Online displays that are NOT Ramulus-created virtual displays.
pub fn list_physical_displays() -> Vec<DisplayInfo> {
    let owned = owned_display_ids();
    online_display_ids()
        .into_iter()
        .filter(|id| !owned.contains(id))
        .filter_map(|id| input_display_geometry(Some(id)))
        .collect()
}

pub fn physical_display_count() -> usize {
    list_physical_displays().len()
}

fn to_rect(info: &DisplayInfo) -> DisplayRect {
    DisplayRect {
        display_id: info.display_id,
        x: info.x,
        y: info.y,
        width: info.width,
        height: info.height,
    }
}

/// Pure, deterministic layout planner for virtual displays.
///
/// Places the first virtual display at an outermost corner of the physical
/// display union with **1px corner contact** and **strictly zero overlap**
/// against every physical display (keeping every physical monitor's origin
/// completely untouched). Additional virtual displays stack outward away from
/// physical screens.
pub fn compute_isolated_virtual_origins(
    physicals: &[DisplayInfo],
    virtuals: &[(u32, f64, f64)],
    placement: VirtualDisplayPlacement,
) -> Vec<(u32, i32, i32)> {
    if virtuals.is_empty() {
        return Vec::new();
    }
    let corner = placement.effective_corner();
    if physicals.is_empty() {
        let mut cursor_x = 0.0_f64;
        return virtuals
            .iter()
            .map(|&(id, w, _)| {
                let x = cursor_x.round() as i32;
                cursor_x += w.max(1.0);
                (id, x, 0)
            })
            .collect();
    }

    let mut out = Vec::with_capacity(virtuals.len());
    let (first_id, first_w, first_h) = virtuals[0];
    let (mut cur_x, cur_y) = match corner {
        VirtualDisplayPlacement::BottomRight | VirtualDisplayPlacement::Auto => {
            let anchor = physicals
                .iter()
                .max_by(|a, b| {
                    (a.x + a.width)
                        .total_cmp(&(b.x + b.width))
                        .then_with(|| (a.y + a.height).total_cmp(&(b.y + b.height)))
                })
                .unwrap();
            (
                (anchor.x + anchor.width).round(),
                (anchor.y + anchor.height - 1.0).round(),
            )
        }
        VirtualDisplayPlacement::BottomLeft => {
            let anchor = physicals
                .iter()
                .min_by(|a, b| {
                    a.x.total_cmp(&b.x)
                        .then_with(|| (b.y + b.height).total_cmp(&(a.y + a.height)))
                })
                .unwrap();
            ((anchor.x - first_w).round(), (anchor.y + anchor.height - 1.0).round())
        }
        VirtualDisplayPlacement::TopRight => {
            let anchor = physicals
                .iter()
                .max_by(|a, b| {
                    (a.x + a.width)
                        .total_cmp(&(b.x + b.width))
                        .then_with(|| b.y.total_cmp(&a.y))
                })
                .unwrap();
            ((anchor.x + anchor.width).round(), (anchor.y - first_h + 1.0).round())
        }
        VirtualDisplayPlacement::TopLeft => {
            let anchor = physicals
                .iter()
                .min_by(|a, b| a.x.total_cmp(&b.x).then_with(|| a.y.total_cmp(&b.y)))
                .unwrap();
            ((anchor.x - first_w).round(), (anchor.y - first_h + 1.0).round())
        }
    };

    out.push((first_id, cur_x as i32, cur_y as i32));
    let stack_left = matches!(
        corner,
        VirtualDisplayPlacement::BottomLeft | VirtualDisplayPlacement::TopLeft
    );
    let mut prev_w = first_w;
    for &(id, w, _h) in virtuals.iter().skip(1) {
        if stack_left {
            cur_x -= w.round();
        } else {
            cur_x += prev_w.round();
        }
        out.push((id, cur_x as i32, cur_y as i32));
        prev_w = w;
        let _ = cur_y;
    }
    out
}

fn snapshot_physical_layout_if_needed() {
    let mut snap = PHYSICAL_LAYOUT_SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner());
    if snap.is_none() {
        let physicals = list_physical_displays();
        if !physicals.is_empty() {
            *snap = Some(physicals);
        }
    }
}

fn effective_physical_baseline() -> Vec<DisplayInfo> {
    let current = list_physical_displays();
    let snap = PHYSICAL_LAYOUT_SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref saved) = *snap {
        // Merge saved origins onto currently online physical displays so
        // hot-plugged/disconnected monitors are handled gracefully while
        // preserving every existing physical display's exact original (x, y).
        current
            .into_iter()
            .map(|mut d| {
                if let Some(orig) = saved.iter().find(|s| s.display_id == d.display_id) {
                    d.x = orig.x;
                    d.y = orig.y;
                }
                d
            })
            .collect()
    } else {
        current
    }
}

/// Apply an atomic, session-scoped (`CG_CONFIGURE_FOR_SESSION`) display
/// arrangement that pins every physical display to its original origin and
/// parks every virtual display at the isolated outer corner, then refreshes
/// [`cursor_fence`].
pub fn apply_isolated_layout() {
    let physicals = effective_physical_baseline();
    let owned = owned_display_ids();
    let online = online_display_ids();
    let active_virtuals: Vec<(u32, f64, f64)> = owned
        .into_iter()
        .filter(|id| online.contains(id))
        .filter_map(|id| {
            let geom = input_display_geometry(Some(id))?;
            Some((id, geom.width, geom.height))
        })
        .collect();

    if active_virtuals.is_empty() {
        cursor_fence::sync_geometry(physicals.iter().map(to_rect).collect(), Vec::new());
        return;
    }

    let placement = current_placement();
    let planned = compute_isolated_virtual_origins(&physicals, &active_virtuals, placement);

    unsafe {
        let mut config: *mut c_void = std::ptr::null_mut();
        if CGBeginDisplayConfiguration(&mut config) == 0 && !config.is_null() {
            let mut ok = true;
            for phys in &physicals {
                if CGConfigureDisplayOrigin(config, phys.display_id, phys.x.round() as i32, phys.y.round() as i32) != 0
                {
                    ok = false;
                }
            }
            for &(vd_id, vx, vy) in &planned {
                if CGConfigureDisplayOrigin(config, vd_id, vx, vy) != 0 {
                    ok = false;
                }
            }
            if ok {
                let status = CGCompleteDisplayConfiguration(config, CG_CONFIGURE_FOR_SESSION);
                if status != 0 {
                    tracing::warn!(status, "CGCompleteDisplayConfiguration for isolated layout failed");
                }
            } else {
                let _ = CGCancelDisplayConfiguration(config);
            }
        }
    }

    // Re-read authoritative WindowServer bounds for Cursor Guard.
    let live_physicals: Vec<DisplayRect> = list_physical_displays().iter().map(to_rect).collect();
    let live_virtuals: Vec<DisplayRect> = active_virtuals
        .iter()
        .filter_map(|&(id, _, _)| input_display_geometry(Some(id)))
        .map(|d| to_rect(&d))
        .collect();
    cursor_fence::sync_geometry(live_physicals, live_virtuals);
}

fn restore_physical_layout_if_drifted() {
    let saved = {
        let mut snap = PHYSICAL_LAYOUT_SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner());
        snap.take()
    };
    let Some(saved) = saved else {
        return;
    };
    let current = list_physical_displays();
    let drifted = current.iter().any(|d| {
        saved
            .iter()
            .find(|s| s.display_id == d.display_id)
            .is_some_and(|orig| (d.x - orig.x).abs() > 0.5 || (d.y - orig.y).abs() > 0.5)
    });
    if !drifted {
        return;
    }
    unsafe {
        let mut config: *mut c_void = std::ptr::null_mut();
        if CGBeginDisplayConfiguration(&mut config) == 0 && !config.is_null() {
            let mut ok = true;
            for d in &current {
                if let Some(orig) = saved.iter().find(|s| s.display_id == d.display_id) {
                    if CGConfigureDisplayOrigin(config, d.display_id, orig.x.round() as i32, orig.y.round() as i32) != 0
                    {
                        ok = false;
                    }
                }
            }
            if ok {
                let _ = CGCompleteDisplayConfiguration(config, CG_CONFIGURE_FOR_SESSION);
            } else {
                let _ = CGCancelDisplayConfiguration(config);
            }
        }
    }
}

pub fn list() -> Vec<DisplayInfo> {
    let ids = owned_display_ids();
    if ids.is_empty() {
        return Vec::new();
    }
    let online = online_display_ids();
    ids.into_iter()
        .filter(|id| online.contains(id))
        .map(bounds_of)
        .collect()
}

pub fn create(width: u32, height: u32, name: &str) -> Result<DisplayInfo, String> {
    create_with_scale(width, height, 1.0, name)
}

pub fn create_with_scale(width: u32, height: u32, scale: f64, name: &str) -> Result<DisplayInfo, String> {
    validate_size(width, height)?;
    let requested_scale = normalize_scale(width, height, scale);
    snapshot_physical_layout_if_needed();
    let display_id = {
        let mut guard = DISPLAYS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if map.len() >= MAX_DISPLAYS {
            return Err(format!("at most {MAX_DISPLAYS} virtual displays"));
        }
        let serial = next_serial();
        let handle = unsafe { build(width, height, requested_scale, name, serial)? };
        let display_id: u32 = unsafe { msg_send![&*handle.display, displayID] };
        if display_id == 0 {
            return Err("CGVirtualDisplay returned display id 0".into());
        }
        map.insert(display_id, handle);
        display_id
    };
    if let Err(error) = wait_for_display_mode(display_id, width, height, requested_scale, REFRESH_HZ) {
        let _ = remove(display_id);
        return Err(error);
    }
    apply_isolated_layout();
    Ok(bounds_of(display_id))
}

pub fn normalize_scale(width: u32, height: u32, scale: f64) -> f64 {
    if scale >= 1.5 && width.saturating_mul(2) <= MAX_EDGE && height.saturating_mul(2) <= MAX_EDGE {
        2.0
    } else {
        1.0
    }
}

pub fn compute_restored_window_origin(
    win: &crate::windows::WindowBounds,
    primary: &crate::windows::WindowBounds,
) -> (f64, f64) {
    compute_restored_window_origin_cascaded(win, primary, 0)
}

pub fn compute_restored_window_origin_cascaded(
    win: &crate::windows::WindowBounds,
    primary: &crate::windows::WindowBounds,
    cascade_index: usize,
) -> (f64, f64) {
    let min_x = primary.x;
    let max_x = (primary.x + (primary.width - win.width.min(primary.width)).max(0.0)).max(min_x);
    let min_y = primary.y + 32.0; // clear menu bar
    let max_y = (primary.y + (primary.height - win.height.min(primary.height)).max(0.0)).max(min_y);
    let step = ((cascade_index % 8) as f64) * 28.0;
    let target_x = (primary.x + 48.0 + step).clamp(min_x, max_x);
    let target_y = (primary.y + 48.0 + step).clamp(min_y, max_y);
    (target_x, target_y)
}

/// Move any live windows currently positioned on `display_id` back into the
/// primary display bounds before releasing `CGVirtualDisplay`.
pub fn restore_windows_from_display(display_id: u32) -> usize {
    let primary_id = unsafe { CGMainDisplayID() };
    if display_id == 0 || display_id == primary_id {
        return 0;
    }
    let vcg = unsafe { CGDisplayBounds(display_id) };
    if vcg.size.width <= 0.0 || vcg.size.height <= 0.0 {
        return 0;
    }
    let pcg = unsafe { CGDisplayBounds(primary_id) };
    if pcg.size.width <= 0.0 || pcg.size.height <= 0.0 {
        return 0;
    }
    let vbounds = crate::windows::WindowBounds {
        x: vcg.origin.x,
        y: vcg.origin.y,
        width: vcg.size.width,
        height: vcg.size.height,
    };
    let pbounds = crate::windows::WindowBounds {
        x: pcg.origin.x,
        y: pcg.origin.y,
        width: pcg.size.width,
        height: pcg.size.height,
    };

    let own_pid = std::process::id() as i32;
    let mut moved = 0usize;
    let mut by_pid: HashMap<i32, Vec<crate::windows::WindowInfo>> = HashMap::new();
    for win in crate::windows::all_windows() {
        if win.layer != 0 || win.pid == own_pid || win.bounds.width <= 1.0 || win.bounds.height <= 1.0 {
            continue;
        }
        let cx = win.bounds.x + win.bounds.width * 0.5;
        let cy = win.bounds.y + win.bounds.height * 0.5;
        let center_on_v =
            cx >= vbounds.x && cx < vbounds.x + vbounds.width && cy >= vbounds.y && cy < vbounds.y + vbounds.height;
        let overlap_v = crate::windows::overlap_area(&win.bounds, &vbounds);
        let overlap_p = crate::windows::overlap_area(&win.bounds, &pbounds);
        if center_on_v || overlap_v > overlap_p {
            by_pid.entry(win.pid).or_default().push(win);
        }
    }

    for (pid, wins) in by_pid {
        unsafe {
            let app = crate::ax::bindings::AXUIElementCreateApplication(pid);
            if app.is_null() {
                continue;
            }
            let _ = crate::ax::bindings::AXUIElementSetMessagingTimeout(app, 0.4);
            for win in wins {
                let ax_windows = crate::ax::bindings::copy_ax_windows_including(app, pid, win.window_id);
                let mut found = false;
                for ax_win in ax_windows {
                    if !found && crate::ax::bindings::ax_get_window_id(ax_win) == Some(win.window_id) {
                        let _ = crate::ax::bindings::AXUIElementSetMessagingTimeout(ax_win, 0.4);
                        if win.bounds.width > pbounds.width || win.bounds.height > pbounds.height {
                            let clamped_w = win.bounds.width.min((pbounds.width - 40.0).max(320.0));
                            let clamped_h = win.bounds.height.min((pbounds.height - 64.0).max(240.0));
                            let _ = crate::ax::bindings::set_size_attr(ax_win, "AXSize", clamped_w, clamped_h);
                        }
                        let (tx, ty) = compute_restored_window_origin_cascaded(&win.bounds, &pbounds, moved);
                        if crate::ax::bindings::set_point_attr(ax_win, "AXPosition", tx, ty)
                            == crate::ax::bindings::kAXErrorSuccess
                        {
                            moved += 1;
                        }
                        found = true;
                    }
                    CFRelease(ax_win as CFTypeRef);
                }
            }
            CFRelease(app as CFTypeRef);
        }
    }
    moved
}

unsafe fn switch_cg_display_mode(display_id: u32, width: u32, height: u32, scale: f64, refresh_hz: f64) -> bool {
    let keys = [kCGDisplayShowDuplicateLowResolutionModes];
    let values = [kCFBooleanTrue];
    let opts = CFDictionaryCreate(
        std::ptr::null(),
        keys.as_ptr(),
        values.as_ptr(),
        1,
        std::ptr::addr_of!(kCFTypeDictionaryKeyCallBacks),
        std::ptr::addr_of!(kCFTypeDictionaryValueCallBacks),
    );
    let modes = CGDisplayCopyAllDisplayModes(display_id, opts);
    if !opts.is_null() {
        CFRelease(opts);
    }
    if modes.is_null() {
        return false;
    }
    let count = CFArrayGetCount(modes);
    let want_hidpi = scale >= 1.5;
    let mut best_mode: Option<CFTypeRef> = None;
    let mut fallback_mode: Option<CFTypeRef> = None;
    for idx in 0..count {
        let mode = CFArrayGetValueAtIndex(modes, idx);
        if mode.is_null() {
            continue;
        }
        let mw = CGDisplayModeGetWidth(mode) as u32;
        let mh = CGDisplayModeGetHeight(mode) as u32;
        let pw = CGDisplayModeGetPixelWidth(mode) as u32;
        if mw == width && mh == height && (CGDisplayModeGetRefreshRate(mode) - refresh_hz).abs() < 0.5 {
            let is_hidpi = pw >= width.saturating_mul(2);
            if is_hidpi == want_hidpi {
                best_mode = Some(mode);
                break;
            }
            // A refresh-rate upgrade must preserve the current backing scale.
            if refresh_hz <= REFRESH_HZ && fallback_mode.is_none() {
                fallback_mode = Some(mode);
            }
        }
    }
    let mut switched = false;
    if let Some(mode) = best_mode.or(fallback_mode) {
        let mut config: *mut c_void = std::ptr::null_mut();
        if CGBeginDisplayConfiguration(&mut config) == 0 && !config.is_null() {
            if CGConfigureDisplayWithDisplayMode(config, display_id, mode, std::ptr::null()) == 0 {
                if CGCompleteDisplayConfiguration(config, CG_CONFIGURE_FOR_SESSION) == 0 {
                    switched = true;
                }
            } else {
                let _ = CGCancelDisplayConfiguration(config);
            }
        }
    }
    CFRelease(modes as CFTypeRef);
    switched
}

pub(crate) fn refresh_hz(display_id: u32) -> Option<f64> {
    unsafe {
        let mode = CGDisplayCopyDisplayMode(display_id);
        if mode.is_null() {
            return None;
        }
        let hz = CGDisplayModeGetRefreshRate(mode);
        CFRelease(mode);
        (hz > 0.0).then_some(hz)
    }
}

fn meets_refresh_rate(actual: f64, requested: f64) -> bool {
    // WindowServer can already have picked the faster advertised mode. Do
    // not reconfigure the entire desktop just to lower it from 120 to 60 Hz.
    actual >= requested - 0.5
}

/// Best effort. A slow source can still be captured at its native cadence.
pub(crate) fn enable_high_refresh(display_id: u32) {
    if !is_virtual_display(display_id)
        || refresh_hz(display_id).is_some_and(|hz| meets_refresh_rate(hz, HIGH_REFRESH_HZ))
    {
        return;
    }
    let info = bounds_of(display_id);
    let switched = unsafe {
        switch_cg_display_mode(
            display_id,
            info.width as u32,
            info.height as u32,
            info.scale,
            HIGH_REFRESH_HZ,
        )
    };
    if !switched {
        tracing::debug!(display_id, "virtual display kept its current refresh rate");
    }
}

pub fn resize(display_id: u32, width: u32, height: u32) -> Result<DisplayInfo, String> {
    resize_with_scale(display_id, width, height, None)
}

pub fn resize_with_scale(
    display_id: u32,
    width: u32,
    height: u32,
    scale_override: Option<f64>,
) -> Result<DisplayInfo, String> {
    validate_size(width, height)?;
    let Classes {
        settings: settings_class,
        mode: mode_class,
        ..
    } = classes()?;
    let (applied_refresh, effective_scale) = {
        let mut guard = DISPLAYS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(handle) = guard.as_mut().and_then(|map| map.get_mut(&display_id)) else {
            return Err(format!("display {display_id} was not created by this driver"));
        };
        let target_scale = normalize_scale(width, height, scale_override.unwrap_or(handle.scale));
        handle.scale = target_scale;
        let requested_refresh = refresh_hz(display_id)
            .filter(|rate| *rate >= HIGH_REFRESH_HZ - 0.5)
            .map_or(REFRESH_HZ, |_| HIGH_REFRESH_HZ);
        let applied = unsafe {
            apply_modes(
                &handle.display,
                settings_class,
                mode_class,
                width,
                height,
                target_scale,
                requested_refresh,
            )
        }
        .ok_or_else(|| format!("CGVirtualDisplay resize({width}x{height}@{target_scale}x) failed"))?;
        (applied, target_scale)
    };

    let _ = wait_for_display_mode(display_id, width, height, effective_scale, applied_refresh)?;
    apply_isolated_layout();
    Ok(bounds_of(display_id))
}

fn wait_for_display_mode(
    display_id: u32,
    width: u32,
    height: u32,
    expected_scale: f64,
    expected_refresh: f64,
) -> Result<DisplayInfo, String> {
    let started = std::time::Instant::now();
    let deadline = started + std::time::Duration::from_millis(2500);
    let mut last_switch_attempt: Option<std::time::Instant> = None;
    let want_hidpi = expected_scale >= 1.5;
    loop {
        let info = bounds_of(display_id);
        let scale_ok = !want_hidpi || info.scale >= 1.5 || started.elapsed() >= std::time::Duration::from_millis(800);
        if info.width.round() as u32 == width
            && info.height.round() as u32 == height
            && scale_ok
            && refresh_hz(display_id).is_none_or(|hz| meets_refresh_rate(hz, expected_refresh))
        {
            return Ok(info);
        }
        let now = std::time::Instant::now();
        if now >= deadline {
            return Err(format!(
                "CGVirtualDisplay {display_id} mode({width}x{height}@{expected_scale}x) did not take effect (bounds remain {}x{}@{}x)",
                info.width.round() as u32,
                info.height.round() as u32,
                info.scale
            ));
        }
        if now.duration_since(started) >= std::time::Duration::from_millis(15)
            && last_switch_attempt
                .map(|prev| now.duration_since(prev) >= std::time::Duration::from_millis(60))
                .unwrap_or(true)
        {
            let _ = unsafe { switch_cg_display_mode(display_id, width, height, expected_scale, expected_refresh) };
            last_switch_attempt = Some(now);
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
}

unsafe fn apply_modes(
    display: &AnyObject,
    settings_class: &AnyClass,
    mode_class: &AnyClass,
    width: u32,
    height: u32,
    scale: f64,
    preferred: f64,
) -> Option<f64> {
    let settings: Retained<AnyObject> = msg_send_id![settings_class, new];
    let hidpi = u32::from(scale >= 1.5);
    let _: () = msg_send![&*settings, setHiDPI: hidpi];
    // WindowServer interprets the mode dimensions as logical points and applies
    // the backing scale from setHiDPI. The initializer takes 32-bit dimensions.
    let make_mode = |hz: f64| -> Retained<AnyObject> {
        msg_send_id![
            msg_send_id![mode_class, alloc],
            initWithWidth: width,
            height: height,
            refreshRate: hz
        ]
    };
    let alternate = if preferred == REFRESH_HZ {
        HIGH_REFRESH_HZ
    } else {
        REFRESH_HZ
    };
    let modes = NSArray::from_vec(vec![make_mode(preferred), make_mode(alternate)]);
    let _: () = msg_send![&*settings, setModes: &*modes];
    let applied: bool = msg_send![display, applySettings: &*settings];
    if applied {
        return Some(preferred);
    }
    let modes = NSArray::from_vec(vec![make_mode(REFRESH_HZ)]);
    let _: () = msg_send![&*settings, setModes: &*modes];
    let applied: bool = msg_send![display, applySettings: &*settings];
    applied.then_some(REFRESH_HZ)
}

pub fn remove(display_id: u32) -> Result<(), String> {
    {
        let guard = DISPLAYS.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.as_ref().is_some_and(|map| map.contains_key(&display_id)) {
            return Err(format!("display {display_id} was not created by this driver"));
        }
    }
    let _ = restore_windows_from_display(display_id);
    if let Some((cx, cy)) = crate::input::mouse::current_desktop_pointer_position() {
        let _ = cursor_fence::rescue_cursor_if_stranded(cx, cy);
    }
    let remaining = {
        let mut guard = DISPLAYS.lock().unwrap_or_else(|e| e.into_inner());
        let removed = guard.as_mut().and_then(|map| map.remove(&display_id));
        if removed.is_none() {
            return Err(format!("display {display_id} was not created by this driver"));
        }
        guard.as_ref().map(|m| m.len()).unwrap_or(0)
    };
    if remaining == 0 {
        cursor_fence::shutdown();
        restore_physical_layout_if_drifted();
    } else {
        apply_isolated_layout();
    }
    Ok(())
}

/// Restore all windows from driver-created virtual displays and release the
/// displays cleanly on daemon shutdown / crash-cleanup.
pub fn restore_windows_on_exit() -> usize {
    let ids = owned_display_ids();
    let mut moved = 0usize;
    for id in &ids {
        moved += restore_windows_from_display(*id);
    }
    // After the last virtual display was released there is nowhere to
    // strand a cursor. CGEventCreate can stall during display reconfiguration.
    if !ids.is_empty() {
        if let Some((cx, cy)) = crate::input::mouse::current_desktop_pointer_position() {
            let _ = cursor_fence::rescue_cursor_if_stranded(cx, cy);
        }
    }
    {
        let mut guard = DISPLAYS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_mut() {
            for id in ids {
                map.remove(&id);
            }
        }
    }
    cursor_fence::shutdown();
    restore_physical_layout_if_drifted();
    moved
}

// CGVirtualDisplay* are private CoreGraphics classes. Check every class and
// selector before messaging them, so a macOS release that renames or drops one
// returns an error instead of raising an Objective-C exception.
fn class(name: &str, selectors: &[Sel]) -> Result<&'static AnyClass, String> {
    let class = AnyClass::get(name).ok_or_else(|| format!("{name} is not available on this macOS build"))?;
    match selectors.iter().find(|sel| !class.responds_to(**sel)) {
        Some(missing) => Err(format!(
            "{name} does not respond to {} on this macOS build",
            missing.name()
        )),
        None => Ok(class),
    }
}

struct Classes {
    descriptor: &'static AnyClass,
    settings: &'static AnyClass,
    mode: &'static AnyClass,
    display: &'static AnyClass,
}

fn classes() -> Result<Classes, String> {
    Ok(Classes {
        descriptor: class(
            "CGVirtualDisplayDescriptor",
            &[
                sel!(setName:),
                sel!(setMaxPixelsWide:),
                sel!(setMaxPixelsHigh:),
                sel!(setSizeInMillimeters:),
                sel!(setWhitePoint:),
                sel!(setBluePrimary:),
                sel!(setGreenPrimary:),
                sel!(setRedPrimary:),
                sel!(setVendorID:),
                sel!(setProductID:),
                sel!(setSerialNum:),
                sel!(setQueue:),
            ],
        )?,
        settings: class("CGVirtualDisplaySettings", &[sel!(setHiDPI:), sel!(setModes:)])?,
        mode: class("CGVirtualDisplayMode", &[sel!(initWithWidth:height:refreshRate:)])?,
        display: class(
            "CGVirtualDisplay",
            &[sel!(initWithDescriptor:), sel!(applySettings:), sel!(displayID)],
        )?,
    })
}

unsafe fn build(width: u32, height: u32, scale: f64, name: &str, serial: u32) -> Result<Handle, String> {
    let Classes {
        descriptor: descriptor_class,
        settings: settings_class,
        mode: mode_class,
        display: display_class,
    } = classes()?;

    let descriptor: Retained<AnyObject> = msg_send_id![descriptor_class, new];
    let ns_name = NSString::from_str(name);
    let queue = dispatch_get_global_queue(GLOBAL_QUEUE_PRIORITY_HIGH, 0) as *mut AnyObject;
    let size_mm = NSSize::new(
        25.4 * f64::from(width) / PIXELS_PER_INCH,
        25.4 * f64::from(height) / PIXELS_PER_INCH,
    );
    let _: () = msg_send![&*descriptor, setName: &*ns_name];
    let _: () = msg_send![&*descriptor, setMaxPixelsWide: MAX_EDGE];
    let _: () = msg_send![&*descriptor, setMaxPixelsHigh: MAX_EDGE];
    let _: () = msg_send![&*descriptor, setSizeInMillimeters: size_mm];
    // Standard sRGB / Rec.709 primaries (D65) keep virtual-display rendering
    // color-matched to ScreenCaptureKit sRGB capture, VideoToolbox BT.709 VUI,
    // and browser Canvas/WebCodecs presentation with zero static-refresh color shift.
    let _: () = msg_send![&*descriptor, setWhitePoint: NSPoint::new(0.3127, 0.3290)];
    let _: () = msg_send![&*descriptor, setBluePrimary: NSPoint::new(0.1500, 0.0600)];
    let _: () = msg_send![&*descriptor, setGreenPrimary: NSPoint::new(0.3000, 0.6000)];
    let _: () = msg_send![&*descriptor, setRedPrimary: NSPoint::new(0.6400, 0.3300)];
    let _: () = msg_send![&*descriptor, setVendorID: VENDOR_ID];
    let _: () = msg_send![&*descriptor, setProductID: PRODUCT_ID];
    let _: () = msg_send![&*descriptor, setSerialNum: serial];
    let _: () = msg_send![&*descriptor, setQueue: queue];

    let display: Option<Retained<AnyObject>> =
        msg_send_id![msg_send_id![display_class, alloc], initWithDescriptor: &*descriptor];
    let display = display.ok_or("CGVirtualDisplay initWithDescriptor failed")?;

    if apply_modes(&display, settings_class, mode_class, width, height, scale, REFRESH_HZ).is_none() {
        return Err("CGVirtualDisplay applySettings failed".into());
    }
    Ok(Handle { display, scale })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn faster_virtual_display_already_meets_the_requested_rate() {
        assert!(meets_refresh_rate(120.0, 60.0));
        assert!(meets_refresh_rate(119.88, 120.0));
        assert!(meets_refresh_rate(59.94, 60.0));
        assert!(!meets_refresh_rate(60.0, 120.0));
        assert!(!meets_refresh_rate(30.0, 60.0));
    }

    #[test]
    fn size_limits_reject_out_of_range_edges() {
        assert!(validate_size(1920, 1080).is_ok());
        assert!(validate_size(639, 1080).is_err());
        assert!(validate_size(1920, 7681).is_err());
    }

    #[test]
    fn a_missing_private_class_or_selector_is_an_error() {
        assert!(class("CGVirtualDisplayNoSuchClass", &[]).is_err());
        let err = class("NSObject", &[sel!(applySettings:)]).unwrap_err();
        assert!(err.contains("applySettings:"), "{err}");
        assert!(class("NSObject", &[sel!(description)]).is_ok());
    }

    #[test]
    fn this_macos_has_every_private_class_and_selector_the_guard_checks() {
        if let Err(err) = classes() {
            panic!("{err}");
        }
    }

    #[test]
    fn removing_or_resizing_an_unknown_display_is_an_error() {
        assert!(remove(4_000_000_000).is_err());
        assert!(resize(4_000_000_000, 1280, 720).is_err());
        assert_eq!(restore_windows_from_display(0), 0);
    }

    #[test]
    fn compute_restored_window_origin_keeps_window_on_primary_bounds() {
        let primary = crate::windows::WindowBounds {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        };
        let win = crate::windows::WindowBounds {
            x: 1920.0,
            y: 120.0,
            width: 800.0,
            height: 600.0,
        };
        let (x, y) = compute_restored_window_origin(&win, &primary);
        assert!(x >= primary.x && x + win.width <= primary.x + primary.width);
        assert!(y >= primary.y + 32.0 && y + win.height <= primary.y + primary.height);
    }

    #[test]
    fn next_serial_avoids_legacy_range_and_increments() {
        let a = next_serial();
        let b = next_serial();
        assert!(a >= 0x0001_0000);
        assert_eq!(b, a.wrapping_add(1));
    }

    #[test]
    fn isolated_virtual_display_placement_never_overlaps_multi_monitor_physical_layout() {
        let physicals = vec![
            DisplayInfo {
                display_id: 1,
                x: 0.0,
                y: 0.0,
                width: 1440.0,
                height: 900.0,
                scale: 2.0,
            },
            DisplayInfo {
                display_id: 2,
                x: 1440.0,
                y: -252.0,
                width: 2048.0,
                height: 1152.0,
                scale: 2.0,
            },
        ];
        let virtuals = vec![(101, 1440.0, 900.0), (102, 1280.0, 720.0)];

        for placement in [
            VirtualDisplayPlacement::Auto,
            VirtualDisplayPlacement::BottomRight,
            VirtualDisplayPlacement::BottomLeft,
            VirtualDisplayPlacement::TopRight,
            VirtualDisplayPlacement::TopLeft,
        ] {
            let placed = compute_isolated_virtual_origins(&physicals, &virtuals, placement);
            assert_eq!(placed.len(), 2);
            for (idx, &(id, vx, vy)) in placed.iter().enumerate() {
                let (_, vw, vh) = virtuals[idx];
                let vr = (f64::from(vx), f64::from(vy), vw, vh);
                for p in &physicals {
                    let x_overlap = (vr.0 + vr.2).min(p.x + p.width) - vr.0.max(p.x);
                    let y_overlap = (vr.1 + vr.3).min(p.y + p.height) - vr.1.max(p.y);
                    assert!(
                        x_overlap <= 0.0 || y_overlap <= 0.0,
                        "placement={placement:?} vd={id} overlapped physical {}: {vr:?} vs {p:?}",
                        p.display_id
                    );
                }
            }
        }

        // Verify Auto / BottomRight parks at exact 1px bottom-right corner contact of external display.
        let br = compute_isolated_virtual_origins(&physicals, &[(101, 1440.0, 900.0)], VirtualDisplayPlacement::Auto);
        assert_eq!(br, vec![(101, 3488, 899)]);

        // Verify BottomLeft parks at exact 1px bottom-left corner contact of built-in display.
        let bl =
            compute_isolated_virtual_origins(&physicals, &[(101, 1440.0, 900.0)], VirtualDisplayPlacement::BottomLeft);
        assert_eq!(bl, vec![(101, -1440, 899)]);
    }

    #[test]
    fn cascaded_window_restore_separates_multiple_windows_within_primary() {
        let primary = crate::windows::WindowBounds {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        };
        let win = crate::windows::WindowBounds {
            x: 3488.0,
            y: 900.0,
            width: 800.0,
            height: 600.0,
        };
        let p0 = compute_restored_window_origin_cascaded(&win, &primary, 0);
        let p1 = compute_restored_window_origin_cascaded(&win, &primary, 1);
        assert_ne!(p0, p1);
        assert!((p1.0 - p0.0 - 28.0).abs() < 1e-6);
        assert!((p1.1 - p0.1 - 28.0).abs() < 1e-6);
    }

    #[test]
    fn normalize_scale_promotes_hidpi_when_backing_fits_max_edge() {
        assert_eq!(normalize_scale(1440, 900, 2.0), 2.0);
        assert_eq!(normalize_scale(2560, 1440, 2.0), 2.0);
        assert_eq!(normalize_scale(1440, 900, 1.0), 1.0);
        assert_eq!(normalize_scale(5000, 3000, 2.0), 1.0);
    }
}
