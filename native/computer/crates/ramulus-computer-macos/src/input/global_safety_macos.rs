// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! macOS hardware-level Global Safety & Physical Preempt monitor.
//!
//! - [`stamp_ramulus_inject_tag`]: stamps [`RAMULUS_INJECT_TAG`] onto
//!   `kCGEventSourceUserData` for every synthetic mouse/keyboard `CGEvent`
//!   injected by Ramulus so the passive tap distinguishes human physical input
//!   from Ramulus's own synthetic input.
//! - [`GlobalSafetyTap`]: passive read-only `CGEventTap` (`kCGEventTapOptionListenOnly`)
//!   running on a dedicated run-loop thread that feeds physical Escape
//!   (keycode 53), key-down, mouse-move, and mouse-button-down events directly
//!   into [`GlobalSafetyCoordinator`]. Fails gracefully with a warning if
//!   Accessibility / ListenEvent permission or WindowServer access is absent.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;

use core_graphics::event::{CGEvent, EventField};
use ramulus_computer_core::global_safety::{
    is_ramulus_injected, GlobalSafetyCoordinator, SafetyOutcome, RAMULUS_INJECT_TAG,
};
use ramulus_computer_core::stream_engine::monotonic_now_us;

/// macOS virtual keycode for `Escape` (`kVK_Escape`).
pub const KVK_ESCAPE: i64 = 53;

const K_CG_SESSION_EVENT_TAP: u32 = 1;
const K_CG_HEAD_INSERT_EVENT_TAP: u32 = 0;
const K_CG_EVENT_TAP_OPTION_LISTEN_ONLY: u32 = 1;

const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
const K_CG_EVENT_KEY_DOWN: u32 = 10;
const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
const K_CG_EVENT_TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const K_CG_EVENT_TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

const K_CG_KEYBOARD_EVENT_AUTOREPEAT: u32 = 8;
const K_CG_KEYBOARD_EVENT_KEYCODE: u32 = 9;
const K_CG_EVENT_SOURCE_USER_DATA: u32 = 42;

type CFAllocatorRef = *const c_void;
type CFMachPortRef = *mut c_void;
type CFRunLoopRef = *mut c_void;
type CFRunLoopSourceRef = *mut c_void;
type CFStringRef = *const c_void;
type CGEventTapProxy = *mut c_void;
type CGEventRef = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct RawCGPoint {
    x: f64,
    y: f64,
}

type CGEventTapCallBack = unsafe extern "C" fn(
    proxy: CGEventTapProxy,
    event_type: u32,
    event: CGEventRef,
    user_info: *mut c_void,
) -> CGEventRef;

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
    fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
    fn CGEventGetLocation(event: CGEventRef) -> RawCGPoint;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFAllocatorDefault: CFAllocatorRef;
    static kCFRunLoopCommonModes: CFStringRef;

    fn CFMachPortCreateRunLoopSource(
        allocator: CFAllocatorRef,
        port: CFMachPortRef,
        order: isize,
    ) -> CFRunLoopSourceRef;
    fn CFMachPortInvalidate(port: CFMachPortRef);
    fn CFRunLoopGetCurrent() -> CFRunLoopRef;
    fn CFRunLoopAddSource(rl: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFStringRef);
    fn CFRunLoopRemoveSource(rl: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFStringRef);
    fn CFRunLoopRun();
    fn CFRunLoopStop(rl: CFRunLoopRef);
    fn CFRetain(cf: *const c_void) -> *const c_void;
    fn CFRelease(cf: *const c_void);
}

/// Stamp [`RAMULUS_INJECT_TAG`] onto `kCGEventSourceUserData` so the passive
/// [`GlobalSafetyTap`] ignores synthetic events emitted by Ramulus.
#[inline]
pub fn stamp_ramulus_inject_tag(event: &CGEvent) {
    event.set_integer_value_field(EventField::EVENT_SOURCE_USER_DATA, RAMULUS_INJECT_TAG);
}

/// Read the `kCGEventSourceUserData` tag back from a `CGEvent`.
#[inline]
pub fn read_ramulus_inject_tag(event: &CGEvent) -> i64 {
    event.get_integer_value_field(EventField::EVENT_SOURCE_USER_DATA)
}

