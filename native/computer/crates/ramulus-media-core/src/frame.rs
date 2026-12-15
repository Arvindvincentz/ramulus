// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Zero-copy `Bytes` media frames and exact binary wire framing for `RMC2` v1 (32B) and v2 (64B).
//!
//! Layout guarantees byte-for-byte parity with `packages/core/src/computer.ts`.

use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Result};
use bytes::{BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};

/// Magic header bytes `"RMC2"` (`0x524d4332`), written LE on wire (`32 43 4d 52`).
pub const COMPUTER_FRAME_MAGIC: u32 = 0x524d_4332;
pub const COMPUTER_FRAME_VERSION_V1: u8 = 1;
pub const COMPUTER_FRAME_VERSION_V2: u8 = 2;
pub const COMPUTER_FRAME_HEADER_BYTES_V1: usize = 32;
pub const COMPUTER_FRAME_HEADER_BYTES_V2: usize = 64;
pub const COMPUTER_ROI_HEADER_BYTES: usize = 8;
pub const COMPUTER_FRAME_MAX_BYTES: usize = 8 * 1024 * 1024;
pub const COMPUTER_FRAME_MAX_DIMENSION: u16 = 4096;

pub const COMPUTER_FRAME_FLAG_KEYFRAME: u8 = 1 << 0;
pub const COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH: u8 = 1 << 1;
pub const COMPUTER_FRAME_FLAG_ROI_REFRESH: u8 = 1 << 2;
pub const COMPUTER_FRAME_FLAG_CONFIG_CHANGE: u8 = 1 << 3;

/// Extended flags (`ext_flags` at bytes 62..64 of `RMC2 v2`).
pub const COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL: u16 = 1 << 0;
pub const COMPUTER_FRAME_EXT_FLAG_BROWSER_DYNAMIC: u16 = 1 << 1;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EncodedCodec {
    H264AnnexB = 0,
    HevcAnnexB = 1,
    WebpLossless = 2,
    PngLossless = 3,
    Jpeg = 4,
    AudioPcm16 = 5,
    AudioOpus = 6,
}

impl EncodedCodec {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::H264AnnexB => "h264_annexb",
            Self::HevcAnnexB => "hevc_annexb",
            Self::WebpLossless => "webp_lossless",
            Self::PngLossless => "png_lossless",
            Self::Jpeg => "jpeg",
            Self::AudioPcm16 => "audio_pcm16",
            Self::AudioOpus => "audio_opus",
        }
    }

    pub const fn from_wire_id(id: u8) -> Option<Self> {
        match id {
            0 => Some(Self::H264AnnexB),
            1 => Some(Self::HevcAnnexB),
            2 => Some(Self::WebpLossless),
            3 => Some(Self::PngLossless),
            4 => Some(Self::Jpeg),
            5 => Some(Self::AudioPcm16),
            6 => Some(Self::AudioOpus),
            _ => None,
        }
    }

    pub fn from_preference(pref: &str) -> Self {
        match pref.trim().to_ascii_lowercase().as_str() {
            "hevc" | "hevc_annexb" | "h265" => Self::HevcAnnexB,
            "webp" | "webp_lossless" => Self::WebpLossless,
            "png" | "png_lossless" => Self::PngLossless,
            "jpeg" | "jpg" => Self::Jpeg,
            "opus" | "audio_opus" => Self::AudioOpus,
            "pcm" | "audio_pcm16" => Self::AudioPcm16,
            _ => Self::H264AnnexB,
        }
    }

    pub const fn is_video(self) -> bool {
        matches!(self, Self::H264AnnexB | Self::HevcAnnexB)
    }

    pub const fn is_audio(self) -> bool {
        matches!(self, Self::AudioPcm16 | Self::AudioOpus)
    }

    pub const fn is_still_image(self) -> bool {
        matches!(self, Self::WebpLossless | Self::PngLossless | Self::Jpeg)
    }
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenditionId {
    #[default]
    Primary = 0,
    Observer = 1,
    PreviewLite = 2,
}

