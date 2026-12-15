// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Exact 9-byte `RelayMux` wire framing (`packages/relay-transport/src/mux.ts`)
//! and 4-byte `sid` Host session frame multiplexing (`routing.ts`).

use anyhow::{anyhow, bail, Result};
use bytes::{BufMut, Bytes, BytesMut};
use serde_json::Value;

pub const MUX_HEADER_BYTES: usize = 9;
pub const MAX_MUX_PAYLOAD_BYTES: usize = 58 * 1024;
pub const INLINE_MAX_BODY_BYTES: usize = 54 * 1024;
pub const BODY_WINDOW_BYTES: usize = 512 * 1024;
pub const CREDIT_THRESHOLD_BYTES: usize = 128 * 1024;
pub const MAX_REQUEST_BYTES: usize = 72 * 1024 * 1024;
pub const RELAY_FRAME_BYTES: usize = 65_542;
pub const RELAY_HOST_FRAME_BYTES: usize = RELAY_FRAME_BYTES + 4;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MuxFrameType {
    Head = 1,
    Data = 2,
    End = 3,
    Credit = 4,
    Reset = 5,
    Inline = 6,
    Ping = 7,
    Pong = 8,
}

impl MuxFrameType {
    pub fn from_u8(v: u8) -> Result<Self> {
        match v {
            1 => Ok(Self::Head),
            2 => Ok(Self::Data),
            3 => Ok(Self::End),
            4 => Ok(Self::Credit),
            5 => Ok(Self::Reset),
            6 => Ok(Self::Inline),
            7 => Ok(Self::Ping),
            8 => Ok(Self::Pong),
            other => bail!("unknown RelayMux frame type: {other}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MuxFrame {
    pub stream_id: u32,
    pub frame_type: MuxFrameType,
    pub payload: Bytes,
}

/// Encode a 9-byte `RelayMux` frame: `[stream_id: u32_be][type: u8][len: u32_be][payload]`.
pub fn encode_mux_frame(stream_id: u32, frame_type: MuxFrameType, payload: &[u8]) -> Result<Bytes> {
    if payload.len() > MAX_MUX_PAYLOAD_BYTES {
        bail!(
            "RelayMux frame payload {} exceeds limit {}",
            payload.len(),
            MAX_MUX_PAYLOAD_BYTES
        );
    }
    let mut buf = BytesMut::with_capacity(MUX_HEADER_BYTES + payload.len());
    buf.put_u32(stream_id);
    buf.put_u8(frame_type as u8);
    buf.put_u32(payload.len() as u32);
    buf.put_slice(payload);
    Ok(buf.freeze())
}

/// Encode a `MUX_FRAME.inline` payload: `[head_len: u16_be][head_json][body]`.
pub fn encode_inline_payload(head: &Value, body: &[u8]) -> Option<Bytes> {
    let head_bytes = serde_json::to_vec(head).ok()?;
    let head_len = u16::try_from(head_bytes.len()).ok()?;
    if 2 + head_bytes.len() + body.len() > MAX_MUX_PAYLOAD_BYTES {
        return None;
    }
    let mut buf = BytesMut::with_capacity(2 + head_bytes.len() + body.len());
    buf.put_u16(head_len);
    buf.put_slice(&head_bytes);
    buf.put_slice(body);
    Some(buf.freeze())
}

/// Decode a `MUX_FRAME.inline` payload into `(head_json, body_bytes)`.
pub fn decode_inline_payload(payload: &[u8]) -> Result<(Value, Bytes)> {
    if payload.len() < 2 {
        bail!("invalid Relay inline frame: shorter than 2 bytes");
    }
    let head_len = u16::from_be_bytes([payload[0], payload[1]]) as usize;
    if 2 + head_len > payload.len() {
        bail!("invalid Relay inline frame header length");
    }
    let head: Value = serde_json::from_slice(&payload[2..2 + head_len])
        .map_err(|e| anyhow!("invalid Relay inline JSON header: {e}"))?;
    if !head.is_object() {
        bail!("Relay inline header must be a JSON object");
    }
    let body = Bytes::copy_from_slice(&payload[2 + head_len..]);
    Ok((head, body))
}

/// Encode a 4-byte `sid` session frame matching `encodeSessionFrame` in `routing.ts`.
pub fn encode_session_frame(sid: u32, payload: &[u8]) -> Result<Vec<u8>> {
    if sid == 0 || sid > 0x7fff_ffff {
        bail!("invalid Relay session ID {sid}");
    }
    if payload.is_empty() || payload.len() > RELAY_FRAME_BYTES {
        bail!("Relay session frame payload out of bounds: {}", payload.len());
    }
    let mut out = Vec::with_capacity(4 + payload.len());
    out.extend_from_slice(&sid.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

/// Decode a 4-byte `sid` session frame matching `decodeSessionFrame` in `routing.ts`.
pub fn decode_session_frame(bytes: &[u8]) -> Option<(u32, &[u8])> {
    if bytes.len() <= 4 || bytes.len() > RELAY_HOST_FRAME_BYTES {
        return None;
    }
    let sid = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    if sid == 0 || sid > 0x7fff_ffff {
        return None;
    }
    Some((sid, &bytes[4..]))
}

/// Incremental streaming decoder for 9-byte `RelayMux` frames.
#[derive(Default)]
pub struct MuxFrameDecoder {
    buf: BytesMut,
}

impl MuxFrameDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }

    pub fn next_frame(&mut self) -> Result<Option<MuxFrame>> {
        if self.buf.len() < MUX_HEADER_BYTES {
            return Ok(None);
        }
        let stream_id = u32::from_be_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]);
        let frame_type = MuxFrameType::from_u8(self.buf[4])?;
        let length = u32::from_be_bytes([self.buf[5], self.buf[6], self.buf[7], self.buf[8]]) as usize;
        if length > MAX_MUX_PAYLOAD_BYTES {
            bail!("invalid RelayMux frame length {length}");
        }
        if self.buf.len() < MUX_HEADER_BYTES + length {
            return Ok(None);
        }
        let _ = self.buf.split_to(MUX_HEADER_BYTES);
        let payload = self.buf.split_to(length).freeze();
        Ok(Some(MuxFrame {
            stream_id,
            frame_type,
            payload,
        }))
    }
}

/// Flow-control window tracker matching `StreamCreditGate` in `mux.ts`.
#[derive(Debug, Default)]
pub struct StreamCreditWindow {
    in_flight: usize,
}

impl StreamCreditWindow {
    pub fn new() -> Self {
        Self { in_flight: 0 }
    }