#[inline]
pub(crate) fn keycode_to_safety_key(keycode: i64) -> &'static str {
    if keycode == KVK_ESCAPE {
        "Escape"
    } else {
        "other"
    }
}

/// Pure event-routing helper used by the `CGEventTap` callback and unit tests.
pub(crate) fn evaluate_raw_event(
    coordinator: &GlobalSafetyCoordinator,
    event_type: u32,
    keycode: i64,
    is_repeat: bool,
    location: (f64, f64),
    ts_us: u64,
    source_tag: i64,
) -> SafetyOutcome {
    if is_ramulus_injected(source_tag) {
        return SafetyOutcome::default();
    }
    match event_type {
        K_CG_EVENT_KEY_DOWN => {
            coordinator.handle_key_down(keycode_to_safety_key(keycode), ts_us, source_tag, is_repeat)
        }
        K_CG_EVENT_MOUSE_MOVED => coordinator.handle_pointer_move(location.0, location.1, ts_us, source_tag),
        K_CG_EVENT_LEFT_MOUSE_DOWN | K_CG_EVENT_RIGHT_MOUSE_DOWN | K_CG_EVENT_OTHER_MOUSE_DOWN => {
            coordinator.handle_mouse_button(ts_us, source_tag)
        }
        _ => SafetyOutcome::default(),
    }
}

struct TapContext {
    coordinator: Arc<GlobalSafetyCoordinator>,
    on_outcome: Arc<dyn Fn(SafetyOutcome) + Send + Sync + 'static>,
    mach_port: CFMachPortRef,
    stopped: Arc<AtomicBool>,
}

unsafe extern "C" fn safety_tap_callback(
    _proxy: CGEventTapProxy,
    event_type: u32,
    event: CGEventRef,
    user_info: *mut c_void,
) -> CGEventRef {
    if user_info.is_null() {
        return event;
    }
    let ctx = &*(user_info as *const TapContext);
    if ctx.stopped.load(Ordering::Acquire) {
        return event;
    }

    if event_type == K_CG_EVENT_TAP_DISABLED_BY_TIMEOUT || event_type == K_CG_EVENT_TAP_DISABLED_BY_USER_INPUT {
        if !ctx.mach_port.is_null() {
            CGEventTapEnable(ctx.mach_port, true);
        }
        return event;
    }

    if event.is_null() {
        return event;
    }

    let source_tag = CGEventGetIntegerValueField(event, K_CG_EVENT_SOURCE_USER_DATA);
    if is_ramulus_injected(source_tag) {
        return event;
    }

    let keycode = if event_type == K_CG_EVENT_KEY_DOWN {
        CGEventGetIntegerValueField(event, K_CG_KEYBOARD_EVENT_KEYCODE)
    } else {
        -1
    };
    let is_repeat = if event_type == K_CG_EVENT_KEY_DOWN {
        CGEventGetIntegerValueField(event, K_CG_KEYBOARD_EVENT_AUTOREPEAT) != 0
    } else {
        false
    };
    let loc = if event_type == K_CG_EVENT_MOUSE_MOVED {
        let p = CGEventGetLocation(event);
        (p.x, p.y)
    } else {
        (0.0, 0.0)
    };

    let outcome = evaluate_raw_event(
        &ctx.coordinator,
        event_type,
        keycode,
        is_repeat,
        loc,
        monotonic_now_us(),
        source_tag,
    );
    if outcome.event.is_some() || !outcome.released_holds.is_empty() {
        (ctx.on_outcome)(outcome);
    }

    // Listen-only tap returns the original event untouched.
    event
}