impl RenditionId {
    pub const fn from_wire_id(id: u8) -> Option<Self> {
        match id {
            0 => Some(Self::Primary),
            1 => Some(Self::Observer),
            2 => Some(Self::PreviewLite),
            _ => None,
        }
    }
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    #[default]
    Computer = 0,
    BrowserCdp = 1,
    BrowserSurface = 2,
}

impl SourceKind {
    pub const fn from_wire_id(id: u8) -> Option<Self> {
        match id {
            0 => Some(Self::Computer),
            1 => Some(Self::BrowserCdp),
            2 => Some(Self::BrowserSurface),
            _ => None,
        }
    }
}

/// Complete frame metadata supporting both `RMC2 v1` (32B) and `RMC2 v2` (64B).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaFrameMeta {
    pub version: u8,
    pub codec: EncodedCodec,
    pub flags: u8,
    pub frame_seq: u32,
    pub geometry_epoch: u32,
    pub width: u16,
    pub height: u16,
    pub payload_len: u32,
    pub capture_ts_us: u64,
    // ── RMC2 v2 extension fields (bytes 32..64) ──
    pub generation: u32,
    pub base_frame_seq: u32,
    pub region_rev: u16,
    pub rendition_id: RenditionId,
    pub source_kind: SourceKind,
    pub encode_us: u32,
    pub send_queue_us: u32,
    pub viewport_w: u16,
    pub viewport_h: u16,
    pub scroll_x: u16,
    pub scroll_y: u16,
    pub zoom_x1000: u16,
    pub ext_flags: u16,
}

impl MediaFrameMeta {
    #[allow(clippy::too_many_arguments)]
    pub fn new_v2(
        codec: EncodedCodec,
        flags: u8,
        frame_seq: u32,
        geometry_epoch: u32,
        width: u16,
        height: u16,
        payload_len: u32,
        capture_ts_us: u64,
    ) -> Self {
        Self {
            version: COMPUTER_FRAME_VERSION_V2,
            codec,
            flags,
            frame_seq,
            geometry_epoch,
            width,
            height,
            payload_len,
            capture_ts_us,
            generation: 0,
            base_frame_seq: 0,
            region_rev: 0,
            rendition_id: RenditionId::Primary,
            source_kind: SourceKind::Computer,
            encode_us: 0,
            send_queue_us: 0,
            viewport_w: 0,
            viewport_h: 0,
            scroll_x: 0,
            scroll_y: 0,
            zoom_x1000: 1000,
            ext_flags: 0,
        }
    }

    pub const fn is_keyframe(&self) -> bool {
        self.flags & COMPUTER_FRAME_FLAG_KEYFRAME != 0
    }

    pub const fn is_lossless_refresh(&self) -> bool {
        self.flags & COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH != 0
    }

    pub const fn is_roi_refresh(&self) -> bool {
        self.flags & COMPUTER_FRAME_FLAG_ROI_REFRESH != 0
    }

    pub const fn header_bytes(&self) -> usize {
        if self.version >= COMPUTER_FRAME_VERSION_V2 {
            COMPUTER_FRAME_HEADER_BYTES_V2
        } else {
            COMPUTER_FRAME_HEADER_BYTES_V1
        }
    }
}

/// Zero-copy, reference-counted media frame passed across capture, encoder,
/// `RenditionGraph`, `SubscriberHub`, WebRTC (`str0m`), Direct WS, and Relay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaFrame {
    pub meta: MediaFrameMeta,
    pub payload: Bytes,
}

impl MediaFrame {
    pub fn new(mut meta: MediaFrameMeta, payload: Bytes) -> Result<Self> {
        let len = u32::try_from(payload.len())?;
        if payload.len() > COMPUTER_FRAME_MAX_BYTES {
            bail!(
                "media frame payload {} exceeds max {}",
                payload.len(),
                COMPUTER_FRAME_MAX_BYTES
            );
        }
        meta.payload_len = len;
        Ok(Self { meta, payload })
    }

