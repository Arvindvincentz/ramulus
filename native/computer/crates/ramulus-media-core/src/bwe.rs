// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Unified Bandwidth & Rate Controller (`BweController`) with explicit virtual clock.
//!
//! Strictly separates:
//! - Physical distance (steady high RTT, e.g. 220ms) -> never causes false downgrades
//! - Network congestion (RTT growth above 30s baseline + loss / send queue growth / TWCC BWE)
//! - Receiver decode backlog (`decode_ms`, `decode_queue_size`, `dropped_frames`) -> limits FPS first
//! - Display refresh ceiling (`display_hz`)
//! - Encoder turnaround budget & Lite quota caps

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use crate::telemetry::LimiterReason;

const PROBE_WINDOW_MS: u64 = 30_000;
const FEEDBACK_GAP_MS: u64 = 3_000;
const CONTROL_RESERVE_BPS: u64 = 96_000;
const OPUS_AUDIO_RESERVE_BPS: u64 = 64_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BweConfig {
    pub preset_max_fps: u32,
    pub preset_max_bitrate_bps: u32,
    pub min_bitrate_bps: u32,
    pub floor_fps: u32,
    pub step_down_cooldown_ms: u64,
    pub step_up_window_ms: u64,
    pub audio_opus_enabled: bool,
    pub relay_lite: bool,
}

