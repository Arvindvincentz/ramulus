// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Non-intrusive physical cursor boundary guard ("Cursor Guard") for macOS
//! virtual displays.
//!
//! When Ramulus creates one or more isolated `CGVirtualDisplay` instances,
//! macOS WindowServer still links displays in a unified virtual coordinate
//! space. Even with 1px corner-only parking, fast cursor sweeps or transient
//! warps can push the user's physical mouse onto an invisible virtual display.
//!
//! `cursor_fence` solves this cleanly:
//! - Installs a lightweight `kCGSessionEventTap` ONLY while at least one
//!   Ramulus virtual display exists and Cursor Guard is enabled (0% overhead
//!   when idle or disabled).
//! - Lets Ramulus-tagged synthetic events (`RAMULUS_SYNTHETIC_USER_DATA`) and
//!   events within an active [`SyntheticActionGuard`] pass through untouched.
//! - Lets users explicitly hold `Control + Option` to cross deliberately if
//!   they ever wish to drag a window across manually.
//! - Clamps any stray physical mouse movement or click back onto the nearest
//!   physical display without the 0.25s CoreGraphics post-warp suppression
//!   freeze (`CGEventSourceSetLocalEventsSuppressionInterval(0.0)`).
//! - Tracks the last known physical pointer location so same-host
//!   [`ViewerPointerRestore`](crate::input::mouse::ViewerPointerRestore) can
//!   always restore to a real monitor even across rapid back-to-back actions.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::thread::{self, JoinHandle};

use core_graphics::geometry::CGPoint;

/// Magic `kCGEventSourceUserData` tag (`"RMLSINPT"`) stamped onto Ramulus
/// synthetic pointer events so the Cursor Guard never mistakes them for the
/// user's physical mouse.
pub const RAMULUS_SYNTHETIC_USER_DATA: i64 = 0x524D_4C53_494E_5054;

/// `CGEventField::kCGEventSourceUserData` (42).
pub const K_CG_EVENT_SOURCE_USER_DATA: u32 = 42;

const K_CG_SESSION_EVENT_TAP: u32 = 1;
const K_CG_HEAD_INSERT_EVENT_TAP: u32 = 0;
const K_CG_EVENT_TAP_OPTION_DEFAULT: u32 = 0;

const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
const K_CG_EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
const K_CG_EVENT_RIGHT_MOUSE_DRAGGED: u32 = 7;
const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
const K_CG_EVENT_OTHER_MOUSE_DRAGGED: u32 = 27;

const K_CG_EVENT_TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const K_CG_EVENT_TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;

const K_CG_EVENT_SOURCE_STATE_HID_SYSTEM: i32 = 1;

type CFMachPortRef = *mut c_void;
type CFRunLoopSourceRef = *mut c_void;
type CFRunLoopRef = *mut c_void;
type CFStringRef = *const c_void;
type CGEventRef = *mut c_void;
type CGEventTapProxy = *mut c_void;
type CGEventSourceRef = *mut c_void;

type CGEventTapCallBack = unsafe extern "C" fn(
    proxy: CGEventTapProxy,
    event_type: u32,
    event: CGEventRef,
    user_info: *mut c_void,
) -> CGEventRef;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFAllocatorDefault: *const c_void;
    static kCFRunLoopCommonModes: CFStringRef;

    fn CFRelease(cf: *const c_void);
    fn CFRetain(cf: *const c_void) -> *const c_void;
    fn CFMachPortCreateRunLoopSource(allocator: *const c_void, port: CFMachPortRef, order: isize)
        -> CFRunLoopSourceRef;
    fn CFMachPortInvalidate(port: CFMachPortRef);
    fn CFRunLoopGetCurrent() -> CFRunLoopRef;
    fn CFRunLoopAddSource(rl: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFStringRef);
    fn CFRunLoopRemoveSource(rl: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFStringRef);
    fn CFRunLoopRun();
    fn CFRunLoopStop(rl: CFRunLoopRef);
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventTapCreate(
        tap: u32,
        place: u32,
        options: u32,
        events_of_interest: u64,
        callback: CGEventTapCallBack,
        user_info: *mut c_void,
    ) -> CFMachPortRef;
    fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
    fn CGEventGetLocation(event: CGEventRef) -> CGPoint;
    fn CGEventSetLocation(event: CGEventRef, x: f64, y: f64);
    fn CGEventGetFlags(event: CGEventRef) -> u64;
    fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
    fn CGEventSourceCreate(state_id: i32) -> CGEventSourceRef;
    fn CGEventSourceSetLocalEventsSuppressionInterval(source: CGEventSourceRef, seconds: f64);
    fn CGWarpMouseCursorPosition(new_cursor_position: CGPoint) -> i32;
}