/// Passive macOS `CGEventTap` listener feeding physical user input into
/// [`GlobalSafetyCoordinator`].
///
/// Dropping this handle cleanly stops the background `CFRunLoop` and joins its thread.
pub struct GlobalSafetyTap {
    run_loop: usize,
    stopped: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl GlobalSafetyTap {
    /// Spawn a background listen-only `CGEventTap` for physical Escape,
    /// keyboard, pointer movement, and mouse button events.
    ///
    /// Returns `None` (after logging a warning) if headless or if ListenEvent /
    /// Accessibility permissions are unavailable — never panics or aborts.
    pub fn start(
        coordinator: Arc<GlobalSafetyCoordinator>,
        on_outcome: Arc<dyn Fn(SafetyOutcome) + Send + Sync + 'static>,
    ) -> Option<Self> {
        if !crate::session::has_graphic_access() {
            tracing::warn!("global safety tap: no WindowServer graphic session; passive CGEventTap disabled");
            return None;
        }

        let stopped = Arc::new(AtomicBool::new(false));
        let stopped_bg = Arc::clone(&stopped);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<usize, String>>(1);

        let builder = std::thread::Builder::new().name("ramulus-global-safety-tap".to_owned());
        let handle = match builder.spawn(move || unsafe {
            let mask: u64 = (1u64 << K_CG_EVENT_KEY_DOWN)
                | (1u64 << K_CG_EVENT_MOUSE_MOVED)
                | (1u64 << K_CG_EVENT_LEFT_MOUSE_DOWN)
                | (1u64 << K_CG_EVENT_RIGHT_MOUSE_DOWN)
                | (1u64 << K_CG_EVENT_OTHER_MOUSE_DOWN);

            let mut ctx = Box::new(TapContext {
                coordinator,
                on_outcome,
                mach_port: std::ptr::null_mut(),
                stopped: stopped_bg,
            });
            let ctx_ptr = (&mut *ctx as *mut TapContext).cast::<c_void>();

            let port = CGEventTapCreate(
                K_CG_SESSION_EVENT_TAP,
                K_CG_HEAD_INSERT_EVENT_TAP,
                K_CG_EVENT_TAP_OPTION_LISTEN_ONLY,
                mask,
                safety_tap_callback,
                ctx_ptr,
            );
            if port.is_null() {
                let _ = ready_tx.send(Err(
                    "CGEventTapCreate returned null (Accessibility or Input Monitoring permission missing)".to_owned(),
                ));
                return;
            }
            ctx.mach_port = port;

            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0);
            if source.is_null() {
                CFMachPortInvalidate(port);
                CFRelease(port.cast());
                let _ = ready_tx.send(Err("CFMachPortCreateRunLoopSource returned null".to_owned()));
                return;
            }

            let rl = CFRunLoopGetCurrent();
            CFRetain(rl.cast());
            CFRunLoopAddSource(rl, source, kCFRunLoopCommonModes);
            CGEventTapEnable(port, true);

            let _ = ready_tx.send(Ok(rl as usize));

            CFRunLoopRun();

            CGEventTapEnable(port, false);
            CFRunLoopRemoveSource(rl, source, kCFRunLoopCommonModes);
            CFMachPortInvalidate(port);
            CFRelease(source.cast());
            CFRelease(port.cast());
            CFRelease(rl.cast());
            // `ctx` drops safely here after the tap is disabled & invalidated.
        }) {
            Ok(h) => h,
            Err(err) => {
                tracing::warn!(%err, "global safety tap: failed to spawn thread");
                return None;
            }
        };

        match ready_rx.recv() {
            Ok(Ok(run_loop)) => {
                tracing::info!("global safety tap: passive macOS CGEventTap active");
                Some(Self {
                    run_loop,
                    stopped,
                    thread: Some(handle),
                })
            }
            Ok(Err(reason)) => {
                tracing::warn!("global safety tap unavailable: {reason}");
                let _ = handle.join();
                None
            }
            Err(_) => {
                tracing::warn!("global safety tap thread exited before reporting readiness");
                let _ = handle.join();
                None
            }
        }
    }
}

impl Drop for GlobalSafetyTap {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        if self.run_loop != 0 {
            unsafe {
                CFRunLoopStop(self.run_loop as CFRunLoopRef);
            }
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
    use ramulus_computer_core::global_safety::{GlobalSafetyEvent, DEFAULT_PREEMPT_THRESHOLD_PX};
    use ramulus_computer_core::lease_fastpath::{AgentLeaseTrackParams, LeaseFastPathTable};

