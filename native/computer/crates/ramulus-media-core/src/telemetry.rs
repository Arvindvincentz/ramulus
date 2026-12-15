// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Structured end-to-end stage timings, limiter attribution, and per-subscriber telemetry.

use serde::{Deserialize, Serialize};

use crate::frame::RenditionId;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimiterReason {
    #[default]
    None,
    NetworkBwe,
    EncoderBudget,
    DecoderBacklog,
    DisplayHz,
    QuotaLite,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageTimingsUs {
    pub capture_wait_us: u64,
    pub encode_us: u64,
    pub send_queue_us: u64,
    pub pacing_delay_us: u64,
    pub network_rtt_us: u64,
    pub jitter_buffer_us: u64,
    pub decode_us: u64,
    pub present_wait_us: u64,
}

impl StageTimingsUs {
    pub const fn estimated_total_us(&self) -> u64 {
        self.capture_wait_us
            .saturating_add(self.encode_us)
            .saturating_add(self.send_queue_us)
            .saturating_add(self.pacing_delay_us)
            .saturating_add(self.network_rtt_us / 2)
            .saturating_add(self.jitter_buffer_us)
            .saturating_add(self.decode_us)
            .saturating_add(self.present_wait_us)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriberTelemetry {
    pub subscriber_id: String,
    pub transport: String,
    pub rendition_id: RenditionId,
    pub fps: f64,
    pub bwe_bps: u64,
    pub actual_bitrate_bps: u64,
    pub rtt_us: u64,
    pub baseline_rtt_us: u64,
    pub loss_pct: f64,
    pub nack_count: u64,
    pub pli_count: u64,
    pub dropped_frames: u64,
    pub freeze_count: u64,
    pub queue_age_ms: u32,
    pub limiter_reason: LimiterReason,
    pub stages: StageTimingsUs,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineTelemetrySnapshot {
    pub stream_id: String,
    pub capture_fps: f64,
    pub submitted_fps: f64,
    pub encoded_fps: f64,
    pub encode_latency_us: u64,
    pub active_renditions: u8,
    pub subscribers: Vec<SubscriberTelemetry>,
}
