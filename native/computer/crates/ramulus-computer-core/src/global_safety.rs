// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Hardware-level global safety monitors:
//! - [`RAMULUS_INJECT_TAG`]: unmistakable 64-bit event-source tag stamped on
//!   every Ramulus-injected synthetic OS event (`CGEventSourceUserData` on
//!   macOS, `dwExtraInfo` on Windows, equivalent on Linux) so physical safety
//!   taps ignore Ramulus's own synthetic input.
//! - [`DoubleEscDetector`]: 400 ms window detecting two physical `Escape` key
//!   presses to fire an immediate [`GlobalSafetyEvent::EmergencyStop`].
//! - [`PhysicalPreemptMonitor`]: tracks physical mouse movement displacement
//!   against `threshold_px` (default 16 px) as well as physical mouse button
//!   and keyboard presses to fire [`GlobalSafetyEvent::PhysicalPreempt`].
//! - [`GlobalSafetyCoordinator`]: connects both detectors directly to
//!   [`LeaseFastPathTable::revoke_all_agent_leases`] and
//!   [`LeaseFastPathTable::preempt_lease`] so Rust cuts off active agent leases
//!   and returns their exact pressed keys/buttons for immediate release without
//!   waiting on a Node.js Host round-trip.

use std::sync::{Arc, Mutex};

pub use ramulus_computer_contract::GlobalSafetyEvent;

use crate::lease_fastpath::{LeaseFastPathTable, RevokedHoldState};

/// Event-source user-data magic tag (`"RAMULUS\x01"`) attached to synthetic
/// events injected by Ramulus. Physical OS event taps MUST ignore any event
/// bearing this exact tag.
pub const RAMULUS_INJECT_TAG: i64 = 0x5241_4D55_4C55_5301;

/// Maximum interval between two physical `Escape` key-down events that triggers
/// an instant Emergency Stop (400 ms).
pub const DOUBLE_ESC_WINDOW_MS: u64 = 400;

/// Default physical pointer displacement (in logical pixels) required to
/// preempt an active autonomous agent lease.
pub const DEFAULT_PREEMPT_THRESHOLD_PX: f64 = 16.0;

/// Return `true` iff `source_tag` matches [`RAMULUS_INJECT_TAG`].
#[inline]
pub const fn is_ramulus_injected(source_tag: i64) -> bool {
    source_tag == RAMULUS_INJECT_TAG
}

fn is_escape_key(key: &str) -> bool {
    let k = key.trim();
    k.eq_ignore_ascii_case("escape") || k.eq_ignore_ascii_case("esc")
}

// ── DoubleEscDetector ─────────────────────────────────────────────────────────

/// Detects two physical `Escape` key-down presses within a 400 ms window.
#[derive(Debug, Clone)]
pub struct DoubleEscDetector {
    window_us: u64,
    last_esc_ts_us: Option<u64>,
}

impl Default for DoubleEscDetector {
    fn default() -> Self {
        Self::new()
    }
}

impl DoubleEscDetector {
    pub fn new() -> Self {
        Self::with_window_ms(DOUBLE_ESC_WINDOW_MS)
    }

    pub fn with_window_ms(window_ms: u64) -> Self {
        Self {
            window_us: window_ms.saturating_mul(1_000),
            last_esc_ts_us: None,
        }
    }

    pub fn window_ms(&self) -> u64 {
        self.window_us / 1_000
    }

    pub fn reset(&mut self) {
        self.last_esc_ts_us = None;
    }

    /// Record a raw `Escape` key-down event. Ignores synthetic events tagged
    /// with [`RAMULUS_INJECT_TAG`] and OS auto-repeat events.
    pub fn record_esc_key_down(&mut self, ts_us: u64, source_tag: i64, is_repeat: bool) -> Option<GlobalSafetyEvent> {
        if is_ramulus_injected(source_tag) || is_repeat {
            return None;
        }
        if let Some(prev) = self.last_esc_ts_us {
            if ts_us >= prev && ts_us - prev <= self.window_us {
                self.last_esc_ts_us = None;
                return Some(GlobalSafetyEvent::EmergencyStop {
                    trigger: "double_esc".to_owned(),
                    ts_us,
                });
            }
        }
        self.last_esc_ts_us = Some(ts_us);
        None
    }

