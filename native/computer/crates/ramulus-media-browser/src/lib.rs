// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Native Rust Browser media plane (`ramulus-media-browser`).

pub mod cdp;
pub mod jpeg_meta;
pub mod manager;

pub use cdp::{
    build_browser_media_frame, spawn_cdp_screencast, BrowserFrameInput, CdpScreencastConfig, CdpScreencastHandle,
};
pub use jpeg_meta::{
    decode_browser_binary_frame, encode_browser_binary_frame, probe_image_dimensions, BROWSER_FRAME_HEADER_BYTES,
    BROWSER_FRAME_LIMIT,
};
pub use manager::{BrowserMediaManager, BrowserMediaOpenParams};
