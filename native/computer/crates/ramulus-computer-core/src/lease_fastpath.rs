// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Human-Lease Input Fast-Path (`media.lease.sync` / `media.lease.revoke` /
//! `media.audit.batch`).
//!
//! Host remains the sole authority for sessions, leases, safety fences, and
//! permissions. When `RAMULUS_RUST_INPUT_FASTPATH` is enabled, Host mirrors
//! active **human** leases into this lock-protected table so high-frequency
//! pointer/keyboard inputs arriving over Direct Rust WS or Rust WebRTC
//! DataChannel can be validated in microseconds and injected directly into the
//! per-session ordered `SessionInputQueue` without crossing the UDS to Node.js.
//!
//! Security invariants:
//! - Autonomous actors (`agent`, `pet_turn`, etc.) are NEVER accepted into the
//!   fast-path table; they always traverse Host password-field preflight,
//!   high-risk approval, rate fences, and synchronous SQLite audit.
//! - Preemption, timeout, disconnect, device revocation, target change, or
//!   emergency stop immediately invalidates the lease and returns ONLY the
//!   held keys and mouse buttons pressed under that revoked lease so callers
//!   synthesize targeted release events without disturbing unrelated local
//!   user keyboard/mouse state.
//! - Discrete human inputs and transient input summaries are buffered and
//!   flushed to Host every 250 ms via `media.audit.batch`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ipc_v2::{InputKeyParams, InputPointerParams, InputTextParams, SessionInputKind};

pub const AUDIT_BATCH_FLUSH_INTERVAL_MS: u64 = 250;
const MAX_AUDIT_ENTRIES_PER_FLUSH: usize = 512;

/// Host -> Rust `media.lease.sync` payload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanLeaseSyncParams {
    pub lease_id: String,
    pub session_id: String,
    pub target_id: String,
    pub actor_id: String,
    /// Must strictly be `"human"`. Any other value is rejected.
    pub actor_kind: String,
    #[serde(default)]
    pub device_grant_id: Option<String>,
    #[serde(default)]
    pub geometry_epoch: u32,
    #[serde(default)]
    pub expected_pid: Option<i64>,
    #[serde(default)]
    pub expected_width: Option<f64>,
    #[serde(default)]
    pub expected_height: Option<f64>,
    /// Epoch milliseconds when this lease expires.
    pub expires_at_ms: u64,
}

/// Host -> Rust `media.lease.revoke` payload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseRevokeParams {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub lease_id: Option<String>,
    #[serde(default)]
    pub device_grant_id: Option<String>,
    #[serde(default = "default_revoke_reason")]
    pub reason: String,
}

fn default_revoke_reason() -> String {
    "revoked".to_owned()
}

/// Snapshot of an active human lease stored in Rust.
#[derive(Debug, Clone)]
pub struct ActiveHumanLease {
    pub lease_id: String,
    pub session_id: String,
    pub target_id: String,
    pub actor_id: String,
    pub device_grant_id: Option<String>,
    pub geometry_epoch: u32,
    pub expected_pid: Option<i64>,
    pub expected_width: Option<f64>,
    pub expected_height: Option<f64>,
    pub expires_at_ms: u64,
    /// Keys held down specifically by THIS lease (key name -> optional physical code).
    pub held_keys: BTreeMap<String, Option<String>>,
    /// Mouse buttons held down specifically by THIS lease (button -> last (nx, ny)).
    pub held_buttons: BTreeMap<String, (f64, f64)>,
}

/// Registration payload for tracking an active autonomous agent lease in Rust
/// solely for sub-millisecond safety cutoff (`revoke_all_agent_leases` /
/// `preempt_lease`) and targeted release of pressed keys/buttons.
///
/// Autonomous leases are NEVER accepted into the human fast-path execution
/// table (`evaluate_control_json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLeaseTrackParams {
    pub lease_id: String,
    pub session_id: String,
    pub target_id: String,
    pub actor_id: String,
    #[serde(default)]
    pub geometry_epoch: u32,
    #[serde(default)]
    pub expected_pid: Option<i64>,
    #[serde(default)]
    pub expected_width: Option<f64>,
    #[serde(default)]
    pub expected_height: Option<f64>,
    pub expires_at_ms: u64,
}

/// Snapshot of an active tracked agent lease held for instant safety revocation.
#[derive(Debug, Clone)]
pub struct ActiveAgentLease {
    pub lease_id: String,
    pub session_id: String,
    pub target_id: String,
    pub actor_id: String,
    pub geometry_epoch: u32,
    pub expected_pid: Option<i64>,
    pub expected_width: Option<f64>,
    pub expected_height: Option<f64>,
    pub expires_at_ms: u64,
    pub held_keys: BTreeMap<String, Option<String>>,
    pub held_buttons: BTreeMap<String, (f64, f64)>,
}

/// Exact keys/buttons that MUST be released when a lease is invalidated.
#[derive(Debug, Clone, PartialEq)]
pub struct RevokedHoldState {
    pub session_id: String,
    pub target_id: String,
    pub lease_id: String,
    pub actor_id: String,
    pub geometry_epoch: u32,
    pub expected_pid: Option<i64>,
    pub expected_width: Option<f64>,
    pub expected_height: Option<f64>,
    pub held_keys: Vec<(String, Option<String>)>,
    pub held_buttons: Vec<(String, f64, f64)>,
}

impl RevokedHoldState {
    pub fn has_held_inputs(&self) -> bool {
        !self.held_keys.is_empty() || !self.held_buttons.is_empty()
    }