    /// Record any key-down event. Physical non-Escape keys clear any pending
    /// first Escape so `Esc -> typing -> Esc` never false-triggers.
    pub fn record_key_down(
        &mut self,
        key: &str,
        ts_us: u64,
        source_tag: i64,
        is_repeat: bool,
    ) -> Option<GlobalSafetyEvent> {
        if is_ramulus_injected(source_tag) {
            return None;
        }
        if is_escape_key(key) {
            self.record_esc_key_down(ts_us, source_tag, is_repeat)
        } else {
            self.last_esc_ts_us = None;
            None
        }
    }
}

// ── PhysicalPreemptMonitor ────────────────────────────────────────────────────

/// Monitors physical pointer displacement, mouse buttons, and key presses
/// while an autonomous agent lease is active, ignoring events tagged with
/// [`RAMULUS_INJECT_TAG`].
#[derive(Debug, Clone)]
pub struct PhysicalPreemptMonitor {
    threshold_px: f64,
    armed: bool,
    active_lease_id: Option<String>,
    anchor_pos: Option<(f64, f64)>,
    accumulated_delta: (f64, f64),
}

impl Default for PhysicalPreemptMonitor {
    fn default() -> Self {
        Self::new(DEFAULT_PREEMPT_THRESHOLD_PX)
    }
}

impl PhysicalPreemptMonitor {
    pub fn new(threshold_px: f64) -> Self {
        let clamped = if threshold_px.is_finite() && threshold_px >= 0.0 {
            threshold_px
        } else {
            DEFAULT_PREEMPT_THRESHOLD_PX
        };
        Self {
            threshold_px: clamped,
            armed: false,
            active_lease_id: None,
            anchor_pos: None,
            accumulated_delta: (0.0, 0.0),
        }
    }

    pub fn threshold_px(&self) -> f64 {
        self.threshold_px
    }

    pub fn set_threshold_px(&mut self, threshold_px: f64) {
        if threshold_px.is_finite() && threshold_px >= 0.0 {
            self.threshold_px = threshold_px;
        }
    }

    /// Arm physical preemption tracking for an active agent lease.
    pub fn arm(&mut self, lease_id: Option<String>) {
        self.armed = true;
        self.active_lease_id = lease_id;
        self.anchor_pos = None;
        self.accumulated_delta = (0.0, 0.0);
    }

    /// Arm physical preemption tracking with an explicit initial cursor anchor.
    pub fn arm_at(&mut self, lease_id: Option<String>, anchor: (f64, f64)) {
        self.armed = true;
        self.active_lease_id = lease_id;
        self.anchor_pos = (anchor.0.is_finite() && anchor.1.is_finite()).then_some(anchor);
        self.accumulated_delta = (0.0, 0.0);
    }

    /// Stop monitoring and clear transient pointer state.
    pub fn disarm(&mut self) {
        self.armed = false;
        self.active_lease_id = None;
        self.anchor_pos = None;
        self.accumulated_delta = (0.0, 0.0);
    }

    pub fn is_armed(&self) -> bool {
        self.armed
    }

    pub fn active_lease_id(&self) -> Option<&str> {
        self.active_lease_id.as_deref()
    }

