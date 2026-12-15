// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Zero-allocation JPEG SOF / PNG IHDR dimension prober and 8-byte BE binary
//! browser frame encoder/decoder matching `packages/core/src/browser-stream.ts`.

use anyhow::{bail, Result};
use bytes::{BufMut, Bytes, BytesMut};

pub const BROWSER_FRAME_HEADER_BYTES: usize = 8;
pub const BROWSER_FRAME_LIMIT: usize = 8 * 1024 * 1024;
pub const BROWSER_FRAME_FLAG_H264: u16 = 0x8000;
pub const BROWSER_FRAME_FLAG_KEYFRAME: u16 = 0x8000;
pub const BROWSER_FRAME_DIM_MASK: u16 = 0x7FFF;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserBinaryCodec {
    Jpeg,
    H264AnnexB,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrowserBinaryFrameMeta {
    pub viewport_w: u16,
    pub viewport_h: u16,
    pub codec: BrowserBinaryCodec,
    pub is_keyframe: bool,
}

/// Parse true pixel `(width, height)` directly from JPEG SOF markers or PNG IHDR.
/// Never trusts CDP metadata dimensions blindly.
pub fn probe_image_dimensions(bytes: &[u8]) -> Option<(u16, u16)> {
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A, IHDR at byte 16..24
    if bytes.len() >= 24 && bytes[0..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 && w <= u32::from(u16::MAX) && h <= u32::from(u16::MAX) {
            return Some((w as u16, h as u16));
        }
        return None;
    }

    // JPEG signature: FF D8
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    while i + 4 <= bytes.len() {
        while i < bytes.len() && bytes[i] != 0xFF {
            i += 1;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        // Standalone markers without length
        if marker == 0xD8 || marker == 0xD9 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && seg_len >= 7 {
            let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]);
            let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]);
            if w > 0 && h > 0 {
                return Some((w, h));
            }
            return None;
        }
        i += seg_len;
    }
    None
}

/// Encode `[u32_be length][u16_be viewportWidth][u16_be viewportHeight][jpeg]`
/// matching `encodeBrowserFrame` in `packages/core/src/browser-stream.ts`.
pub fn encode_browser_binary_frame(jpeg: &[u8], viewport_w: u16, viewport_h: u16) -> Result<Bytes> {
    if jpeg.len() > BROWSER_FRAME_LIMIT {
        bail!("browser frame too large: {}", jpeg.len());
    }
    let mut buf = BytesMut::with_capacity(BROWSER_FRAME_HEADER_BYTES + jpeg.len());
    buf.put_u32(jpeg.len() as u32);
    buf.put_u16(viewport_w & BROWSER_FRAME_DIM_MASK);
    buf.put_u16(viewport_h & BROWSER_FRAME_DIM_MASK);
    buf.put_slice(jpeg);
    Ok(buf.freeze())
}

/// Encode `[u32_be length][u16_be viewportWidth | 0x8000][u16_be viewportHeight | keyFlag][h264]`
/// matching `encodeBrowserVideoFrame` in `packages/core/src/browser-stream.ts`.
pub fn encode_browser_video_frame(
    h264_annexb: &[u8],
    viewport_w: u16,
    viewport_h: u16,
    is_keyframe: bool,
) -> Result<Bytes> {
    if h264_annexb.len() > BROWSER_FRAME_LIMIT {
        bail!("browser frame too large: {}", h264_annexb.len());
    }
    let mut buf = BytesMut::with_capacity(BROWSER_FRAME_HEADER_BYTES + h264_annexb.len());
    buf.put_u32(h264_annexb.len() as u32);
    buf.put_u16((viewport_w & BROWSER_FRAME_DIM_MASK) | BROWSER_FRAME_FLAG_H264);
    let h_field = (viewport_h & BROWSER_FRAME_DIM_MASK) | if is_keyframe { BROWSER_FRAME_FLAG_KEYFRAME } else { 0 };
    buf.put_u16(h_field);
    buf.put_slice(h264_annexb);
    Ok(buf.freeze())
}