    /// Build synthetic `key_up` and `pointer_up` operations strictly scoped to
    /// the keys/buttons pressed by this revoked lease.
    pub fn synthetic_release_ops(&self) -> Vec<SessionInputKind> {
        let mut ops = Vec::with_capacity(self.held_keys.len() + self.held_buttons.len());
        for (key, code) in &self.held_keys {
            ops.push(SessionInputKind::Key(InputKeyParams {
                target_id: self.target_id.clone(),
                session_id: Some(self.session_id.clone()),
                actor_kind: Some("human".to_owned()),
                op: "up".to_owned(),
                key: Some(key.clone()),
                code: code.clone(),
                repeat: Some(false),
                keys: None,
                modifiers: Vec::new(),
            }));
        }
        for (button, nx, ny) in &self.held_buttons {
            ops.push(SessionInputKind::Pointer(InputPointerParams {
                target_id: self.target_id.clone(),
                preserve_host_pointer: true,
                session_id: Some(self.session_id.clone()),
                actor_id: Some(self.actor_id.clone()),
                actor_kind: Some("human".to_owned()),
                geometry_epoch: self.geometry_epoch,
                expected_pid: self.expected_pid,
                expected_width: self.expected_width,
                expected_height: self.expected_height,
                action: "pointer_up".to_owned(),
                nx: *nx,
                ny: *ny,
                button: Some(button.clone()),
                click_count: None,
                dx: None,
                dy: None,
                to_nx: None,
                to_ny: None,
                smooth: None,
                modifiers: Vec::new(),
            }));
        }
        ops
    }
}

/// Parsed inbound `{ type: "input", seq, leaseId, preserveHostPointer?, action }` envelope.
#[derive(Debug, Clone)]
pub struct FastPathInputEnvelope {
    pub seq: u64,
    pub lease_id: String,
    pub preserve_host_pointer: bool,
    pub action_kind: String,
    pub action_geometry_epoch: Option<u32>,
    pub raw_action: Value,
}

/// Decision returned when evaluating an inbound `ControlJson` message.
#[derive(Debug)]
pub enum FastPathDecision {
    /// Not an `input` envelope, or session has no synced fast-path lease, or
    /// `stale_epoch` needs Host target refresh: forward unchanged to Host.
    FallbackToHost,
    /// Validated in Rust: inject directly into `SessionInputQueue` and reply
    /// `input.result` directly on the transport without Node.js round-trip.
    Execute {
        seq: u64,
        lease_id: String,
        target_id: String,
        action_kind: String,
        input: SessionInputKind,
    },
    /// Rejected authoritatively in Rust (expired lease, mismatched holder/lease,
    /// or emergency-stopped session): immediately reply error `input.result`
    /// and release any expired holds.
    Reject {
        seq: u64,
        code: &'static str,
        message: String,
        expired_holds: Option<RevokedHoldState>,
    },
}

/// Compact audit record flushed to Host via `media.audit.batch` every 250 ms.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FastPathAuditEntry {
    pub session_id: String,
    pub lease_id: String,
    pub actor_id: String,
    pub target_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_grant_id: Option<String>,
    pub event_type: String,
    pub count: u32,
    pub outcome: String,
    pub at_ms: u64,
}

#[derive(Default)]
struct LeaseTableInner {
    /// session_id -> active human lease
    by_session: HashMap<String, ActiveHumanLease>,
    /// lease_id -> active tracked agent lease (safety cutoff & key-hold tracking only)
    agent_leases: HashMap<String, ActiveAgentLease>,
    /// Agent lease IDs explicitly revoked or preempted in Rust.
    revoked_agent_leases: HashSet<String>,
    /// Sessions explicitly stopped via `emergency_stop` until a new human lease is synced.
    stopped_sessions: HashSet<String>,
    /// Sessions that have ever participated in fast-path sync (so revoked/expired
    /// leases reject immediately in Rust instead of leaking to stale paths).
    known_fastpath_sessions: HashSet<String>,
}

/// Lock-protected in-memory table of active synced human leases.
pub struct LeaseFastPathTable {
    inner: Mutex<LeaseTableInner>,
}

impl Default for LeaseFastPathTable {
    fn default() -> Self {
        Self::new()
    }
}

