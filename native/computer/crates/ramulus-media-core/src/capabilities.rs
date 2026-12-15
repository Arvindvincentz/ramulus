// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Per-subscriber capability masks and aggregate demand computation.
//!
//! Ensures encoders skip lossless PNG/WebP refreshes, audio capture/encoding,
//! and secondary video renditions whenever no active subscriber consumes them.

use serde::{Deserialize, Serialize};

use crate::frame::EncodedCodec;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportKind {
    DirectWs,
    WebRtc,
    RelayHttp,
    RelayLite,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriberCapabilities {
    pub transport: TransportKind,
    pub is_controller: bool,
    pub wants_video: bool,
    pub wants_lossless: bool,
    pub wants_roi: bool,
    pub wants_audio_opus: bool,
    pub wants_audio_pcm: bool,
    pub supports_hevc: bool,
    pub supports_rmc2_v2: bool,
    pub max_width: u32,
    pub max_height: u32,
    pub max_fps: u32,
    pub display_hz: Option<u32>,
    pub max_bitrate_bps: u32,
}

impl Default for SubscriberCapabilities {
    fn default() -> Self {
        Self {
            transport: TransportKind::DirectWs,
            is_controller: true,
            wants_video: true,
            wants_lossless: true,
            wants_roi: true,
            wants_audio_opus: false,
            wants_audio_pcm: false,
            supports_hevc: false,
            supports_rmc2_v2: true,
            max_width: 2880,
            max_height: 1800,
            max_fps: 60,
            display_hz: None,
            max_bitrate_bps: 20_000_000,
        }
    }
}

impl SubscriberCapabilities {
    pub fn is_relay_lite(&self) -> bool {
        self.transport == TransportKind::RelayLite
    }

    pub fn effective_fps_cap(&self) -> u32 {
        let base = if self.is_relay_lite() {
            1
        } else {
            self.max_fps.clamp(1, 120)
        };
        match self.display_hz {
            Some(hz) if hz > 0 => base.min(hz.clamp(1, 120)),
            _ => base,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DemandSummary {
    pub subscriber_count: usize,
    pub needs_video: bool,
    pub needs_lossless: bool,
    pub needs_roi: bool,
    pub needs_audio_opus: bool,
    pub needs_audio_pcm: bool,
    pub all_relay_lite: bool,
    pub primary_codec: EncodedCodec,
    pub needs_secondary_rendition: bool,
    pub secondary_codec: Option<EncodedCodec>,
}

impl DemandSummary {
    pub fn from_subscribers<'a>(
        subscribers: impl IntoIterator<Item = &'a SubscriberCapabilities>,
        host_prefers_hevc: bool,
    ) -> Self {
        let subs: Vec<&SubscriberCapabilities> = subscribers.into_iter().collect();
        if subs.is_empty() {
            return Self {
                subscriber_count: 0,
                needs_video: false,
                needs_lossless: false,
                needs_roi: false,
                needs_audio_opus: false,
                needs_audio_pcm: false,
                all_relay_lite: false,
                primary_codec: EncodedCodec::H264AnnexB,
                needs_secondary_rendition: false,
                secondary_codec: None,
            };
        }

        let all_relay_lite = subs.iter().all(|s| s.is_relay_lite());
        let needs_video = subs.iter().any(|s| s.wants_video);
        let needs_lossless = subs.iter().any(|s| s.wants_lossless);
        let needs_roi = subs.iter().any(|s| s.wants_roi && !s.is_relay_lite());
        let needs_audio_opus = subs.iter().any(|s| s.wants_audio_opus && !s.is_relay_lite());
        let needs_audio_pcm = subs.iter().any(|s| s.wants_audio_pcm && !s.is_relay_lite());

        // Primary rendition prioritizes the controller (or highest-capability active viewer).
        let primary = subs
            .iter()
            .filter(|s| !s.is_relay_lite())
            .max_by_key(|s| (s.is_controller as u8, s.max_bitrate_bps, s.effective_fps_cap()))
            .copied()
            .unwrap_or(subs[0]);

        let primary_codec = if host_prefers_hevc && primary.supports_hevc {
            EncodedCodec::HevcAnnexB
        } else {
            EncodedCodec::H264AnnexB
        };

        // Determine if any non-lite observer needs a separate rendition (incompatible codec
        // or >= 2x bitrate / >= 1.5x dimension divergence from primary).
        let primary_pixels = u64::from(primary.max_width) * u64::from(primary.max_height);
        let mut needs_secondary = false;
        let mut secondary_codec = None;
        for s in &subs {
            if s.is_relay_lite() || std::ptr::eq(*s, primary) {
                continue;
            }
            let codec_mismatch = primary_codec == EncodedCodec::HevcAnnexB && !s.supports_hevc;
            let bitrate_divergent = u64::from(s.max_bitrate_bps) * 2 <= u64::from(primary.max_bitrate_bps);
            let sub_pixels = u64::from(s.max_width) * u64::from(s.max_height);
            let pixel_divergent = sub_pixels * 2 <= primary_pixels;
            if codec_mismatch || bitrate_divergent || pixel_divergent {
                needs_secondary = true;
                secondary_codec = Some(EncodedCodec::H264AnnexB);
                break;
            }
        }

        Self {
            subscriber_count: subs.len(),
            needs_video,
            needs_lossless,
            needs_roi,
            needs_audio_opus,
            needs_audio_pcm,
            all_relay_lite,
            primary_codec,
            needs_secondary_rendition: needs_secondary,
            secondary_codec,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_lossless_and_audio_when_webrtc_viewer_disables_them() {
        let webrtc_video_only = SubscriberCapabilities {
            transport: TransportKind::WebRtc,
            wants_lossless: false,
            wants_roi: false,
            wants_audio_opus: false,
            wants_audio_pcm: false,
            ..Default::default()
        };
        let demand = DemandSummary::from_subscribers([&webrtc_video_only], false);
        assert!(demand.needs_video);
        assert!(!demand.needs_lossless);
        assert!(!demand.needs_roi);
        assert!(!demand.needs_audio_opus);
        assert!(!demand.needs_audio_pcm);
        assert!(!demand.needs_secondary_rendition);
    }

    #[test]
    fn spawns_secondary_h264_rendition_when_slow_mobile_joins_hevc_controller() {
        let desktop_controller = SubscriberCapabilities {
            transport: TransportKind::DirectWs,
            is_controller: true,
            supports_hevc: true,
            max_width: 2880,
            max_height: 1800,
            max_fps: 120,
            max_bitrate_bps: 20_000_000,
            ..Default::default()
        };
        let mobile_observer = SubscriberCapabilities {
            transport: TransportKind::WebRtc,
            is_controller: false,
            supports_hevc: false,
            max_width: 1280,
            max_height: 720,
            max_fps: 30,
            max_bitrate_bps: 3_000_000,
            ..Default::default()
        };
        let demand = DemandSummary::from_subscribers([&desktop_controller, &mobile_observer], true);
        assert_eq!(demand.primary_codec, EncodedCodec::HevcAnnexB);
        assert!(demand.needs_secondary_rendition);
        assert_eq!(demand.secondary_codec, Some(EncodedCodec::H264AnnexB));
    }
}