/// Logical display rectangle in CoreGraphics global coordinates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DisplayRect {
    pub display_id: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl DisplayRect {
    #[inline]
    pub fn contains(&self, x: f64, y: f64) -> bool {
        self.width > 0.0
            && self.height > 0.0
            && x >= self.x
            && x < self.x + self.width
            && y >= self.y
            && y < self.y + self.height
    }

    /// Nearest point strictly inside this rect (inset by `margin` so the
    /// cursor doesn't immediately re-trigger edge crossings).
    #[inline]
    pub fn clamp_point(&self, x: f64, y: f64, margin: f64) -> (f64, f64) {
        let inset_x = margin.min((self.width - 1.0).max(0.0) * 0.5);
        let inset_y = margin.min((self.height - 1.0).max(0.0) * 0.5);
        let min_x = self.x + inset_x;
        let max_x = (self.x + self.width - 1.0 - inset_x).max(min_x);
        let min_y = self.y + inset_y;
        let max_y = (self.y + self.height - 1.0 - inset_y).max(min_y);
        (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
    }

    #[inline]
    fn squared_distance_to(&self, x: f64, y: f64) -> f64 {
        let dx = if x < self.x {
            self.x - x
        } else if x > self.x + self.width {
            x - (self.x + self.width)
        } else {
            0.0
        };
        let dy = if y < self.y {
            self.y - y
        } else if y > self.y + self.height {
            y - (self.y + self.height)
        } else {
            0.0
        };
        dx * dx + dy * dy
    }
}

#[derive(Clone, Debug, Default)]
struct FenceGeometry {
    physical: Vec<DisplayRect>,
    virtual_displays: Vec<DisplayRect>,
}

struct SendRunLoop(CFRunLoopRef);
unsafe impl Send for SendRunLoop {}

struct TapWorker {
    run_loop: SendRunLoop,
    handle: Option<JoinHandle<()>>,
}

static ENABLED: AtomicBool = AtomicBool::new(true);
static ACTIVE: AtomicBool = AtomicBool::new(false);
static SYNTHETIC_DEPTH: AtomicUsize = AtomicUsize::new(0);
static GEOMETRY: OnceLock<RwLock<FenceGeometry>> = OnceLock::new();
static LAST_PHYSICAL: OnceLock<Mutex<Option<(f64, f64)>>> = OnceLock::new();
static WORKER: OnceLock<Mutex<Option<TapWorker>>> = OnceLock::new();

fn geometry() -> &'static RwLock<FenceGeometry> {
    GEOMETRY.get_or_init(|| RwLock::new(FenceGeometry::default()))
}

fn last_physical() -> &'static Mutex<Option<(f64, f64)>> {
    LAST_PHYSICAL.get_or_init(|| Mutex::new(None))
}

fn worker_slot() -> &'static Mutex<Option<TapWorker>> {
    WORKER.get_or_init(|| Mutex::new(None))
}

/// RAII scope guard that marks an active Ramulus synthetic pointer action so
/// the Cursor Guard lets synthetic virtual-display events pass through
/// without clamping.
pub struct SyntheticActionGuard {
    _private: (),
}

impl SyntheticActionGuard {
    pub fn enter() -> Self {
        SYNTHETIC_DEPTH.fetch_add(1, Ordering::AcqRel);
        Self { _private: () }
    }
}

impl Drop for SyntheticActionGuard {
    fn drop(&mut self) {
        let _ = SYNTHETIC_DEPTH.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Clear the 0.25s CoreGraphics post-warp local hardware input suppression
/// interval on a `CGEventSource` (or on a fresh HID-state source).
pub fn disable_local_suppression_on_hid_source() {
    unsafe {
        let src = CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_HID_SYSTEM);
        if !src.is_null() {
            CGEventSourceSetLocalEventsSuppressionInterval(src, 0.0);
            CFRelease(src as *const c_void);
        }
    }
}

/// Warp the hardware cursor immediately without triggering CoreGraphics's
/// default 0.25s local hardware mouse/keyboard suppression freeze.
pub fn warp_cursor_zero_suppress(point: CGPoint) -> i32 {
    disable_local_suppression_on_hid_source();
    unsafe { CGWarpMouseCursorPosition(point) }
}

/// Returns whether Cursor Guard is configured to be enabled.
pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::Acquire)
}