impl LeaseFastPathTable {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(LeaseTableInner::default()),
        }
    }

    /// Upsert a Host-authorized human lease. Strictly rejects non-human actors.
    /// Returns any previously active lease's held keys/buttons on the same
    /// session (e.g. if a new human lease replaced/preempted an old one).
    pub fn sync_lease(&self, params: HumanLeaseSyncParams) -> Result<Option<RevokedHoldState>, String> {
        if params.actor_kind != "human" {
            return Err(format!(
                "fast-path only accepts human leases; rejected actorKind={}",
                params.actor_kind
            ));
        }
        if params.lease_id.is_empty()
            || params.session_id.is_empty()
            || params.target_id.is_empty()
            || params.actor_id.is_empty()
        {
            return Err("leaseId, sessionId, targetId, and actorId are required".to_owned());
        }

        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.stopped_sessions.remove(&params.session_id);
        guard.known_fastpath_sessions.insert(params.session_id.clone());

        let mut revoked_prev = None;
        let preserved_holds = if let Some(prev) = guard.by_session.remove(&params.session_id) {
            if prev.lease_id == params.lease_id
                && prev.actor_id == params.actor_id
                && prev.target_id == params.target_id
                && prev.device_grant_id == params.device_grant_id
            {
                // Same lease renewed or geometry refreshed — preserve held state.
                Some((prev.held_keys, prev.held_buttons))
            } else {
                // Different lease or target changed — release previous lease's holds!
                revoked_prev = Some(lease_to_revoked_holds(prev));
                None
            }
        } else {
            None
        };

        let (held_keys, held_buttons) = preserved_holds.unwrap_or_default();
        guard.by_session.insert(
            params.session_id.clone(),
            ActiveHumanLease {
                lease_id: params.lease_id,
                session_id: params.session_id,
                target_id: params.target_id,
                actor_id: params.actor_id,
                device_grant_id: params.device_grant_id,
                geometry_epoch: params.geometry_epoch,
                expected_pid: params.expected_pid,
                expected_width: params.expected_width,
                expected_height: params.expected_height,
                expires_at_ms: params.expires_at_ms,
                held_keys,
                held_buttons,
            },
        );

        Ok(revoked_prev)
    }

    /// Revoke leases matching `session_id`, `lease_id`, and/or `device_grant_id`.
    /// When `reason == "emergency_stop"`, marks affected session(s) as stopped so
    /// subsequent fast-path inputs reject with `session_stopped`.
    pub fn revoke(&self, params: &LeaseRevokeParams) -> Vec<RevokedHoldState> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let is_emergency = params.reason == "emergency_stop";
        let mut removed = Vec::new();

        if is_emergency {
            if let Some(sid) = params.session_id.as_ref() {
                guard.stopped_sessions.insert(sid.clone());
                guard.known_fastpath_sessions.insert(sid.clone());
            } else if params.lease_id.is_none() && params.device_grant_id.is_none() {
                let all_sids: Vec<String> = guard.by_session.keys().cloned().collect();
                for sid in all_sids {
                    guard.stopped_sessions.insert(sid);
                }
            }
        }

        let matching_keys: Vec<String> = guard
            .by_session
            .iter()
            .filter(|(sid, lease)| {
                let match_session = params.session_id.as_ref().is_none_or(|s| s == *sid);
                let match_lease = params.lease_id.as_ref().is_none_or(|l| l == &lease.lease_id);
                let match_device = params
                    .device_grant_id
                    .as_ref()
                    .is_none_or(|d| lease.device_grant_id.as_deref() == Some(d.as_str()));
                // Require at least one selector unless emergency_stop("all").
                let any_selector = params.session_id.is_some()
                    || params.lease_id.is_some()
                    || params.device_grant_id.is_some()
                    || is_emergency;
                any_selector && match_session && match_lease && match_device
            })
            .map(|(sid, _)| sid.clone())
            .collect();

        for sid in matching_keys {
            if let Some(lease) = guard.by_session.remove(&sid) {
                if params.reason == "session_closed" {
                    guard.known_fastpath_sessions.remove(&sid);
                    guard.stopped_sessions.remove(&sid);
                }
                removed.push(lease_to_revoked_holds(lease));
            }
        }

        if params.reason == "session_closed" {
            if let Some(sid) = params.session_id.as_ref() {
                guard.known_fastpath_sessions.remove(sid);
                guard.stopped_sessions.remove(sid);
            }
        }

        // Also clean up any matching tracked autonomous agent leases so Host
        // revocation and Rust safety cutoffs stay strictly synchronized.
        let matching_agent_keys: Vec<String> = guard
            .agent_leases
            .iter()
            .filter(|(lid, lease)| {
                let match_session = params.session_id.as_ref().is_none_or(|s| s == &lease.session_id);
                let match_lease = params.lease_id.as_ref().is_none_or(|l| l == *lid);
                let any_selector = params.session_id.is_some() || params.lease_id.is_some() || is_emergency;
                any_selector && match_session && match_lease && params.device_grant_id.is_none()
            })
            .map(|(lid, _)| lid.clone())
            .collect();
        for lid in matching_agent_keys {
            if let Some(lease) = guard.agent_leases.remove(&lid) {
                guard.revoked_agent_leases.insert(lid);
                if is_emergency {
                    guard.stopped_sessions.insert(lease.session_id.clone());
                }
                removed.push(agent_lease_to_revoked_holds(lease));
            }
        }

        removed
    }

    /// Track an active autonomous agent lease for immediate Rust safety cutoff
    /// and held-key/button release. Never enters the human fast-path execution table.
    pub fn track_agent_lease(&self, params: AgentLeaseTrackParams) -> Result<Option<RevokedHoldState>, String> {
        if params.lease_id.is_empty()
            || params.session_id.is_empty()
            || params.target_id.is_empty()
            || params.actor_id.is_empty()
        {
            return Err("leaseId, sessionId, targetId, and actorId are required".to_owned());
        }
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.revoked_agent_leases.remove(&params.lease_id);
        guard.stopped_sessions.remove(&params.session_id);

        // If the same lease_id is renewed, preserve its held keys/buttons.
        let (held_keys, held_buttons) = if let Some(prev) = guard.agent_leases.remove(&params.lease_id) {
            if prev.session_id == params.session_id && prev.target_id == params.target_id {
                (prev.held_keys, prev.held_buttons)
            } else {
                let revoked = agent_lease_to_revoked_holds(prev);
                guard.agent_leases.insert(
                    params.lease_id.clone(),
                    ActiveAgentLease {
                        lease_id: params.lease_id,
                        session_id: params.session_id,
                        target_id: params.target_id,
                        actor_id: params.actor_id,
                        geometry_epoch: params.geometry_epoch,
                        expected_pid: params.expected_pid,
                        expected_width: params.expected_width,
                        expected_height: params.expected_height,
                        expires_at_ms: params.expires_at_ms,
                        held_keys: BTreeMap::new(),
                        held_buttons: BTreeMap::new(),
                    },
                );
                return Ok(Some(revoked));
            }
        } else {
            (BTreeMap::new(), BTreeMap::new())
        };

        // If a different agent lease was active on the same session, preempt it cleanly.
        let displaced_key = guard
            .agent_leases
            .iter()
            .find(|(_, l)| l.session_id == params.session_id)
            .map(|(k, _)| k.clone());
        let displaced = displaced_key
            .and_then(|k| guard.agent_leases.remove(&k))
            .map(agent_lease_to_revoked_holds);

        guard.agent_leases.insert(
            params.lease_id.clone(),
            ActiveAgentLease {
                lease_id: params.lease_id,
                session_id: params.session_id,
                target_id: params.target_id,
                actor_id: params.actor_id,
                geometry_epoch: params.geometry_epoch,
                expected_pid: params.expected_pid,
                expected_width: params.expected_width,
                expected_height: params.expected_height,
                expires_at_ms: params.expires_at_ms,
                held_keys,
                held_buttons,
            },
        );
        Ok(displaced)
    }

    /// Record a key press (`down = true`) or release (`down = false`) for a
    /// tracked agent lease so safety cutoff releases ONLY keys pressed by it.
    pub fn record_agent_key_hold(&self, lease_id: &str, key: &str, code: Option<String>, down: bool) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(lease) = guard.agent_leases.get_mut(lease_id) else {
            return false;
        };
        if down {
            lease.held_keys.insert(key.to_owned(), code);
        } else {
            lease.held_keys.remove(key);
        }
        true
    }

    /// Record a mouse button press (`down = true`) or release (`down = false`)
    /// for a tracked agent lease.
    pub fn record_agent_button_hold(&self, lease_id: &str, button: &str, nx: f64, ny: f64, down: bool) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(lease) = guard.agent_leases.get_mut(lease_id) else {
            return false;
        };
        if down {
            lease.held_buttons.insert(button.to_owned(), (nx, ny));
        } else {
            lease.held_buttons.remove(button);
        }
        true
    }

    /// Check in microseconds whether an autonomous agent lease is still active
    /// and unrevoked before dispatching synthetic OS input.
    pub fn is_agent_lease_active(&self, lease_id: &str, now_ms: u64) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard.revoked_agent_leases.contains(lease_id) {
            return false;
        }
        guard
            .agent_leases
            .get(lease_id)
            .is_some_and(|lease| now_ms < lease.expires_at_ms && !guard.stopped_sessions.contains(&lease.session_id))
    }

    pub fn active_agent_lease_count(&self) -> usize {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).agent_leases.len()
    }

    pub fn active_agent_lease_ids(&self) -> BTreeSet<String> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .agent_leases
            .keys()
            .cloned()
            .collect()
    }

    /// Immediately cut off EVERY active autonomous agent lease (e.g. on
    /// physical Double-Esc emergency stop) and return all held keys/buttons so
    /// callers can synthesize targeted release events in microseconds.
    pub fn revoke_all_agent_leases(&self, reason: &str) -> Vec<RevokedHoldState> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let is_emergency = reason == "emergency_stop";
        let mut drained: Vec<(String, ActiveAgentLease)> = guard.agent_leases.drain().collect();
        drained.sort_by(|(a, _), (b, _)| a.cmp(b));

        let mut released = Vec::with_capacity(drained.len());
        for (lease_id, lease) in drained {
            guard.revoked_agent_leases.insert(lease_id);
            if is_emergency {
                guard.stopped_sessions.insert(lease.session_id.clone());
            }
            released.push(agent_lease_to_revoked_holds(lease));
        }
        released
    }

    /// Immediately preempt a specific lease by `lease_id` (checking tracked
    /// autonomous agent leases first, then synced human fast-path leases) and
    /// return its pressed keys and mouse buttons for immediate release.
    pub fn preempt_lease(&self, lease_id: &str, reason: &str) -> Option<RevokedHoldState> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let is_emergency = reason == "emergency_stop";

        if let Some(agent_lease) = guard.agent_leases.remove(lease_id) {
            guard.revoked_agent_leases.insert(lease_id.to_owned());
            if is_emergency {
                guard.stopped_sessions.insert(agent_lease.session_id.clone());
            }
            return Some(agent_lease_to_revoked_holds(agent_lease));
        }

        let session_key = guard
            .by_session
            .iter()
            .find(|(_, lease)| lease.lease_id == lease_id)
            .map(|(sid, _)| sid.clone())?;
        let human_lease = guard.by_session.remove(&session_key)?;
        if is_emergency {
            guard.stopped_sessions.insert(human_lease.session_id.clone());
        }
        Some(lease_to_revoked_holds(human_lease))
    }

    /// Revoke active lease if it belongs to `session_id` and `actor_id` (e.g. transport disconnect).
    pub fn revoke_actor_disconnect(
        &self,
        session_id: &str,
        actor_id: Option<&str>,
        device_grant_id: Option<&str>,
    ) -> Option<RevokedHoldState> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let matches = guard.by_session.get(session_id).is_some_and(|lease| {
            let actor_ok = actor_id.is_none_or(|a| a.is_empty() || lease.actor_id == a);
            let device_ok = device_grant_id.is_none_or(|d| lease.device_grant_id.as_deref() == Some(d));
            actor_ok && device_ok
        });
        if matches {
            guard.by_session.remove(session_id).map(lease_to_revoked_holds)
        } else {
            None
        }
    }

    /// Validate an inbound JSON control envelope against the synced human lease
    /// table and update held-key/button state atomically if allowed.
    pub fn evaluate_control_json(
        &self,
        session_id: &str,
        actor_id: &str,
        device_grant_id: Option<&str>,
        raw_text: &str,
        now_ms: u64,
    ) -> FastPathDecision {
        let Some(env) = parse_fast_path_input_envelope(raw_text) else {
            return FastPathDecision::FallbackToHost;
        };

        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard.stopped_sessions.contains(session_id) {
            return FastPathDecision::Reject {
                seq: env.seq,
                code: "session_stopped",
                message: "Session is stopped by emergency stop".to_owned(),
                expired_holds: None,
            };
        }

        let Some(lease) = guard.by_session.get_mut(session_id) else {
            // If this session was previously synced for fast-path and its lease was
            // explicitly revoked, reject immediately instead of risking stale race.
            if guard.known_fastpath_sessions.contains(session_id) {
                return FastPathDecision::Reject {
                    seq: env.seq,
                    code: "lease_inactive",
                    message: "Input lease is missing or revoked".to_owned(),
                    expired_holds: None,
                };
            }
            return FastPathDecision::FallbackToHost;
        };

        if now_ms >= lease.expires_at_ms {
            let expired = guard.by_session.remove(session_id).map(lease_to_revoked_holds);
            return FastPathDecision::Reject {
                seq: env.seq,
                code: "lease_inactive",
                message: "Input lease has expired".to_owned(),
                expired_holds: expired,
            };
        }

        if lease.actor_id != actor_id {
            return FastPathDecision::Reject {
                seq: env.seq,
                code: "lease_inactive",
                message: "Input lease belongs to another controller".to_owned(),
                expired_holds: None,
            };
        }

        if lease.lease_id != env.lease_id {
            return FastPathDecision::Reject {
                seq: env.seq,
                code: "lease_inactive",
                message: "Input lease ID does not match active lease".to_owned(),
                expired_holds: None,
            };
        }

        if let Some(expected_dev) = lease.device_grant_id.as_deref() {
            if device_grant_id != Some(expected_dev) {
                return FastPathDecision::Reject {
                    seq: env.seq,
                    code: "lease_inactive",
                    message: "Input lease does not match device grant".to_owned(),
                    expired_holds: None,
                };
            }
        }

        if let Some(action_epoch) = env.action_geometry_epoch {
            if action_epoch != lease.geometry_epoch && (action_epoch != 0 || lease.geometry_epoch != 0) {
                // Fall back to Host so Host triggers `refreshSessionTarget` and returns
                // the authoritative `stale_epoch` response.
                return FastPathDecision::FallbackToHost;
            }
        }

        let Some(input) = build_session_input_kind(&env, lease) else {
            return FastPathDecision::FallbackToHost;
        };

        // Atomically update per-lease held keys & mouse buttons.
        track_held_state(lease, &env.action_kind, &input);

        FastPathDecision::Execute {
            seq: env.seq,
            lease_id: lease.lease_id.clone(),
            target_id: lease.target_id.clone(),
            action_kind: env.action_kind,
            input,
        }
    }

    pub fn active_lease_count(&self) -> usize {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).by_session.len()
    }

    pub fn active_lease_ids(&self) -> BTreeSet<String> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .by_session
            .values()
            .map(|l| l.lease_id.clone())
            .collect()
    }
}