    pub fn to_wire_v1(&self) -> Result<Bytes> {
        encode_frame_packet_v1(&self.meta, &self.payload)
    }

    pub fn to_wire_v2(&self) -> Result<Bytes> {
        encode_frame_packet_v2(&self.meta, &self.payload)
    }

    /// Single-allocation framed stream packet (`[1B packet_type][4B LE len][32B/64B RMC2][payload]`)
    /// avoiding intermediate `Bytes` + `Vec` copies on Direct WS fan-out.
    pub fn to_framed_stream_packet(&self, packet_type: u8, use_v2: bool) -> Result<Vec<u8>> {
        if use_v2 {
            let hdr = encode_frame_header_v2(&self.meta)?;
            let rmc_len = hdr.len() + self.payload.len();
            let mut out = Vec::with_capacity(5 + rmc_len);
            out.push(packet_type);
            out.extend_from_slice(&(rmc_len as u32).to_le_bytes());
            out.extend_from_slice(&hdr);
            out.extend_from_slice(&self.payload);
            Ok(out)
        } else {
            let hdr = encode_frame_header_v1(&self.meta)?;
            let rmc_len = hdr.len() + self.payload.len();
            let mut out = Vec::with_capacity(5 + rmc_len);
            out.push(packet_type);
            out.extend_from_slice(&(rmc_len as u32).to_le_bytes());
            out.extend_from_slice(&hdr);
            out.extend_from_slice(&self.payload);
            Ok(out)
        }
    }
}

fn validate_dimensions(meta: &MediaFrameMeta) -> Result<()> {
    if !meta.codec.is_audio() {
        if meta.width < 1 || meta.width > COMPUTER_FRAME_MAX_DIMENSION {
            bail!("invalid computer frame width: {}", meta.width);
        }
        if meta.height < 1 || meta.height > COMPUTER_FRAME_MAX_DIMENSION {
            bail!("invalid computer frame height: {}", meta.height);
        }
    }
    if meta.payload_len as usize > COMPUTER_FRAME_MAX_BYTES {
        bail!("invalid computer frame payload_len: {}", meta.payload_len);
    }
    Ok(())
}

/// Encode a 32-byte `RMC2 v1` header.
pub fn encode_frame_header_v1(meta: &MediaFrameMeta) -> Result<[u8; COMPUTER_FRAME_HEADER_BYTES_V1]> {
    validate_dimensions(meta)?;
    let mut out = [0u8; COMPUTER_FRAME_HEADER_BYTES_V1];
    out[0..4].copy_from_slice(&COMPUTER_FRAME_MAGIC.to_le_bytes());
    out[4] = COMPUTER_FRAME_VERSION_V1;
    out[5] = meta.codec as u8;
    out[6] = meta.flags;
    out[7] = 0;
    out[8..12].copy_from_slice(&meta.frame_seq.to_le_bytes());
    out[12..16].copy_from_slice(&meta.geometry_epoch.to_le_bytes());
    out[16..18].copy_from_slice(&meta.width.max(1).to_le_bytes());
    out[18..20].copy_from_slice(&meta.height.max(1).to_le_bytes());
    out[20..24].copy_from_slice(&meta.payload_len.to_le_bytes());
    out[24..32].copy_from_slice(&meta.capture_ts_us.to_le_bytes());
    Ok(out)
}

