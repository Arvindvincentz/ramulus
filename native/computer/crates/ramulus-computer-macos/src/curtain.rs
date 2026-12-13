// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! macOS Privacy Curtain for physical displays under remote control.
//!
//! Creates a borderless dark shield `NSWindow` covering a physical display at
//! `NSScreenSaverWindowLevel` while leaving `ignoresMouseEvents = true` so
//! remote synthetic input reaches underlying apps undisturbed. Because our
//! daemon's own PID is excluded in `SCContentFilter`, ScreenCaptureKit captures
//! the live desktop underneath while bystanders see only the privacy shield.

use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{mpsc, Mutex};

use core_graphics::display::{CGDisplayBounds, CGMainDisplayID};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool};
use objc2::{class, msg_send, msg_send_id};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};

struct CurtainHandle(Retained<AnyObject>);
unsafe impl Send for CurtainHandle {}

static CURTAINS: Mutex<Option<HashMap<u32, CurtainHandle>>> = Mutex::new(None);

extern "C" {
    static _dispatch_main_q: u8;
    fn dispatch_async_f(queue: *const c_void, context: *mut c_void, work: unsafe extern "C" fn(*mut c_void));
}

fn on_main_thread() -> bool {
    unsafe {
        let is_main: Bool = msg_send![class!(NSThread), isMainThread];
        is_main.as_bool()
    }
}

fn run_on_main_sync<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> Option<R> {
    if on_main_thread() {
        return Some(f());
    }
    if !crate::input::input_source::main_thread_has_event_loop() {
        return None;
    }
    let (tx, rx) = mpsc::sync_channel(1);
    let boxed: Box<Box<dyn FnOnce() + Send>> = Box::new(Box::new(move || {
        let _ = tx.send(f());
    }));
    unsafe extern "C" fn trampoline(ctx: *mut c_void) {
        let job: Box<Box<dyn FnOnce() + Send>> = unsafe { Box::from_raw(ctx as *mut _) };
        job();
    }
    unsafe {
        dispatch_async_f(
            &raw const _dispatch_main_q as *const c_void,
            Box::into_raw(boxed) as *mut c_void,
            trampoline,
        );
    }
    rx.recv_timeout(std::time::Duration::from_millis(800)).ok()
}

/// Convert Quartz top-left display rect to Cocoa bottom-left screen rect.
fn quartz_to_cocoa_rect(display_id: u32) -> Option<NSRect> {
    let main_id = unsafe { CGMainDisplayID() };
    let main_bounds = unsafe { CGDisplayBounds(main_id) };
    let target_bounds = unsafe { CGDisplayBounds(display_id) };
    if target_bounds.size.width <= 0.0 || target_bounds.size.height <= 0.0 {
        return None;
    }
    let cocoa_y = main_bounds.size.height - (target_bounds.origin.y + target_bounds.size.height);
    Some(NSRect::new(
        NSPoint::new(target_bounds.origin.x, cocoa_y),
        NSSize::new(target_bounds.size.width, target_bounds.size.height),
    ))
}