    pub fn available(&self) -> usize {
        BODY_WINDOW_BYTES.saturating_sub(self.in_flight)
    }

    pub fn can_send(&self, bytes: usize) -> bool {
        self.in_flight + bytes <= BODY_WINDOW_BYTES
    }

    pub fn record_sent(&mut self, bytes: usize) {
        self.in_flight += bytes;
    }

    pub fn grant_credit(&mut self, bytes: usize) -> Result<()> {
        if bytes == 0 || bytes > self.in_flight {
            bail!("invalid RelayMux flow credit {bytes} (in_flight={})", self.in_flight);
        }
        self.in_flight -= bytes;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mux_frame_wire_layout_matches_ts_spec() {
        let wire = encode_mux_frame(7, MuxFrameType::Credit, &131072u32.to_be_bytes()).unwrap();
        assert_eq!(wire.len(), 13);
        // streamId=7 (00 00 00 07), type=4 (04), len=4 (00 00 00 04), payload=131072 (00 02 00 00)
        assert_eq!(
            &wire[..],
            &[0x00, 0x00, 0x00, 0x07, 0x04, 0x00, 0x00, 0x00, 0x04, 0x00, 0x02, 0x00, 0x00]
        );

        let mut dec = MuxFrameDecoder::new();
        dec.push(&wire[..5]);
        assert!(dec.next_frame().unwrap().is_none());
        dec.push(&wire[5..]);
        let frame = dec.next_frame().unwrap().unwrap();
        assert_eq!(frame.stream_id, 7);
        assert_eq!(frame.frame_type, MuxFrameType::Credit);
        assert_eq!(&frame.payload[..], &[0x00, 0x02, 0x00, 0x00]);
    }

    #[test]
    fn inline_and_session_frame_roundtrip() {
        let head = json!({ "status": 200, "statusText": "OK", "headers": [["content-type", "application/json"]] });
        let inline = encode_inline_payload(&head, br#"{"ok":true}"#).unwrap();
        let (dec_head, dec_body) = decode_inline_payload(&inline).unwrap();
        assert_eq!(dec_head["status"], 200);
        assert_eq!(&dec_body[..], br#"{"ok":true}"#);

        let sf = encode_session_frame(42, b"noise-record").unwrap();
        assert_eq!(&sf[..4], &[0, 0, 0, 42]);
        let (sid, body) = decode_session_frame(&sf).unwrap();
        assert_eq!(sid, 42);
        assert_eq!(body, b"noise-record");
    }
}
