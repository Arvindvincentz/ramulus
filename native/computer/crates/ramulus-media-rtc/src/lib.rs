// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Native Rust WebRTC media plane (`str0m` + `dimpl` + `rusty-opus` + `IceDriver`).

pub mod manager;
pub mod peer;
pub mod sei;
pub mod stun_turn;

pub use manager::RtcMediaManager;
pub use peer::{
    attach_pre_negotiated_control_channel, drive_in_memory_rtc_pair, next_bwe_keepalive_at,
    pre_negotiated_control_channel_config, prepare_outbound_video_payload, should_send_bwe_keepalive, spawn_rtc_peer,
    LiveScreenShareRtcTuning, RtcIceCandidateWire, RtcOfferAnswer, RtcPeerConfig, RtcPeerEvent, RtcPeerHandle,
    DEFAULT_BWE_SILENCE_PADDING_INTERVAL_MS, PRE_NEGOTIATED_CONTROL_CHANNEL_ID, PRE_NEGOTIATED_CONTROL_CHANNEL_LABEL,
};
pub use ramulus_media_core::opus;
pub use ramulus_media_core::{
    EncodedOpusFrame, OpusAudioDecoder, OpusAudioEncoder, DEFAULT_OPUS_BITRATE_BPS, OPUS_CHANNELS,
    OPUS_FRAME_PCM16_BYTES, OPUS_FRAME_SAMPLES, OPUS_SAMPLE_RATE,
};
pub use sei::{
    build_sei_nalu, build_user_data_unregistered_sei_nalu, ebsp_to_rbsp, extract_sei_from_annexb,
    inject_sei_into_annexb, parse_sei_nalu, rbsp_to_ebsp, SeiFrameAnchor, H264_NAL_TYPE_SEI,
    H264_SEI_PAYLOAD_TYPE_USER_DATA_UNREGISTERED, RAMULUS_FRAME_ANCHOR_SEI_UUID, SEI_FRAME_ANCHOR_BYTES,
};
pub use stun_turn::{
    enumerate_local_ipv4s, is_private_or_tailscale_v4, parse_ice_url, BoundIceTransport, IceDriver, IcePolicy,
    IceServerTransport, ParsedIceUrl, TurnClient,
};