pub fn set_curtain(display_id: u32, active: bool) -> (bool, bool) {
    if display_id == 0 {
        return (false, false);
    }
    if !active {
        let removed = {
            let mut guard = CURTAINS.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_mut().and_then(|m| m.remove(&display_id))
        };
        if let Some(handle) = removed {
            let _ = run_on_main_sync(move || unsafe {
                let handle = handle;
                let _: () = msg_send![&*handle.0, orderOut: std::ptr::null::<AnyObject>()];
                let _: () = msg_send![&*handle.0, close];
            });
        }
        return (false, true);
    }

    if is_active(display_id) {
        return (true, true);
    }

    let Some(rect) = quartz_to_cocoa_rect(display_id) else {
        return (false, false);
    };

    let created = run_on_main_sync(move || -> Option<CurtainHandle> {
        unsafe {
            // NSWindowStyleMaskBorderless = 0, NSBackingStoreBuffered = 2
            let win: Option<Retained<AnyObject>> = msg_send_id![
                msg_send_id![class!(NSWindow), alloc],
                initWithContentRect: rect,
                styleMask: 0usize,
                backing: 2usize,
                defer: Bool::NO
            ];
            let win = win?;
            let bg: Retained<AnyObject> = msg_send_id![
                class!(NSColor),
                colorWithRed: 0.07f64,
                green: 0.075f64,
                blue: 0.085f64,
                alpha: 0.985f64
            ];
            let _: () = msg_send![&*win, setBackgroundColor: &*bg];
            let _: () = msg_send![&*win, setOpaque: Bool::YES];
            let _: () = msg_send![&*win, setHasShadow: Bool::NO];
            let _: () = msg_send![&*win, setIgnoresMouseEvents: Bool::YES];
            // NSScreenSaverWindowLevel (1000) covers menu bar & dock on the shielded display.
            let _: () = msg_send![&*win, setLevel: 1000isize];
            // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | FullScreenAuxiliary (1<<8)
            let _: () = msg_send![&*win, setCollectionBehavior: (1usize | 16usize | 256usize)];
            // SharingNone = 0 as an extra defense-in-depth alongside SCContentFilter own-PID exclusion.
            let _: () = msg_send![&*win, setSharingType: 0usize];

            // Centered subtle status label
            let content_view: *mut AnyObject = msg_send![&*win, contentView];
            if !content_view.is_null() {
                let label_w = 460.0f64.min(rect.size.width - 48.0).max(200.0);
                let label_h = 56.0f64;
                let label_rect = NSRect::new(
                    NSPoint::new((rect.size.width - label_w) * 0.5, (rect.size.height - label_h) * 0.5),
                    NSSize::new(label_w, label_h),
                );
                let tf: Option<Retained<AnyObject>> =
                    msg_send_id![msg_send_id![class!(NSTextField), alloc], initWithFrame: label_rect];
                if let Some(tf) = tf {
                    let msg = NSString::from_str("Ramulus Privacy Shield Active\nRemote session in progress");
                    let fg: Retained<AnyObject> = msg_send_id![
                        class!(NSColor),
                        colorWithWhite: 0.82f64,
                        alpha: 0.85f64
                    ];
                    let _: () = msg_send![&*tf, setStringValue: &*msg];
                    let _: () = msg_send![&*tf, setTextColor: &*fg];
                    let _: () = msg_send![&*tf, setBezeled: Bool::NO];
                    let _: () = msg_send![&*tf, setDrawsBackground: Bool::NO];
                    let _: () = msg_send![&*tf, setEditable: Bool::NO];
                    let _: () = msg_send![&*tf, setSelectable: Bool::NO];
                    // NSTextAlignmentCenter = 1
                    let _: () = msg_send![&*tf, setAlignment: 1isize];
                    let _: () = msg_send![content_view, addSubview: &*tf];
                }
            }
            let _: () = msg_send![&*win, orderFrontRegardless];
            Some(CurtainHandle(win))
        }
    })
    .flatten();

    if let Some(handle) = created {
        let mut guard = CURTAINS.lock().unwrap_or_else(|e| e.into_inner());
        guard.get_or_insert_with(HashMap::new).insert(display_id, handle);
        (true, true)
    } else {
        (false, false)
    }
}

pub fn is_active(display_id: u32) -> bool {
    let guard = CURTAINS.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().is_some_and(|m| m.contains_key(&display_id))
}

pub fn clear_all() {
    let handles: Vec<CurtainHandle> = {
        let mut guard = CURTAINS.lock().unwrap_or_else(|e| e.into_inner());
        guard.take().map(|m| m.into_values().collect()).unwrap_or_default()
    };
    if handles.is_empty() {
        return;
    }
    let _ = run_on_main_sync(move || unsafe {
        for handle in handles {
            let _: () = msg_send![&*handle.0, orderOut: std::ptr::null::<AnyObject>()];
            let _: () = msg_send![&*handle.0, close];
        }
    });
}