/// Encode a 64-byte `RMC2 v2` header (8-byte aligned, preserving bytes `0..32` layout).
pub fn encode_frame_header_v2(meta: &MediaFrameMeta) -> Result<[u8; COMPUTER_FRAME_HEADER_BYTES_V2]> {
    validate_dimensions(meta)?;
    let mut out = [0u8; COMPUTER_FRAME_HEADER_BYTES_V2];
    out[0..4].copy_from_slice(&COMPUTER_FRAME_MAGIC.to_le_bytes());
    out[4] = COMPUTER_FRAME_VERSION_V2;
    out[5] = meta.codec as u8;
    out[6] = meta.flags;
    out[7] = 0;
    out[8..12].copy_from_slice(&meta.frame_seq.to_le_bytes());
    out[12..16].copy_from_slice(&meta.geometry_epoch.to_le_bytes());
    out[16..18].copy_from_slice(&meta.width.max(1).to_le_bytes());
    out[18..20].copy_from_slice(&meta.height.max(1).to_le_bytes());
    out[20..24].copy_from_slice(&meta.payload_len.to_le_bytes());
    out[24..32].copy_from_slice(&meta.capture_ts_us.to_le_bytes());
    // v2 extension bytes 32..64
    out[32..36].copy_from_slice(&meta.generation.to_le_bytes());
    out[36..40].copy_from_slice(&meta.base_frame_seq.to_le_bytes());
    out[40..42].copy_from_slice(&meta.region_rev.to_le_bytes());
    out[42] = meta.rendition_id as u8;
    out[43] = meta.source_kind as u8;
    out[44..48].copy_from_slice(&meta.encode_us.to_le_bytes());
    out[48..52].copy_from_slice(&meta.send_queue_us.to_le_bytes());
    out[52..54].copy_from_slice(&meta.viewport_w.to_le_bytes());
    out[54..56].copy_from_slice(&meta.viewport_h.to_le_bytes());
    out[56..58].copy_from_slice(&meta.scroll_x.to_le_bytes());
    out[58..60].copy_from_slice(&meta.scroll_y.to_le_bytes());
    out[60..62].copy_from_slice(&meta.zoom_x1000.to_le_bytes());
    out[62..64].copy_from_slice(&meta.ext_flags.to_le_bytes());
    Ok(out)
}

/// Decode an `RMC2 v1` (32B) header only.
pub fn decode_frame_header_v1(buf: &[u8]) -> Option<MediaFrameMeta> {
    let meta = decode_frame_header_any(buf)?;
    (meta.version == COMPUTER_FRAME_VERSION_V1).then_some(meta)
}

/// Decode an `RMC2 v2` (64B) header only.
pub fn decode_frame_header_v2(buf: &[u8]) -> Option<MediaFrameMeta> {
    let meta = decode_frame_header_any(buf)?;
    (meta.version == COMPUTER_FRAME_VERSION_V2).then_some(meta)
}