fn lease_to_revoked_holds(lease: ActiveHumanLease) -> RevokedHoldState {
    RevokedHoldState {
        session_id: lease.session_id,
        target_id: lease.target_id,
        lease_id: lease.lease_id,
        actor_id: lease.actor_id,
        geometry_epoch: lease.geometry_epoch,
        expected_pid: lease.expected_pid,
        expected_width: lease.expected_width,
        expected_height: lease.expected_height,
        held_keys: lease.held_keys.into_iter().collect(),
        held_buttons: lease
            .held_buttons
            .into_iter()
            .map(|(btn, (nx, ny))| (btn, nx, ny))
            .collect(),
    }
}

fn agent_lease_to_revoked_holds(lease: ActiveAgentLease) -> RevokedHoldState {
    RevokedHoldState {
        session_id: lease.session_id,
        target_id: lease.target_id,
        lease_id: lease.lease_id,
        actor_id: lease.actor_id,
        geometry_epoch: lease.geometry_epoch,
        expected_pid: lease.expected_pid,
        expected_width: lease.expected_width,
        expected_height: lease.expected_height,
        held_keys: lease.held_keys.into_iter().collect(),
        held_buttons: lease
            .held_buttons
            .into_iter()
            .map(|(btn, (nx, ny))| (btn, nx, ny))
            .collect(),
    }
}

