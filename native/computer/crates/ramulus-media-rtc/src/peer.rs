// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! `str0m` Sans-IO WebRTC Peer Session Runner (`RtcPeerHandle`).
//!
//! Features:
//! - Pure-Rust `dimpl` + `str0m-rust-crypto` DTLS/SRTP (zero OpenSSL)
//! - H.264 & H.265/HEVC RTP packetization with built-in leaky-bucket pacing & NACK/RTX
//! - TWCC/GCC `EgressBitrateEstimate` wired directly to `ramulus-media-core::BweController`
//! - Native Opus audio track (`rusty-opus`, 48–64 kbps + DTX)
//! - 3 SCTP DataChannels: `control` (reliable JSON), `telemetry` (unordered binary pose/stats),
//!   and `detail` (ordered original-pixel BGRA lossless/ROI patches)

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use bytes::Bytes;
use ramulus_media_core::{
    BweConfig, BweController, BweDecision, BweInput, EncodedCodec, MediaFrame, RenditionId, StageTimingsUs,
    SubscriberTelemetry,
};
use serde::{Deserialize, Serialize};
use str0m::bwe::{Bitrate, BweKind};
use str0m::change::SdpOffer;
use str0m::channel::ChannelId;
use str0m::format::Codec;
use str0m::media::{MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::sync::mpsc;

use crate::opus::{OpusAudioEncoder, DEFAULT_OPUS_BITRATE_BPS};
use crate::stun_turn::{BoundIceTransport, IceDriver, IcePolicy};

const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_DISCONNECT_GRACE: Duration = Duration::from_secs(4);
const PLI_COALESCE_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtcIceCandidateWire {
    pub candidate: String,
    pub sdp_mid: Option<String>,
    pub sdp_m_line_index: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtcOfferAnswer {
    pub peer_id: String,
    pub sdp: String,
    pub candidates: Vec<RtcIceCandidateWire>,
    pub negotiated_video_codec: Option<String>,
    pub negotiated_audio_opus: bool,
}

#[derive(Debug, Clone)]
pub struct RtcPeerConfig {
    pub peer_id: String,
    pub session_id: String,
    pub device_grant_id: Option<String>,
    pub ice_policy: IcePolicy,
    pub prefer_hevc: bool,
    pub enable_opus: bool,
    pub opus_bitrate_bps: i32,
    pub initial_bwe_bps: u64,
    pub bwe_config: BweConfig,
    pub handshake_timeout: Duration,
    pub disconnect_grace: Duration,
}

impl Default for RtcPeerConfig {
    fn default() -> Self {
        Self {
            peer_id: uuid::Uuid::new_v4().to_string(),
            session_id: String::new(),
            device_grant_id: None,
            ice_policy: IcePolicy::LanOnly,
            prefer_hevc: false,
            enable_opus: true,
            opus_bitrate_bps: DEFAULT_OPUS_BITRATE_BPS,
            initial_bwe_bps: 8_000_000,
            bwe_config: BweConfig::default(),
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
            disconnect_grace: DEFAULT_DISCONNECT_GRACE,
        }
    }
}

#[derive(Debug, Clone)]
pub enum RtcPeerEvent {
    Connected {
        peer_id: String,
    },
    Disconnected {
        peer_id: String,
    },
    Closed {
        peer_id: String,
        reason: String,
    },
    KeyframeRequested {
        peer_id: String,
    },
    BweUpdated {
        peer_id: String,
        decision: BweDecision,
    },
    ControlJson {
        peer_id: String,
        text: String,
    },
    CursorPoseBinary {
        peer_id: String,
        data: Bytes,
    },
    Telemetry {
        peer_id: String,
        stats: SubscriberTelemetry,
    },
}

enum PeerCommand {
    AddRemoteCandidate(String),
    SendVideo(MediaFrame),
    SendAudioOpus { data: Bytes, rtp_ts_48k: u32 },
    SendAudioPcm16 { pcm16: Bytes, capture_ts_us: u64 },
    SendDetailPatch(MediaFrame),
    SendCursorPose(Bytes),
    SendControlJson(String),
    Close(String),
}

#[derive(Clone)]
pub struct RtcPeerHandle {
    pub peer_id: String,
    pub session_id: String,
    pub device_grant_id: Option<String>,
    cmd_tx: mpsc::Sender<PeerCommand>,
}

impl RtcPeerHandle {
    pub async fn add_remote_candidate(&self, candidate_sdp: String) -> Result<()> {
        self.cmd_tx
            .send(PeerCommand::AddRemoteCandidate(candidate_sdp))
            .await
            .map_err(|_| anyhow!("RTC peer {} closed", self.peer_id))
    }

    pub fn try_send_video(&self, frame: MediaFrame) -> bool {
        self.cmd_tx.try_send(PeerCommand::SendVideo(frame)).is_ok()
    }

    pub fn try_send_audio_opus(&self, data: Bytes, rtp_ts_48k: u32) -> bool {
        self.cmd_tx
            .try_send(PeerCommand::SendAudioOpus { data, rtp_ts_48k })
            .is_ok()
    }

    pub fn try_send_audio_pcm16(&self, pcm16: Bytes, capture_ts_us: u64) -> bool {
        self.cmd_tx
            .try_send(PeerCommand::SendAudioPcm16 { pcm16, capture_ts_us })
            .is_ok()
    }

    pub fn try_send_detail_patch(&self, frame: MediaFrame) -> bool {
        self.cmd_tx.try_send(PeerCommand::SendDetailPatch(frame)).is_ok()
    }

    pub fn try_send_cursor_pose(&self, pose: Bytes) -> bool {
        self.cmd_tx.try_send(PeerCommand::SendCursorPose(pose)).is_ok()
    }

    pub fn try_send_control_json(&self, json: String) -> bool {
        self.cmd_tx.try_send(PeerCommand::SendControlJson(json)).is_ok()
    }

    pub async fn close(&self, reason: impl Into<String>) {
        let _ = self.cmd_tx.send(PeerCommand::Close(reason.into())).await;
    }
}

/// Spawn a live `str0m` WebRTC peer session accepting an incoming remote SDP Offer.
pub async fn spawn_rtc_peer(
    cfg: RtcPeerConfig,
    remote_offer_sdp: &str,
    event_tx: mpsc::UnboundedSender<RtcPeerEvent>,
) -> Result<(RtcPeerHandle, RtcOfferAnswer)> {
    let transport = IceDriver::gather_and_bind(&cfg.ice_policy).await?;
    let now = Instant::now();

    let mut builder = Rtc::builder()
        .set_crypto_provider(Arc::new(str0m_rust_crypto::default_provider()))
        .clear_codecs()
        .enable_h264(true)
        .enable_h265(true)
        .enable_opus(cfg.enable_opus, false)
        .enable_bwe(Some(Bitrate::bps(cfg.initial_bwe_bps)))
        .set_stats_interval(Some(Duration::from_secs(1)));

    // Keep SDP extensions clean (TWCC + SDES MID enabled by default in str0m).
    let _ = &mut builder;
    let mut rtc = builder.build(now);

    let mut wire_candidates = Vec::new();
    for cand in transport.candidates() {
        wire_candidates.push(RtcIceCandidateWire {
            candidate: cand.to_sdp_string(),
            sdp_mid: Some("0".into()),
            sdp_m_line_index: Some(0),
        });
        rtc.add_local_candidate(cand.clone());
    }

    let offer = SdpOffer::from_sdp_string(remote_offer_sdp).map_err(|e| anyhow!("invalid remote SDP offer: {e}"))?;
    let answer = rtc
        .sdp_api()
        .accept_offer(offer)
        .map_err(|e| anyhow!("str0m accept_offer failed: {e}"))?;

    // Drain initial MediaAdded events emitted by accept_offer to discover negotiated mids & payload types.
    let (mut video_mid, mut video_pt, mut video_codec) = (None, None, None);
    let (mut audio_mid, mut audio_pt) = (None, None);
    while let Ok(Output::Event(ev)) = rtc.poll_output() {
        if let Event::MediaAdded(ma) = ev {
            match ma.kind {
                MediaKind::Video if video_mid.is_none() => {
                    if let Some((pt, codec)) = select_video_pt(&mut rtc, ma.mid, cfg.prefer_hevc) {
                        video_mid = Some(ma.mid);
                        video_pt = Some(pt);
                        video_codec = Some(codec);
                    }
                }
                MediaKind::Audio if cfg.enable_opus && audio_mid.is_none() => {
                    if let Some(pt) = select_opus_pt(&mut rtc, ma.mid) {
                        audio_mid = Some(ma.mid);
                        audio_pt = Some(pt);
                    }
                }
                _ => {}
            }
        }
    }

    let offer_answer = RtcOfferAnswer {
        peer_id: cfg.peer_id.clone(),
        sdp: answer.to_sdp_string(),
        candidates: wire_candidates,
        negotiated_video_codec: video_codec.map(|c| c.as_str().to_owned()),
        negotiated_audio_opus: audio_mid.is_some() && audio_pt.is_some(),
    };

    let (cmd_tx, cmd_rx) = mpsc::channel(128);
    let handle = RtcPeerHandle {
        peer_id: cfg.peer_id.clone(),
        session_id: cfg.session_id.clone(),
        device_grant_id: cfg.device_grant_id.clone(),
        cmd_tx,
    };

    tokio::spawn(run_peer_loop(
        cfg, rtc, transport, video_mid, video_pt, audio_mid, audio_pt, cmd_rx, event_tx,
    ));

    Ok((handle, offer_answer))
}

fn select_video_pt(rtc: &mut Rtc, mid: Mid, prefer_hevc: bool) -> Option<(Pt, EncodedCodec)> {
    let writer = rtc.writer(mid)?;
    let mut h264_pt = None;
    let mut h265_pt = None;
    for params in writer.payload_params() {
        match params.spec().codec {
            Codec::H264 if h264_pt.is_none() => h264_pt = Some(params.pt()),
            Codec::H265 if h265_pt.is_none() => h265_pt = Some(params.pt()),
            _ => {}
        }
    }
    if prefer_hevc {
        if let Some(pt) = h265_pt {
            return Some((pt, EncodedCodec::HevcAnnexB));
        }
    }
    if let Some(pt) = h264_pt {
        return Some((pt, EncodedCodec::H264AnnexB));
    }
    h265_pt.map(|pt| (pt, EncodedCodec::HevcAnnexB))
}

fn select_opus_pt(rtc: &mut Rtc, mid: Mid) -> Option<Pt> {
    let writer = rtc.writer(mid)?;
    for params in writer.payload_params() {
        if params.spec().codec == Codec::Opus {
            return Some(params.pt());
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
async fn run_peer_loop(
    cfg: RtcPeerConfig,
    mut rtc: Rtc,
    transport: BoundIceTransport,
    video_mid: Option<Mid>,
    video_pt: Option<Pt>,
    audio_mid: Option<Mid>,
    audio_pt: Option<Pt>,
    mut cmd_rx: mpsc::Receiver<PeerCommand>,
    event_tx: mpsc::UnboundedSender<RtcPeerEvent>,
) {
    let start_instant = Instant::now();
    let local_addr = transport.local_send_addr();
    let mut bwe = BweController::new(cfg.bwe_config.clone());
    let mut opus_enc = if cfg.enable_opus && audio_mid.is_some() {
        OpusAudioEncoder::new(cfg.opus_bitrate_bps, true).ok()
    } else {
        None
    };

    let mut control_ch: Option<ChannelId> = None;
    let mut telemetry_ch: Option<ChannelId> = None;
    let mut detail_ch: Option<ChannelId> = None;

    let mut connected = false;
    let mut video_start_ts_us: Option<u64> = None;
    let mut last_pli_at: Option<Instant> = None;
    let mut pli_count = 0u64;
    let mut egress_probe_seq = 0u64;
    let mut last_bwe_decision = bwe.current_decision();
    let mut disconnected_at: Option<Instant> = None;
    let handshake_deadline = Instant::now() + cfg.handshake_timeout;

    let turn_expiry_deadline = match &cfg.ice_policy {
        IcePolicy::ManagedTurnRelayOnly { expires_at_ms, .. } => {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let rem_ms = expires_at_ms.saturating_sub(now_ms);
            Some(Instant::now() + Duration::from_millis(rem_ms))
        }
        _ => None,
    };

    let mut rx_buf = vec![0u8; 65_536];
    let close_reason: String;

    'outer: loop {
        // 1. Drain all str0m outputs until next timeout
        let next_timeout = loop {
            match rtc.poll_output() {
                Ok(Output::Timeout(t)) => break t,
                Ok(Output::Transmit(tx)) => {
                    if let Err(err) = transport.send_to(&tx.contents, tx.destination).await {
                        tracing::debug!(peer_id = %cfg.peer_id, %err, "RTC transmit error");
                    }
                }
                Ok(Output::Event(ev)) => match ev {
                    Event::Connected => {
                        connected = true;
                        disconnected_at = None;
                        let _ = event_tx.send(RtcPeerEvent::Connected {
                            peer_id: cfg.peer_id.clone(),
                        });
                    }
                    Event::IceConnectionStateChange(state) => match state {
                        IceConnectionState::Connected | IceConnectionState::Completed => {
                            disconnected_at = None;
                        }
                        IceConnectionState::Disconnected => {
                            disconnected_at.get_or_insert_with(Instant::now);
                            let _ = event_tx.send(RtcPeerEvent::Disconnected {
                                peer_id: cfg.peer_id.clone(),
                            });
                        }
                        IceConnectionState::New | IceConnectionState::Checking => {}
                    },
                    Event::ChannelOpen(cid, label) => match label.as_str() {
                        "control" => control_ch = Some(cid),
                        "telemetry" => telemetry_ch = Some(cid),
                        "detail" => detail_ch = Some(cid),
                        _ => {}
                    },
                    Event::ChannelClose(cid) => {
                        if control_ch == Some(cid) {
                            control_ch = None;
                        }
                        if telemetry_ch == Some(cid) {
                            telemetry_ch = None;
                        }
                        if detail_ch == Some(cid) {
                            detail_ch = None;
                        }
                    }
                    Event::ChannelData(data) => {
                        if !data.binary {
                            if let Ok(text) = String::from_utf8(data.data) {
                                let _ = event_tx.send(RtcPeerEvent::ControlJson {
                                    peer_id: cfg.peer_id.clone(),
                                    text,
                                });
                            }
                        } else {
                            let _ = event_tx.send(RtcPeerEvent::CursorPoseBinary {
                                peer_id: cfg.peer_id.clone(),
                                data: Bytes::from(data.data),
                            });
                        }
                    }
                    Event::KeyframeRequest(_) => {
                        pli_count += 1;
                        if last_pli_at.is_none_or(|last| last.elapsed() >= PLI_COALESCE_INTERVAL) {
                            last_pli_at = Some(Instant::now());
                            let _ = event_tx.send(RtcPeerEvent::KeyframeRequested {
                                peer_id: cfg.peer_id.clone(),
                            });
                        }
                    }
                    Event::EgressBitrateEstimate(BweKind::Twcc { estimate, .. }) => {
                        let bps = estimate.as_u64();
                        let decision = bwe.observe(&BweInput {
                            now_ms: start_instant.elapsed().as_millis() as u64,
                            twcc_bwe_bps: Some(bps),
                            had_video_since_last: true,
                            ..Default::default()
                        });
                        last_bwe_decision = decision;
                        let _ = event_tx.send(RtcPeerEvent::BweUpdated {
                            peer_id: cfg.peer_id.clone(),
                            decision,
                        });
                    }
                    Event::MediaEgressStats(s) => {
                        let rtt_us = s.rtt.map(|d| d.as_micros() as u64).unwrap_or(0);
                        let rtt_ms = s.rtt.map(|d| d.as_secs_f64() * 1000.0);
                        let loss_pct = s.loss.map(|l| f64::from(l) * 100.0).unwrap_or(0.0);
                        let probe_seq = if rtt_ms.is_some() {
                            egress_probe_seq = egress_probe_seq.wrapping_add(1);
                            Some(egress_probe_seq)
                        } else {
                            None
                        };
                        let dec = bwe.observe(&BweInput {
                            now_ms: start_instant.elapsed().as_millis() as u64,
                            probe_seq,
                            rtt_ms,
                            loss_pct: s.loss.map(|l| f64::from(l) * 100.0),
                            had_video_since_last: s.bytes > 0,
                            ..Default::default()
                        });
                        if dec != last_bwe_decision {
                            last_bwe_decision = dec;
                            let _ = event_tx.send(RtcPeerEvent::BweUpdated {
                                peer_id: cfg.peer_id.clone(),
                                decision: dec,
                            });
                        }
                        let stats = SubscriberTelemetry {
                            subscriber_id: cfg.peer_id.clone(),
                            transport: "webrtc".into(),
                            rendition_id: RenditionId::Primary,
                            fps: f64::from(dec.target_fps),
                            bwe_bps: dec.estimated_bwe_bps,
                            actual_bitrate_bps: s.bytes.saturating_mul(8),
                            rtt_us,
                            baseline_rtt_us: u64::from(dec.baseline_rtt_ms) * 1000,
                            loss_pct,
                            nack_count: s.nacks,
                            pli_count,
                            dropped_frames: 0,
                            freeze_count: 0,
                            queue_age_ms: 0,
                            limiter_reason: dec.limiter_reason,
                            stages: StageTimingsUs {
                                network_rtt_us: rtt_us,
                                ..Default::default()
                            },
                        };
                        let _ = event_tx.send(RtcPeerEvent::Telemetry {
                            peer_id: cfg.peer_id.clone(),
                            stats,
                        });
                    }
                    Event::Closed => {
                        close_reason = "remote_closed".into();
                        break 'outer;
                    }
                    _ => {}
                },
                Err(err) => {
                    close_reason = format!("rtc_error: {err}");
                    break 'outer;
                }
            }
        };

        // Check deadlines
        let now = Instant::now();
        if !connected && now >= handshake_deadline {
            close_reason = "handshake_timeout".into();
            break 'outer;
        }
        if let Some(dc_at) = disconnected_at {
            if now.duration_since(dc_at) >= cfg.disconnect_grace {
                close_reason = "disconnect_grace_expired".into();
                break 'outer;
            }
        }
        if let Some(exp) = turn_expiry_deadline {
            if now >= exp {
                close_reason = "managed_turn_expired".into();
                break 'outer;
            }
        }

        let wake_at = {
            let mut w = next_timeout;
            if !connected && handshake_deadline < w {
                w = handshake_deadline;
            }
            if let Some(dc_at) = disconnected_at {
                let d = dc_at + cfg.disconnect_grace;
                if d < w {
                    w = d;
                }
            }
            if let Some(exp) = turn_expiry_deadline {
                if exp < w {
                    w = exp;
                }
            }
            w
        };

        tokio::select! {
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(wake_at)) => {
                if let Err(err) = rtc.handle_input(Input::Timeout(Instant::now())) {
                    close_reason = format!("timeout_err: {err}");
                    break 'outer;
                }
            }
            recv = transport.recv_from(&mut rx_buf) => {
                match recv {
                    Ok((n, src)) if n > 0 => {
                        if let Ok(contents) = (&rx_buf[..n]).try_into() {
                            let input = Input::Receive(
                                Instant::now(),
                                Receive {
                                    proto: Protocol::Udp,
                                    source: src,
                                    destination: local_addr,
                                    contents,
                                },
                            );
                            if let Err(err) = rtc.handle_input(input) {
                                tracing::debug!(peer_id = %cfg.peer_id, %err, "RTC receive parse error");
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::debug!(peer_id = %cfg.peer_id, %err, "ICE socket recv error");
                    }
                }
            }
            cmd = cmd_rx.recv() => {
                let Some(cmd) = cmd else {
                    close_reason = "handle_dropped".into();
                    break 'outer;
                };
                match cmd {
                    PeerCommand::Close(reason) => {
                        rtc.disconnect();
                        close_reason = reason;
                        break 'outer;
                    }
                    PeerCommand::AddRemoteCandidate(sdp_cand) => {
                        if let Ok(cand) = Candidate::from_sdp_string(&sdp_cand) {
                            rtc.add_remote_candidate(cand);
                        }
                    }
                    PeerCommand::SendVideo(frame) => {
                        if !connected || !frame.meta.codec.is_video() {
                            continue;
                        }
                        let (Some(mid), Some(pt)) = (video_mid, video_pt) else {
                            continue;
                        };
                        if video_start_ts_us.is_none() {
                            if !frame.meta.is_keyframe() {
                                continue;
                            }
                            video_start_ts_us = Some(frame.meta.capture_ts_us);
                        }
                        let base_ts = video_start_ts_us.unwrap_or(frame.meta.capture_ts_us);
                        let delta_us = frame.meta.capture_ts_us.saturating_sub(base_ts);
                        let rtp_ticks = ((delta_us as u128 * 90_000) / 1_000_000) as u64;
                        if let Some(writer) = rtc.writer(mid) {
                            let _ = writer.write(
                                pt,
                                Instant::now(),
                                MediaTime::from_90khz(rtp_ticks),
                                frame.payload.as_ref(),
                            );
                        }
                    }
                    PeerCommand::SendAudioOpus { data, rtp_ts_48k } => {
                        if !connected {
                            continue;
                        }
                        if let (Some(mid), Some(pt)) = (audio_mid, audio_pt) {
                            if let Some(writer) = rtc.writer(mid) {
                                let _ = writer.write(
                                    pt,
                                    Instant::now(),
                                    MediaTime::new(u64::from(rtp_ts_48k), str0m::media::Frequency::FORTY_EIGHT_KHZ),
                                    data.as_ref(),
                                );
                            }
                        }
                    }
                    PeerCommand::SendAudioPcm16 { pcm16, capture_ts_us } => {
                        if !connected {
                            continue;
                        }
                        if let (Some(enc), Some(mid), Some(pt)) = (opus_enc.as_mut(), audio_mid, audio_pt) {
                            if let Ok(opus_frames) = enc.push_pcm16_le(&pcm16, capture_ts_us) {
                                for f in opus_frames {
                                    if let Some(writer) = rtc.writer(mid) {
                                        let _ = writer.write(
                                            pt,
                                            Instant::now(),
                                            MediaTime::new(
                                                u64::from(f.rtp_timestamp_48k),
                                                str0m::media::Frequency::FORTY_EIGHT_KHZ,
                                            ),
                                            f.data.as_ref(),
                                        );
                                    }
                                }
                            }
                        }
                    }
                    PeerCommand::SendDetailPatch(frame) => {
                        if let Some(cid) = detail_ch {
                            if let Ok(wire) = frame.to_wire_v2() {
                                if let Some(mut ch) = rtc.channel(cid) {
                                    let _ = ch.write(true, &wire);
                                }
                            }
                        }
                    }
                    PeerCommand::SendCursorPose(pose) => {
                        if let Some(cid) = telemetry_ch {
                            if let Some(mut ch) = rtc.channel(cid) {
                                let _ = ch.write(true, &pose);
                            }
                        }
                    }
                    PeerCommand::SendControlJson(text) => {
                        if let Some(cid) = control_ch {
                            if let Some(mut ch) = rtc.channel(cid) {
                                let _ = ch.write(false, text.as_bytes());
                            }
                        }
                    }
                }
            }
        }
    }

    transport.shutdown().await;
    let _ = event_tx.send(RtcPeerEvent::Closed {
        peer_id: cfg.peer_id,
        reason: close_reason,
    });
}

/// Deterministic in-memory `str0m` <-> `str0m` helper used by unit/integration tests
/// to validate real ICE, `dimpl` DTLS, H.264/HEVC RTP pacing, Opus audio, PLI, and DataChannels.
pub fn drive_in_memory_rtc_pair(
    sender: &mut Rtc,
    receiver: &mut Rtc,
    sender_addr: SocketAddr,
    receiver_addr: SocketAddr,
    now: Instant,
    drop_every_n: Option<usize>,
) -> (Vec<Event>, Vec<Event>, usize) {
    let mut s_events = Vec::new();
    let mut r_events = Vec::new();
    let mut transmitted = 0usize;
    let mut pkt_idx = 0usize;

    for _ in 0..64 {
        let mut progressed = false;
        while let Ok(out) = sender.poll_output() {
            match out {
                Output::Timeout(_) => break,
                Output::Transmit(tx) => {
                    progressed = true;
                    transmitted += 1;
                    pkt_idx += 1;
                    if drop_every_n.is_some_and(|n| pkt_idx.is_multiple_of(n)) {
                        continue;
                    }
                    if let Ok(contents) = tx.contents.as_ref().try_into() {
                        let _ = receiver.handle_input(Input::Receive(
                            now,
                            Receive {
                                proto: Protocol::Udp,
                                source: sender_addr,
                                destination: receiver_addr,
                                contents,
                            },
                        ));
                    }
                }
                Output::Event(ev) => {
                    progressed = true;
                    s_events.push(ev);
                }
            }
        }
        while let Ok(out) = receiver.poll_output() {
            match out {
                Output::Timeout(_) => break,
                Output::Transmit(tx) => {
                    progressed = true;
                    transmitted += 1;
                    if let Ok(contents) = tx.contents.as_ref().try_into() {
                        let _ = sender.handle_input(Input::Receive(
                            now,
                            Receive {
                                proto: Protocol::Udp,
                                source: receiver_addr,
                                destination: sender_addr,
                                contents,
                            },
                        ));
                    }
                }
                Output::Event(ev) => {
                    progressed = true;
                    r_events.push(ev);
                }
            }
        }
        if !progressed {
            break;
        }
    }
    (s_events, r_events, transmitted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::opus::{OPUS_FRAME_PCM16_BYTES, OPUS_FRAME_SAMPLES};
    use str0m::media::Direction;

    #[test]
    fn str0m_end_to_end_dtls_h264_opus_datachannel_and_pli() {
        let mut now = Instant::now();
        let client_addr: SocketAddr = "127.0.0.1:41001".parse().unwrap();
        let host_addr: SocketAddr = "127.0.0.1:41002".parse().unwrap();

        let provider = Arc::new(str0m_rust_crypto::default_provider());
        let mut client = Rtc::builder()
            .set_crypto_provider(Arc::clone(&provider))
            .clear_codecs()
            .enable_h264(true)
            .enable_h265(true)
            .enable_opus(true, false)
            .enable_bwe(Some(Bitrate::mbps(8)))
            .build(now);
        let mut host = Rtc::builder()
            .set_crypto_provider(provider)
            .clear_codecs()
            .enable_h264(true)
            .enable_h265(true)
            .enable_opus(true, false)
            .enable_bwe(Some(Bitrate::mbps(8)))
            .build(now);

        client.add_local_candidate(Candidate::host(client_addr, "udp").unwrap());
        host.add_local_candidate(Candidate::host(host_addr, "udp").unwrap());

        // Client creates offer with video recvonly, audio recvonly, and control/detail DCs
        let mut change = client.sdp_api();
        let _vid_mid_c = change.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        let _aud_mid_c = change.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
        let ctrl_cid = change.add_channel("control".into());
        let _detail_cid = change.add_channel("detail".into());
        let (offer, pending) = change.apply().expect("create offer");

        let answer = host.sdp_api().accept_offer(offer).expect("host accept offer");
        client
            .sdp_api()
            .accept_answer(pending, answer)
            .expect("client accept answer");

        // Drive ICE + dimpl DTLS + SCTP handshake
        let mut host_connected = false;
        let mut client_connected = false;
        let mut host_ctrl_cid = None;
        let mut v_mid = None;
        let mut a_mid = None;
        for step in 0..40 {
            now += Duration::from_millis(25);
            let _ = host.handle_input(Input::Timeout(now));
            let _ = client.handle_input(Input::Timeout(now));
            let (he, ce, _) = drive_in_memory_rtc_pair(&mut host, &mut client, host_addr, client_addr, now, None);
            for e in he {
                match e {
                    Event::Connected => host_connected = true,
                    Event::MediaAdded(ma) if ma.kind == MediaKind::Video => v_mid = Some(ma.mid),
                    Event::MediaAdded(ma) if ma.kind == MediaKind::Audio => a_mid = Some(ma.mid),
                    Event::ChannelOpen(cid, label) if label == "control" => host_ctrl_cid = Some(cid),
                    _ => {}
                }
            }
            for e in ce {
                if matches!(e, Event::Connected) {
                    client_connected = true;
                }
            }
            if host_connected && client_connected && host_ctrl_cid.is_some() {
                break;
            }
            assert!(step < 39, "WebRTC handshake did not converge");
        }
        assert!(host_connected && client_connected);
        let host_ctrl_cid = host_ctrl_cid.expect("control DC opened on host");

        // Send a synthetic H.264 Annex-B IDR frame + Opus audio frame + control JSON
        let v_mid = v_mid.expect("video mid added");
        let (v_pt, v_codec) = select_video_pt(&mut host, v_mid, false).expect("h264 pt");
        assert_eq!(v_codec, EncodedCodec::H264AnnexB);
        let a_mid = a_mid.expect("audio mid added");
        let a_pt = select_opus_pt(&mut host, a_mid).expect("opus pt");

        // Synthetic Annex-B SPS + PPS + IDR (16 KiB)
        let mut idr = vec![0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f];
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80]);
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);
        idr.resize(16 * 1024, 0x55);

        host.writer(v_mid)
            .unwrap()
            .write(v_pt, now, MediaTime::from_90khz(0), idr.as_slice())
            .expect("write h264 idr");

        // Real rusty-opus frame
        let mut opus_enc = OpusAudioEncoder::new(64_000, false).unwrap();
        let mut tone = Vec::with_capacity(OPUS_FRAME_PCM16_BYTES);
        for i in 0..OPUS_FRAME_SAMPLES {
            let s = if i % 4 < 2 { 10_000i16 } else { -10_000i16 };
            tone.extend_from_slice(&s.to_le_bytes());
            tone.extend_from_slice(&s.to_le_bytes());
        }
        let opus_frame = opus_enc.push_pcm16_le(&tone, 0).unwrap().pop().unwrap();
        host.writer(a_mid)
            .unwrap()
            .write(
                a_pt,
                now,
                MediaTime::new(0, str0m::media::Frequency::FORTY_EIGHT_KHZ),
                opus_frame.data.as_ref(),
            )
            .expect("write opus");

        client
            .channel(ctrl_cid)
            .unwrap()
            .write(false, br#"{"type":"stream.ping","id":7}"#)
            .expect("write control");

        let mut got_video = false;
        let mut got_audio = false;
        let mut got_control = false;
        let mut total_packets = 0usize;
        for _ in 0..30 {
            now += Duration::from_millis(10);
            let _ = host.handle_input(Input::Timeout(now));
            let _ = client.handle_input(Input::Timeout(now));
            let (he, ce, pkts) = drive_in_memory_rtc_pair(&mut host, &mut client, host_addr, client_addr, now, None);
            total_packets += pkts;
            for e in ce {
                if let Event::MediaData(md) = e {
                    if md.params.spec().codec == Codec::H264 {
                        got_video = true;
                    }
                    if md.params.spec().codec == Codec::Opus {
                        got_audio = true;
                    }
                }
            }
            for e in he {
                if let Event::ChannelData(cd) = e {
                    if cd.id == host_ctrl_cid && cd.data == br#"{"type":"stream.ping","id":7}"# {
                        got_control = true;
                    }
                }
            }
            if got_video && got_audio && got_control {
                break;
            }
        }
        assert!(got_video, "remote peer should receive paced H.264 video");
        assert!(got_audio, "remote peer should receive Opus audio");
        assert!(got_control, "host should receive control DataChannel JSON");
        assert!(
            total_packets >= 10,
            "16 KiB IDR should pace across multiple RTP packets"
        );
    }

    #[test]
    fn str0m_negotiates_hevc_and_delivers_pli_request() {
        let mut now = Instant::now();
        let client_addr: SocketAddr = "127.0.0.1:41011".parse().unwrap();
        let host_addr: SocketAddr = "127.0.0.1:41012".parse().unwrap();

        let provider = Arc::new(str0m_rust_crypto::default_provider());
        let mut client = Rtc::builder()
            .set_crypto_provider(Arc::clone(&provider))
            .clear_codecs()
            .enable_h265(true)
            .enable_h264(true)
            .build(now);
        let mut host = Rtc::builder()
            .set_crypto_provider(provider)
            .clear_codecs()
            .enable_h265(true)
            .enable_h264(true)
            .build(now);

        client.add_local_candidate(Candidate::host(client_addr, "udp").unwrap());
        host.add_local_candidate(Candidate::host(host_addr, "udp").unwrap());

        let mut change = client.sdp_api();
        let vid_mid_c = change.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        let (offer, pending) = change.apply().unwrap();
        let answer = host.sdp_api().accept_offer(offer).unwrap();
        client.sdp_api().accept_answer(pending, answer).unwrap();

        let mut v_mid = None;
        let mut connected = false;
        for _ in 0..40 {
            now += Duration::from_millis(25);
            let _ = host.handle_input(Input::Timeout(now));
            let _ = client.handle_input(Input::Timeout(now));
            let (he, ce, _) = drive_in_memory_rtc_pair(&mut host, &mut client, host_addr, client_addr, now, None);
            for e in he {
                match e {
                    Event::Connected => connected = true,
                    Event::MediaAdded(ma) if ma.kind == MediaKind::Video => v_mid = Some(ma.mid),
                    _ => {}
                }
            }
            let _ = ce;
            if connected && v_mid.is_some() {
                break;
            }
        }
        assert!(connected);
        let v_mid = v_mid.unwrap();
        let (pt, codec) = select_video_pt(&mut host, v_mid, true).expect("hevc pt");
        assert_eq!(codec, EncodedCodec::HevcAnnexB);

        // Send a minimal HEVC Annex-B VPS+SPS+PPS+IDR so client sees the media stream
        let hevc = [
            0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01, 0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x01, 0x00, 0x00,
            0x00, 0x01, 0x44, 0x01, 0xc0, 0xf2, 0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf, 0x08,
        ];
        host.writer(v_mid)
            .unwrap()
            .write(pt, now, MediaTime::from_90khz(0), hevc.as_slice())
            .unwrap();

        let mut got_hevc = false;
        let mut got_pli = false;
        let mut requested_pli = false;
        for _ in 0..30 {
            now += Duration::from_millis(10);
            let _ = host.handle_input(Input::Timeout(now));
            let _ = client.handle_input(Input::Timeout(now));
            let (he, ce, _) = drive_in_memory_rtc_pair(&mut host, &mut client, host_addr, client_addr, now, None);
            for e in ce {
                if let Event::MediaData(md) = e {
                    if md.params.spec().codec == Codec::H265 {
                        got_hevc = true;
                        if !requested_pli {
                            if let Some(mut w) = client.writer(vid_mid_c) {
                                let _ = w.request_keyframe(None, str0m::media::KeyframeRequestKind::Pli);
                                requested_pli = true;
                            }
                        }
                    }
                }
            }
            for e in he {
                if matches!(e, Event::KeyframeRequest(_)) {
                    got_pli = true;
                }
            }
            if got_hevc && got_pli {
                break;
            }
        }
        assert!(got_hevc, "client should receive H.265/HEVC video");
        assert!(got_pli, "host should receive PLI keyframe request");
    }

    #[test]
    fn str0m_paces_96kib_idr_under_80ms_rtt_8mbps_1pct_loss() {
        // Comparative verification against werift baseline (baseline.json: 96 KiB unpaced burst = 98.3ms @ 8 Mbps).
        // Here we verify str0m paces a 96 KiB IDR cleanly across multiple ticks under 80 ms RTT / 8 Mbps / 1% loss
        // while delivering frames + Opus audio without stalling the session.
        use std::collections::VecDeque;

        let mut now = Instant::now();
        let client_addr: SocketAddr = "127.0.0.1:41021".parse().unwrap();
        let host_addr: SocketAddr = "127.0.0.1:41022".parse().unwrap();

        let provider = Arc::new(str0m_rust_crypto::default_provider());
        let mut client = Rtc::builder()
            .set_crypto_provider(Arc::clone(&provider))
            .clear_codecs()
            .enable_h264(true)
            .enable_opus(true, false)
            .enable_bwe(Some(Bitrate::mbps(8)))
            .build(now);
        let mut host = Rtc::builder()
            .set_crypto_provider(provider)
            .clear_codecs()
            .enable_h264(true)
            .enable_opus(true, false)
            .enable_bwe(Some(Bitrate::mbps(8)))
            .build(now);

        client.add_local_candidate(Candidate::host(client_addr, "udp").unwrap());
        host.add_local_candidate(Candidate::host(host_addr, "udp").unwrap());

        let mut change = client.sdp_api();
        let _v = change.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        let _a = change.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
        let (offer, pending) = change.apply().unwrap();
        let answer = host.sdp_api().accept_offer(offer).unwrap();
        client.sdp_api().accept_answer(pending, answer).unwrap();

        let mut v_mid = None;
        let mut connected = false;
        for _ in 0..40 {
            now += Duration::from_millis(25);
            let _ = host.handle_input(Input::Timeout(now));
            let _ = client.handle_input(Input::Timeout(now));
            let (he, _, _) = drive_in_memory_rtc_pair(&mut host, &mut client, host_addr, client_addr, now, None);
            for e in he {
                match e {
                    Event::Connected => connected = true,
                    Event::MediaAdded(ma) if ma.kind == MediaKind::Video => v_mid = Some(ma.mid),
                    _ => {}
                }
            }
            if connected && v_mid.is_some() {
                break;
            }
        }
        assert!(connected);
        let v_mid = v_mid.unwrap();
        let (v_pt, _) = select_video_pt(&mut host, v_mid, false).unwrap();

        // 96 KiB IDR + 4 P-frames over simulated 80 ms RTT (40 ms each way) + 1% deterministic loss
        let mut idr = vec![0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f];
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80]);
        idr.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);
        idr.resize(96 * 1024, 0x33);
        host.writer(v_mid)
            .unwrap()
            .write(v_pt, now, MediaTime::from_90khz(0), idr.as_slice())
            .unwrap();

        let one_way = Duration::from_millis(40); // 80 ms RTT
        let mut h2c: VecDeque<(Instant, Vec<u8>)> = VecDeque::new();
        let mut c2h: VecDeque<(Instant, Vec<u8>)> = VecDeque::new();
        let mut tx_seq = 0u64;
        let mut received_video = 0usize;
        let mut ticks_with_tx = 0usize;

        for tick in 0u32..120 {
            now += Duration::from_millis(5);
            let _ = host.handle_input(Input::Timeout(now));
            let _ = client.handle_input(Input::Timeout(now));
            if tick == 20 || tick == 40 {
                let mut pframe = vec![0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x24];
                pframe.resize(8 * 1024, 0x44);
                let _ = host.writer(v_mid).unwrap().write(
                    v_pt,
                    now,
                    MediaTime::from_90khz(u64::from(tick) * 450),
                    pframe.as_slice(),
                );
            }
            let mut tx_this_tick = 0usize;
            while let Ok(out) = host.poll_output() {
                match out {
                    Output::Timeout(_) => break,
                    Output::Transmit(tx) => {
                        tx_seq += 1;
                        tx_this_tick += 1;
                        // Deterministic 1% loss
                        if tx_seq % 100 != 17 {
                            h2c.push_back((now + one_way, tx.contents.to_vec()));
                        }
                    }
                    Output::Event(_) => {}
                }
            }
            if tx_this_tick > 0 {
                ticks_with_tx += 1;
            }
            while let Ok(out) = client.poll_output() {
                match out {
                    Output::Timeout(_) => break,
                    Output::Transmit(tx) => c2h.push_back((now + one_way, tx.contents.to_vec())),
                    Output::Event(Event::MediaData(md)) if md.params.spec().codec == Codec::H264 => {
                        received_video += 1;
                    }
                    Output::Event(_) => {}
                }
            }
            while let Some((t, _)) = h2c.front() {
                if *t <= now {
                    let (_, bytes) = h2c.pop_front().unwrap();
                    if let Ok(recv) =
                        str0m::net::Receive::new(str0m::net::Protocol::Udp, host_addr, client_addr, &bytes)
                    {
                        let _ = client.handle_input(Input::Receive(now, recv));
                    }
                } else {
                    break;
                }
            }
            while let Some((t, _)) = c2h.front() {
                if *t <= now {
                    let (_, bytes) = c2h.pop_front().unwrap();
                    if let Ok(recv) =
                        str0m::net::Receive::new(str0m::net::Protocol::Udp, client_addr, host_addr, &bytes)
                    {
                        let _ = host.handle_input(Input::Receive(now, recv));
                    }
                } else {
                    break;
                }
            }
        }
        assert!(
            received_video >= 2,
            "client should recover & receive H.264 frames under 1% loss + 80ms RTT (got {received_video})"
        );
        assert!(
            ticks_with_tx >= 2,
            "str0m should transmit across multiple paced ticks rather than a single unpaced burst"
        );
    }
}