    /// Process an OS absolute pointer move event.
    /// Triggers `PhysicalPreempt` strictly when Euclidean displacement from
    /// anchor exceeds `threshold_px` (`dist > threshold_px`).
    pub fn on_pointer_move(&mut self, x: f64, y: f64, ts_us: u64, source_tag: i64) -> Option<GlobalSafetyEvent> {
        if !self.armed || is_ramulus_injected(source_tag) || !x.is_finite() || !y.is_finite() {
            return None;
        }
        let Some((ax, ay)) = self.anchor_pos else {
            self.anchor_pos = Some((x, y));
            return None;
        };
        let dist = (x - ax).hypot(y - ay);
        if dist > self.threshold_px {
            let lease_id = self.active_lease_id.clone();
            self.disarm();
            return Some(GlobalSafetyEvent::PhysicalPreempt {
                lease_id,
                delta_px: dist,
                reason: "physical_pointer_move".to_owned(),
                ts_us,
            });
        }
        None
    }

    /// Process an OS relative pointer delta event (`dx`, `dy`).
    /// Accumulates net physical displacement and triggers when `hypot > threshold_px`.
    pub fn on_pointer_delta(&mut self, dx: f64, dy: f64, ts_us: u64, source_tag: i64) -> Option<GlobalSafetyEvent> {
        if !self.armed || is_ramulus_injected(source_tag) || !dx.is_finite() || !dy.is_finite() {
            return None;
        }
        self.accumulated_delta.0 += dx;
        self.accumulated_delta.1 += dy;
        let dist = self.accumulated_delta.0.hypot(self.accumulated_delta.1);
        if dist > self.threshold_px {
            let lease_id = self.active_lease_id.clone();
            self.disarm();
            return Some(GlobalSafetyEvent::PhysicalPreempt {
                lease_id,
                delta_px: dist,
                reason: "physical_pointer_move".to_owned(),
                ts_us,
            });
        }
        None
    }

    /// Process an OS physical mouse button press.
    pub fn on_mouse_button(&mut self, ts_us: u64, source_tag: i64) -> Option<GlobalSafetyEvent> {
        if !self.armed || is_ramulus_injected(source_tag) {
            return None;
        }
        let lease_id = self.active_lease_id.clone();
        self.disarm();
        Some(GlobalSafetyEvent::PhysicalPreempt {
            lease_id,
            delta_px: 0.0,
            reason: "physical_mouse_button".to_owned(),
            ts_us,
        })
    }

    /// Process an OS physical key-down event.
    pub fn on_key_down(&mut self, _key: &str, ts_us: u64, source_tag: i64) -> Option<GlobalSafetyEvent> {
        if !self.armed || is_ramulus_injected(source_tag) {
            return None;
        }
        let lease_id = self.active_lease_id.clone();
        self.disarm();
        Some(GlobalSafetyEvent::PhysicalPreempt {
            lease_id,
            delta_px: 0.0,
            reason: "physical_key_press".to_owned(),
            ts_us,
        })
    }
}

// ── GlobalSafetyCoordinator ───────────────────────────────────────────────────

/// Result of evaluating one hardware OS input event against the safety coordinator.
#[derive(Debug, Clone, Default)]
pub struct SafetyOutcome {
    /// Emitted global safety event to broadcast upstream to Host/clients, if any.
    pub event: Option<GlobalSafetyEvent>,
    /// Pressed keys and mouse buttons from immediately revoked/preempted lease(s)
    /// that the caller MUST release via `RevokedHoldState::synthetic_release_ops`.
    pub released_holds: Vec<RevokedHoldState>,
}

struct CoordinatorState {
    double_esc: DoubleEscDetector,
    preempt: PhysicalPreemptMonitor,
}

/// Thread-safe coordinator combining [`DoubleEscDetector`],
/// [`PhysicalPreemptMonitor`], and [`LeaseFastPathTable`] so physical stop /
/// preemption immediately revokes agent leases in Rust.
pub struct GlobalSafetyCoordinator {
    state: Mutex<CoordinatorState>,
    leases: Arc<LeaseFastPathTable>,
}