fn track_held_state(lease: &mut ActiveHumanLease, action_kind: &str, input: &SessionInputKind) {
    match input {
        SessionInputKind::Key(k) => {
            if action_kind == "key_down" {
                if let Some(ref key) = k.key {
                    lease.held_keys.insert(key.clone(), k.code.clone());
                }
            } else if action_kind == "key_up" {
                if let Some(ref key) = k.key {
                    lease.held_keys.remove(key);
                }
            }
        }
        SessionInputKind::Pointer(p) => {
            if action_kind == "pointer_down" {
                let btn = p.button.clone().unwrap_or_else(|| "left".to_owned());
                lease.held_buttons.insert(btn, (p.nx, p.ny));
            } else if action_kind == "pointer_up" {
                let btn = p.button.clone().unwrap_or_else(|| "left".to_owned());
                lease.held_buttons.remove(&btn);
            } else if action_kind == "pointer_move" && !lease.held_buttons.is_empty() {
                for pos in lease.held_buttons.values_mut() {
                    *pos = (p.nx, p.ny);
                }
            }
        }
        SessionInputKind::Text(_) => {}
    }
}

/// Parse `{ type: "input", seq, leaseId, preserveHostPointer?, action }`.
pub fn parse_fast_path_input_envelope(raw_text: &str) -> Option<FastPathInputEnvelope> {
    let val: Value = serde_json::from_str(raw_text).ok()?;
    if val.get("type").and_then(Value::as_str) != Some("input") {
        return None;
    }
    let seq = val.get("seq").and_then(Value::as_u64)?;
    let lease_id = val.get("leaseId").and_then(Value::as_str)?.to_owned();
    let preserve_host_pointer = val.get("preserveHostPointer").and_then(Value::as_bool).unwrap_or(false);
    let raw_action = val.get("action")?.clone();
    let action_kind = raw_action.get("kind").and_then(Value::as_str)?.to_owned();
    let action_geometry_epoch = raw_action
        .get("geometryEpoch")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());

    Some(FastPathInputEnvelope {
        seq,
        lease_id,
        preserve_host_pointer,
        action_kind,
        action_geometry_epoch,
        raw_action,
    })
}

