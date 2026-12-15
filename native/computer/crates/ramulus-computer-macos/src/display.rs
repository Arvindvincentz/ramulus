// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

use core_foundation::base::{CFRelease, CFTypeRef};
use core_graphics::display::{CGDisplayBounds, CGMainDisplayID};

extern "C" {
    fn CGDisplayIsOnline(display_id: u32) -> u32;
    fn CGGetOnlineDisplayList(max_displays: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayCopyDisplayMode(display: u32) -> CFTypeRef;
    fn CGDisplayModeGetRefreshRate(mode: CFTypeRef) -> f64;
}

#[derive(Clone, Debug, PartialEq)]
pub struct DisplayInfo {
    pub display_id: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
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
    })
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
            "display.launch_on_display.pre",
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
                    "display.launch_on_display.post",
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
                    .name("ramulus-launch-guard".into())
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

fn online_display_ids() -> Vec<u32> {
    let mut online = [0u32; 32];
    let mut count = 0u32;
    let status = unsafe { CGGetOnlineDisplayList(32, online.as_mut_ptr(), &mut count) };
    if status != 0 {
        return Vec::new();
    }
    online[..count as usize].to_vec()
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