/// Returns whether the macOS Cursor Guard event tap is actively running.
pub fn is_active() -> bool {
    ACTIVE.load(Ordering::Acquire)
}

/// Enable or disable Cursor Guard dynamically. Immediately starts or stops the
/// event tap based on whether any virtual displays are currently live.
pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::Release);
    reconcile_tap_lifecycle();
}

/// Refresh the active physical and virtual display geometry used by Cursor
/// Guard, starting the event tap when virtual displays exist (and enabled) or
/// tearing it down cleanly when none remain.
pub fn sync_geometry(physical: Vec<DisplayRect>, virtual_displays: Vec<DisplayRect>) {
    {
        let mut g = geometry().write().unwrap_or_else(|e| e.into_inner());
        g.physical = physical;
        g.virtual_displays = virtual_displays;
    }
    reconcile_tap_lifecycle();
}

/// Returns `true` if `(x, y)` lies inside any Ramulus-owned virtual display.
pub fn is_on_virtual_display(x: f64, y: f64) -> bool {
    let g = geometry().read().unwrap_or_else(|e| e.into_inner());
    point_in_any(x, y, &g.virtual_displays)
}

/// Returns `true` if `(x, y)` lies inside any physical (non-virtual) display.
pub fn is_on_physical_display(x: f64, y: f64) -> bool {
    let g = geometry().read().unwrap_or_else(|e| e.into_inner());
    point_in_any(x, y, &g.physical)
}

/// Record a known good physical-display pointer location.
pub fn record_physical_position(x: f64, y: f64) {
    if !x.is_finite() || !y.is_finite() {
        return;
    }
    if let Ok(mut guard) = last_physical().try_lock() {
        *guard = Some((x, y));
    }
}

/// Read the last known physical-display pointer location, if any.
pub fn last_physical_position() -> Option<(f64, f64)> {
    last_physical().lock().ok().and_then(|g| *g)
}

/// Clamp `(x, y)` back onto the nearest physical display. Falls back to the
/// center of the first physical display if no geometry matches.
pub fn clamp_to_physical(x: f64, y: f64) -> Option<(f64, f64)> {
    let g = geometry().read().unwrap_or_else(|e| e.into_inner());
    let last = last_physical_position();
    clamp_point_to_physical_rects(x, y, &g.physical, last)
}

/// Immediately rescue the hardware pointer onto the nearest physical display if
/// it is currently stranded inside a virtual display. Returns `true` if a
/// rescue warp was performed.
pub fn rescue_cursor_if_stranded(current_x: f64, current_y: f64) -> bool {
    let g = geometry().read().unwrap_or_else(|e| e.into_inner());
    if g.virtual_displays.is_empty() || !point_in_any(current_x, current_y, &g.virtual_displays) {
        return false;
    }
    let fallback = last_physical_position();
    let Some((rx, ry)) = clamp_point_to_physical_rects(current_x, current_y, &g.physical, fallback) else {
        return false;
    };
    drop(g);
    warp_cursor_zero_suppress(CGPoint::new(rx, ry)) == 0
}

/// Pure containment helper.
pub fn point_in_any(x: f64, y: f64, rects: &[DisplayRect]) -> bool {
    rects.iter().any(|r| r.contains(x, y))
}