    #[test]
    fn stamp_ramulus_inject_tag_roundtrips_on_cgevent() {
        let Ok(source) = CGEventSource::new(CGEventSourceStateID::HIDSystemState) else {
            return;
        };
        let Ok(ev) = CGEvent::new_keyboard_event(source, 49, true) else {
            return;
        };
        assert!(!is_ramulus_injected(read_ramulus_inject_tag(&ev)));
        stamp_ramulus_inject_tag(&ev);
        assert_eq!(read_ramulus_inject_tag(&ev), RAMULUS_INJECT_TAG);
        assert!(is_ramulus_injected(read_ramulus_inject_tag(&ev)));
    }

    #[test]
    fn evaluate_raw_event_ignores_ramulus_tagged_events_and_triggers_on_physical_input() {
        let leases = Arc::new(LeaseFastPathTable::new());
        let _ = leases.track_agent_lease(AgentLeaseTrackParams {
            lease_id: "lease-mac-1".into(),
            session_id: "sess-1".into(),
            target_id: "display:1".into(),
            actor_id: "agent-1".into(),
            geometry_epoch: 1,
            expected_pid: None,
            expected_width: None,
            expected_height: None,
            expires_at_ms: u64::MAX / 2,
        });
        let coord = GlobalSafetyCoordinator::new(Arc::clone(&leases), DEFAULT_PREEMPT_THRESHOLD_PX);
        coord.arm_agent_lease("lease-mac-1", Some((100.0, 100.0)));

        // Synthetic RAMULUS_INJECT_TAG events MUST be ignored completely.
        let syn_move = evaluate_raw_event(
            &coord,
            K_CG_EVENT_MOUSE_MOVED,
            -1,
            false,
            (500.0, 500.0),
            1_000,
            RAMULUS_INJECT_TAG,
        );
        assert!(syn_move.event.is_none());
        assert!(coord.is_armed());

        let syn_esc1 = evaluate_raw_event(
            &coord,
            K_CG_EVENT_KEY_DOWN,
            KVK_ESCAPE,
            false,
            (0.0, 0.0),
            2_000,
            RAMULUS_INJECT_TAG,
        );
        let syn_esc2 = evaluate_raw_event(
            &coord,
            K_CG_EVENT_KEY_DOWN,
            KVK_ESCAPE,
            false,
            (0.0, 0.0),
            100_000,
            RAMULUS_INJECT_TAG,
        );
        assert!(syn_esc1.event.is_none());
        assert!(syn_esc2.event.is_none());

        // Physical pointer move > 16px triggers PhysicalPreempt & revokes lease.
        let phys_move = evaluate_raw_event(&coord, K_CG_EVENT_MOUSE_MOVED, -1, false, (130.0, 100.0), 200_000, 0);
        assert!(matches!(
            phys_move.event,
            Some(GlobalSafetyEvent::PhysicalPreempt {
                lease_id: Some(ref id),
                ..
            }) if id == "lease-mac-1"
        ));
        assert_eq!(phys_move.released_holds.len(), 1);

        // Re-arm another lease and test physical Double-Esc EmergencyStop.
        let _ = leases.track_agent_lease(AgentLeaseTrackParams {
            lease_id: "lease-mac-2".into(),
            session_id: "sess-2".into(),
            target_id: "display:1".into(),
            actor_id: "agent-2".into(),
            geometry_epoch: 2,
            expected_pid: None,
            expected_width: None,
            expected_height: None,
            expires_at_ms: u64::MAX / 2,
        });
        coord.arm_agent_lease("lease-mac-2", Some((100.0, 100.0)));
        assert!(
            evaluate_raw_event(&coord, K_CG_EVENT_KEY_DOWN, KVK_ESCAPE, false, (0.0, 0.0), 300_000, 0)
                .event
                .is_none()
        );
        let estop = evaluate_raw_event(&coord, K_CG_EVENT_KEY_DOWN, KVK_ESCAPE, false, (0.0, 0.0), 450_000, 0);
        assert!(matches!(
            estop.event,
            Some(GlobalSafetyEvent::EmergencyStop { ref trigger, .. }) if trigger == "double_esc"
        ));
        assert_eq!(estop.released_holds.len(), 1);
    }
}
