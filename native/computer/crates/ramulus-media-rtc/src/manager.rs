// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Session-scoped WebRTC Peer Manager (`RtcMediaManager`).
//!
//! Connects zero-copy `MediaSubscription` feeds directly from `ramulus-media-core`
//! into live `str0m` peers, supporting instant session/device revocation and
//! forwarding control/telemetry/BWE events back to the daemon IPC bridge.

use std::collections::HashMap;
use std::sync::Arc;

use anyhow::{anyhow, Result};
use bytes::Bytes;
use ramulus_media_core::{EncodedCodec, MediaSubscription};
use tokio::sync::{mpsc, Mutex};

use crate::peer::{spawn_rtc_peer, RtcOfferAnswer, RtcPeerConfig, RtcPeerEvent, RtcPeerHandle};

struct ManagedPeer {
    handle: RtcPeerHandle,
    pump_task: tokio::task::JoinHandle<()>,
}

pub struct RtcMediaManager {
    peers: Arc<Mutex<HashMap<String, ManagedPeer>>>,
    events_tx: mpsc::UnboundedSender<RtcPeerEvent>,
}

impl RtcMediaManager {
    pub fn new() -> (Self, mpsc::UnboundedReceiver<RtcPeerEvent>) {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        (
            Self {
                peers: Arc::new(Mutex::new(HashMap::new())),
                events_tx,
            },
            events_rx,
        )
    }

    pub async fn accept_offer(
        &self,
        cfg: RtcPeerConfig,
        remote_offer_sdp: &str,
        mut subscription: MediaSubscription,
    ) -> Result<RtcOfferAnswer> {
        let (handle, answer) = spawn_rtc_peer(cfg, remote_offer_sdp, self.events_tx.clone()).await?;
        let peer_id = handle.peer_id.clone();
        let pump_handle = handle.clone();
        let peers_ref = Arc::clone(&self.peers);
        let cleanup_id = peer_id.clone();

        let pump_task = tokio::spawn(async move {
            while let Some(frame) = subscription.recv().await {
                let ok = if frame.meta.codec.is_video() {
                    pump_handle.try_send_video(frame)
                } else if frame.meta.codec == EncodedCodec::AudioOpus {
                    let ts_48k = ((frame.meta.capture_ts_us as u128 * 48_000) / 1_000_000) as u32;
                    pump_handle.try_send_audio_opus(frame.payload, ts_48k)
                } else if frame.meta.codec == EncodedCodec::AudioPcm16 {
                    // Legacy PCM16 units carry a 16-byte audio metadata prefix before raw samples.
                    let pcm = if frame.payload.len() > 16 {
                        frame.payload.slice(16..)
                    } else {
                        frame.payload
                    };
                    pump_handle.try_send_audio_pcm16(pcm, frame.meta.capture_ts_us)
                } else if frame.meta.is_lossless_refresh() || frame.meta.is_roi_refresh() {
                    pump_handle.try_send_detail_patch(frame)
                } else {
                    true
                };
                if !ok {
                    // Peer channel full or closed; video recovery handled via PLI/keyframe.
                }
            }
            peers_ref.lock().await.remove(&cleanup_id);
        });

        self.peers
            .lock()
            .await
            .insert(peer_id, ManagedPeer { handle, pump_task });
        Ok(answer)
    }

    pub async fn add_ice_candidate(&self, peer_id: &str, candidate: String) -> Result<()> {
        let handle = self
            .peers
            .lock()
            .await
            .get(peer_id)
            .map(|p| p.handle.clone())
            .ok_or_else(|| anyhow!("unknown RTC peer_id: {peer_id}"))?;
        handle.add_remote_candidate(candidate).await
    }

    pub async fn send_control_json(&self, peer_id: &str, json: String) -> Result<()> {
        let handle = self
            .peers
            .lock()
            .await
            .get(peer_id)
            .map(|p| p.handle.clone())
            .ok_or_else(|| anyhow!("unknown RTC peer_id: {peer_id}"))?;
        let _ = handle.try_send_control_json(json);
        Ok(())
    }

    pub async fn broadcast_cursor_pose(&self, session_id: &str, pose: Bytes) {
        let guard = self.peers.lock().await;
        for peer in guard.values() {
            if peer.handle.session_id == session_id {
                let _ = peer.handle.try_send_cursor_pose(pose.clone());
            }
        }
    }

    pub async fn close_peer(&self, peer_id: &str, reason: &str) -> bool {
        let removed = self.peers.lock().await.remove(peer_id);
        if let Some(peer) = removed {
            peer.pump_task.abort();
            peer.handle.close(reason).await;
            true
        } else {
            false
        }
    }

    pub async fn close_session(&self, session_id: &str, reason: &str) -> usize {
        let to_close: Vec<ManagedPeer> = {
            let mut guard = self.peers.lock().await;
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, p)| p.handle.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        let count = to_close.len();
        for peer in to_close {
            peer.pump_task.abort();
            peer.handle.close(reason).await;
        }
        count
    }

    pub async fn revoke_device(&self, device_grant_id: &str) -> usize {
        let to_close: Vec<ManagedPeer> = {
            let mut guard = self.peers.lock().await;
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, p)| p.handle.device_grant_id.as_deref() == Some(device_grant_id))
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        let count = to_close.len();
        for peer in to_close {
            peer.pump_task.abort();
            peer.handle.close("device_grant_revoked").await;
        }
        count
    }

    pub async fn active_peer_count(&self) -> usize {
        self.peers.lock().await.len()
    }

    pub async fn close_all(&self) {
        let all: Vec<ManagedPeer> = self.peers.lock().await.drain().map(|(_, p)| p).collect();
        for peer in all {
            peer.pump_task.abort();
            peer.handle.close("shutdown").await;
        }
    }
}
