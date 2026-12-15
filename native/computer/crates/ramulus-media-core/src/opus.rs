// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Pure-Rust Opus audio encoder/decoder (`rusty-opus`, BSD-3-Clause) with
//! 20 ms framing (960 samples @ 48 kHz stereo) and DTX silence gating.
//!
//! Compresses stereo 48 kHz PCM16 (1.536 Mbps) to 48–64 kbps (~96% reduction).

use anyhow::{anyhow, Result};
use bytes::Bytes;
use rusty_opus::{Application, OpusDecoder, OpusEncoder};

pub const OPUS_SAMPLE_RATE: i32 = 48_000;
pub const OPUS_CHANNELS: usize = 2;
pub const OPUS_FRAME_SAMPLES: usize = 960; // 20 ms at 48 kHz
pub const OPUS_FRAME_PCM16_BYTES: usize = OPUS_FRAME_SAMPLES * OPUS_CHANNELS * 2; // 3,840 B
pub const DEFAULT_OPUS_BITRATE_BPS: i32 = 64_000;
pub const MIN_OPUS_BITRATE_BPS: i32 = 24_000;
pub const MAX_OPUS_BITRATE_BPS: i32 = 128_000;

/// Silence threshold (~ -65 dBFS) and hangover frames before DTX suppression.
const DTX_SILENCE_RMS: f32 = 0.00056;
const DTX_HANGOVER_FRAMES: u32 = 5;

#[derive(Debug, Clone)]
pub struct EncodedOpusFrame {
    pub data: Bytes,
    pub rtp_timestamp_48k: u32,
    pub capture_ts_us: u64,
    pub samples_per_channel: usize,
}

pub struct OpusAudioEncoder {
    encoder: OpusEncoder,
    pcm_queue: Vec<f32>,
    out_buf: Vec<u8>,
    rtp_ts: u32,
    dtx_enabled: bool,
    silent_streak: u32,
    total_pcm_bytes: u64,
    total_opus_bytes: u64,
    suppressed_frames: u64,
}

impl OpusAudioEncoder {
    pub fn new(bitrate_bps: i32, dtx_enabled: bool) -> Result<Self> {
        let mut encoder = OpusEncoder::new(OPUS_SAMPLE_RATE, OPUS_CHANNELS, Application::RestrictedLowDelay)
            .map_err(|e| anyhow!("rusty-opus init failed: {e:?}"))?;
        encoder.bitrate_bps = bitrate_bps.clamp(MIN_OPUS_BITRATE_BPS, MAX_OPUS_BITRATE_BPS);
        Ok(Self {
            encoder,
            pcm_queue: Vec::with_capacity(OPUS_FRAME_SAMPLES * OPUS_CHANNELS * 4),
            out_buf: vec![0u8; 1500],
            rtp_ts: 0,
            dtx_enabled,
            silent_streak: 0,
            total_pcm_bytes: 0,
            total_opus_bytes: 0,
            suppressed_frames: 0,
        })
    }

    pub fn set_bitrate_bps(&mut self, bitrate_bps: i32) {
        self.encoder.bitrate_bps = bitrate_bps.clamp(MIN_OPUS_BITRATE_BPS, MAX_OPUS_BITRATE_BPS);
    }

    pub fn compression_ratio(&self) -> f64 {
        if self.total_opus_bytes == 0 {
            return 0.0;
        }
        self.total_pcm_bytes as f64 / self.total_opus_bytes as f64
    }

    pub fn suppressed_frames(&self) -> u64 {
        self.suppressed_frames
    }

    /// Feed interleaved 16-bit signed LE stereo PCM (48 kHz) and emit 0..N 20ms Opus frames.
    pub fn push_pcm16_le(&mut self, pcm16: &[u8], capture_ts_us: u64) -> Result<Vec<EncodedOpusFrame>> {
        let samples = pcm16.len() / 2;
        self.pcm_queue.reserve(samples);
        for &[lo, hi] in pcm16.as_chunks::<2>().0 {
            let s = i16::from_le_bytes([lo, hi]);
            self.pcm_queue.push(f32::from(s) / 32768.0);
        }
        self.drain_frames(capture_ts_us)
    }

    /// Feed interleaved f32 stereo PCM in `[-1.0, 1.0]` (48 kHz) and emit 0..N 20ms Opus frames.
    pub fn push_f32(&mut self, pcm: &[f32], capture_ts_us: u64) -> Result<Vec<EncodedOpusFrame>> {
        self.pcm_queue.extend_from_slice(pcm);
        self.drain_frames(capture_ts_us)
    }

