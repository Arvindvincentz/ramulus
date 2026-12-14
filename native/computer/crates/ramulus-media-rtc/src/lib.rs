// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Native Rust WebRTC media plane (`str0m` + `dimpl` + `rusty-opus` + `IceDriver`).

pub mod manager;
pub mod peer;
pub mod stun_turn;

pub use manager::RtcMediaManager;
pub use peer::{
    drive_in_memory_rtc_pair, spawn_rtc_peer, RtcIceCandidateWire, RtcOfferAnswer, RtcPeerConfig, RtcPeerEvent,
    RtcPeerHandle,
};
pub use ramulus_media_core::opus;
pub use ramulus_media_core::{
    EncodedOpusFrame, OpusAudioDecoder, OpusAudioEncoder, DEFAULT_OPUS_BITRATE_BPS, OPUS_CHANNELS,
    OPUS_FRAME_PCM16_BYTES, OPUS_FRAME_SAMPLES, OPUS_SAMPLE_RATE,
};
pub use stun_turn::{
    enumerate_local_ipv4s, is_private_or_tailscale_v4, parse_ice_url, BoundIceTransport, IceDriver, IcePolicy,
    IceServerTransport, ParsedIceUrl, TurnClient,
};
