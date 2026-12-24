// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Sample only positions proven to belong to the requested window. No event
//! tap, key logging, AX content or desktop trajectory writes. Button edges
//! are emitted only between consecutive accepted samples.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::stream_source::{blackout_generation, global_blackout_masker};
use crate::windows::{topmost_window_at_point, DisplayHitWindow};
use anyhow::{anyhow, Result};
use ramulus_computer_core::cursor_shape::SystemCursorShape;
use serde_json::json;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
}

#[derive(Clone, Copy)]
pub(super) struct Window {
    pub id: u32,
    pub pid: i32,
    pub width: f64,
    pub height: f64,
    pub pixels: (u32, u32),
}

impl Window {
    fn local(&self, hit: &DisplayHitWindow, x: f64, y: f64) -> Option<(f64, f64)> {
        let bounds = &hit.bounds;
        if hit.window_id != self.id
            || hit.pid != self.pid
            || hit.layer != 0
            || (bounds.width - self.width).abs() > 0.5
            || (bounds.height - self.height).abs() > 0.5
        {
            return None;
        }
        let x = (x - bounds.x) / bounds.width;
        let y = (y - bounds.y) / bounds.height;
        if !(0.0..1.0).contains(&x) || !(0.0..1.0).contains(&y) {
            return None;
        }
        let cfg = global_blackout_masker().config();
        if cfg.matches_app(&hit.app_name)
            || !cfg
                .resolve_custom_regions(self.pixels.0, self.pixels.1, None)
                .is_empty()
        {
            return None;
        }
        Some((x, y))
    }
}

#[derive(Clone, Copy, PartialEq)]
struct Position {
    x: f64,
    y: f64,
    down: bool,
    shape: &'static str,
}

fn glyph(shape: Option<SystemCursorShape>) -> &'static str {
    match shape {
        Some(SystemCursorShape::Pointer | SystemCursorShape::Grab | SystemCursorShape::Grabbing) => "hand",
        Some(SystemCursorShape::Text | SystemCursorShape::VerticalText) => "text",
        _ => "arrow",
    }
}

fn read(window: Window) -> Option<Position> {
    let (x, y) = crate::input::mouse::current_desktop_pointer_position()?;
    let hit = topmost_window_at_point(x, y)?;
    let (x, y) = window.local(&hit, x, y)?;
    // SAFETY: CGEventSourceButtonState takes scalar state/button enums only.
    let down = unsafe { CGEventSourceButtonState(1, 0) };
    // Ask for the system glyph only after verifying the foreground
    // window at this position. The outer generation check fences both.
    let shape = glyph(crate::cursor::shape::standard_shape());
    Some(Position { x, y, down, shape })
}

fn edge(previous: Option<Position>, current: Position) -> Option<&'static str> {
    match previous {
        Some(prev) if prev == current => None,
        Some(prev) if prev.down != current.down => Some(if current.down { "down" } else { "up" }),
        _ => Some("move"),
    }
}

pub(super) struct Sampler {
    stop: mpsc::Sender<()>,
    worker: Option<JoinHandle<Result<u64>>>,
}

impl Sampler {
    pub fn start(file: File, start: Instant, window: Window) -> Result<Self> {
        let (stop, rx) = mpsc::channel();
        let worker = thread::Builder::new().name("studio-pointer".into()).spawn(move || {
            let mut out = BufWriter::new(file);
            let mut previous = None;
            let mut count = 0u64;
            loop {
                let generation = blackout_generation();
                let when = Instant::now();
                let position = read(window).filter(|_| generation == blackout_generation());
                if let Some(p) = position {
                    if let Some(kind) = edge(previous, p) {
                        let ms = when.saturating_duration_since(start).as_millis() as u64;
                        writeln!(out, "{}", json!({"ms":ms,"kind":kind,"x":p.x,"y":p.y,"shape":p.shape}))?;
                        count += 1;
                    }
                } else if previous.is_some() {
                    let ms = when.saturating_duration_since(start).as_millis() as u64;
                    writeln!(out, "{}", json!({"ms":ms,"kind":"leave"}))?;
                }
                previous = position;
                let wait = Duration::from_micros(16_667).saturating_sub(when.elapsed());
                if !matches!(rx.recv_timeout(wait), Err(mpsc::RecvTimeoutError::Timeout)) {
                    break;
                }
            }
            out.flush()?;
            out.get_ref().sync_all()?;
            Ok(count)
        })?;
        Ok(Self {
            stop,
            worker: Some(worker),
        })
    }

    pub fn end(&mut self) -> Result<u64> {
        let _ = self.stop.send(());
        let Some(thread) = self.worker.take() else { return Ok(0) };
        thread
            .join()
            .map_err(|_| anyhow!("window cursor recorder ended unexpectedly"))?
    }
}

impl Drop for Sampler {
    fn drop(&mut self) {
        let _ = self.end();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::windows::WindowBounds;

    #[test]
    fn rejects_other_owners_overlays_resizes_and_outside_positions() {
        let target = Window {
            id: 2,
            pid: 3,
            width: 200.,
            height: 100.,
            pixels: (400, 200),
        };
        let mut hit = DisplayHitWindow {
            window_id: 2,
            pid: 3,
            layer: 0,
            bounds: WindowBounds {
                x: -300.,
                y: 20.,
                width: 200.,
                height: 100.,
            },
            app_name: "Sample".into(),
            title: "".into(),
        };
        assert_eq!(target.local(&hit, -250., 70.), Some((0.25, 0.5)));
        assert!(target.local(&hit, -100., 40.).is_none());
        hit.layer = 2;
        assert!(target.local(&hit, -250., 70.).is_none());
        hit.layer = 0;
        hit.pid = 4;
        assert!(target.local(&hit, -250., 70.).is_none());
        hit.pid = 3;
        hit.window_id = 4;
        assert!(target.local(&hit, -250., 70.).is_none());
        hit.window_id = 2;
        hit.bounds.width = 180.;
        assert!(target.local(&hit, -250., 70.).is_none());
    }

    #[test]
    fn an_off_window_drag_is_not_a_click() {
        let up = Position {
            x: 0.2,
            y: 0.4,
            down: false,
            shape: "arrow",
        };
        let down = Position { down: true, ..up };
        assert_eq!(edge(None, down), Some("move"));
        assert_eq!(edge(Some(up), down), Some("down"));
        assert_eq!(edge(Some(down), up), Some("up"));
        assert_eq!(edge(Some(up), up), None);
        let hand = Position {
            shape: glyph(Some(SystemCursorShape::Pointer)),
            ..up
        };
        assert_eq!(hand.shape, "hand");
        assert_eq!(edge(Some(up), hand), Some("move"));
        assert_eq!(glyph(Some(SystemCursorShape::Text)), "text");
        assert_eq!(glyph(None), "arrow");
        assert_eq!(glyph(Some(SystemCursorShape::Unknown)), "arrow");
    }
}