impl Default for BweConfig {
    fn default() -> Self {
        Self {
            preset_max_fps: 60,
            preset_max_bitrate_bps: 20_000_000,
            min_bitrate_bps: 300_000,
            floor_fps: 5,
            step_down_cooldown_ms: 500,
            step_up_window_ms: 5_000,
            audio_opus_enabled: false,
            relay_lite: false,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct BweInput {
    pub now_ms: u64,
    /// Fresh monotonically increasing probe sequence; duplicate probe_seq never re-triggers queueing delay.
    pub probe_seq: Option<u64>,
    pub rtt_ms: Option<f64>,
    /// External TWCC/GCC egress bandwidth estimate in bps (from `str0m`).
    pub twcc_bwe_bps: Option<u64>,
    pub loss_pct: Option<f64>,
    pub decode_ms: Option<f64>,
    pub decode_queue_size: Option<u32>,
    pub dropped_frames: Option<u32>,
    pub send_queue_age_ms: Option<u32>,
    pub encode_latency_us: Option<u64>,
    pub display_hz: Option<u32>,
    pub transport_backpressure: bool,
    pub had_video_since_last: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BweDecision {
    pub target_fps: u32,
    pub target_bitrate_bps: u32,
    pub limiter_reason: LimiterReason,
    pub baseline_rtt_ms: u32,
    pub estimated_bwe_bps: u64,
}

#[derive(Debug, Clone)]
pub struct BweController {
    cfg: BweConfig,
    display_hz: Option<u32>,
    fps_limit: Option<u32>,
    bitrate_limit: Option<u32>,
    last_limiter: LimiterReason,
    last_report_ms: Option<u64>,
    last_step_down_ms: Option<u64>,
    healthy_since_ms: Option<u64>,
    pressure_streak: u32,
    last_probe_seq: Option<u64>,
    rtt_samples: VecDeque<(u64, f64)>,
    /// Short sliding window (last 8 deduplicated probes) for GCC-style RTT trendline overuse detection.
    trend_samples: VecDeque<(u64, f64)>,
    last_twcc_bwe_bps: Option<u64>,
}

impl BweController {
    pub fn new(cfg: BweConfig) -> Self {
        Self {
            cfg,
            display_hz: None,
            fps_limit: None,
            bitrate_limit: None,
            last_limiter: LimiterReason::None,
            last_report_ms: None,
            last_step_down_ms: None,
            healthy_since_ms: None,
            pressure_streak: 0,
            last_probe_seq: None,
            rtt_samples: VecDeque::with_capacity(64),
            trend_samples: VecDeque::with_capacity(8),
            last_twcc_bwe_bps: None,
        }
    }

    pub fn update_config(&mut self, cfg: BweConfig) {
        self.cfg = cfg;
        self.clamp_limits_to_config();
    }

    pub fn reset_network_state(&mut self) {
        self.rtt_samples.clear();
        self.trend_samples.clear();
        self.last_probe_seq = None;
        self.last_twcc_bwe_bps = None;
        self.fps_limit = None;
        self.bitrate_limit = None;
        self.healthy_since_ms = None;
        self.pressure_streak = 0;
        self.last_limiter = LimiterReason::None;
    }

    pub fn baseline_rtt_ms(&self) -> Option<f64> {
        if self.rtt_samples.is_empty() {
            return None;
        }
        let mut vals: Vec<f64> = self.rtt_samples.iter().map(|(_, r)| *r).collect();
        vals.sort_by(|a, b| a.total_cmp(b));
        // 10th percentile resists single-sample outlier noise while tracking true propagation floor.
        let idx = ((vals.len() as f64) * 0.10).floor() as usize;
        vals.get(idx.min(vals.len() - 1)).copied()
    }

    pub fn observe(&mut self, input: &BweInput) -> BweDecision {
        if let Some(hz) = input.display_hz.filter(|&hz| hz > 0) {
            self.display_hz = Some(hz.clamp(1, 120));
        }

        if self.cfg.relay_lite {
            return BweDecision {
                target_fps: 1,
                target_bitrate_bps: self.cfg.min_bitrate_bps.min(250_000),
                limiter_reason: LimiterReason::QuotaLite,
                baseline_rtt_ms: self.baseline_rtt_ms().unwrap_or(0.0).round() as u32,
                estimated_bwe_bps: 250_000,
            };
        }

        if let Some(bwe) = input.twcc_bwe_bps.filter(|&b| b > 0) {
            self.last_twcc_bwe_bps = Some(bwe);
        }

        // Deduplicate probe_seq so repeated client render reports never re-count one RTT sample.
        let (queue_delay_growing, trendline_overuse) =
            self.record_rtt_probe(input.now_ms, input.probe_seq, input.rtt_ms);

        let ceiling_fps = self.effective_ceiling_fps();
        let ceiling_bps = self.cfg.preset_max_bitrate_bps;

        // Immediate action on hard transport backpressure or severe queue growth (>2 frame periods).
        let frame_period_ms = (1000.0 / f64::from(ceiling_fps.max(1))).max(8.0);
        let severe_send_queue = input
            .send_queue_age_ms
            .is_some_and(|age| f64::from(age) > (frame_period_ms * 2.0).max(40.0));
        let high_loss = input.loss_pct.is_some_and(|l| l >= 2.0);

        if input.transport_backpressure || severe_send_queue {
            self.step_down_network(input.now_ms, ceiling_fps, ceiling_bps, true);
            return self.current_decision();
        }

        // TWCC/GCC direct budget tracking (reserving control + Opus + 10% RTX headroom).
        if let Some(twcc_bps) = self.last_twcc_bwe_bps {
            let reserve = CONTROL_RESERVE_BPS
                + if self.cfg.audio_opus_enabled {
                    OPUS_AUDIO_RESERVE_BPS
                } else {
                    0
                };
            let usable = twcc_bps.saturating_sub(reserve).saturating_mul(9) / 10;
            let floor = u64::from(self.cfg.min_bitrate_bps.max(100_000));
            let target = usable.clamp(floor, u64::from(ceiling_bps)) as u32;
            if target < ceiling_bps {
                self.bitrate_limit = Some(target);
                self.last_limiter = LimiterReason::NetworkBwe;
                self.healthy_since_ms = None;
            } else if self.last_limiter == LimiterReason::NetworkBwe {
                self.bitrate_limit = None;
                self.last_limiter = LimiterReason::None;
            }
        }

        if !input.had_video_since_last {
            return self.current_decision();
        }
        if let Some(last) = self.last_report_ms {
            if input.now_ms.saturating_sub(last) > FEEDBACK_GAP_MS {
                self.pressure_streak = 0;
                self.healthy_since_ms = None;
            }
        }
        self.last_report_ms = Some(input.now_ms);

        let current_fps = self.fps_limit.unwrap_or(ceiling_fps).min(ceiling_fps);
        let slow_decode = input
            .decode_ms
            .is_some_and(|ms| ms > (1000.0 / f64::from(current_fps.max(1))).max(28.0));
        let decode_backed_up = input.decode_queue_size.is_some_and(|q| q >= 6);
        let dropping = input.dropped_frames.is_some_and(|d| d >= 3);
        let encoder_over_budget = input
            .encode_latency_us
            .is_some_and(|us| (us as f64 / 1000.0) > (1000.0 / f64::from(current_fps.max(1))) * 1.15);

        let network_congested =
            high_loss || trendline_overuse || (queue_delay_growing && (decode_backed_up || dropping));
        let decoder_pressured = slow_decode || decode_backed_up || dropping;

        if network_congested {
            self.pressure_streak += 1;
            self.healthy_since_ms = None;
            if decode_backed_up || high_loss || trendline_overuse || self.pressure_streak >= 2 {
                self.step_down_network(input.now_ms, ceiling_fps, ceiling_bps, false);
                self.pressure_streak = 0;
            }
            return self.current_decision();
        }

        if decoder_pressured {
            self.pressure_streak += 1;
            self.healthy_since_ms = None;
            if decode_backed_up || self.pressure_streak >= 2 {
                self.step_down_fps_only(input.now_ms, ceiling_fps, LimiterReason::DecoderBacklog);
                self.pressure_streak = 0;
            }
            return self.current_decision();
        }

        if encoder_over_budget {
            self.pressure_streak += 1;
            self.healthy_since_ms = None;
            if self.pressure_streak >= 2 {
                self.step_down_fps_only(input.now_ms, ceiling_fps, LimiterReason::EncoderBudget);
                self.pressure_streak = 0;
            }
            return self.current_decision();
        }

        // Healthy window: gradually step back up toward preset ceiling.
        self.pressure_streak = 0;
        if self.fps_limit.is_some() || (self.bitrate_limit.is_some() && self.last_twcc_bwe_bps.is_none()) {
            let since = *self.healthy_since_ms.get_or_insert(input.now_ms);
            if input.now_ms.saturating_sub(since) >= self.cfg.step_up_window_ms {
                self.healthy_since_ms = Some(input.now_ms);
                if let Some(fps) = self.fps_limit {
                    let next = fps.saturating_add(10);
                    self.fps_limit = (next < ceiling_fps).then_some(next);
                }
                if self.last_twcc_bwe_bps.is_none() {
                    if let Some(bps) = self.bitrate_limit {
                        let next = ((u64::from(bps) * 5) / 4).min(u64::from(ceiling_bps)) as u32;
                        self.bitrate_limit = (next < ceiling_bps).then_some(next);
                    }
                }
                if self.fps_limit.is_none() && self.bitrate_limit.is_none() {
                    self.last_limiter = LimiterReason::None;
                }
            }
        }

        self.current_decision()
    }

    pub fn current_decision(&self) -> BweDecision {
        let ceiling_fps = self.effective_ceiling_fps();
        let target_fps = self.fps_limit.unwrap_or(ceiling_fps).min(ceiling_fps);
        let target_bitrate_bps = self
            .bitrate_limit
            .unwrap_or(self.cfg.preset_max_bitrate_bps)
            .min(self.cfg.preset_max_bitrate_bps);

        let limiter_reason = if self.cfg.relay_lite {
            LimiterReason::QuotaLite
        } else if self.last_limiter != LimiterReason::None && (self.fps_limit.is_some() || self.bitrate_limit.is_some())
        {
            self.last_limiter
        } else if self.display_hz.is_some_and(|hz| hz < self.cfg.preset_max_fps) {
            LimiterReason::DisplayHz
        } else {
            LimiterReason::None
        };

        BweDecision {
            target_fps,
            target_bitrate_bps,
            limiter_reason,
            baseline_rtt_ms: self.baseline_rtt_ms().unwrap_or(0.0).round() as u32,
            estimated_bwe_bps: self.last_twcc_bwe_bps.unwrap_or(u64::from(target_bitrate_bps)),
        }
    }

    fn effective_ceiling_fps(&self) -> u32 {
        match self.display_hz {
            Some(hz) => self.cfg.preset_max_fps.min(hz).max(1),
            None => self.cfg.preset_max_fps.max(1),
        }
    }

    /// Records a deduplicated RTT probe and returns `(queue_delay_growing, trendline_overuse)`.
    ///
    /// `trendline_overuse` implements a lightweight GCC-style least-squares slope detector over
    /// the last 4–8 probes: catches monotonic bufferbloat growth **before** packet loss occurs,
    /// while remaining 0 on steady high-RTT links (e.g. 220 ms transoceanic path).
    fn record_rtt_probe(&mut self, now_ms: u64, probe_seq: Option<u64>, rtt_ms: Option<f64>) -> (bool, bool) {
        let (Some(seq), Some(rtt)) = (probe_seq, rtt_ms.filter(|r| r.is_finite() && *r >= 0.0)) else {
            return (false, false);
        };
        if self.last_probe_seq.is_some_and(|prev| seq <= prev) {
            return (false, false);
        }
        self.last_probe_seq = Some(seq);
        let cutoff = now_ms.saturating_sub(PROBE_WINDOW_MS);
        while self.rtt_samples.front().is_some_and(|(at, _)| *at < cutoff) {
            self.rtt_samples.pop_front();
        }
        let baseline = self.baseline_rtt_ms().unwrap_or(rtt);
        self.rtt_samples.push_back((now_ms, rtt));

        if self.trend_samples.len() >= 8 {
            self.trend_samples.pop_front();
        }
        self.trend_samples.push_back((now_ms, rtt));

        let delta = rtt - baseline;
        let queue_delay_growing = delta >= (baseline * 0.25).max(30.0);
        let trendline_overuse = delta >= 25.0 && self.rtt_trendline_slope_ms_per_ms().is_some_and(|s| s >= 0.015);
        (queue_delay_growing, trendline_overuse)
    }

    fn rtt_trendline_slope_ms_per_ms(&self) -> Option<f64> {
        let n = self.trend_samples.len();
        if n < 4 {
            return None;
        }
        let t0 = self.trend_samples.front()?.0;
        let t_last = self.trend_samples.back()?.0;
        if t_last.saturating_sub(t0) < 300 {
            return None;
        }
        let n_f = n as f64;
        let mut sum_x = 0.0;
        let mut sum_y = 0.0;
        for &(t, rtt) in &self.trend_samples {
            sum_x += (t - t0) as f64;
            sum_y += rtt;
        }
        let mean_x = sum_x / n_f;
        let mean_y = sum_y / n_f;
        let mut num = 0.0;
        let mut den = 0.0;
        for &(t, rtt) in &self.trend_samples {
            let dx = (t - t0) as f64 - mean_x;
            num += dx * (rtt - mean_y);
            den += dx * dx;
        }
        if den <= f64::EPSILON {
            None
        } else {
            Some(num / den)
        }
    }

    fn step_down_network(&mut self, now_ms: u64, ceiling_fps: u32, ceiling_bps: u32, also_step_fps: bool) {
        self.healthy_since_ms = None;
        if self
            .last_step_down_ms
            .is_some_and(|prev| now_ms.saturating_sub(prev) < self.cfg.step_down_cooldown_ms)
        {
            return;
        }
        self.last_step_down_ms = Some(now_ms);
        self.last_limiter = LimiterReason::NetworkBwe;

        let current_bps = self.bitrate_limit.unwrap_or(ceiling_bps).min(ceiling_bps);
        let floor_bps = self.cfg.min_bitrate_bps.max(100_000);
        let next_bps = ((u64::from(current_bps) * 72) / 100).max(u64::from(floor_bps)) as u32;
        self.bitrate_limit = (next_bps < ceiling_bps).then_some(next_bps);

        if also_step_fps {
            let current_fps = self.fps_limit.unwrap_or(ceiling_fps).min(ceiling_fps);
            let next_fps = current_fps.saturating_sub(10).max(self.cfg.floor_fps);
            self.fps_limit = (next_fps < ceiling_fps).then_some(next_fps);
        }
    }

    fn step_down_fps_only(&mut self, now_ms: u64, ceiling_fps: u32, reason: LimiterReason) {
        self.healthy_since_ms = None;
        if self
            .last_step_down_ms
            .is_some_and(|prev| now_ms.saturating_sub(prev) < self.cfg.step_down_cooldown_ms)
        {
            return;
        }
        self.last_step_down_ms = Some(now_ms);
        self.last_limiter = reason;
        let current_fps = self.fps_limit.unwrap_or(ceiling_fps).min(ceiling_fps);
        let next_fps = current_fps.saturating_sub(10).max(self.cfg.floor_fps);
        self.fps_limit = (next_fps < ceiling_fps).then_some(next_fps);
    }

    fn clamp_limits_to_config(&mut self) {
        let ceiling_fps = self.effective_ceiling_fps();
        if let Some(fps) = self.fps_limit {
            if fps >= ceiling_fps {
                self.fps_limit = None;
            }
        }
        if let Some(bps) = self.bitrate_limit {
            if bps >= self.cfg.preset_max_bitrate_bps {
                self.bitrate_limit = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steady_220ms_rtt_never_triggers_false_downgrade_over_30_seconds() {
        let mut bwe = BweController::new(BweConfig {
            preset_max_fps: 60,
            preset_max_bitrate_bps: 20_000_000,
            ..Default::default()
        });
        for sec in 1..=30u64 {
            let d = bwe.observe(&BweInput {
                now_ms: sec * 1_000,
                probe_seq: Some(sec / 3 + 1),
                rtt_ms: Some(220.0),
                decode_ms: Some(4.0),
                decode_queue_size: Some(0),
                dropped_frames: Some(0),
                had_video_since_last: true,
                ..Default::default()
            });
            assert_eq!(d.target_fps, 60, "fps downgraded at sec {sec}");
            assert_eq!(d.target_bitrate_bps, 20_000_000, "bitrate downgraded at sec {sec}");
            assert_eq!(d.limiter_reason, LimiterReason::None);
            assert_eq!(d.baseline_rtt_ms, 220);
        }
    }

    #[test]
    fn decoder_backlog_limits_fps_without_crushing_bitrate() {
        let mut bwe = BweController::new(BweConfig::default());
        let d = bwe.observe(&BweInput {
            now_ms: 1_000,
            probe_seq: Some(1),
            rtt_ms: Some(20.0),
            decode_ms: Some(38.0),
            decode_queue_size: Some(7),
            had_video_since_last: true,
            ..Default::default()
        });
        assert_eq!(d.target_fps, 50);
        assert_eq!(d.target_bitrate_bps, 20_000_000);
        assert_eq!(d.limiter_reason, LimiterReason::DecoderBacklog);
    }

    #[test]
    fn twcc_bwe_reserves_control_audio_and_rtx_headroom() {
        let mut bwe = BweController::new(BweConfig {
            preset_max_bitrate_bps: 20_000_000,
            audio_opus_enabled: true,
            ..Default::default()
        });
        let d = bwe.observe(&BweInput {
            now_ms: 1_000,
            twcc_bwe_bps: Some(8_000_000),
            had_video_since_last: true,
            ..Default::default()
        });
        // (8_000_000 - 96_000 - 64_000) * 0.9 = 7_056_000
        assert_eq!(d.target_bitrate_bps, 7_056_000);
        assert_eq!(d.limiter_reason, LimiterReason::NetworkBwe);
    }

    #[test]
    fn display_hz_caps_120fps_preset_on_60hz_panel() {
        let mut bwe = BweController::new(BweConfig {
            preset_max_fps: 120,
            ..Default::default()
        });
        let d = bwe.observe(&BweInput {
            now_ms: 1_000,
            display_hz: Some(60),
            had_video_since_last: true,
            ..Default::default()
        });
        assert_eq!(d.target_fps, 60);
        assert_eq!(d.limiter_reason, LimiterReason::DisplayHz);
    }

    #[test]
    fn congestion_steps_down_and_recovers_after_healthy_window() {
        let mut bwe = BweController::new(BweConfig::default());
        // Baseline RTT = 40ms
        for s in 1..=3u64 {
            bwe.observe(&BweInput {
                now_ms: s * 1_000,
                probe_seq: Some(s),
                rtt_ms: Some(40.0),
                had_video_since_last: true,
                ..Default::default()
            });
        }
        // Packet loss + RTT growth
        let down = bwe.observe(&BweInput {
            now_ms: 4_000,
            probe_seq: Some(4),
            rtt_ms: Some(120.0),
            loss_pct: Some(3.0),
            had_video_since_last: true,
            ..Default::default()
        });
        assert!(down.target_bitrate_bps < 20_000_000);
        assert_eq!(down.limiter_reason, LimiterReason::NetworkBwe);

        // Healthy for 15s -> recovers
        let mut last = down;
        for s in 5..=25u64 {
            last = bwe.observe(&BweInput {
                now_ms: s * 1_000,
                probe_seq: Some(s),
                rtt_ms: Some(42.0),
                loss_pct: Some(0.0),
                had_video_since_last: true,
                ..Default::default()
            });
        }
        assert_eq!(last.target_bitrate_bps, 20_000_000);
        assert_eq!(last.limiter_reason, LimiterReason::None);
    }

    #[test]
    fn gcc_trendline_proactively_steps_down_on_monotonic_bufferbloat_before_packet_loss() {
        let mut bwe = BweController::new(BweConfig::default());
        // Establish 40ms baseline
        let mut dec = bwe.observe(&BweInput {
            now_ms: 1_000,
            probe_seq: Some(1),
            rtt_ms: Some(40.0),
            loss_pct: Some(0.0),
            had_video_since_last: true,
            ..Default::default()
        });
        assert_eq!(dec.target_bitrate_bps, 20_000_000);

        // Monotonically rising queue delay (0% loss, 0 decoder backlog!) -> trendline overuse catches bufferbloat early
        for (idx, rtt) in [(2u64, 55.0), (3, 72.0), (4, 92.0)] {
            dec = bwe.observe(&BweInput {
                now_ms: idx * 1_000,
                probe_seq: Some(idx),
                rtt_ms: Some(rtt),
                loss_pct: Some(0.0),
                decode_queue_size: Some(0),
                dropped_frames: Some(0),
                had_video_since_last: true,
                ..Default::default()
            });
        }
        assert!(
            dec.target_bitrate_bps < 20_000_000,
            "trendline overuse should trim bitrate proactively before packet loss"
        );
        assert_eq!(
            dec.target_fps, 60,
            "proactive bitrate trim should preserve smooth FPS first"
        );
        assert_eq!(dec.limiter_reason, LimiterReason::NetworkBwe);
    }
}
