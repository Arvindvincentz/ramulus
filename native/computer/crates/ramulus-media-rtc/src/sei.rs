// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! H.264 Annex-B Unregistered User Data SEI (NAL type 6, `payloadType = 5`)
//! frame-anchor framing with ITU-T H.264 Emulation Prevention Byte (EPB) escaping.
//!
//! Used by Live Screen Share WebRTC sessions to attach per-frame capture timing,
//! geometry epoch, display identity, and normalized cursor anchors directly inside
//! the H.264 video bitstream so viewers recover exact frame-locked metadata even
//! through RTP packetization, jitter buffering, and hardware decode pipelines.

use serde::{Deserialize, Serialize};

/// H.264 NAL unit type for Supplemental Enhancement Information (SEI).
pub const H264_NAL_TYPE_SEI: u8 = 6;

/// H.264 SEI `payloadType` for `user_data_unregistered` (ITU-T H.264 Annex D §D.1.6).
pub const H264_SEI_PAYLOAD_TYPE_USER_DATA_UNREGISTERED: u32 = 5;

/// Fixed little-endian wire size of [`SeiFrameAnchor`] in bytes (excluding the 16-byte UUID).
pub const SEI_FRAME_ANCHOR_BYTES: usize = 25;

/// Deterministic RFC 4122 UUIDv5 identifying Ramulus frame-anchor SEI payloads.
///
/// Derived from `UUIDv5(NAMESPACE_DNS, "ramulus.dev/computer/frame-anchor-sei/v1")`:
/// `4abd1049-99e9-5d8c-a341-6546d2927bcb`.
pub const RAMULUS_FRAME_ANCHOR_SEI_UUID: [u8; 16] = [
    0x4a, 0xbd, 0x10, 0x49, 0x99, 0xe9, 0x5d, 0x8c, 0xa3, 0x41, 0x65, 0x46, 0xd2, 0x92, 0x7b, 0xcb,
];

const ANNEXB_START_CODE_4: [u8; 4] = [0x00, 0x00, 0x00, 0x01];
const SEI_NAL_HEADER: u8 = H264_NAL_TYPE_SEI; // forbidden_zero_bit=0, nal_ref_idc=0, type=6
const RBSP_TRAILING_BYTE: u8 = 0x80;

/// Per-frame anchor metadata carried in an H.264 `user_data_unregistered` SEI NAL unit.
///
/// Deterministic 25-byte little-endian layout:
/// - `0..4`:   `frame_seq: u32`
/// - `4..12`:  `capture_ts_us: u64`
/// - `12..16`: `geometry_epoch: u32`
/// - `16..20`: `display_id: u32`
/// - `20..22`: `cursor_nx_q16: u16` (normalized X in `[0, 65535]`)
/// - `22..24`: `cursor_ny_q16: u16` (normalized Y in `[0, 65535]`)
/// - `24..25`: `flags: u8`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeiFrameAnchor {
    pub frame_seq: u32,
    pub capture_ts_us: u64,
    pub geometry_epoch: u32,
    pub display_id: u32,
    pub cursor_nx_q16: u16,
    pub cursor_ny_q16: u16,
    pub flags: u8,
}

impl SeiFrameAnchor {
    /// Encode into the deterministic 25-byte little-endian payload.
    pub fn encode(&self) -> [u8; SEI_FRAME_ANCHOR_BYTES] {
        let mut out = [0u8; SEI_FRAME_ANCHOR_BYTES];
        out[0..4].copy_from_slice(&self.frame_seq.to_le_bytes());
        out[4..12].copy_from_slice(&self.capture_ts_us.to_le_bytes());
        out[12..16].copy_from_slice(&self.geometry_epoch.to_le_bytes());
        out[16..20].copy_from_slice(&self.display_id.to_le_bytes());
        out[20..22].copy_from_slice(&self.cursor_nx_q16.to_le_bytes());
        out[22..24].copy_from_slice(&self.cursor_ny_q16.to_le_bytes());
        out[24] = self.flags;
        out
    }

    /// Decode from an exact 25-byte little-endian payload.
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        if bytes.len() != SEI_FRAME_ANCHOR_BYTES {
            return None;
        }
        Some(Self {
            frame_seq: u32::from_le_bytes(bytes[0..4].try_into().ok()?),
            capture_ts_us: u64::from_le_bytes(bytes[4..12].try_into().ok()?),
            geometry_epoch: u32::from_le_bytes(bytes[12..16].try_into().ok()?),
            display_id: u32::from_le_bytes(bytes[16..20].try_into().ok()?),
            cursor_nx_q16: u16::from_le_bytes(bytes[20..22].try_into().ok()?),
            cursor_ny_q16: u16::from_le_bytes(bytes[22..24].try_into().ok()?),
            flags: bytes[24],
        })
    }
}

