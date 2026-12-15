// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Session-scoped Browser Media Manager unifying:
//! - `headless_cdp`: direct CDP `Page.screencastFrame` in Rust
//! - `desktop_bridge`: Electron `webContents.beginFrameSubscription` dirty-frame ingest
//! - `virtual_display_cdp`: native OS window capture binding

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use anyhow::{anyhow, Result};
use ramulus_media_core::{MediaSubscription, RenditionId, SubscriberCapabilities, SubscriberHub};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::cdp::{
    build_browser_media_frame, spawn_cdp_screencast, BrowserFrameInput, CdpScreencastConfig, CdpScreencastHandle,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum BrowserMediaOpenParams {
    HeadlessCdp {
        session_id: String,
        #[serde(flatten)]
        cdp: CdpScreencastConfig,
    },
    DesktopIngest {
        session_id: String,
    },
    VirtualDisplay {
        session_id: String,
        native_stream_id: String,
    },
}

struct ManagedBrowserMedia {
    hub: Arc<SubscriberHub>,
    frame_seq: Arc<AtomicU32>,
    generation: Arc<AtomicU32>,
    cdp: Option<CdpScreencastHandle>,
    native_stream_id: Option<String>,
}

#[derive(Default)]
pub struct BrowserMediaManager {
    sessions: Mutex<HashMap<String, ManagedBrowserMedia>>,
}

impl BrowserMediaManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn open(&self, params: BrowserMediaOpenParams) -> Result<String> {
        let hub = Arc::new(SubscriberHub::new());
        let frame_seq = Arc::new(AtomicU32::new(1));
        let generation = Arc::new(AtomicU32::new(1));

        let (session_id, cdp, native_stream_id) = match params {
            BrowserMediaOpenParams::HeadlessCdp { session_id, cdp } => {
                let handle =
                    spawn_cdp_screencast(cdp, Arc::clone(&hub), Arc::clone(&frame_seq), Arc::clone(&generation));
                (session_id, Some(handle), None)
            }
            BrowserMediaOpenParams::DesktopIngest { session_id } => (session_id, None, None),
            BrowserMediaOpenParams::VirtualDisplay {
                session_id,
                native_stream_id,
            } => (session_id, None, Some(native_stream_id)),
        };

        let mut guard = self.sessions.lock().await;
        if let Some(old) = guard.remove(&session_id) {
            if let Some(h) = old.cdp {
                h.stop();
            }
        }
        guard.insert(
            session_id.clone(),
            ManagedBrowserMedia {
                hub,
                frame_seq,
                generation,
                cdp,
                native_stream_id,
            },
        );
        Ok(session_id)
    }

    pub async fn reconfigure_cdp(&self, session_id: &str, cfg: CdpScreencastConfig) -> Result<()> {
        let guard = self.sessions.lock().await;
        let entry = guard
            .get(session_id)
            .ok_or_else(|| anyhow!("unknown browser media session: {session_id}"))?;
        let Some(ref cdp) = entry.cdp else {
            return Ok(());
        };
        cdp.reconfigure(cfg).await
    }

    /// Push a dirty frame from Electron `webContents.beginFrameSubscription` into the unified `SubscriberHub`.
    pub async fn ingest_desktop_frame(&self, session_id: &str, input: BrowserFrameInput) -> Result<()> {
        let (hub, seq, gen) = {
            let guard = self.sessions.lock().await;
            let entry = guard
                .get(session_id)
                .ok_or_else(|| anyhow!("unknown browser media session: {session_id}"))?;
            (
                Arc::clone(&entry.hub),
                entry.frame_seq.fetch_add(1, Ordering::Relaxed),
                entry.generation.load(Ordering::Acquire),
            )
        };
        let frame = build_browser_media_frame(input, seq, gen)?;
        hub.dispatch(&frame);
        Ok(())
    }

    pub async fn subscribe(
        &self,
        session_id: &str,
        caps: SubscriberCapabilities,
        device_grant_id: Option<String>,
    ) -> Result<MediaSubscription> {
        let guard = self.sessions.lock().await;
        let entry = guard
            .get(session_id)
            .ok_or_else(|| anyhow!("unknown browser media session: {session_id}"))?;
        Ok(entry.hub.subscribe(caps, device_grant_id, RenditionId::Primary))
    }

    pub async fn native_stream_id(&self, session_id: &str) -> Option<String> {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .and_then(|e| e.native_stream_id.clone())
    }

    pub async fn close(&self, session_id: &str) -> bool {
        let removed = self.sessions.lock().await.remove(session_id);
        if let Some(entry) = removed {
            if let Some(h) = entry.cdp {
                h.stop();
            }
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use futures_util::{SinkExt, StreamExt};
    use ramulus_media_core::{EncodedCodec, SourceKind};
    use serde_json::json;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message;

    #[tokio::test]
    async fn cdp_screencast_decodes_base64_once_extracts_true_sof_dims_and_acks_decoupled() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        // Synthetic minimal JPEG 1600x900
        let jpeg = vec![
            0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x03, 0x84, 0x06, 0x40, 0x01, 0x01, 0x11, 0x00, 0xFF, 0xD9,
        ];
        let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(&jpeg);

        let (ack_tx, mut ack_rx) = tokio::sync::mpsc::channel::<i64>(4);
        let server_task = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(sock).await.unwrap();
            let (mut tx, mut rx) = ws.split();
            // Expect Page.startScreencast
            let start = rx.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(start.contains("Page.startScreencast"));
            // Send screencast frame with CSS viewport 1280x720 (distinct from 1600x900 JPEG!)
            let ev = json!({
                "method": "Page.screencastFrame",
                "params": {
                    "data": jpeg_b64,
                    "sessionId": 42,
                    "metadata": {
                        "deviceWidth": 1280,
                        "deviceHeight": 720,
                        "scrollOffsetX": 10,
                        "scrollOffsetY": 240,
                        "pageScaleFactor": 1.25
                    }
                }
            });
            tx.send(Message::Text(ev.to_string())).await.unwrap();

            // Expect Page.screencastFrameAck(sessionId: 42)
            while let Some(Ok(msg)) = rx.next().await {
                if let Message::Text(t) = msg {
                    if t.contains("Page.screencastFrameAck") {
                        let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                        let sid = v["params"]["sessionId"].as_i64().unwrap();
                        let _ = ack_tx.send(sid).await;
                        break;
                    }
                }
            }
        });

        let mgr = BrowserMediaManager::new();
        mgr.open(BrowserMediaOpenParams::HeadlessCdp {
            session_id: "br-1".into(),
            cdp: CdpScreencastConfig {
                cdp_ws_url: format!("ws://{addr}"),
                quality: 80,
                max_width: 1440,
                max_height: 900,
                every_nth_frame: 1,
            },
        })
        .await
        .unwrap();

        let mut sub = mgr
            .subscribe("br-1", SubscriberCapabilities::default(), None)
            .await
            .unwrap();

        let frame = tokio::time::timeout(std::time::Duration::from_secs(2), sub.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame.meta.source_kind, SourceKind::BrowserCdp);
        assert_eq!(frame.meta.codec, EncodedCodec::Jpeg);
        assert_eq!((frame.meta.width, frame.meta.height), (1600, 900));
        assert_eq!((frame.meta.viewport_w, frame.meta.viewport_h), (1280, 720));
        assert_eq!((frame.meta.scroll_x, frame.meta.scroll_y), (10, 240));
        assert_eq!(frame.meta.zoom_x1000, 1250); // 1.25 * 1000
        assert_eq!(frame.payload.as_ref(), jpeg.as_slice());

        let acked = tokio::time::timeout(std::time::Duration::from_secs(2), ack_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(acked, 42);

        assert!(mgr.close("br-1").await);
        let _ = server_task.await;
    }
}