/// Decode either `RMC2 v1` (32B) or `RMC2 v2` (64B) header.
pub fn decode_frame_header_any(buf: &[u8]) -> Option<MediaFrameMeta> {
    if buf.len() < COMPUTER_FRAME_HEADER_BYTES_V1 {
        return None;
    }
    let magic = u32::from_le_bytes(buf[0..4].try_into().ok()?);
    if magic != COMPUTER_FRAME_MAGIC {
        return None;
    }
    let version = buf[4];
    if version != COMPUTER_FRAME_VERSION_V1 && version != COMPUTER_FRAME_VERSION_V2 {
        return None;
    }
    let codec = EncodedCodec::from_wire_id(buf[5])?;
    let flags = buf[6];
    let frame_seq = u32::from_le_bytes(buf[8..12].try_into().ok()?);
    let geometry_epoch = u32::from_le_bytes(buf[12..16].try_into().ok()?);
    let width = u16::from_le_bytes(buf[16..18].try_into().ok()?);
    let height = u16::from_le_bytes(buf[18..20].try_into().ok()?);
    let payload_len = u32::from_le_bytes(buf[20..24].try_into().ok()?);
    if (!codec.is_audio()
        && (!(1..=COMPUTER_FRAME_MAX_DIMENSION).contains(&width)
            || !(1..=COMPUTER_FRAME_MAX_DIMENSION).contains(&height)))
        || payload_len as usize > COMPUTER_FRAME_MAX_BYTES
    {
        return None;
    }
    let capture_ts_us = u64::from_le_bytes(buf[24..32].try_into().ok()?);

    if version == COMPUTER_FRAME_VERSION_V1 {
        return Some(MediaFrameMeta {
            version,
            codec,
            flags,
            frame_seq,
            geometry_epoch,
            width,
            height,
            payload_len,
            capture_ts_us,
            generation: 0,
            base_frame_seq: 0,
            region_rev: 0,
            rendition_id: RenditionId::Primary,
            source_kind: SourceKind::Computer,
            encode_us: 0,
            send_queue_us: 0,
            viewport_w: 0,
            viewport_h: 0,
            scroll_x: 0,
            scroll_y: 0,
            zoom_x1000: 1000,
            ext_flags: 0,
        });
    }

    if buf.len() < COMPUTER_FRAME_HEADER_BYTES_V2 {
        return None;
    }
    let generation = u32::from_le_bytes(buf[32..36].try_into().ok()?);
    let base_frame_seq = u32::from_le_bytes(buf[36..40].try_into().ok()?);
    let region_rev = u16::from_le_bytes(buf[40..42].try_into().ok()?);
    let rendition_id = RenditionId::from_wire_id(buf[42])?;
    let source_kind = SourceKind::from_wire_id(buf[43])?;
    let encode_us = u32::from_le_bytes(buf[44..48].try_into().ok()?);
    let send_queue_us = u32::from_le_bytes(buf[48..52].try_into().ok()?);
    let viewport_w = u16::from_le_bytes(buf[52..54].try_into().ok()?);
    let viewport_h = u16::from_le_bytes(buf[54..56].try_into().ok()?);
    let scroll_x = u16::from_le_bytes(buf[56..58].try_into().ok()?);
    let scroll_y = u16::from_le_bytes(buf[58..60].try_into().ok()?);
    let zoom_x1000 = u16::from_le_bytes(buf[60..62].try_into().ok()?);
    let ext_flags = u16::from_le_bytes(buf[62..64].try_into().ok()?);

    Some(MediaFrameMeta {
        version,
        codec,
        flags,
        frame_seq,
        geometry_epoch,
        width,
        height,
        payload_len,
        capture_ts_us,
        generation,
        base_frame_seq,
        region_rev,
        rendition_id,
        source_kind,
        encode_us,
        send_queue_us,
        viewport_w,
        viewport_h,
        scroll_x,
        scroll_y,
        zoom_x1000,
        ext_flags,
    })
}

pub fn encode_frame_packet_v1(meta: &MediaFrameMeta, payload: &[u8]) -> Result<Bytes> {
    if payload.len() != meta.payload_len as usize {
        bail!(
            "payload length {} != meta.payload_len {}",
            payload.len(),
            meta.payload_len
        );
    }
    let hdr = encode_frame_header_v1(meta)?;
    let mut out = BytesMut::with_capacity(COMPUTER_FRAME_HEADER_BYTES_V1 + payload.len());
    out.put_slice(&hdr);
    out.put_slice(payload);
    Ok(out.freeze())
}

pub fn encode_frame_packet_v2(meta: &MediaFrameMeta, payload: &[u8]) -> Result<Bytes> {
    if payload.len() != meta.payload_len as usize {
        bail!(
            "payload length {} != meta.payload_len {}",
            payload.len(),
            meta.payload_len
        );
    }
    let hdr = encode_frame_header_v2(meta)?;
    let mut out = BytesMut::with_capacity(COMPUTER_FRAME_HEADER_BYTES_V2 + payload.len());
    out.put_slice(&hdr);
    out.put_slice(payload);
    Ok(out.freeze())
}

pub fn encode_roi_payload(roi_x: u16, roi_y: u16, full_width: u16, full_height: u16, image_bytes: &[u8]) -> Bytes {
    let mut out = BytesMut::with_capacity(COMPUTER_ROI_HEADER_BYTES + image_bytes.len());
    out.put_u16_le(roi_x);
    out.put_u16_le(roi_y);
    out.put_u16_le(full_width);
    out.put_u16_le(full_height);
    out.put_slice(image_bytes);
    out.freeze()
}

