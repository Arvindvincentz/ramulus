// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Single-use 30-second SHA-256 ticket registry with atomic consumption across
//! concurrent Loopback / LAN / Tailscale direct probes.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Mutex;

use ramulus_media_core::SubscriberCapabilities;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MAX_DIRECT_TICKETS: usize = 512;
pub const DEFAULT_TICKET_TTL_MS: u64 = 30_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectTicketRecord {
    pub ticket_hash: String,
    pub session_id: String,
    pub stream_id: String,
    pub actor_id: String,
    #[serde(default)]
    pub device_grant_id: Option<String>,
    pub expires_at_ms: u64,
    #[serde(default)]
    pub allow_lan: bool,
    #[serde(default)]
    pub allow_tailscale: bool,
    #[serde(default)]
    pub capabilities: SubscriberCapabilities,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerNetworkScope {
    Loopback,
    Lan,
    Tailscale,
    Public,
}

pub fn classify_ip(ip: IpAddr) -> PeerNetworkScope {
    match ip {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return classify_v4(mapped);
            }
            if v6.is_loopback() {
                PeerNetworkScope::Loopback
            } else if is_tailscale_v6(v6) {
                PeerNetworkScope::Tailscale
            } else if is_private_v6(v6) {
                PeerNetworkScope::Lan
            } else {
                PeerNetworkScope::Public
            }
        }
    }
}

fn classify_v4(v4: Ipv4Addr) -> PeerNetworkScope {
    let o = v4.octets();
    if v4.is_loopback() {
        PeerNetworkScope::Loopback
    } else if o[0] == 100 && (64..=127).contains(&o[1]) {
        // RFC 6598 CGNAT range used by Tailscale
        PeerNetworkScope::Tailscale
    } else if v4.is_private() || v4.is_link_local() {
        PeerNetworkScope::Lan
    } else {
        PeerNetworkScope::Public
    }
}

fn is_tailscale_v6(v6: Ipv6Addr) -> bool {
    let segs = v6.segments();
    segs[0] == 0xfd7a && segs[1] == 0x115c && segs[2] == 0xa1e0
}

fn is_private_v6(v6: Ipv6Addr) -> bool {
    let first = v6.segments()[0];
    (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
}

pub fn sha256_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    let bytes = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[derive(Default)]
pub struct TicketRegistry {
    entries: Mutex<HashMap<String, DirectTicketRecord>>,
}

impl TicketRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, record: DirectTicketRecord, now_ms: u64) -> Result<(), &'static str> {
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        guard.retain(|_, v| v.expires_at_ms > now_ms);
        if guard.len() >= MAX_DIRECT_TICKETS && !guard.contains_key(&record.ticket_hash) {
            return Err("too_many_direct_tickets");
        }
        guard.insert(record.ticket_hash.clone(), record);
        Ok(())
    }

    /// Atomically validate and consume a single-use ticket.
    /// Guarantees that across concurrent Loopback/LAN/Tailscale probe sockets, at most one succeeds.
    pub fn consume_atomic(
        &self,
        raw_ticket: &str,
        peer_ip: IpAddr,
        now_ms: u64,
    ) -> Result<(DirectTicketRecord, PeerNetworkScope), &'static str> {
        let scope = classify_ip(peer_ip);
        if scope == PeerNetworkScope::Public {
            return Err("non_private_peer_rejected");
        }
        let hash = sha256_hex(raw_ticket);
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let Some(rec) = guard.get(&hash) else {
            return Err("ticket_invalid_or_consumed");
        };
        if rec.expires_at_ms <= now_ms {
            guard.remove(&hash);
            return Err("ticket_expired");
        }
        match scope {
            PeerNetworkScope::Loopback => {}
            PeerNetworkScope::Lan if rec.allow_lan => {}
            PeerNetworkScope::Tailscale if rec.allow_tailscale => {}
            _ => return Err("peer_scope_not_authorized"),
        }
        let consumed = guard.remove(&hash).expect("verified present");
        Ok((consumed, scope))
    }

    pub fn revoke_hash(&self, ticket_hash: &str) -> bool {
        self.entries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(ticket_hash)
            .is_some()
    }

    pub fn revoke_session(&self, session_id: &str) -> usize {
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let before = guard.len();
        guard.retain(|_, v| v.session_id != session_id);
        before.saturating_sub(guard.len())
    }

    pub fn revoke_device(&self, device_grant_id: &str) -> usize {
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let before = guard.len();
        guard.retain(|_, v| v.device_grant_id.as_deref() != Some(device_grant_id));
        before.saturating_sub(guard.len())
    }

    pub fn active_count(&self) -> usize {
        self.entries.lock().unwrap_or_else(|p| p.into_inner()).len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn atomic_consumption_allows_exactly_one_winner_across_racing_probes() {
        let reg = Arc::new(TicketRegistry::new());
        let raw = "secret-one-time-token-42";
        reg.register(
            DirectTicketRecord {
                ticket_hash: sha256_hex(raw),
                session_id: "s-1".into(),
                stream_id: "st-1".into(),
                actor_id: "dev-1".into(),
                device_grant_id: Some("grant-1".into()),
                expires_at_ms: 60_000,
                allow_lan: true,
                allow_tailscale: true,
                capabilities: SubscriberCapabilities::default(),
            },
            10_000,
        )
        .unwrap();

        let ips: Vec<IpAddr> = vec![
            "127.0.0.1".parse().unwrap(),
            "192.168.1.50".parse().unwrap(),
            "100.88.12.34".parse().unwrap(),
            "127.0.0.1".parse().unwrap(),
            "10.0.0.5".parse().unwrap(),
        ];
        let handles: Vec<_> = ips
            .into_iter()
            .map(|ip| {
                let r = Arc::clone(&reg);
                std::thread::spawn(move || r.consume_atomic(raw, ip, 12_000))
            })
            .collect();

        let successes = handles
            .into_iter()
            .filter_map(|h| h.join().ok())
            .filter(|res| res.is_ok())
            .count();
        assert_eq!(successes, 1, "exactly one racing probe may consume the ticket");
        assert_eq!(reg.active_count(), 0);
    }

    #[test]
    fn enforces_loopback_lan_tailscale_and_blocks_public_peers() {
        let reg = TicketRegistry::new();
        let raw = "loopback-only-token";
        reg.register(
            DirectTicketRecord {
                ticket_hash: sha256_hex(raw),
                session_id: "s-1".into(),
                stream_id: "st-1".into(),
                actor_id: "local".into(),
                device_grant_id: None,
                expires_at_ms: 60_000,
                allow_lan: false,
                allow_tailscale: false,
                capabilities: SubscriberCapabilities::default(),
            },
            1_000,
        )
        .unwrap();

        assert_eq!(
            reg.consume_atomic(raw, "8.8.8.8".parse().unwrap(), 2_000).unwrap_err(),
            "non_private_peer_rejected"
        );
        assert_eq!(
            reg.consume_atomic(raw, "192.168.1.20".parse().unwrap(), 2_000)
                .unwrap_err(),
            "peer_scope_not_authorized"
        );
        assert_eq!(
            reg.consume_atomic(raw, "100.78.44.24".parse().unwrap(), 2_000)
                .unwrap_err(),
            "peer_scope_not_authorized"
        );
        // Ticket was NOT burned by unauthorized probes; loopback still succeeds!
        let (rec, scope) = reg
            .consume_atomic(raw, "127.0.0.1".parse().unwrap(), 2_000)
            .expect("loopback authorized");
        assert_eq!(scope, PeerNetworkScope::Loopback);
        assert_eq!(rec.session_id, "s-1");
    }
}
