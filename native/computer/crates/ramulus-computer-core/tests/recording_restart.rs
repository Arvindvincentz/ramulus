// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! A start over a live recording, and the idle stop, through the public
//! recorder API. `.cursor/skills/formally-verify-cua-driver/models/recording.tla`
//! checks the same rules.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ramulus_computer_core::recording::{RecordingCaller, RecordingSession, StopBy};
use ramulus_computer_core::recording_tools::StartRecordingTool;
use ramulus_computer_core::tool::Tool;
use ramulus_computer_core::video::{
    set_video_backend_factory, VideoBackend, VideoBackendFactory, VideoMetadata, VideoOptions, VideoTarget,
};
use serde_json::{json, Value};

struct FakeFactory;
/// Writes its file only when stopped, so a missing file means still running.
struct FakeVideo(PathBuf);

impl VideoBackendFactory for FakeFactory {
    fn start(&self, output_path: &Path) -> anyhow::Result<Box<dyn VideoBackend>> {
        Ok(Box::new(FakeVideo(output_path.to_path_buf())))
    }

    fn start_targeted(&self, output_path: &Path, options: VideoOptions) -> anyhow::Result<Box<dyn VideoBackend>> {
        anyhow::ensure!(
            matches!(options.target, VideoTarget::Display { display_id: 42 }),
            "display not found"
        );
        self.start(output_path)
    }
}

impl VideoBackend for FakeVideo {
    fn stop(self: Box<Self>) -> anyhow::Result<VideoMetadata> {
        std::fs::write(&self.0, b"fixture video")?;
        Ok(VideoMetadata {
            path: self.0,
            duration_ms: 1,
            finalized: true,
        })
    }
}

fn manifest(dir: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(dir.join("session.json")).unwrap()).unwrap()
}

fn utf8(path: &Path) -> &str {
    path.to_str().unwrap()
}

#[tokio::test]
async fn targeted_video_never_falls_back_or_collects_unrelated_turns() {
    set_video_backend_factory(Box::new(FakeFactory));
    let session = Arc::new(RecordingSession::new());
    let tool = StartRecordingTool::new(session.clone());
    let root = tempfile::tempdir().unwrap();
    let start = |display_id: u32| {
        json!({
            "_session_id":"capture",
            "output_dir":root.path(),
            "record_video":true,
            "video_options":{"target":{"kind":"display","display_id":display_id},"fps":60,"codec":"h264"},
        })
    };
    assert_eq!(tool.invoke(start(99)).await.is_error, Some(true));
    assert!(!session.current_state().enabled);
    assert_ne!(tool.invoke(start(42)).await.is_error, Some(true));
    assert!(session.current_state().video_active);
    let caller = RecordingCaller {
        session: Some("capture"),
        transport: None,
    };
    assert!(session.begin_turn("click", &json!({}), 0, caller).is_none());
    assert!(session.start(utf8(root.path()), false, Some("another")).is_err());
    session.stop(StopBy::Owner("another")).unwrap();
    assert!(session.current_state().video_active);
    session.stop(StopBy::Owner("capture")).unwrap();
    assert!(root.path().join("recording.mp4").exists());
    assert!(!root.path().join("cursor.jsonl").exists());
    assert!(!root.path().join("turn-00001").exists());
}

#[test]
fn restart_finalizes_the_previous_recording() {
    set_video_backend_factory(Box::new(FakeFactory));
    let root = tempfile::tempdir().unwrap();
    let (first, second) = (root.path().join("first"), root.path().join("second"));
    let session = RecordingSession::new();
    session.start(utf8(&first), true, Some("a")).unwrap();
    session.start(utf8(&second), true, Some("b")).unwrap();

    let old = manifest(&first);
    assert_eq!(old["video"]["finalized"], true, "{old}");
    assert_eq!(old["video"]["absolute_path"], utf8(&first.join("recording.mp4")));
    assert!(first.join("recording.mp4").exists());

    let state = session.current_state();
    assert!(state.enabled && state.video_active);
    assert_eq!(state.owner.as_deref(), Some("b"));
    assert_eq!(state.output_dir.as_deref(), Some(utf8(&second)));
    session.stop(StopBy::Anyone).unwrap();
    assert_eq!(manifest(&second)["video"]["finalized"], true);
}

#[test]
fn restart_into_an_unusable_directory_keeps_the_live_recording() {
    set_video_backend_factory(Box::new(FakeFactory));
    let root = tempfile::tempdir().unwrap();
    let live = root.path().join("live");
    let blocker = root.path().join("file");
    std::fs::write(&blocker, b"not a directory").unwrap();
    let session = RecordingSession::new();
    session.start(utf8(&live), true, None).unwrap();

    assert!(session.start(utf8(&blocker.join("child")), true, None).is_err());

    assert!(!live.join("recording.mp4").exists(), "video kept running");
    let state = session.current_state();
    assert!(state.enabled && state.video_active);
    assert_eq!(state.output_dir.as_deref(), Some(utf8(&live)));
    session.stop(StopBy::Anyone).unwrap();
    assert_eq!(manifest(&live)["video"]["finalized"], true);
}

#[test]
fn a_stop_for_an_earlier_generation_leaves_the_newer_recording_running() {
    let root = tempfile::tempdir().unwrap();
    let session = RecordingSession::new();
    session.start(utf8(&root.path().join("first")), false, None).unwrap();
    let read = session.current_state().generation.unwrap();
    session.start(utf8(&root.path().join("second")), false, None).unwrap();

    session.stop(StopBy::Generation(read)).unwrap();
    assert!(session.current_state().enabled, "newer recording survives");

    let now = session.current_state().generation.unwrap();
    session.stop(StopBy::Generation(now)).unwrap();
    let state = session.current_state();
    assert!(!state.enabled);
    assert_eq!(state.generation, None);
}
