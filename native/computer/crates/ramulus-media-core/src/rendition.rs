// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Multi-Rendition Graph (`RenditionGraph`): 1 shared capture -> up to 2 on-demand
//! hardware video renditions + zero-cost `PreviewLite` tap, with 10s idle release of
//! the secondary observer rendition.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::capabilities::{DemandSummary, SubscriberCapabilities};
use crate::frame::{EncodedCodec, RenditionId};

pub const SECONDARY_IDLE_RELEASE_MS: u64 = 10_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenditionSpec {
    pub id: RenditionId,
    pub codec: EncodedCodec,
    pub width: u32,
    pub height: u32,
    pub max_fps: u32,
    pub max_bitrate_bps: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenditionPlan {
    pub primary: Option<RenditionSpec>,
    pub observer: Option<RenditionSpec>,
    pub assignments: HashMap<String, RenditionId>,
    pub demand: DemandSummary,
}

#[derive(Debug, Clone)]
pub struct RenditionGraphConfig {
    pub source_width: u32,
    pub source_height: u32,
    pub host_prefers_hevc: bool,
    pub secondary_idle_release_ms: u64,
}

impl Default for RenditionGraphConfig {
    fn default() -> Self {
        Self {
            source_width: 2880,
            source_height: 1800,
            host_prefers_hevc: false,
            secondary_idle_release_ms: SECONDARY_IDLE_RELEASE_MS,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RenditionGraph {
    cfg: RenditionGraphConfig,
    active_observer: Option<RenditionSpec>,
    observer_unused_since_ms: Option<u64>,
}

impl RenditionGraph {
    pub fn new(cfg: RenditionGraphConfig) -> Self {
        Self {
            cfg,
            active_observer: None,
            observer_unused_since_ms: None,
        }
    }

    pub fn update_config(&mut self, cfg: RenditionGraphConfig) {
        self.cfg = cfg;
    }

    /// Recompute active renditions and per-subscriber assignments given the live subscriber map.
    pub fn reconcile(&mut self, subscribers: &HashMap<String, SubscriberCapabilities>, now_ms: u64) -> RenditionPlan {
        let demand = DemandSummary::from_subscribers(subscribers.values(), self.cfg.host_prefers_hevc);
        let mut assignments = HashMap::with_capacity(subscribers.len());
        if subscribers.is_empty() {
            self.maybe_expire_observer(now_ms, false);
            return RenditionPlan {
                primary: None,
                observer: self.active_observer.clone(),
                assignments,
                demand,
            };
        }

        // Select primary leader (controller first, then highest bitrate/fps non-lite viewer).
        let leader = subscribers
            .values()
            .filter(|s| !s.is_relay_lite())
            .max_by_key(|s| (s.is_controller as u8, s.max_bitrate_bps, s.effective_fps_cap()))
            .or_else(|| subscribers.values().next())
            .expect("non-empty subscribers");

        let primary_w = even_clamp(leader.max_width.min(self.cfg.source_width), 64, 3840);
        let primary_h = even_clamp(leader.max_height.min(self.cfg.source_height), 64, 2400);
        let primary = RenditionSpec {
            id: RenditionId::Primary,
            codec: demand.primary_codec,
            width: primary_w,
            height: primary_h,
            max_fps: if demand.all_relay_lite {
                1
            } else {
                leader.effective_fps_cap()
            },
            max_bitrate_bps: if demand.all_relay_lite {
                250_000
            } else {
                leader.max_bitrate_bps
            },
        };

        let mut observer_subs: Vec<(&String, &SubscriberCapabilities)> = Vec::new();
        let primary_pixels = u64::from(primary.width) * u64::from(primary.height);

        for (id, cap) in subscribers {
            if cap.is_relay_lite() {
                assignments.insert(id.clone(), RenditionId::PreviewLite);
                continue;
            }
            let codec_mismatch = primary.codec == EncodedCodec::HevcAnnexB && !cap.supports_hevc;
            let bitrate_divergent = u64::from(cap.max_bitrate_bps) * 2 <= u64::from(primary.max_bitrate_bps);
            let sub_pixels = u64::from(cap.max_width.min(self.cfg.source_width))
                * u64::from(cap.max_height.min(self.cfg.source_height));
            let pixel_divergent = sub_pixels * 2 <= primary_pixels;

            if !cap.is_controller && (codec_mismatch || bitrate_divergent || pixel_divergent) {
                observer_subs.push((id, cap));
                assignments.insert(id.clone(), RenditionId::Observer);
            } else {
                assignments.insert(id.clone(), RenditionId::Primary);
            }
        }

        if !observer_subs.is_empty() {
            let obs_w = observer_subs
                .iter()
                .map(|(_, c)| c.max_width.min(self.cfg.source_width))
                .max()
                .unwrap_or(1280);
            let obs_h = observer_subs
                .iter()
                .map(|(_, c)| c.max_height.min(self.cfg.source_height))
                .max()
                .unwrap_or(720);
            let obs_fps = observer_subs
                .iter()
                .map(|(_, c)| c.effective_fps_cap())
                .max()
                .unwrap_or(30)
                .min(60);
            let obs_bps = observer_subs
                .iter()
                .map(|(_, c)| c.max_bitrate_bps)
                .max()
                .unwrap_or(3_000_000)
                .min(primary.max_bitrate_bps);
            self.active_observer = Some(RenditionSpec {
                id: RenditionId::Observer,
                codec: EncodedCodec::H264AnnexB,
                width: even_clamp(obs_w, 64, 1920),
                height: even_clamp(obs_h, 64, 1080),
                max_fps: obs_fps,
                max_bitrate_bps: obs_bps,
            });
            self.observer_unused_since_ms = None;
        } else {
            self.maybe_expire_observer(now_ms, false);
        }

        RenditionPlan {
            primary: Some(primary),
            observer: self.active_observer.clone(),
            assignments,
            demand,
        }
    }

    fn maybe_expire_observer(&mut self, now_ms: u64, still_needed: bool) {
        if still_needed || self.active_observer.is_none() {
            self.observer_unused_since_ms = None;
            return;
        }
        let since = *self.observer_unused_since_ms.get_or_insert(now_ms);
        if now_ms.saturating_sub(since) >= self.cfg.secondary_idle_release_ms {
            self.active_observer = None;
            self.observer_unused_since_ms = None;
        }
    }
}

fn even_clamp(v: u32, min: u32, max: u32) -> u32 {
    let clamped = v.clamp(min, max);
    if clamped <= 2 {
        2
    } else {
        clamped & !1
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::TransportKind;

    #[test]
    fn isolates_desktop_controller_from_slow_mobile_and_releases_observer_after_10s() {
        let mut graph = RenditionGraph::new(RenditionGraphConfig {
            source_width: 2880,
            source_height: 1800,
            host_prefers_hevc: true,
            secondary_idle_release_ms: 10_000,
        });

        let mut subs = HashMap::new();
        subs.insert(
            "desktop-ctrl".into(),
            SubscriberCapabilities {
                transport: TransportKind::DirectWs,
                is_controller: true,
                supports_hevc: true,
                max_width: 2880,
                max_height: 1800,
                max_fps: 120,
                max_bitrate_bps: 20_000_000,
                ..Default::default()
            },
        );
        subs.insert(
            "mobile-obs".into(),
            SubscriberCapabilities {
                transport: TransportKind::WebRtc,
                is_controller: false,
                supports_hevc: false,
                max_width: 1280,
                max_height: 720,
                max_fps: 30,
                max_bitrate_bps: 2_500_000,
                ..Default::default()
            },
        );
        subs.insert(
            "lite-card".into(),
            SubscriberCapabilities {
                transport: TransportKind::RelayLite,
                is_controller: false,
                ..Default::default()
            },
        );

        let plan = graph.reconcile(&subs, 1_000);
        let p = plan.primary.as_ref().expect("primary");
        let o = plan.observer.as_ref().expect("observer");
        assert_eq!(p.codec, EncodedCodec::HevcAnnexB);
        assert_eq!(p.max_fps, 120);
        assert_eq!(o.codec, EncodedCodec::H264AnnexB);
        assert_eq!(o.width, 1280);
        assert_eq!(o.height, 720);
        assert_eq!(o.max_fps, 30);
        assert_eq!(plan.assignments.get("desktop-ctrl"), Some(&RenditionId::Primary));
        assert_eq!(plan.assignments.get("mobile-obs"), Some(&RenditionId::Observer));
        assert_eq!(plan.assignments.get("lite-card"), Some(&RenditionId::PreviewLite));

        // Mobile observer leaves -> retained briefly, released after 10s
        subs.remove("mobile-obs");
        assert!(graph.reconcile(&subs, 2_000).observer.is_some());
        assert!(graph.reconcile(&subs, 11_999).observer.is_some());
        assert!(graph.reconcile(&subs, 12_000).observer.is_none());
    }
}