fn build_session_input_kind(env: &FastPathInputEnvelope, lease: &ActiveHumanLease) -> Option<SessionInputKind> {
    let action = &env.raw_action;
    let modifiers: Vec<String> = action
        .get("modifiers")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();

    match env.action_kind.as_str() {
        "text" => {
            let text = action.get("text").and_then(Value::as_str)?.to_owned();
            Some(SessionInputKind::Text(InputTextParams {
                target_id: lease.target_id.clone(),
                session_id: Some(lease.session_id.clone()),
                actor_kind: Some("human".to_owned()),
                text,
            }))
        }
        "key_down" | "key_up" | "key_press" | "hotkey" => {
            let op = match env.action_kind.as_str() {
                "key_down" => "down",
                "key_up" => "up",
                "key_press" => "press",
                _ => "hotkey",
            };
            let key = action.get("key").and_then(Value::as_str).map(str::to_owned);
            let code = action.get("code").and_then(Value::as_str).map(str::to_owned);
            let repeat = action.get("repeat").and_then(Value::as_bool);
            let keys = action
                .get("keys")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_owned).collect());
            Some(SessionInputKind::Key(InputKeyParams {
                target_id: lease.target_id.clone(),
                session_id: Some(lease.session_id.clone()),
                actor_kind: Some("human".to_owned()),
                op: op.to_owned(),
                key,
                code,
                repeat,
                keys,
                modifiers,
            }))
        }
        "pointer_move" | "pointer_down" | "pointer_up" | "click" | "double_click" | "wheel" | "drag" => {
            let (nx, ny, to_nx, to_ny) = if env.action_kind == "drag" {
                (
                    action.get("fromNx").and_then(Value::as_f64)?,
                    action.get("fromNy").and_then(Value::as_f64)?,
                    action.get("toNx").and_then(Value::as_f64),
                    action.get("toNy").and_then(Value::as_f64),
                )
            } else {
                (
                    action.get("nx").and_then(Value::as_f64)?,
                    action.get("ny").and_then(Value::as_f64)?,
                    None,
                    None,
                )
            };
            let button = action.get("button").and_then(Value::as_str).map(str::to_owned);
            let click_count = action
                .get("clickCount")
                .and_then(Value::as_u64)
                .and_then(|v| u8::try_from(v).ok());
            let dx = action.get("dx").and_then(Value::as_f64);
            let dy = action.get("dy").and_then(Value::as_f64);
            let smooth = action.get("smooth").and_then(Value::as_bool);
            Some(SessionInputKind::Pointer(InputPointerParams {
                target_id: lease.target_id.clone(),
                preserve_host_pointer: env.preserve_host_pointer,
                session_id: Some(lease.session_id.clone()),
                actor_id: Some(lease.actor_id.clone()),
                actor_kind: Some("human".to_owned()),
                geometry_epoch: env.action_geometry_epoch.unwrap_or(lease.geometry_epoch),
                expected_pid: lease.expected_pid,
                expected_width: lease.expected_width,
                expected_height: lease.expected_height,
                action: env.action_kind.clone(),
                nx,
                ny,
                button,
                click_count,
                dx,
                dy,
                to_nx,
                to_ny,
                smooth,
                modifiers,
            }))
        }
        _ => None,
    }
}

/// 250 ms coalesced audit buffer flushed to Host via `media.audit.batch`.
#[derive(Default)]
pub struct AuditBatchBuffer {
    entries: Mutex<Vec<FastPathAuditEntry>>,
}

