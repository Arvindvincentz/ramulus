// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Dynamic Resolution × 120 FPS Joint Scheduler (`ResolutionFpsScheduler`).
//!
//! Coordinates smooth motion vs. crisp text:
//! - In `Smooth` mode with H.264 on Retina (>1080p), sustained motion steps encode dimensions
//!   to aspect-preserving 1080p (`1728x1080` for 16:10, `1920x1080` for 16:9) so VideoToolbox
//!   unlocks true 120 FPS (28% fewer pixels/sec than 2880x1800@60).
//! - With HEVC, preserves high-res 120 FPS directly.
//! - After 150–300ms of visual settle (when at least one subscriber consumes lossless detail),
//!   requests an original-resolution BGRA crop bound to `(generation, geometry_epoch, base_frame_seq)`
//!   and then drops video encoding to 0 FPS (`Idle`).

use serde::{Deserialize, Serialize};

use crate::frame::EncodedCodec;

const H264_120FPS_MAX_PIXELS: u64 = 1920 * 1080;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchedulerMode {
    #[default]
    Auto,
    Sharp,
    Smooth,
    Saver,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MotionState {
    #[default]
    Idle,
    Motion,
    HighRefreshMotion,
    Settling,
    SharpStatic,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SchedulerConfig {
    pub mode: SchedulerMode,
    pub codec: EncodedCodec,
    pub source_width: u32,
    pub source_height: u32,
    pub preset_max_fps: u32,
    pub sustained_motion_ms: u64,
    pub settle_delay_ms: u64,
    pub resolution_cooldown_ms: u64,
}

impl Default for SchedulerConfig {
    fn default() -> Self {
        Self {
            mode: SchedulerMode::Auto,
            codec: EncodedCodec::H264AnnexB,
            source_width: 2880,
            source_height: 1800,
            preset_max_fps: 60,
            sustained_motion_ms: 150,
            settle_delay_ms: 220,
            resolution_cooldown_ms: 1_500,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SchedulerAction {
    None,
    ReconfigureEncode {
        width: u32,
        height: u32,
        fps: u32,
    },
    CaptureOriginalBgraLossless {
        base_frame_seq: u32,
        generation: u32,
        geometry_epoch: u32,
    },
    CancelPendingLosslessAndClearDetail,
}

#[derive(Debug, Clone)]
pub struct ResolutionFpsScheduler {
    cfg: SchedulerConfig,
    state: MotionState,
    active_width: u32,
    active_height: u32,
    active_fps: u32,
    motion_started_ms: Option<u64>,
    last_dirty_ms: Option<u64>,
    last_res_change_ms: Option<u64>,
    last_video_frame_seq: u32,
    lossless_dispatched_for_dirty: bool,
}

impl ResolutionFpsScheduler {
    pub fn new(cfg: SchedulerConfig) -> Self {
        let (w, h, fps) = Self::initial_target(&cfg);
        Self {
            cfg,
            state: MotionState::Idle,
            active_width: w,
            active_height: h,
            active_fps: fps,
            motion_started_ms: None,
            last_dirty_ms: None,
            last_res_change_ms: None,
            last_video_frame_seq: 0,
            lossless_dispatched_for_dirty: false,
        }
    }

    pub fn state(&self) -> MotionState {
        self.state
    }

    pub fn active_encode_target(&self) -> (u32, u32, u32) {
        (self.active_width, self.active_height, self.active_fps)
    }

    pub fn update_config(&mut self, cfg: SchedulerConfig) {
        self.cfg = cfg;
        let (w, h, fps) = Self::initial_target(&self.cfg);
        self.active_width = w;
        self.active_height = h;
        self.active_fps = fps;
    }

    /// Input-boosted motion prediction: when continuous interactive input (scroll wheel /
    /// pointer drag) arrives in `Smooth` mode with >60 FPS budget, pre-arms `HighRefreshMotion`
    /// immediately on frame 1 instead of waiting `sustained_motion_ms` (150 ms).
    pub fn on_input_burst(&mut self, now_ms: u64, continuous: bool) -> Vec<SchedulerAction> {
        let mut actions = Vec::new();
        if matches!(self.state, MotionState::Settling | MotionState::SharpStatic) {
            actions.push(SchedulerAction::CancelPendingLosslessAndClearDetail);
        }
        self.last_dirty_ms = Some(now_ms);
        self.lossless_dispatched_for_dirty = false;
        self.motion_started_ms.get_or_insert(now_ms);

        if continuous && self.cfg.mode == SchedulerMode::Smooth && self.cfg.preset_max_fps > 60 {
            self.state = MotionState::HighRefreshMotion;
            let (target_w, target_h, target_fps) = Self::high_refresh_target(&self.cfg);
            if (target_w != self.active_width || target_h != self.active_height || target_fps != self.active_fps)
                && self.can_change_resolution(now_ms)
            {
                self.active_width = target_w;
                self.active_height = target_h;
                self.active_fps = target_fps;
                self.last_res_change_ms = Some(now_ms);
                actions.push(SchedulerAction::ReconfigureEncode {
                    width: target_w,
                    height: target_h,
                    fps: target_fps,
                });
            }
        } else {
            self.state = MotionState::Motion;
        }
        actions
    }

    /// Notify scheduler that a dirty video frame was captured/encoded.
    pub fn on_dirty_frame(&mut self, now_ms: u64, frame_seq: u32) -> Vec<SchedulerAction> {
        let mut actions = Vec::new();
        let was_static = matches!(self.state, MotionState::Settling | MotionState::SharpStatic);
        if was_static {
            actions.push(SchedulerAction::CancelPendingLosslessAndClearDetail);
        }

        self.last_dirty_ms = Some(now_ms);
        self.last_video_frame_seq = frame_seq;
        self.lossless_dispatched_for_dirty = false;
        let started = *self.motion_started_ms.get_or_insert(now_ms);

        if self.cfg.mode == SchedulerMode::Smooth
            && self.cfg.preset_max_fps > 60
            && now_ms.saturating_sub(started) >= self.cfg.sustained_motion_ms
        {
            self.state = MotionState::HighRefreshMotion;
            let (target_w, target_h, target_fps) = Self::high_refresh_target(&self.cfg);
            if (target_w != self.active_width || target_h != self.active_height || target_fps != self.active_fps)
                && self.can_change_resolution(now_ms)
            {
                self.active_width = target_w;
                self.active_height = target_h;
                self.active_fps = target_fps;
                self.last_res_change_ms = Some(now_ms);
                actions.push(SchedulerAction::ReconfigureEncode {
                    width: target_w,
                    height: target_h,
                    fps: target_fps,
                });
            }
        } else {
            self.state = MotionState::Motion;
        }

        actions
    }

    /// Periodic tick on idle/no-dirty-frame intervals.
    pub fn on_idle_tick(
        &mut self,
        now_ms: u64,
        needs_lossless: bool,
        generation: u32,
        geometry_epoch: u32,
    ) -> Vec<SchedulerAction> {
        let mut actions = Vec::new();
        let Some(last_dirty) = self.last_dirty_ms else {
            self.state = MotionState::Idle;
            return actions;
        };
        let quiet_ms = now_ms.saturating_sub(last_dirty);

        if quiet_ms < self.cfg.settle_delay_ms {
            if matches!(self.state, MotionState::Motion | MotionState::HighRefreshMotion) {
                self.state = MotionState::Settling;
            }
            return actions;
        }

        // Motion settled: reset sustained motion timer.
        self.motion_started_ms = None;

        // If we stepped resolution down for Smooth H.264 120 FPS motion, restore crisp target once cooldown elapses.
        let (rest_w, rest_h, rest_fps) = Self::initial_target(&self.cfg);
        if (self.active_width != rest_w || self.active_height != rest_h) && self.can_change_resolution(now_ms) {
            self.active_width = rest_w;
            self.active_height = rest_h;
            self.active_fps = rest_fps;
            self.last_res_change_ms = Some(now_ms);
            actions.push(SchedulerAction::ReconfigureEncode {
                width: rest_w,
                height: rest_h,
                fps: rest_fps,
            });
        }

        if needs_lossless && !self.lossless_dispatched_for_dirty {
            self.lossless_dispatched_for_dirty = true;
            self.state = MotionState::SharpStatic;
            actions.push(SchedulerAction::CaptureOriginalBgraLossless {
                base_frame_seq: self.last_video_frame_seq,
                generation,
                geometry_epoch,
            });
        } else {
            self.state = MotionState::Idle;
        }
        actions
    }

    fn can_change_resolution(&self, now_ms: u64) -> bool {
        self.last_res_change_ms
            .is_none_or(|prev| now_ms.saturating_sub(prev) >= self.cfg.resolution_cooldown_ms)
    }

    fn initial_target(cfg: &SchedulerConfig) -> (u32, u32, u32) {
        let w = align_even(cfg.source_width.clamp(64, 3840));
        let h = align_even(cfg.source_height.clamp(64, 2400));
        let fps = if cfg.codec == EncodedCodec::HevcAnnexB {
            cfg.preset_max_fps.clamp(1, 120)
        } else if u64::from(w) * u64::from(h) > H264_120FPS_MAX_PIXELS {
            cfg.preset_max_fps.clamp(1, 60)
        } else {
            cfg.preset_max_fps.clamp(1, 120)
        };
        (w, h, fps)
    }

    /// Compute the optimal 120 FPS encode dimensions (aspect-preserving 1080p for H.264,
    /// native high-res for HEVC).
    pub fn high_refresh_target(cfg: &SchedulerConfig) -> (u32, u32, u32) {
        let fps = cfg.preset_max_fps.clamp(1, 120);
        if cfg.codec == EncodedCodec::HevcAnnexB {
            return (
                align_even(cfg.source_width.clamp(64, 3840)),
                align_even(cfg.source_height.clamp(64, 2400)),
                fps,
            );
        }
        let pixels = u64::from(cfg.source_width) * u64::from(cfg.source_height);
        if pixels <= H264_120FPS_MAX_PIXELS {
            return (align_even(cfg.source_width), align_even(cfg.source_height), fps);
        }
        // Fit cleanly inside 1920x1080 preserving exact aspect ratio (e.g. 2880x1800 -> 1728x1080).
        let scale = (1920.0 / f64::from(cfg.source_width)).min(1080.0 / f64::from(cfg.source_height));
        let w = align_even(((f64::from(cfg.source_width) * scale).floor() as u32).clamp(64, 1920));
        let h = align_even(((f64::from(cfg.source_height) * scale).floor() as u32).clamp(64, 1080));
        (w, h, fps)
    }
}

const fn align_even(v: u32) -> u32 {
    if v <= 2 {
        2
    } else {
        v & !1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smooth_h264_on_retina_steps_to_1728x1080_at_120fps_during_motion() {
        let mut sched = ResolutionFpsScheduler::new(SchedulerConfig {
            mode: SchedulerMode::Smooth,
            codec: EncodedCodec::H264AnnexB,
            source_width: 2880,
            source_height: 1800,
            preset_max_fps: 120,
            sustained_motion_ms: 150,
            settle_delay_ms: 220,
            resolution_cooldown_ms: 1_500,
        });
        assert_eq!(sched.active_encode_target(), (2880, 1800, 60));

        // Initial frame at t=0
        let a0 = sched.on_dirty_frame(0, 1);
        assert!(a0.is_empty());

        // Sustained motion at t=160ms -> steps down to 1728x1080@120
        let a1 = sched.on_dirty_frame(160, 10);
        assert_eq!(
            a1,
            vec![SchedulerAction::ReconfigureEncode {
                width: 1728,
                height: 1080,
                fps: 120
            }]
        );
        assert_eq!(sched.state(), MotionState::HighRefreshMotion);
    }

    #[test]
    fn settle_triggers_original_bgra_lossless_bound_to_base_frame_seq_and_cancels_on_motion() {
        let mut sched = ResolutionFpsScheduler::new(SchedulerConfig {
            mode: SchedulerMode::Auto,
            settle_delay_ms: 200,
            ..Default::default()
        });
        sched.on_dirty_frame(1_000, 55);
        // Too early
        assert!(sched.on_idle_tick(1_150, true, 2, 4).is_empty());
        assert_eq!(sched.state(), MotionState::Settling);

        // Settled at 220ms
        let actions = sched.on_idle_tick(1_220, true, 2, 4);
        assert_eq!(
            actions,
            vec![SchedulerAction::CaptureOriginalBgraLossless {
                base_frame_seq: 55,
                generation: 2,
                geometry_epoch: 4,
            }]
        );
        assert_eq!(sched.state(), MotionState::SharpStatic);

        // New motion immediately clears detail overlay
        let resume = sched.on_dirty_frame(1_300, 56);
        assert_eq!(resume, vec![SchedulerAction::CancelPendingLosslessAndClearDetail]);
    }

    #[test]
    fn skips_lossless_when_no_subscriber_consumes_it() {
        let mut sched = ResolutionFpsScheduler::new(SchedulerConfig {
            settle_delay_ms: 200,
            ..Default::default()
        });
        sched.on_dirty_frame(1_000, 12);
        let actions = sched.on_idle_tick(1_300, false, 1, 1);
        assert!(actions.is_empty());
        assert_eq!(sched.state(), MotionState::Idle);
    }

    #[test]
    fn continuous_input_burst_prearms_120fps_immediately_without_150ms_wait() {
        let mut sched = ResolutionFpsScheduler::new(SchedulerConfig {
            mode: SchedulerMode::Smooth,
            codec: EncodedCodec::H264AnnexB,
            source_width: 2880,
            source_height: 1800,
            preset_max_fps: 120,
            sustained_motion_ms: 150,
            settle_delay_ms: 220,
            resolution_cooldown_ms: 1_500,
        });
        assert_eq!(sched.active_encode_target(), (2880, 1800, 60));

        // Continuous wheel/drag input at t=0 unlocks 1728x1080@120 immediately
        let actions = sched.on_input_burst(0, true);
        assert_eq!(
            actions,
            vec![SchedulerAction::ReconfigureEncode {
                width: 1728,
                height: 1080,
                fps: 120,
            }]
        );
        assert_eq!(sched.state(), MotionState::HighRefreshMotion);
    }
}