/// Insert H.264 Emulation Prevention Bytes (`0x03`) into RBSP bytes so that no
/// `0x00 0x00 0x00`, `0x00 0x00 0x01`, `0x00 0x00 0x02`, or unescaped
/// `0x00 0x00 0x03` sequence appears in the resulting EBSP (ITU-T H.264 §7.3.1).
pub fn rbsp_to_ebsp(rbsp: &[u8]) -> Vec<u8> {
    let mut ebsp = Vec::with_capacity(rbsp.len() + 8);
    let mut zero_count = 0u8;
    for &byte in rbsp {
        if zero_count == 2 && byte <= 0x03 {
            ebsp.push(0x03);
            zero_count = 0;
        }
        ebsp.push(byte);
        if byte == 0x00 {
            zero_count = zero_count.saturating_add(1);
        } else {
            zero_count = 0;
        }
    }
    ebsp
}

/// Remove H.264 Emulation Prevention Bytes (`0x00 0x00 0x03` -> `0x00 0x00`)
/// from an EBSP NAL payload to recover the raw RBSP (ITU-T H.264 §7.3.1).
pub fn ebsp_to_rbsp(ebsp: &[u8]) -> Vec<u8> {
    let mut rbsp = Vec::with_capacity(ebsp.len());
    let mut zero_count = 0u8;
    for &byte in ebsp {
        if zero_count == 2 && byte == 0x03 {
            zero_count = 0;
            continue;
        }
        rbsp.push(byte);
        if byte == 0x00 {
            zero_count = zero_count.saturating_add(1);
        } else {
            zero_count = 0;
        }
    }
    rbsp
}

fn push_sei_varint(buf: &mut Vec<u8>, mut value: usize) {
    while value >= 0xFF {
        buf.push(0xFF);
        value -= 0xFF;
    }
    buf.push(value as u8);
}

fn read_sei_varint(rbsp: &[u8], pos: &mut usize) -> Option<usize> {
    let mut value = 0usize;
    loop {
        let byte = *rbsp.get(*pos)?;
        *pos += 1;
        value = value.checked_add(usize::from(byte))?;
        if byte != 0xFF {
            return Some(value);
        }
    }
}

/// Build an Annex-B H.264 `user_data_unregistered` SEI NAL unit for an arbitrary
/// 16-byte UUID and payload, including the 4-byte Annex-B start code (`00 00 00 01`),
/// NAL header (`0x06`), EPB escaping, and RBSP trailing byte (`0x80`).
pub fn build_user_data_unregistered_sei_nalu(uuid: &[u8; 16], payload: &[u8]) -> Vec<u8> {
    let payload_size = uuid.len() + payload.len();
    let mut rbsp = Vec::with_capacity(2 + (payload_size / 255) + payload_size + 1);
    push_sei_varint(&mut rbsp, H264_SEI_PAYLOAD_TYPE_USER_DATA_UNREGISTERED as usize);
    push_sei_varint(&mut rbsp, payload_size);
    rbsp.extend_from_slice(uuid);
    rbsp.extend_from_slice(payload);
    rbsp.push(RBSP_TRAILING_BYTE);

    let ebsp = rbsp_to_ebsp(&rbsp);
    let mut nalu = Vec::with_capacity(ANNEXB_START_CODE_4.len() + 1 + ebsp.len());
    nalu.extend_from_slice(&ANNEXB_START_CODE_4);
    nalu.push(SEI_NAL_HEADER);
    nalu.extend_from_slice(&ebsp);
    nalu
}

/// Build an Annex-B H.264 Unregistered User Data SEI NAL unit carrying `anchor`
/// tagged with [`RAMULUS_FRAME_ANCHOR_SEI_UUID`].
pub fn build_sei_nalu(anchor: &SeiFrameAnchor) -> Vec<u8> {
    let encoded = anchor.encode();
    build_user_data_unregistered_sei_nalu(&RAMULUS_FRAME_ANCHOR_SEI_UUID, &encoded)
}

