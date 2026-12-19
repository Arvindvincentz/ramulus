// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Independent PCM16 WAVs, with sample zero at the first captured screen frame.
//! The microphone runs at the device rate, not necessarily the system audio rate.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::os::unix::fs::FileExt;

use anyhow::{anyhow, ensure, Result};
use screencapturekit::prelude::{CMSampleBuffer, CMSampleBufferExt};
use serde_json::json;

pub(super) struct Track {
    out: BufWriter<File>,
    rate: u32,
    channels: u16,
    frames: u64,
    padded: u64,
    first_offset: Option<f64>,
    microphone: bool,
}

impl Track {
    pub fn new(file: File, microphone: bool) -> Result<Self> {
        let mut out = BufWriter::new(file);
        out.write_all(&[0; 44])?;
        Ok(Self {
            out,
            rate: 0,
            channels: 0,
            frames: 0,
            padded: 0,
            first_offset: None,
            microphone,
        })
    }

    pub fn started(&self) -> bool {
        self.first_offset.is_some()
    }

    pub fn push(&mut self, sample: &CMSampleBuffer, origin: f64) -> Result<()> {
        let pts = sample
            .presentation_timestamp()
            .as_seconds()
            .filter(|ts| ts.is_finite())
            .ok_or_else(|| anyhow!("invalid audio timestamp"))?;
        let fmt = sample
            .format_description()
            .ok_or_else(|| anyhow!("missing audio format"))?;
        ensure!(fmt.is_pcm() && !fmt.audio_is_big_endian(), "expected little-endian PCM");
        let rate = fmt.audio_sample_rate().unwrap_or(0.0).round() as u32;
        let channels = fmt.audio_channel_count().unwrap_or(0);
        ensure!(
            (8_000..=192_000).contains(&rate) && (1..=2).contains(&channels),
            "unsupported audio sample rate or channel count"
        );
        let float = fmt.audio_is_float();
        let bits = fmt.audio_bits_per_channel().unwrap_or(0);
        ensure!(
            (float && bits == 32) || (!float && bits == 16 && fmt.audio_format_flags().unwrap_or(0) & 4 != 0),
            "unsupported PCM format"
        );
        let data = sample
            .audio_buffer_list()
            .ok_or_else(|| anyhow!("empty audio buffer"))?;
        let n = data.num_buffers();
        let count = usize::try_from(sample.num_samples())?;
        let channels = channels as usize;
        ensure!(n == 1 || n == channels, "invalid audio plane count");
        ensure!(count <= rate as usize * 2, "oversized audio packet");
        let mut pcm = vec![0u8; count * channels * 2];
        let bytes = (bits / 8) as usize;
        for plane in 0..n {
            let b = data.get(plane).ok_or_else(|| anyhow!("missing PCM plane"))?;
            let samples = count * channels / n;
            ensure!(
                b.number_channels as usize == channels / n && b.data().len() == samples * bytes,
                "unexpected PCM buffer length"
            );
            for (i, chunk) in b.data().chunks_exact(bytes).enumerate() {
                let j = (i * n + plane) * 2;
                if float {
                    let v = f32::from_le_bytes(chunk.try_into()?);
                    pcm[j..j + 2].copy_from_slice(&((v.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
                } else {
                    pcm[j..j + 2].copy_from_slice(chunk);
                }
            }
        }
        self.append(pts - origin, rate, channels as u16, &pcm)
    }

    fn append(&mut self, offset: f64, rate: u32, channels: u16, packet: &[u8]) -> Result<()> {
        if self.rate == 0 {
            self.rate = rate;
            self.channels = channels;
        }
        ensure!(rate == self.rate && channels == self.channels, "audio format changed");
        let stride = 2 * usize::from(channels);
        let frame = (offset * f64::from(rate)).round() as i64;
        let delta = frame.saturating_sub(self.frames as i64);
        ensure!(delta.unsigned_abs() < u64::from(rate) * 5, "discontinuous audio clock");
        let skip = delta.min(0).unsigned_abs() as usize * stride;
        if packet.len() <= skip {
            return Ok(());
        }
        self.first_offset.get_or_insert(offset);
        let gap = delta.max(0) as u64;
        let next = self.frames + gap + ((packet.len() - skip) / stride) as u64;
        ensure!(
            next * stride as u64 <= u64::from(u32::MAX) - 36,
            "WAV capacity exceeded"
        );
        if gap > 0 {
            if self.microphone && self.frames > 0 {
                ensure!(gap < u64::from(rate) / 2, "microphone sample gap");
            }
            self.out.write_all(&vec![0; gap as usize * stride])?;
            self.padded += gap;
        }
        self.out.write_all(&packet[skip..])?;
        let checkpoint = self.frames == 0 || next / u64::from(rate) != self.frames / u64::from(rate);
        self.frames = next;
        if checkpoint {
            self.write_header()?;
        }
        Ok(())
    }

    fn write_header(&mut self) -> Result<()> {
        let bytes_per_frame = self.channels * 2;
        let len = u32::try_from(self.frames * u64::from(bytes_per_frame))?;
        let mut header = [0u8; 44];
        header[..4].copy_from_slice(b"RIFF");
        header[4..8].copy_from_slice(&(36 + len).to_le_bytes());
        header[8..22].copy_from_slice(b"WAVEfmt \x10\x00\x00\x00\x01\x00");
        header[22..24].copy_from_slice(&self.channels.to_le_bytes());
        header[24..28].copy_from_slice(&self.rate.to_le_bytes());
        header[28..32].copy_from_slice(&(self.rate * u32::from(bytes_per_frame)).to_le_bytes());
        header[32..34].copy_from_slice(&bytes_per_frame.to_le_bytes());
        header[34..36].copy_from_slice(&16u16.to_le_bytes());
        header[36..40].copy_from_slice(b"data");
        header[40..44].copy_from_slice(&len.to_le_bytes());
        self.out.flush()?;
        self.out.get_ref().write_all_at(&header, 0)?;
        Ok(())
    }

    pub fn finish(mut self, duration: f64) -> Result<serde_json::Value> {
        let offset = self.first_offset.ok_or_else(|| anyhow!("missing requested audio"))?;
        self.write_header()?;
        self.out.get_ref().sync_all()?;
        ensure!(
            !self.microphone || self.frames as f64 / f64::from(self.rate) + 0.5 >= duration,
            "microphone stopped before the end of the recording"
        );
        Ok(
            json!({"sampleRate":self.rate,"channels":self.channels,"frames":self.frames,
            "firstSampleOffsetMs":offset * 1000.0,"paddedFrames":self.padded}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoints_playable_pcm_without_moving_the_append_position() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("system.wav");
        let mut track = Track::new(File::create(&path).unwrap(), false).unwrap();
        for (index, expected) in [96_000, 192_000, 192_000, 384_000, 384_000].into_iter().enumerate() {
            track.append(index as f64 / 2.0, 48_000, 2, &[3; 96_000]).unwrap();
            let wav = std::fs::read(&path).unwrap();
            let bytes = u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize;
            assert_eq!(bytes, expected);
            assert_eq!(&wav[..4], b"RIFF");
            assert!(wav[44..44 + bytes].iter().all(|byte| *byte == 3));
        }
        track.finish(2.5).unwrap();
        assert_eq!(std::fs::metadata(path).unwrap().len(), 480_044);
    }

    #[test]
    fn clips_negative_offsets_and_overlaps_and_preserves_gaps() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mic.wav");
        let mut track = Track::new(File::create(&path).unwrap(), true).unwrap();
        track.append(-0.001, 1000, 1, &[0, 0, 1, 0, 2, 0]).unwrap();
        track.append(0.001, 1000, 1, &[2, 0, 3, 0]).unwrap();
        track.append(0.005, 1000, 1, &[6, 0]).unwrap();
        let stats = track.finish(0.006).unwrap();
        assert_eq!(stats["frames"], 6);
        assert_eq!(stats["paddedFrames"], 2);
        let wav = std::fs::read(path).unwrap();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[40..44], &12u32.to_le_bytes());
        assert_eq!(&wav[44..], &[1, 0, 2, 0, 3, 0, 0, 0, 0, 0, 6, 0]);
    }

    #[test]
    fn rejects_clock_jumps_format_changes_and_device_loss() {
        let mut track = Track::new(tempfile::tempfile().unwrap(), true).unwrap();
        track.append(0.0, 48_000, 1, &[0, 0]).unwrap();
        assert!(track.append(1.0, 48_000, 1, &[1, 1]).is_err());
        assert!(track.append(0.01, 44_100, 1, &[1, 1]).is_err());
        assert!(track.append(9999.0, 48_000, 1, &[1, 1]).is_err());
        assert!(track.finish(2.0).is_err());
    }
}