impl GlobalSafetyCoordinator {
    pub fn new(leases: Arc<LeaseFastPathTable>, preempt_threshold_px: f64) -> Self {
        Self {
            state: Mutex::new(CoordinatorState {
                double_esc: DoubleEscDetector::new(),
                preempt: PhysicalPreemptMonitor::new(preempt_threshold_px),
            }),
            leases,
        }
    }

    pub fn leases(&self) -> &Arc<LeaseFastPathTable> {
        &self.leases
    }

    pub fn arm_agent_lease(&self, lease_id: impl Into<String>, anchor: Option<(f64, f64)>) {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        match anchor {
            Some(pos) => guard.preempt.arm_at(Some(lease_id.into()), pos),
            None => guard.preempt.arm(Some(lease_id.into())),
        }
    }

    pub fn disarm(&self) {
        self.state.lock().unwrap_or_else(|p| p.into_inner()).preempt.disarm();
    }

    pub fn is_armed(&self) -> bool {
        self.state.lock().unwrap_or_else(|p| p.into_inner()).preempt.is_armed()
    }

    /// Evaluate a hardware key-down event. Double-Esc ALWAYS takes priority
    /// (revoking EVERY active agent lease immediately); otherwise an armed
    /// physical key press preempts the active agent lease.
    pub fn handle_key_down(&self, key: &str, ts_us: u64, source_tag: i64, is_repeat: bool) -> SafetyOutcome {
        if is_ramulus_injected(source_tag) {
            return SafetyOutcome::default();
        }
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(estop) = guard.double_esc.record_key_down(key, ts_us, source_tag, is_repeat) {
            guard.preempt.disarm();
            drop(guard);
            let released_holds = self.leases.revoke_all_agent_leases("emergency_stop");
            return SafetyOutcome {
                event: Some(estop),
                released_holds,
            };
        }
        // A single physical Escape when armed does NOT immediately swallow the
        // potential second Escape; if armed on a non-Escape key, preempt immediately.
        if !is_escape_key(key) {
            if let Some(preempt_event) = guard.preempt.on_key_down(key, ts_us, source_tag) {
                drop(guard);
                return self.apply_preempt(preempt_event);
            }
        }
        SafetyOutcome::default()
    }

