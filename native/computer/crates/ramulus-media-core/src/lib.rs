// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Pure-Rust, zero-OS-dependency media core shared by Computer, Browser, WebRTC,
//! Direct Binary WS, and Relay transport pipelines.

pub mod bwe;
pub mod capabilities;
pub mod frame;
pub mod hub;
pub mod opus;
pub mod rendition;
pub mod scheduler;
pub mod telemetry;

pub use bwe::{BweConfig, BweController, BweDecision, BweInput};
pub use capabilities::{DemandSummary, SubscriberCapabilities, TransportKind};
pub use frame::{
    decode_frame_header_any, decode_frame_header_v1, decode_frame_header_v2, decode_roi_header, encode_frame_header_v1,
    encode_frame_header_v2, encode_frame_packet_v1, encode_frame_packet_v2, encode_roi_payload, monotonic_now_us,
    EncodedCodec, MediaFrame, MediaFrameMeta, RenditionId, SourceKind, COMPUTER_FRAME_EXT_FLAG_BROWSER_DYNAMIC,
    COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL, COMPUTER_FRAME_FLAG_CONFIG_CHANGE, COMPUTER_FRAME_FLAG_KEYFRAME,
    COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH, COMPUTER_FRAME_FLAG_ROI_REFRESH, COMPUTER_FRAME_HEADER_BYTES_V1,
    COMPUTER_FRAME_HEADER_BYTES_V2, COMPUTER_FRAME_MAGIC, COMPUTER_FRAME_MAX_BYTES, COMPUTER_FRAME_MAX_DIMENSION,
    COMPUTER_FRAME_VERSION_V1, COMPUTER_FRAME_VERSION_V2, COMPUTER_ROI_HEADER_BYTES,
};
pub use hub::{HubDispatchReport, MediaSubscription, SubscriberHub, SubscriberId};
pub use opus::{
    EncodedOpusFrame, OpusAudioDecoder, OpusAudioEncoder, DEFAULT_OPUS_BITRATE_BPS, OPUS_CHANNELS,
    OPUS_FRAME_PCM16_BYTES, OPUS_FRAME_SAMPLES, OPUS_SAMPLE_RATE,
};
pub use rendition::{RenditionGraph, RenditionGraphConfig, RenditionPlan, RenditionSpec};
pub use scheduler::{MotionState, ResolutionFpsScheduler, SchedulerAction, SchedulerConfig, SchedulerMode};
pub use telemetry::{LimiterReason, PipelineTelemetrySnapshot, StageTimingsUs, SubscriberTelemetry};