impl AuditBatchBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a fast-path input execution. High-rate transient actions
    /// (`pointer_move`, `wheel`, `key_up`, `pointer_down`, `pointer_up`) are
    /// coalesced by `(session_id, lease_id, event_type)` so SQLite stays fast
    /// while Host still receives activity timestamps and aggregate counts.
    #[allow(clippy::too_many_arguments)]
    pub fn record(
        &self,
        session_id: &str,
        lease_id: &str,
        actor_id: &str,
        target_id: &str,
        device_grant_id: Option<&str>,
        action_kind: &str,
        outcome: &str,
        at_ms: u64,
    ) {
        let event_type = format!("input.{action_kind}");
        let is_transient = matches!(
            action_kind,
            "pointer_move" | "wheel" | "key_up" | "pointer_down" | "pointer_up"
        );
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        if is_transient {
            if let Some(existing) = guard.iter_mut().rev().find(|e| {
                e.session_id == session_id
                    && e.lease_id == lease_id
                    && e.event_type == event_type
                    && e.outcome == outcome
            }) {
                existing.count = existing.count.saturating_add(1);
                existing.at_ms = at_ms;
                return;
            }
        }
        if guard.len() >= MAX_AUDIT_ENTRIES_PER_FLUSH {
            guard.remove(0);
        }
        guard.push(FastPathAuditEntry {
            session_id: session_id.to_owned(),
            lease_id: lease_id.to_owned(),
            actor_id: actor_id.to_owned(),
            target_id: target_id.to_owned(),
            device_grant_id: device_grant_id.map(str::to_owned),
            event_type,
            count: 1,
            outcome: outcome.to_owned(),
            at_ms,
        });
    }

    pub fn drain(&self) -> Vec<FastPathAuditEntry> {
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        std::mem::take(&mut *guard)
    }
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_human_lease(lease_id: &str, expires_at_ms: u64) -> HumanLeaseSyncParams {
        HumanLeaseSyncParams {
            lease_id: lease_id.to_owned(),
            session_id: "cs-1".to_owned(),
            target_id: "display:1".to_owned(),
            actor_id: "user-1".to_owned(),
            actor_kind: "human".to_owned(),
            device_grant_id: Some("dg-1".to_owned()),
            geometry_epoch: 3,
            expected_pid: None,
            expected_width: Some(1920.0),
            expected_height: Some(1080.0),
            expires_at_ms,
        }
    }

    #[test]
    fn rejects_agent_and_pet_actors_from_fast_path() {
        let table = LeaseFastPathTable::new();
        for bad_kind in ["agent", "pet_turn", "system", ""] {
            let mut lease = sample_human_lease("cl-agent", 50_000);
            lease.actor_kind = bad_kind.to_owned();
            assert!(table.sync_lease(lease).is_err(), "must reject actor_kind={bad_kind}");
        }
        assert_eq!(table.active_lease_count(), 0);
    }

    #[test]
    fn validates_human_input_and_tracks_and_releases_only_revoked_lease_holds() {
        let table = LeaseFastPathTable::new();
        assert!(table.sync_lease(sample_human_lease("cl-1", 10_000)).unwrap().is_none());

        // Press Shift + 'a' + left mouse button, then drag-move pointer
        let key_shift = json!({
            "type": "input", "seq": 1, "leaseId": "cl-1",
            "action": { "kind": "key_down", "key": "Shift", "code": "ShiftLeft" }
        })
        .to_string();
        let key_a = json!({
            "type": "input", "seq": 2, "leaseId": "cl-1",
            "action": { "kind": "key_down", "key": "a", "code": "KeyA" }
        })
        .to_string();
        let ptr_down = json!({
            "type": "input", "seq": 3, "leaseId": "cl-1", "preserveHostPointer": true,
            "action": { "kind": "pointer_down", "nx": 0.25, "ny": 0.5, "button": "left", "geometryEpoch": 3 }
        })
        .to_string();
        let ptr_move = json!({
            "type": "input", "seq": 4, "leaseId": "cl-1",
            "action": { "kind": "pointer_move", "nx": 0.75, "ny": 0.6, "geometryEpoch": 3 }
        })
        .to_string();

        for msg in [&key_shift, &key_a, &ptr_down, &ptr_move] {
            match table.evaluate_control_json("cs-1", "user-1", Some("dg-1"), msg, 5_000) {
                FastPathDecision::Execute { .. } => {}
                other => panic!("expected Execute, got {other:?}"),
            }
        }

        // Release 'a' normally before revocation; only Shift + left button remain held.
        let key_a_up = json!({
            "type": "input", "seq": 5, "leaseId": "cl-1",
            "action": { "kind": "key_up", "key": "a", "code": "KeyA" }
        })
        .to_string();
        assert!(matches!(
            table.evaluate_control_json("cs-1", "user-1", Some("dg-1"), &key_a_up, 5_100),
            FastPathDecision::Execute { .. }
        ));

        // Revoke via preemption -> MUST release ONLY Shift and left button at updated (0.75, 0.6)
        let revoked = table.revoke(&LeaseRevokeParams {
            session_id: Some("cs-1".to_owned()),
            lease_id: Some("cl-1".to_owned()),
            device_grant_id: None,
            reason: "preempted".to_owned(),
        });
        assert_eq!(revoked.len(), 1);
        assert_eq!(
            revoked[0].held_keys,
            vec![("Shift".to_owned(), Some("ShiftLeft".to_owned()))]
        );
        assert_eq!(revoked[0].held_buttons, vec![("left".to_owned(), 0.75, 0.6)]);
        assert_eq!(revoked[0].synthetic_release_ops().len(), 2);

        // Subsequent input with revoked lease is immediately rejected in Rust
        let after = table.evaluate_control_json("cs-1", "user-1", Some("dg-1"), &ptr_down, 5_200);
        assert!(matches!(
            after,
            FastPathDecision::Reject {
                code: "lease_inactive",
                ..
            }
        ));
    }

    #[test]
    fn enforces_expiry_wrong_actor_device_mismatch_stale_epoch_and_emergency_stop() {
        let table = LeaseFastPathTable::new();
        table.sync_lease(sample_human_lease("cl-2", 10_000)).unwrap();

        let click_ok = json!({
            "type": "input", "seq": 10, "leaseId": "cl-2",
            "action": { "kind": "click", "nx": 0.5, "ny": 0.5, "button": "left", "geometryEpoch": 3 }
        })
        .to_string();

        // Wrong actor
        assert!(matches!(
            table.evaluate_control_json("cs-1", "other-user", Some("dg-1"), &click_ok, 5_000),
            FastPathDecision::Reject {
                code: "lease_inactive",
                ..
            }
        ));
        // Wrong device grant
        assert!(matches!(
            table.evaluate_control_json("cs-1", "user-1", Some("dg-wrong"), &click_ok, 5_000),
            FastPathDecision::Reject {
                code: "lease_inactive",
                ..
            }
        ));
        // Stale geometry epoch falls back to Host so Host refreshes target geometry
        let stale_click = json!({
            "type": "input", "seq": 11, "leaseId": "cl-2",
            "action": { "kind": "click", "nx": 0.5, "ny": 0.5, "geometryEpoch": 2 }
        })
        .to_string();
        assert!(matches!(
            table.evaluate_control_json("cs-1", "user-1", Some("dg-1"), &stale_click, 5_000),
            FastPathDecision::FallbackToHost
        ));

        // Hold a key, then let lease expire -> expiry rejects and returns held key
        let key_down = json!({
            "type": "input", "seq": 12, "leaseId": "cl-2",
            "action": { "kind": "key_down", "key": "Control" }
        })
        .to_string();
        assert!(matches!(
            table.evaluate_control_json("cs-1", "user-1", Some("dg-1"), &key_down, 9_999),
            FastPathDecision::Execute { .. }
        ));
        match table.evaluate_control_json("cs-1", "user-1", Some("dg-1"), &click_ok, 10_000) {
            FastPathDecision::Reject {
                code: "lease_inactive",
                expired_holds: Some(holds),
                ..
            } => {
                assert_eq!(holds.held_keys, vec![("Control".to_owned(), None)]);
            }
            other => panic!("expected expired Reject with holds, got {other:?}"),
        }

        // Re-sync lease and trigger emergency_stop -> immediate session_stopped rejection
        table.sync_lease(sample_human_lease("cl-3", 20_000)).unwrap();
        let revoked = table.revoke(&LeaseRevokeParams {
            session_id: Some("cs-1".to_owned()),
            lease_id: None,
            device_grant_id: None,
            reason: "emergency_stop".to_owned(),
        });
        assert_eq!(revoked.len(), 1);
        let click_3 = json!({
            "type": "input", "seq": 13, "leaseId": "cl-3",
            "action": { "kind": "click", "nx": 0.5, "ny": 0.5, "geometryEpoch": 3 }
        })
        .to_string();
        assert!(matches!(
            table.evaluate_control_json("cs-1", "user-1", Some("dg-1"), &click_3, 12_000),
            FastPathDecision::Reject {
                code: "session_stopped",
                ..
            }
        ));
    }

    #[test]
    fn audit_batch_coalesces_transient_moves_and_keeps_discrete_events() {
        let buf = AuditBatchBuffer::new();
        for i in 0..5 {
            buf.record(
                "cs-1",
                "cl-1",
                "u-1",
                "display:1",
                Some("dg-1"),
                "pointer_move",
                "ok",
                1000 + i,
            );
        }
        buf.record("cs-1", "cl-1", "u-1", "display:1", Some("dg-1"), "click", "ok", 1010);
        buf.record("cs-1", "cl-1", "u-1", "display:1", Some("dg-1"), "click", "ok", 1020);
        let drained = buf.drain();
        assert_eq!(drained.len(), 3);
        assert_eq!(drained[0].event_type, "input.pointer_move");
        assert_eq!(drained[0].count, 5);
        assert_eq!(drained[1].event_type, "input.click");
        assert_eq!(drained[1].count, 1);
        assert_eq!(drained[2].event_type, "input.click");
        assert!(buf.drain().is_empty());
    }

    #[test]
    fn preempt_lease_and_revoke_all_agent_leases_release_exact_held_inputs() {
        let table = LeaseFastPathTable::new();
        // Track two agent leases and one human lease.
        table.sync_lease(sample_human_lease("cl-human-1", 50_000)).unwrap();
        table
            .track_agent_lease(AgentLeaseTrackParams {
                lease_id: "cl-agent-a".into(),
                session_id: "cs-a".into(),
                target_id: "display:1".into(),
                actor_id: "agent-a".into(),
                geometry_epoch: 1,
                expected_pid: None,
                expected_width: Some(1280.0),
                expected_height: Some(800.0),
                expires_at_ms: 50_000,
            })
            .unwrap();
        table
            .track_agent_lease(AgentLeaseTrackParams {
                lease_id: "cl-agent-b".into(),
                session_id: "cs-b".into(),
                target_id: "display:1".into(),
                actor_id: "agent-b".into(),
                geometry_epoch: 1,
                expected_pid: None,
                expected_width: Some(1280.0),
                expected_height: Some(800.0),
                expires_at_ms: 50_000,
            })
            .unwrap();

        table.record_agent_key_hold("cl-agent-a", "Alt", Some("AltLeft".into()), true);
        table.record_agent_button_hold("cl-agent-a", "left", 0.5, 0.5, true);
        table.record_agent_key_hold("cl-agent-b", "Control", Some("ControlLeft".into()), true);

        // Preempting cl-agent-a removes only cl-agent-a and returns its held Alt + left button.
        let preempted = table.preempt_lease("cl-agent-a", "physical_pointer_move").unwrap();
        assert_eq!(preempted.lease_id, "cl-agent-a");
        assert_eq!(preempted.held_keys, vec![("Alt".into(), Some("AltLeft".into()))]);
        assert_eq!(preempted.held_buttons, vec![("left".into(), 0.5, 0.5)]);
        assert!(!table.is_agent_lease_active("cl-agent-a", 1_000));
        assert!(table.is_agent_lease_active("cl-agent-b", 1_000));

        // revoke_all_agent_leases cuts off remaining agent leases without removing human lease.
        let all = table.revoke_all_agent_leases("emergency_stop");
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].lease_id, "cl-agent-b");
        assert_eq!(all[0].held_keys, vec![("Control".into(), Some("ControlLeft".into()))]);
        assert_eq!(table.active_agent_lease_count(), 0);
        assert_eq!(table.active_lease_count(), 1);

        // preempt_lease also works on human leases when targeted directly by lease_id.
        let human = table.preempt_lease("cl-human-1", "preempted").unwrap();
        assert_eq!(human.lease_id, "cl-human-1");
        assert_eq!(table.active_lease_count(), 0);
    }
}