    pub fn handle_pointer_move(&self, x: f64, y: f64, ts_us: u64, source_tag: i64) -> SafetyOutcome {
        let event = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            guard.preempt.on_pointer_move(x, y, ts_us, source_tag)
        };
        match event {
            Some(ev) => self.apply_preempt(ev),
            None => SafetyOutcome::default(),
        }
    }

    pub fn handle_pointer_delta(&self, dx: f64, dy: f64, ts_us: u64, source_tag: i64) -> SafetyOutcome {
        let event = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            guard.preempt.on_pointer_delta(dx, dy, ts_us, source_tag)
        };
        match event {
            Some(ev) => self.apply_preempt(ev),
            None => SafetyOutcome::default(),
        }
    }

    pub fn handle_mouse_button(&self, ts_us: u64, source_tag: i64) -> SafetyOutcome {
        let event = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            guard.preempt.on_mouse_button(ts_us, source_tag)
        };
        match event {
            Some(ev) => self.apply_preempt(ev),
            None => SafetyOutcome::default(),
        }
    }

    fn apply_preempt(&self, event: GlobalSafetyEvent) -> SafetyOutcome {
        let released_holds = match &event {
            GlobalSafetyEvent::PhysicalPreempt {
                lease_id: Some(lid),
                reason,
                ..
            } => self.leases.preempt_lease(lid, reason).into_iter().collect(),
            GlobalSafetyEvent::PhysicalPreempt {
                lease_id: None, reason, ..
            } => self.leases.revoke_all_agent_leases(reason),
            GlobalSafetyEvent::EmergencyStop { .. } => self.leases.revoke_all_agent_leases("emergency_stop"),
        };
        SafetyOutcome {
            event: Some(event),
            released_holds,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lease_fastpath::{AgentLeaseTrackParams, FastPathDecision};
    use serde_json::json;

    fn sample_agent_lease(lease_id: &str, session_id: &str) -> AgentLeaseTrackParams {
        AgentLeaseTrackParams {
            lease_id: lease_id.to_owned(),
            session_id: session_id.to_owned(),
            target_id: "display:1".to_owned(),
            actor_id: "agent-1".to_owned(),
            geometry_epoch: 2,
            expected_pid: None,
            expected_width: Some(1920.0),
            expected_height: Some(1080.0),
            expires_at_ms: 99_999,
        }
    }

    #[test]
    fn double_esc_timing_window_repeat_intervening_key_and_ai_tag() {
        let mut detector = DoubleEscDetector::new();
        assert_eq!(detector.window_ms(), 400);

        // 1. First physical Esc at t=1000ms does not fire.
        assert_eq!(detector.record_esc_key_down(1_000_000, 0, false), None);

        // 2. AI-injected Esc at t=1100ms is completely ignored.
        assert_eq!(detector.record_esc_key_down(1_100_000, RAMULUS_INJECT_TAG, false), None);

        // 3. OS key-repeat Esc at t=1150ms is ignored.
        assert_eq!(detector.record_esc_key_down(1_150_000, 0, true), None);

        // 4. Second physical Esc at t=1399ms (399ms delta <= 400ms) fires EmergencyStop!
        let fired = detector
            .record_esc_key_down(1_399_000, 0, false)
            .expect("must fire within 400ms");
        assert_eq!(
            fired,
            GlobalSafetyEvent::EmergencyStop {
                trigger: "double_esc".to_owned(),
                ts_us: 1_399_000,
            }
        );

        // 5. Third physical Esc right after does NOT immediately re-fire (pair was consumed).
        assert_eq!(detector.record_esc_key_down(1_450_000, 0, false), None);

        // 6. Gap > 400ms (401ms) does NOT trigger.
        assert_eq!(detector.record_esc_key_down(1_851_000, 0, false), None);

        // 7. Intervening non-Escape key resets pending first Esc.
        detector.reset();
        assert_eq!(detector.record_key_down("Escape", 3_000_000, 0, false), None);
        assert_eq!(detector.record_key_down("a", 3_100_000, 0, false), None);
        assert_eq!(detector.record_key_down("Escape", 3_200_000, 0, false), None);
    }

    #[test]
    fn physical_preempt_ignores_ai_tagged_events_and_triggers_over_16px() {
        let mut monitor = PhysicalPreemptMonitor::default();
        assert_eq!(monitor.threshold_px(), 16.0);
        monitor.arm_at(Some("cl-agent-1".into()), (100.0, 100.0));

        // Huge AI-injected pointer jumps, clicks, and keys MUST be ignored.
        assert_eq!(monitor.on_pointer_move(900.0, 900.0, 10_000, RAMULUS_INJECT_TAG), None);
        assert_eq!(monitor.on_pointer_delta(500.0, 500.0, 11_000, RAMULUS_INJECT_TAG), None);
        assert_eq!(monitor.on_mouse_button(12_000, RAMULUS_INJECT_TAG), None);
        assert_eq!(monitor.on_key_down("a", 13_000, RAMULUS_INJECT_TAG), None);
        assert!(monitor.is_armed());

        // Physical jitter <= 16px (exact 16.0px) MUST NOT trigger preemption.
        assert_eq!(monitor.on_pointer_move(116.0, 100.0, 14_000, 0), None);
        assert!(monitor.is_armed());

        // Physical displacement > 16px (sqrt(12^2 + 13^2) = 17.69px) MUST trigger preemption!
        let ev = monitor
            .on_pointer_move(112.0, 113.0, 15_000, 0)
            .expect("movement > 16px must preempt");
        match ev {
            GlobalSafetyEvent::PhysicalPreempt {
                lease_id,
                delta_px,
                reason,
                ts_us,
            } => {
                assert_eq!(lease_id.as_deref(), Some("cl-agent-1"));
                assert!(delta_px > 16.0);
                assert_eq!(reason, "physical_pointer_move");
                assert_eq!(ts_us, 15_000);
            }
            other => panic!("expected PhysicalPreempt, got {other:?}"),
        }
        assert!(!monitor.is_armed(), "monitor disarms after triggering");
    }

    #[test]
    fn coordinator_immediately_revokes_agent_leases_and_returns_pressed_keys_to_release() {
        let leases = Arc::new(LeaseFastPathTable::new());
        leases
            .track_agent_lease(sample_agent_lease("cl-agent-1", "cs-1"))
            .unwrap();
        leases
            .track_agent_lease(sample_agent_lease("cl-agent-2", "cs-2"))
            .unwrap();
        assert_eq!(leases.active_agent_lease_count(), 2);
        assert!(leases.is_agent_lease_active("cl-agent-1", 1_000));
        assert!(leases.is_agent_lease_active("cl-agent-2", 1_000));

        // Agent leases MUST NEVER be admitted by human fast-path input execution.
        let spoofed_input = json!({
            "type": "input", "seq": 1, "leaseId": "cl-agent-1",
            "action": { "kind": "click", "nx": 0.5, "ny": 0.5 }
        })
        .to_string();
        assert!(matches!(
            leases.evaluate_control_json("cs-1", "agent-1", None, &spoofed_input, 1_000),
            FastPathDecision::FallbackToHost
        ));

        // Record held keys & buttons on both agent leases.
        assert!(leases.record_agent_key_hold("cl-agent-1", "Meta", Some("MetaLeft".into()), true));
        assert!(leases.record_agent_button_hold("cl-agent-1", "left", 0.3, 0.4, true));
        assert!(leases.record_agent_key_hold("cl-agent-2", "Shift", Some("ShiftLeft".into()), true));

        let coord = GlobalSafetyCoordinator::new(Arc::clone(&leases), 16.0);
        coord.arm_agent_lease("cl-agent-1", Some((200.0, 200.0)));

        // 1. Physical mouse move > 16px preempts ONLY cl-agent-1 and returns Meta + left button.
        let preempt = coord.handle_pointer_move(225.0, 200.0, 50_000, 0);
        assert!(matches!(
            preempt.event,
            Some(GlobalSafetyEvent::PhysicalPreempt {
                lease_id: Some(ref lid),
                ..
            }) if lid == "cl-agent-1"
        ));
        assert_eq!(preempt.released_holds.len(), 1);
        assert_eq!(
            preempt.released_holds[0].held_keys,
            vec![("Meta".to_owned(), Some("MetaLeft".to_owned()))]
        );
        assert_eq!(
            preempt.released_holds[0].held_buttons,
            vec![("left".to_owned(), 0.3, 0.4)]
        );
        assert_eq!(preempt.released_holds[0].synthetic_release_ops().len(), 2);
        assert!(!leases.is_agent_lease_active("cl-agent-1", 1_000));
        assert!(leases.is_agent_lease_active("cl-agent-2", 1_000));

        // 2. Physical Double-Esc revokes ALL remaining agent leases immediately!
        assert!(coord.handle_key_down("Escape", 100_000, 0, false).event.is_none());
        let estop = coord.handle_key_down("Escape", 250_000, 0, false);
        assert!(matches!(
            estop.event,
            Some(GlobalSafetyEvent::EmergencyStop { ref trigger, .. }) if trigger == "double_esc"
        ));
        assert_eq!(estop.released_holds.len(), 1);
        assert_eq!(estop.released_holds[0].lease_id, "cl-agent-2");
        assert_eq!(
            estop.released_holds[0].held_keys,
            vec![("Shift".to_owned(), Some("ShiftLeft".to_owned()))]
        );
        assert_eq!(leases.active_agent_lease_count(), 0);
        assert!(!leases.is_agent_lease_active("cl-agent-2", 1_000));
    }
}