pub fn decode_roi_header(payload: &[u8]) -> Option<(u16, u16, u16, u16)> {
    if payload.len() < COMPUTER_ROI_HEADER_BYTES {
        return None;
    }
    let x = u16::from_le_bytes(payload[0..2].try_into().ok()?);
    let y = u16::from_le_bytes(payload[2..4].try_into().ok()?);
    let full_w = u16::from_le_bytes(payload[4..6].try_into().ok()?);
    let full_h = u16::from_le_bytes(payload[6..8].try_into().ok()?);
    (full_w > 0 && full_h > 0 && x < full_w && y < full_h).then_some((x, y, full_w, full_h))
}

pub fn monotonic_now_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rmc2_v2_roundtrip_and_golden_bytes() {
        let mut meta = MediaFrameMeta::new_v2(
            EncodedCodec::PngLossless,
            COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH | COMPUTER_FRAME_FLAG_ROI_REFRESH,
            42,
            7,
            512,
            256,
            1024,
            1_700_000_000_123,
        );
        meta.generation = 3;
        meta.base_frame_seq = 41;
        meta.region_rev = 9;
        meta.rendition_id = RenditionId::Primary;
        meta.source_kind = SourceKind::BrowserCdp;
        meta.encode_us = 2_450;
        meta.send_queue_us = 180;
        meta.viewport_w = 1440;
        meta.viewport_h = 900;
        meta.scroll_x = 0;
        meta.scroll_y = 320;
        meta.zoom_x1000 = 1250;
        meta.ext_flags = COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL;

        let encoded = encode_frame_header_v2(&meta).expect("encode v2");
        assert_eq!(encoded.len(), 64);
        assert_eq!(&encoded[0..4], &[0x32, 0x43, 0x4d, 0x52]); // "RMC2" LE
        assert_eq!(encoded[4], 2);
        assert_eq!(encoded[5], EncodedCodec::PngLossless as u8);
        let decoded = decode_frame_header_any(&encoded).expect("decode v2");
        assert_eq!(decoded, meta);
        assert!(decode_frame_header_v1(&encoded).is_none());
        assert_eq!(decode_frame_header_v2(&encoded), Some(meta));
    }

    #[test]
    fn rmc2_v1_backwards_compatible() {
        let meta = MediaFrameMeta::new_v2(
            EncodedCodec::H264AnnexB,
            COMPUTER_FRAME_FLAG_KEYFRAME,
            10,
            2,
            1920,
            1080,
            8192,
            999_999,
        );
        let encoded = encode_frame_header_v1(&meta).expect("encode v1");
        assert_eq!(encoded.len(), 32);
        let decoded = decode_frame_header_any(&encoded).expect("decode v1");
        assert_eq!(decoded.version, 1);
        assert_eq!(decoded.codec, EncodedCodec::H264AnnexB);
        assert_eq!(decoded.frame_seq, 10);
        assert_eq!(decoded.geometry_epoch, 2);
        assert_eq!(decoded.width, 1920);
        assert_eq!(decoded.height, 1080);
        assert_eq!(decoded.payload_len, 8192);
        assert_eq!(decoded.capture_ts_us, 999_999);
    }

    #[test]
    fn opus_audio_frame_allows_zero_video_dimensions() {
        let meta = MediaFrameMeta::new_v2(EncodedCodec::AudioOpus, 0, 1, 1, 0, 0, 160, 123_456);
        let hdr = encode_frame_header_v2(&meta).expect("opus v2 header");
        let dec = decode_frame_header_v2(&hdr).expect("decode opus");
        assert_eq!(dec.codec, EncodedCodec::AudioOpus);
        assert_eq!(dec.payload_len, 160);
    }
}