    /// Feed planar stereo f32 buffers (e.g. macOS ScreenCaptureKit) and emit 0..N 20ms Opus frames.
    pub fn push_planar_f32_le(
        &mut self,
        left_le: &[u8],
        right_le: &[u8],
        capture_ts_us: u64,
    ) -> Result<Vec<EncodedOpusFrame>> {
        let frames = (left_le.len() / 4).min(right_le.len() / 4);
        self.pcm_queue.reserve(frames * 2);
        for (l, r) in left_le
            .as_chunks::<4>()
            .0
            .iter()
            .zip(right_le.as_chunks::<4>().0.iter())
        {
            self.pcm_queue.push(f32::from_le_bytes(*l).clamp(-1.0, 1.0));
            self.pcm_queue.push(f32::from_le_bytes(*r).clamp(-1.0, 1.0));
        }
        self.drain_frames(capture_ts_us)
    }

    /// Feed interleaved f32 LE buffer (1 or 2 channels; mono duplicated to stereo).
    pub fn push_interleaved_f32_le(
        &mut self,
        data_le: &[u8],
        channels: usize,
        capture_ts_us: u64,
    ) -> Result<Vec<EncodedOpusFrame>> {
        let samples = data_le.len() / 4;
        if channels <= 1 {
            self.pcm_queue.reserve(samples * 2);
            for chunk in data_le.as_chunks::<4>().0 {
                let s = f32::from_le_bytes(*chunk).clamp(-1.0, 1.0);
                self.pcm_queue.push(s);
                self.pcm_queue.push(s);
            }
        } else {
            self.pcm_queue.reserve(samples);
            for chunk in data_le.as_chunks::<4>().0 {
                self.pcm_queue.push(f32::from_le_bytes(*chunk).clamp(-1.0, 1.0));
            }
        }
        self.drain_frames(capture_ts_us)
    }

    fn drain_frames(&mut self, capture_ts_us: u64) -> Result<Vec<EncodedOpusFrame>> {
        let frame_floats = OPUS_FRAME_SAMPLES * OPUS_CHANNELS;
        let mut emitted = Vec::new();
        let mut offset_idx = 0u64;

        while self.pcm_queue.len() >= frame_floats {
            let frame_slice = &self.pcm_queue[..frame_floats];
            let ts = self.rtp_ts;
            self.rtp_ts = self.rtp_ts.wrapping_add(OPUS_FRAME_SAMPLES as u32);
            self.total_pcm_bytes += OPUS_FRAME_PCM16_BYTES as u64;

            let rms = frame_rms(frame_slice);
            if self.dtx_enabled && rms < DTX_SILENCE_RMS {
                self.silent_streak = self.silent_streak.saturating_add(1);
                if self.silent_streak > DTX_HANGOVER_FRAMES {
                    self.suppressed_frames += 1;
                    self.pcm_queue.drain(..frame_floats);
                    offset_idx += 1;
                    continue;
                }
            } else {
                self.silent_streak = 0;
            }

            let len = self
                .encoder
                .encode(frame_slice, OPUS_FRAME_SAMPLES, &mut self.out_buf)
                .map_err(|e| anyhow!("rusty-opus encode failed: {e:?}"))?;
            self.total_opus_bytes += len as u64;
            emitted.push(EncodedOpusFrame {
                data: Bytes::copy_from_slice(&self.out_buf[..len]),
                rtp_timestamp_48k: ts,
                capture_ts_us: capture_ts_us.saturating_add(offset_idx * 20_000),
                samples_per_channel: OPUS_FRAME_SAMPLES,
            });
            self.pcm_queue.drain(..frame_floats);
            offset_idx += 1;
        }
        Ok(emitted)
    }
}

pub struct OpusAudioDecoder {
    decoder: OpusDecoder,
    out_f32: Vec<f32>,
}

impl OpusAudioDecoder {
    pub fn new() -> Result<Self> {
        let decoder = OpusDecoder::new(OPUS_SAMPLE_RATE, OPUS_CHANNELS)
            .map_err(|e| anyhow!("rusty-opus decoder init failed: {e:?}"))?;
        Ok(Self {
            decoder,
            out_f32: vec![0.0; OPUS_FRAME_SAMPLES * OPUS_CHANNELS],
        })
    }

    pub fn decode_to_pcm16_le(&mut self, packet: &[u8]) -> Result<Vec<u8>> {
        let decoded_samples = self
            .decoder
            .decode(packet, OPUS_FRAME_SAMPLES, &mut self.out_f32)
            .map_err(|e| anyhow!("rusty-opus decode failed: {e:?}"))?;
        let mut out = Vec::with_capacity(decoded_samples * OPUS_CHANNELS * 2);
        for &s in &self.out_f32[..decoded_samples * OPUS_CHANNELS] {
            let v = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
            out.extend_from_slice(&v.to_le_bytes());
        }
        Ok(out)
    }
}