/// Parse a single H.264 SEI NAL unit (without Annex-B start code; byte 0 is the
/// NAL header) and return the first embedded Ramulus [`SeiFrameAnchor`], if any.
pub fn parse_sei_nalu(nal_bytes: &[u8]) -> Option<SeiFrameAnchor> {
    let &header = nal_bytes.first()?;
    if (header & 0x80) != 0 || (header & 0x1F) != H264_NAL_TYPE_SEI {
        return None;
    }

    let rbsp = ebsp_to_rbsp(&nal_bytes[1..]);
    let mut pos = 0usize;
    while pos < rbsp.len() {
        // ITU-T H.264 §7.3.2.3: stop at rbsp_trailing_bits (0x80) + optional trailing_zero_8bits.
        if rbsp[pos] == RBSP_TRAILING_BYTE && rbsp[pos + 1..].iter().all(|&b| b == 0x00) {
            break;
        }
        let payload_type = read_sei_varint(&rbsp, &mut pos)?;
        let payload_size = read_sei_varint(&rbsp, &mut pos)?;
        let end = pos.checked_add(payload_size)?;
        let payload = rbsp.get(pos..end)?;
        pos = end;

        if payload_type == H264_SEI_PAYLOAD_TYPE_USER_DATA_UNREGISTERED as usize
            && payload.len() >= RAMULUS_FRAME_ANCHOR_SEI_UUID.len()
            && payload[..16] == RAMULUS_FRAME_ANCHOR_SEI_UUID
        {
            if let Some(anchor) = SeiFrameAnchor::decode(&payload[16..]) {
                return Some(anchor);
            }
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AnnexBNaluSpan {
    sc_start: usize,
    nal_start: usize,
    nal_end: usize,
}

fn find_annexb_nalus(data: &[u8]) -> Vec<AnnexBNaluSpan> {
    let mut starts: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i + 2 < data.len() {
        if data[i] == 0x00 && data[i + 1] == 0x00 {
            if data[i + 2] == 0x01 {
                starts.push((i, i + 3));
                i += 3;
                continue;
            }
            if i + 3 < data.len() && data[i + 2] == 0x00 && data[i + 3] == 0x01 {
                starts.push((i, i + 4));
                i += 4;
                continue;
            }
        }
        i += 1;
    }

    let mut nalus = Vec::with_capacity(starts.len());
    for idx in 0..starts.len() {
        let (sc_start, nal_start) = starts[idx];
        let nal_end = if idx + 1 < starts.len() {
            starts[idx + 1].0
        } else {
            data.len()
        };
        nalus.push(AnnexBNaluSpan {
            sc_start,
            nal_start,
            nal_end,
        });
    }
    nalus
}

/// Inject a Ramulus [`SeiFrameAnchor`] SEI NAL unit into an H.264 Annex-B access unit.
///
/// Placement follows H.264 access-unit ordering:
/// - immediately after SPS/PPS parameter sets when present before the first VCL slice,
/// - otherwise immediately before the first VCL slice (NAL types 1..=5),
/// - otherwise after an Access Unit Delimiter (AUD, type 9) if present,
/// - otherwise prepended to the byte stream.
pub fn inject_sei_into_annexb(annexb: &[u8], anchor: &SeiFrameAnchor) -> Vec<u8> {
    let sei_nal = build_sei_nalu(anchor);
    let nalus = find_annexb_nalus(annexb);

    let mut after_param_sets: Option<usize> = None;
    let mut before_first_vcl: Option<usize> = None;
    let mut after_aud: Option<usize> = None;

    for nalu in &nalus {
        if nalu.nal_start >= nalu.nal_end {
            continue;
        }
        let nal_type = annexb[nalu.nal_start] & 0x1F;
        match nal_type {
            1..=5 => {
                before_first_vcl = Some(nalu.sc_start);
                break;
            }
            7 | 8 | 13 | 15 => {
                after_param_sets = Some(nalu.nal_end);
            }
            9 if after_aud.is_none() => {
                after_aud = Some(nalu.nal_end);
            }
            _ => {}
        }
    }

    let insert_at = after_param_sets.or(before_first_vcl).or(after_aud).unwrap_or(0);

    let mut out = Vec::with_capacity(annexb.len() + sei_nal.len());
    out.extend_from_slice(&annexb[..insert_at]);
    out.extend_from_slice(&sei_nal);
    out.extend_from_slice(&annexb[insert_at..]);
    out
}

/// Scan an H.264 Annex-B access unit (supporting both 3-byte and 4-byte start codes)
/// and extract the first embedded Ramulus [`SeiFrameAnchor`], if present.
pub fn extract_sei_from_annexb(annexb: &[u8]) -> Option<SeiFrameAnchor> {
    for nalu in find_annexb_nalus(annexb) {
        if nalu.nal_start < nalu.nal_end {
            let bytes = &annexb[nalu.nal_start..nalu.nal_end];
            if let Some(anchor) = parse_sei_nalu(bytes) {
                return Some(anchor);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha1::{Digest, Sha1};

    #[test]
    fn frame_anchor_uuid_is_deterministic_rfc4122_v5() {
        // RFC 4122 DNS namespace: 6ba7b810-9dad-11d1-80b4-00c04fd430c8
        let dns_namespace: [u8; 16] = [
            0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8,
        ];
        let mut hasher = Sha1::new();
        hasher.update(dns_namespace);
        hasher.update(b"ramulus.dev/computer/frame-anchor-sei/v1");
        let digest = hasher.finalize();
        let mut expected = [0u8; 16];
        expected.copy_from_slice(&digest[..16]);
        expected[6] = (expected[6] & 0x0F) | 0x50; // version 5
        expected[8] = (expected[8] & 0x3F) | 0x80; // RFC 4122 variant 1

        assert_eq!(RAMULUS_FRAME_ANCHOR_SEI_UUID, expected);
        assert_eq!(RAMULUS_FRAME_ANCHOR_SEI_UUID[6] & 0xF0, 0x50);
        assert_eq!(RAMULUS_FRAME_ANCHOR_SEI_UUID[8] & 0xC0, 0x80);
    }

    #[test]
    fn anchor_little_endian_round_trip_and_length_validation() {
        let anchor = SeiFrameAnchor {
            frame_seq: 0x1122_3344,
            capture_ts_us: 0x0102_0304_0506_0708,
            geometry_epoch: 0x5566_7788,
            display_id: 0x99aa_bbcc,
            cursor_nx_q16: 0x1234,
            cursor_ny_q16: 0xabcd,
            flags: 0xef,
        };
        let encoded = anchor.encode();
        assert_eq!(encoded.len(), SEI_FRAME_ANCHOR_BYTES);
        // Verify exact little-endian byte positions
        assert_eq!(&encoded[0..4], &[0x44, 0x33, 0x22, 0x11]);
        assert_eq!(&encoded[4..12], &[0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01]);
        assert_eq!(&encoded[12..16], &[0x88, 0x77, 0x66, 0x55]);
        assert_eq!(&encoded[16..20], &[0xcc, 0xbb, 0xaa, 0x99]);
        assert_eq!(&encoded[20..22], &[0x34, 0x12]);
        assert_eq!(&encoded[22..24], &[0xcd, 0xab]);
        assert_eq!(encoded[24], 0xef);

        assert_eq!(SeiFrameAnchor::decode(&encoded), Some(anchor));
        assert_eq!(SeiFrameAnchor::decode(&encoded[..SEI_FRAME_ANCHOR_BYTES - 1]), None);
        let mut oversized = encoded.to_vec();
        oversized.push(0x00);
        assert_eq!(SeiFrameAnchor::decode(&oversized), None);
    }

    #[test]
    fn epb_escaping_handles_all_start_code_emulation_sequences_losslessly() {
        // Explicit coverage of 00 00 00, 00 00 01, 00 00 02, 00 00 03 and consecutive zero runs.
        let raw = vec![
            0x00, 0x00, 0x00, // 00 00 00 -> 00 00 03 00
            0x00, 0x00, 0x01, // 00 00 01 -> 00 00 03 01
            0x00, 0x00, 0x02, // 00 00 02 -> 00 00 03 02
            0x00, 0x00, 0x03, // 00 00 03 -> 00 00 03 03
            0x00, 0x00, 0x04, // 00 00 04 -> unchanged
            0x00, 0x00, 0x00, 0x00, 0x00, 0x01, // long run of zeros ending in 01
            0x80,
        ];
        let ebsp = rbsp_to_ebsp(&raw);
        for w in ebsp.windows(3) {
            assert!(
                w != [0x00, 0x00, 0x00] && w != [0x00, 0x00, 0x01] && w != [0x00, 0x00, 0x02],
                "EBSP must never contain start-code emulation sequence: {w:02x?}"
            );
        }
        assert_eq!(ebsp_to_rbsp(&ebsp), raw);
    }

    #[test]
    fn sei_nalu_round_trips_anchors_containing_000000_000001_000002_000003() {
        // Craft anchors whose little-endian byte streams contain every forbidden 3-byte pattern:
        // - frame_seq = 0x0000_0000 -> [00, 00, 00, 00]
        // - capture_ts_us = 0x0300_0002_0000_0100 -> LE [00, 01, 00, 00, 02, 00, 00, 03]
        // - geometry_epoch = 0x0100_0000 -> LE [00, 00, 00, 01]
        // - display_id = 0x0200_0000 -> LE [00, 00, 00, 02]
        // - cursor_nx_q16 = 0x0000, cursor_ny_q16 = 0x0003 -> LE [00, 00, 03, 00]
        // - flags = 0x00
        let anchors = [
            SeiFrameAnchor {
                frame_seq: 0x0000_0000,
                capture_ts_us: 0x0300_0002_0000_0100,
                geometry_epoch: 0x0100_0000,
                display_id: 0x0200_0000,
                cursor_nx_q16: 0x0000,
                cursor_ny_q16: 0x0003,
                flags: 0x00,
            },
            SeiFrameAnchor {
                frame_seq: 0x0100_0000,               // [00, 00, 00, 01]
                capture_ts_us: 0x0000_0000_0000_0000, // eight 0x00 bytes
                geometry_epoch: 0x0200_0000,          // [00, 00, 00, 02]
                display_id: 0x0300_0000,              // [00, 00, 00, 03]
                cursor_nx_q16: 0x0000,
                cursor_ny_q16: 0x0000,
                flags: 0x01, // preceded by [00, 00] -> [00, 00, 01]
            },
            SeiFrameAnchor {
                frame_seq: 0x0001_0000,               // [00, 00, 01, 00]
                capture_ts_us: 0x0003_0000_0002_0000, // [00, 00, 02, 00, 00, 00, 03, 00]
                geometry_epoch: 0x0000_0000,          // [00, 00, 00, 00]
                display_id: 0x0003_0000,              // [00, 00, 03, 00]
                cursor_nx_q16: 0x0000,
                cursor_ny_q16: 0x0000,
                flags: 0x03, // preceded by [00, 00] -> [00, 00, 03]
            },
        ];

        for anchor in anchors {
            let encoded = anchor.encode();
            assert!(
                encoded.windows(3).any(|w| w == [0x00, 0x00, 0x00])
                    || encoded.windows(3).any(|w| w == [0x00, 0x00, 0x01])
                    || encoded.windows(3).any(|w| w == [0x00, 0x00, 0x02])
                    || encoded.windows(3).any(|w| w == [0x00, 0x00, 0x03]),
                "test anchor should exercise EPB patterns"
            );

            let nalu = build_sei_nalu(&anchor);
            assert_eq!(&nalu[0..4], &ANNEXB_START_CODE_4);
            assert_eq!(nalu[4], SEI_NAL_HEADER);
            // Every byte after the start code + NAL header must be free of start-code emulation.
            let ebsp = &nalu[5..];
            for w in ebsp.windows(3) {
                assert!(
                    w != [0x00, 0x00, 0x00] && w != [0x00, 0x00, 0x01] && w != [0x00, 0x00, 0x02],
                    "SEI NAL payload must not emulate Annex-B start codes: {w:02x?}"
                );
            }
            // Must end with RBSP stop bit byte 0x80.
            assert_eq!(nalu.last().copied(), Some(RBSP_TRAILING_BYTE));

            assert_eq!(parse_sei_nalu(&nalu[4..]), Some(anchor));
            assert_eq!(extract_sei_from_annexb(&nalu), Some(anchor));
        }
    }

    #[test]
    fn inject_places_sei_after_sps_pps_and_before_idr_slice() {
        let mut idr = Vec::new();
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f]); // SPS (type 7)
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80]); // PPS (type 8)
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]); // IDR (type 5)

        let anchor = SeiFrameAnchor {
            frame_seq: 42,
            capture_ts_us: 1_234_567_890,
            geometry_epoch: 7,
            display_id: 1,
            cursor_nx_q16: 32_768,
            cursor_ny_q16: 16_384,
            flags: 0x03,
        };

        let injected = inject_sei_into_annexb(&idr, &anchor);
        let nal_types: Vec<u8> = find_annexb_nalus(&injected)
            .into_iter()
            .map(|n| injected[n.nal_start] & 0x1F)
            .collect();
        assert_eq!(nal_types, vec![7, 8, 6, 5]);
        assert_eq!(extract_sei_from_annexb(&injected), Some(anchor));
    }

    #[test]
    fn inject_places_sei_before_first_vcl_slice_on_p_frame_and_after_aud() {
        // P-frame with 3-byte start code
        let p_frame = vec![0x00, 0x00, 0x01, 0x41, 0x9a, 0x24, 0x01, 0x02];
        let anchor = SeiFrameAnchor {
            frame_seq: 99,
            capture_ts_us: 9_876_543,
            geometry_epoch: 2,
            display_id: 3,
            cursor_nx_q16: 1000,
            cursor_ny_q16: 2000,
            flags: 0x01,
        };
        let injected = inject_sei_into_annexb(&p_frame, &anchor);
        let nal_types: Vec<u8> = find_annexb_nalus(&injected)
            .into_iter()
            .map(|n| injected[n.nal_start] & 0x1F)
            .collect();
        assert_eq!(nal_types, vec![6, 1]);
        assert_eq!(extract_sei_from_annexb(&injected), Some(anchor));

        // AUD + P-frame: AUD stays first, SEI lands before P-slice
        let mut aud_p = vec![0x00, 0x00, 0x00, 0x01, 0x09, 0x30];
        aud_p.extend_from_slice(&p_frame);
        let injected_aud = inject_sei_into_annexb(&aud_p, &anchor);
        let aud_types: Vec<u8> = find_annexb_nalus(&injected_aud)
            .into_iter()
            .map(|n| injected_aud[n.nal_start] & 0x1F)
            .collect();
        assert_eq!(aud_types, vec![9, 6, 1]);
        assert_eq!(extract_sei_from_annexb(&injected_aud), Some(anchor));
    }

    #[test]
    fn extract_ignores_other_sei_uuids_and_handles_multi_message_sei_nalu() {
        let foreign_uuid = [0xAA; 16];
        let foreign_sei = build_user_data_unregistered_sei_nalu(&foreign_uuid, b"other-encoder-metadata");

        let anchor = SeiFrameAnchor {
            frame_seq: 777,
            capture_ts_us: 42_000_000,
            geometry_epoch: 12,
            display_id: 2,
            cursor_nx_q16: 65_535,
            cursor_ny_q16: 0,
            flags: 0x05,
        };

        // Foreign SEI NALU followed by Ramulus SEI NALU + IDR
        let mut combined = Vec::new();
        combined.extend_from_slice(&foreign_sei);
        combined.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
        assert_eq!(extract_sei_from_annexb(&combined), None);

        let with_anchor = inject_sei_into_annexb(&combined, &anchor);
        assert_eq!(extract_sei_from_annexb(&with_anchor), Some(anchor));

        // Multi-message SEI NAL unit containing a foreign message + Ramulus message in one NAL
        let mut multi_rbsp = Vec::new();
        push_sei_varint(&mut multi_rbsp, 1); // pic_timing (payloadType 1)
        push_sei_varint(&mut multi_rbsp, 4);
        multi_rbsp.extend_from_slice(&[0x00, 0x00, 0x01, 0x02]);
        push_sei_varint(&mut multi_rbsp, H264_SEI_PAYLOAD_TYPE_USER_DATA_UNREGISTERED as usize);
        push_sei_varint(&mut multi_rbsp, 16 + SEI_FRAME_ANCHOR_BYTES);
        multi_rbsp.extend_from_slice(&RAMULUS_FRAME_ANCHOR_SEI_UUID);
        multi_rbsp.extend_from_slice(&anchor.encode());
        multi_rbsp.push(RBSP_TRAILING_BYTE);

        let mut multi_nal = vec![SEI_NAL_HEADER];
        multi_nal.extend_from_slice(&rbsp_to_ebsp(&multi_rbsp));
        assert_eq!(parse_sei_nalu(&multi_nal), Some(anchor));
    }

    #[test]
    fn extract_safely_returns_none_on_truncated_or_non_sei_streams() {
        assert_eq!(extract_sei_from_annexb(&[]), None);
        assert_eq!(extract_sei_from_annexb(&[0x00, 0x00, 0x00, 0x01, 0x06]), None);
        assert_eq!(
            extract_sei_from_annexb(&[0x00, 0x00, 0x00, 0x01, 0x06, 0x05, 0xFF]),
            None
        );
        assert_eq!(
            extract_sei_from_annexb(&[0x00, 0x00, 0x00, 0x01, 0x86, 0x05, 0x29]), // forbidden_zero_bit=1
            None
        );
    }
}
