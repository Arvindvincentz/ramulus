// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Direct Rust Binary WebSocket media transport (Loopback + LAN + Tailscale).

pub mod server;
pub mod ticket;

pub use server::{
    decode_stream_packet, encode_stream_packet, DirectBindScope, DirectCandidate, DirectWsEvent, DirectWsServer,
    StreamSubscribeFn, PACKET_HEADER_BYTES, PACKET_TYPE_AUDIO, PACKET_TYPE_CONTROL, PACKET_TYPE_CURSOR_POSE,
    PACKET_TYPE_MEDIA, TICKET_PROTOCOL_PREFIX, WS_PROTOCOL_FLOW_V1, WS_PROTOCOL_FLOW_V2, WS_PROTOCOL_LEGACY_V2,
};
pub use ticket::{
    classify_ip, sha256_hex, DirectTicketRecord, PeerNetworkScope, TicketRegistry, DEFAULT_TICKET_TTL_MS,
    MAX_DIRECT_TICKETS,
};