/// Pure clamping helper: clamps `(x, y)` onto the nearest physical display rect
/// (inset 2px inside the edge so repeated motion doesn't oscillate across the
/// 1px corner contact). If `fallback` is already inside a physical display and
/// `(x, y)` is far inside a virtual display, prefers clamping toward the
/// nearest physical edge so physical motion feels like hitting a real monitor
/// bezel.
pub fn clamp_point_to_physical_rects(
    x: f64,
    y: f64,
    physical: &[DisplayRect],
    fallback: Option<(f64, f64)>,
) -> Option<(f64, f64)> {
    if physical.is_empty() {
        return fallback;
    }
    if let Some(rect) = physical.iter().find(|r| r.contains(x, y)) {
        return Some(rect.clamp_point(x, y, 0.0));
    }
    let nearest = physical
        .iter()
        .min_by(|a, b| a.squared_distance_to(x, y).total_cmp(&b.squared_distance_to(x, y)))?;
    let (cx, cy) = nearest.clamp_point(x, y, 2.0);
    if cx.is_finite() && cy.is_finite() {
        Some((cx, cy))
    } else {
        fallback.or(Some((
            nearest.x + nearest.width * 0.5,
            nearest.y + nearest.height * 0.5,
        )))
    }
}

fn reconcile_tap_lifecycle() {
    let should_run = {
        let g = geometry().read().unwrap_or_else(|e| e.into_inner());
        ENABLED.load(Ordering::Acquire) && !g.virtual_displays.is_empty() && !g.physical.is_empty()
    };

    let mut slot = worker_slot().lock().unwrap_or_else(|e| e.into_inner());
    if should_run {
        if slot.is_some() {
            return;
        }
        if let Some(worker) = start_tap_worker() {
            *slot = Some(worker);
        }
    } else if let Some(mut worker) = slot.take() {
        unsafe {
            CFRunLoopStop(worker.run_loop.0);
            CFRelease(worker.run_loop.0 as *const c_void);
        }
        if let Some(handle) = worker.handle.take() {
            let _ = handle.join();
        }
        ACTIVE.store(false, Ordering::Release);
    }
}

/// Stop Cursor Guard unconditionally (e.g. during daemon shutdown).
pub fn shutdown() {
    {
        let mut g = geometry().write().unwrap_or_else(|e| e.into_inner());
        g.virtual_displays.clear();
    }
    reconcile_tap_lifecycle();
}

struct TapContext {
    tap: CFMachPortRef,
}

unsafe extern "C" fn event_tap_callback(
    _proxy: CGEventTapProxy,
    event_type: u32,
    event: CGEventRef,
    user_info: *mut c_void,
) -> CGEventRef {
    if event_type == K_CG_EVENT_TAP_DISABLED_BY_TIMEOUT || event_type == K_CG_EVENT_TAP_DISABLED_BY_USER_INPUT {
        if !user_info.is_null() {
            let ctx = &*(user_info as *const TapContext);
            if !ctx.tap.is_null() {
                CGEventTapEnable(ctx.tap, true);
            }
        }
        return event;
    }

    if event.is_null() || !ENABLED.load(Ordering::Acquire) || SYNTHETIC_DEPTH.load(Ordering::Acquire) > 0 {
        return event;
    }

    // Never interfere with Ramulus-generated synthetic input events.
    if CGEventGetIntegerValueField(event, K_CG_EVENT_SOURCE_USER_DATA) == RAMULUS_SYNTHETIC_USER_DATA {
        return event;
    }

    // Escape hatch: holding Control + Option intentionally lets the user cross
    // onto the virtual display manually.
    let flags = CGEventGetFlags(event);
    let bypass_mask = K_CG_EVENT_FLAG_MASK_CONTROL | K_CG_EVENT_FLAG_MASK_ALTERNATE;
    if (flags & bypass_mask) == bypass_mask {
        return event;
    }

    let loc = CGEventGetLocation(event);
    let Ok(g) = geometry().try_read() else {
        return event;
    };
    if g.virtual_displays.is_empty() || g.physical.is_empty() {
        return event;
    }

    if point_in_any(loc.x, loc.y, &g.physical) {
        record_physical_position(loc.x, loc.y);
        return event;
    }

    if point_in_any(loc.x, loc.y, &g.virtual_displays) {
        let fallback = last_physical().try_lock().ok().and_then(|l| *l);
        if let Some((cx, cy)) = clamp_point_to_physical_rects(loc.x, loc.y, &g.physical, fallback) {
            let clamped = CGPoint::new(cx, cy);
            drop(g);
            let _ = warp_cursor_zero_suppress(clamped);
            CGEventSetLocation(event, cx, cy);
            record_physical_position(cx, cy);
        }
    }

    event
}