pub fn decode_browser_binary_frame_meta(raw: &[u8]) -> Option<(BrowserBinaryFrameMeta, &[u8])> {
    if raw.len() < BROWSER_FRAME_HEADER_BYTES {
        return None;
    }
    let len = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    let raw_w = u16::from_be_bytes([raw[4], raw[5]]);
    let raw_h = u16::from_be_bytes([raw[6], raw[7]]);
    if len > BROWSER_FRAME_LIMIT || raw.len() < BROWSER_FRAME_HEADER_BYTES + len {
        return None;
    }
    let is_h264 = (raw_w & BROWSER_FRAME_FLAG_H264) != 0;
    let meta = BrowserBinaryFrameMeta {
        viewport_w: raw_w & BROWSER_FRAME_DIM_MASK,
        viewport_h: raw_h & BROWSER_FRAME_DIM_MASK,
        codec: if is_h264 {
            BrowserBinaryCodec::H264AnnexB
        } else {
            BrowserBinaryCodec::Jpeg
        },
        is_keyframe: if is_h264 {
            (raw_h & BROWSER_FRAME_FLAG_KEYFRAME) != 0
        } else {
            true
        },
    };
    Some((meta, &raw[BROWSER_FRAME_HEADER_BYTES..BROWSER_FRAME_HEADER_BYTES + len]))
}

pub fn decode_browser_binary_frame(raw: &[u8]) -> Option<(u16, u16, &[u8])> {
    let (meta, body) = decode_browser_binary_frame_meta(raw)?;
    Some((meta.viewport_w, meta.viewport_h, body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probes_jpeg_sof0_and_png_ihdr_and_roundtrips_binary_frame() {
        // Minimal valid JPEG SOI + SOF0 (width=1280, height=720) + EOI
        let jpeg = vec![
            0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x02, 0xD0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xFF, 0xD9,
        ];
        assert_eq!(probe_image_dimensions(&jpeg), Some((1280, 720)));

        let framed = encode_browser_binary_frame(&jpeg, 1440, 900).unwrap();
        assert_eq!(framed.len(), 8 + jpeg.len());
        let (vw, vh, body) = decode_browser_binary_frame(&framed).unwrap();
        assert_eq!((vw, vh), (1440, 900));
        assert_eq!(body, jpeg.as_slice());

        // Extended H.264 IDR and delta frames match TS bit layout (0x8000 flags)
        let idr = [0u8, 0, 0, 1, 0x67, 0x64, 0, 0x2a, 0, 0, 0, 1, 0x65, 0x88];
        let framed_idr = encode_browser_video_frame(&idr, 1440, 900, true).unwrap();
        let (idr_meta, idr_body) = decode_browser_binary_frame_meta(&framed_idr).unwrap();
        assert_eq!(
            idr_meta,
            BrowserBinaryFrameMeta {
                viewport_w: 1440,
                viewport_h: 900,
                codec: BrowserBinaryCodec::H264AnnexB,
                is_keyframe: true,
            }
        );
        assert_eq!(idr_body, &idr);

        let delta = [0u8, 0, 0, 1, 0x41, 0x9a];
        let framed_delta = encode_browser_video_frame(&delta, 1440, 900, false).unwrap();
        let (delta_meta, delta_body) = decode_browser_binary_frame_meta(&framed_delta).unwrap();
        assert_eq!(
            delta_meta,
            BrowserBinaryFrameMeta {
                viewport_w: 1440,
                viewport_h: 900,
                codec: BrowserBinaryCodec::H264AnnexB,
                is_keyframe: false,
            }
        );
        assert_eq!(delta_body, &delta);

        // Minimal PNG header with IHDR 800x600
        let mut png = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R',
        ];
        png.extend_from_slice(&800u32.to_be_bytes());
        png.extend_from_slice(&600u32.to_be_bytes());
        assert_eq!(probe_image_dimensions(&png), Some((800, 600)));
    }
}
