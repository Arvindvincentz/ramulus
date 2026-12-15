// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Host-side Rust Relay transport (`ramulus-relay-v2`):
//! - Byte-for-byte `@libp2p/noise` compatible `Noise_XX_25519_ChaChaPoly_SHA256`
//! - Exact 9-byte `RelayMux` HTTP/SSE/media multiplexer + 4-byte `sid` Host frame mux
//! - 4-tier pre-encryption priority scheduler (P0 Control > P1 Interactive > P2 Media > P3 Fair-Queued Bulk)
//! - Outbound Relay WSS client with zero-wake DO Hibernation keepalives, local Node.js Hono loopback proxy,
//!   and zero-UDS-copy media stream injection from `ramulus-media-core`.

pub mod client;
pub mod mux;
pub mod noise;
pub mod scheduler;

pub use client::{
    RelayHostConfig, RelayHostEvent, RelayHostRuntime, RelayHostStatus, RelayMediaSubscribeFn, RelayPublicHook,
};
pub use mux::{
    decode_inline_payload, decode_session_frame, encode_inline_payload, encode_mux_frame, encode_session_frame,
    MuxFrame, MuxFrameDecoder, MuxFrameType, StreamCreditWindow, BODY_WINDOW_BYTES, CREDIT_THRESHOLD_BYTES,
    INLINE_MAX_BODY_BYTES, MAX_MUX_PAYLOAD_BYTES, MUX_HEADER_BYTES, RELAY_FRAME_BYTES, RELAY_HOST_FRAME_BYTES,
};
pub use noise::{
    decode_base64url, decode_handshake_payload, decode_relay_private_key, encode_base64url,
    encode_ed25519_libp2p_pubkey, encode_handshake_payload, relay_public_key_b64url, sign_relay_host_challenge,
    verify_relay_host_auth, NoiseFrameDecoder, NoiseTransport, NoiseXxHandshake, NOISE_MSG_MAX_LENGTH_BYTES,
    NOISE_MSG_MAX_PLAINTEXT_BYTES, NOISE_PROTOCOL_NAME,
};
pub use scheduler::{PriorityTier, RelayPriorityScheduler, ScheduledFrame, SchedulerStats, DEFAULT_BULK_CHUNK_BYTES};
