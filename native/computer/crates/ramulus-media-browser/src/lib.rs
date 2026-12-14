// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Native Rust Browser media plane (`ramulus-media-browser`).

pub mod cdp;
pub mod jpeg_meta;
pub mod manager;

pub use cdp::{
    build_browser_media_frame, spawn_cdp_screencast, BrowserEscalatorTransition, BrowserFrameInput,
    BrowserMotionEscalator, BrowserStreamMode, CdpScreencastConfig, CdpScreencastHandle,
};
pub use jpeg_meta::{
    decode_browser_binary_frame, decode_browser_binary_frame_meta, encode_browser_binary_frame,
    encode_browser_video_frame, probe_image_dimensions, BrowserBinaryCodec, BrowserBinaryFrameMeta,
    BROWSER_FRAME_DIM_MASK, BROWSER_FRAME_FLAG_H264, BROWSER_FRAME_FLAG_KEYFRAME, BROWSER_FRAME_HEADER_BYTES,
    BROWSER_FRAME_LIMIT,
};
pub use manager::{BrowserMediaManager, BrowserMediaOpenParams};