fn start_tap_worker() -> Option<TapWorker> {
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Option<SendRunLoop>>();
    let handle = thread::Builder::new()
        .name("ramulus-cursor-fence".into())
        .spawn(move || unsafe {
            let mask: u64 = (1u64 << K_CG_EVENT_MOUSE_MOVED)
                | (1u64 << K_CG_EVENT_LEFT_MOUSE_DRAGGED)
                | (1u64 << K_CG_EVENT_RIGHT_MOUSE_DRAGGED)
                | (1u64 << K_CG_EVENT_OTHER_MOUSE_DRAGGED)
                | (1u64 << K_CG_EVENT_LEFT_MOUSE_DOWN)
                | (1u64 << K_CG_EVENT_RIGHT_MOUSE_DOWN)
                | (1u64 << K_CG_EVENT_OTHER_MOUSE_DOWN);

            let ctx = Box::into_raw(Box::new(TapContext {
                tap: std::ptr::null_mut(),
            }));
            let tap = CGEventTapCreate(
                K_CG_SESSION_EVENT_TAP,
                K_CG_HEAD_INSERT_EVENT_TAP,
                K_CG_EVENT_TAP_OPTION_DEFAULT,
                mask,
                event_tap_callback,
                ctx as *mut c_void,
            );
            if tap.is_null() {
                drop(Box::from_raw(ctx));
                tracing::warn!(
                    "Cursor Guard event tap unavailable (Accessibility permission may be pending); falling back to corner-parked isolation"
                );
                let _ = ready_tx.send(None);
                return;
            }
            (*ctx).tap = tap;

            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
            if source.is_null() {
                CFMachPortInvalidate(tap);
                CFRelease(tap as *const c_void);
                drop(Box::from_raw(ctx));
                let _ = ready_tx.send(None);
                return;
            }

            let rl = CFRunLoopGetCurrent();
            CFRetain(rl as *const c_void);
            CFRunLoopAddSource(rl, source, kCFRunLoopCommonModes);
            CGEventTapEnable(tap, true);
            ACTIVE.store(true, Ordering::Release);
            let _ = ready_tx.send(Some(SendRunLoop(rl)));

            CFRunLoopRun();

            ACTIVE.store(false, Ordering::Release);
            CGEventTapEnable(tap, false);
            CFRunLoopRemoveSource(rl, source, kCFRunLoopCommonModes);
            CFMachPortInvalidate(tap);
            CFRelease(source as *const c_void);
            CFRelease(tap as *const c_void);
            drop(Box::from_raw(ctx));
        })
        .ok()?;

    match ready_rx.recv() {
        Ok(Some(run_loop)) => Some(TapWorker {
            run_loop,
            handle: Some(handle),
        }),
        _ => {
            let _ = handle.join();
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_virtual_display_cursor_back_inside_nearest_physical_bezel() {
        let physical = vec![
            DisplayRect {
                display_id: 1,
                x: 0.0,
                y: 0.0,
                width: 1440.0,
                height: 900.0,
            },
            DisplayRect {
                display_id: 2,
                x: 1440.0,
                y: -252.0,
                width: 2048.0,
                height: 1152.0,
            },
        ];

        // Cursor drifted into a bottom-right parked virtual display at (3520, 910).
        let (cx, cy) =
            clamp_point_to_physical_rects(3520.0, 910.0, &physical, Some((100.0, 100.0))).expect("clamped coordinate");
        assert!(point_in_any(cx, cy, &physical));
        // Inset 2px inside right/bottom bezel of external monitor (x: 1440..3488, y: -252..900).
        assert!((cx - 3485.0).abs() < 1e-6, "cx={cx}");
        assert!((cy - 897.0).abs() < 1e-6, "cy={cy}");
    }

    #[test]
    fn synthetic_action_guard_is_balanced_and_nested() {
        let before = SYNTHETIC_DEPTH.load(Ordering::Acquire);
        {
            let _g1 = SyntheticActionGuard::enter();
            assert_eq!(SYNTHETIC_DEPTH.load(Ordering::Acquire), before + 1);
            {
                let _g2 = SyntheticActionGuard::enter();
                assert_eq!(SYNTHETIC_DEPTH.load(Ordering::Acquire), before + 2);
            }
            assert_eq!(SYNTHETIC_DEPTH.load(Ordering::Acquire), before + 1);
        }
        assert_eq!(SYNTHETIC_DEPTH.load(Ordering::Acquire), before);
    }
}