fn frame_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f32 = samples.iter().map(|&s| s * s).sum();
    (sum_sq / samples.len() as f32).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_48khz_stereo_tone_with_over_95_pct_bandwidth_savings_and_roundtrips() {
        let mut enc = OpusAudioEncoder::new(64_000, true).expect("opus encoder");
        let mut dec = OpusAudioDecoder::new().expect("opus decoder");

        // Generate 100ms (5 frames) of 440Hz stereo sine wave in PCM16 LE
        let total_samples = OPUS_FRAME_SAMPLES * 5;
        let mut pcm16 = Vec::with_capacity(total_samples * OPUS_CHANNELS * 2);
        for i in 0..total_samples {
            let t = i as f32 / OPUS_SAMPLE_RATE as f32;
            let sample = ((2.0 * std::f32::consts::PI * 440.0 * t).sin() * 16000.0) as i16;
            pcm16.extend_from_slice(&sample.to_le_bytes());
            pcm16.extend_from_slice(&sample.to_le_bytes());
        }

        let frames = enc.push_pcm16_le(&pcm16, 1_000_000).expect("encode");
        assert_eq!(frames.len(), 5);
        let opus_bytes: usize = frames.iter().map(|f| f.data.len()).sum();
        let savings_pct = (1.0 - (opus_bytes as f64 / pcm16.len() as f64)) * 100.0;
        assert!(
            savings_pct >= 95.0,
            "expected >=95% compression (64kbps vs 1536kbps), got {savings_pct:.2}% ({opus_bytes}B vs {}B)",
            pcm16.len()
        );
        assert!(enc.compression_ratio() > 20.0);

        // Decode last frame and confirm non-silent waveform restored
        let decoded = dec.decode_to_pcm16_le(&frames[4].data).expect("decode");
        assert_eq!(decoded.len(), OPUS_FRAME_PCM16_BYTES);
        let energy: f64 = decoded
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&[lo, hi]| f64::from(i16::from_le_bytes([lo, hi])).abs())
            .sum();
        assert!(energy > 10_000.0, "decoded signal should carry sine energy");
    }

    #[test]
    fn encodes_planar_f32_screencapturekit_buffers_with_95_pct_savings() {
        let mut enc = OpusAudioEncoder::new(48_000, true).expect("opus encoder");
        let total_samples = OPUS_FRAME_SAMPLES * 4;
        let mut left = Vec::with_capacity(total_samples * 4);
        let mut right = Vec::with_capacity(total_samples * 4);
        for i in 0..total_samples {
            let t = i as f32 / OPUS_SAMPLE_RATE as f32;
            let v = (2.0 * std::f32::consts::PI * 880.0 * t).sin() * 0.5;
            left.extend_from_slice(&v.to_le_bytes());
            right.extend_from_slice(&(-v).to_le_bytes());
        }
        let frames = enc.push_planar_f32_le(&left, &right, 500_000).expect("planar encode");
        assert_eq!(frames.len(), 4);
        let opus_bytes: usize = frames.iter().map(|f| f.data.len()).sum();
        let pcm16_equiv = total_samples * OPUS_CHANNELS * 2;
        let savings_pct = (1.0 - (opus_bytes as f64 / pcm16_equiv as f64)) * 100.0;
        assert!(
            savings_pct >= 95.0,
            "48kbps Opus planar savings expected >=95%, got {savings_pct:.2}%"
        );
    }

    #[test]
    fn dtx_suppresses_sustained_silence_while_advancing_rtp_timestamps() {
        let mut enc = OpusAudioEncoder::new(64_000, true).expect("opus encoder");
        let silent = vec![0u8; OPUS_FRAME_PCM16_BYTES * 10];
        let frames = enc.push_pcm16_le(&silent, 0).expect("encode silence");
        assert_eq!(frames.len(), DTX_HANGOVER_FRAMES as usize);
        assert_eq!(enc.suppressed_frames(), 5);

        // Next non-silent frame preserves exact RTP timeline (10 * 960 = 9600)
        let mut tone = Vec::with_capacity(OPUS_FRAME_PCM16_BYTES);
        for i in 0..OPUS_FRAME_SAMPLES {
            let s = if i % 2 == 0 { 8000i16 } else { -8000i16 };
            tone.extend_from_slice(&s.to_le_bytes());
            tone.extend_from_slice(&s.to_le_bytes());
        }
        let resumed = enc.push_pcm16_le(&tone, 200_000).expect("resume");
        assert_eq!(resumed.len(), 1);
        assert_eq!(resumed[0].rtp_timestamp_48k, 10 * OPUS_FRAME_SAMPLES as u32);
    }
}
