# Ramulus Computer (`native/computer/`)

[简体中文](README.zh-CN.md)

Cross-platform native desktop observation and background input daemon for Ramulus, licensed under the **MIT License**.

## Architecture

- `ramulus-computer-contract` — Shared tool and wire contract schemas.
- `ramulus-computer-core` — Platform-independent session, authorization, capture, browser CDP, and sandboxed script engine.
- `ramulus-computer-macos` — macOS Accessibility, ScreenCaptureKit, CoreGraphics, SkyLight background focus, and AppKit overlay.
- `ramulus-computer-windows` — Windows Win32, UI Automation, Windows.Graphics.Capture, and layered overlay.
- `ramulus-computer-linux` — Linux X11/MIT-SHM, AT-SPI over D-Bus (`zbus`), Wayland, and xdg-desktop-portal + libei.
- `ramulus-computer-uia` — Windows UI Automation helper binary.
- `ramulus-computer-overlay` & `ramulus-computer-motion` — Agent cursor motion curves and vector overlay rendering (runtime OS system font lookup; no embedded OFL fonts).
- `ramulus-computer-runtime` — Pure-Rust driver runtime (no UniFFI / MPL-2.0 bindings).
- `ramulus-computer` — Single self-contained daemon and CLI binary (`serve`, `status`, `stop`, `permissions`, `call`, `list-tools`, `describe`, `revoke`, `manifest`).
- `helpers/` — Optional MIT-licensed Linux compositor helpers (KWin, GNOME Shell Wayland, Hyprland).

On macOS, streams targeting 60 FPS or higher keep ScreenCaptureKit at the source cadence and pace frames before encoding. A live stream can raise its capture cadence on demand. A high-refresh stream can activate a 120 Hz mode on a virtual display owned by the daemon. Resizing preserves the active refresh rate where macOS supports that mode.

On macOS 14+, `daemon.hello` advertises `capabilities.targetedRecording` when the required ScreenCaptureKit controls are available. For targeted MP4 capture, `start_recording` accepts `record_video: true` and `video_options` with `target` (`{kind: "display", display_id}` or `{kind: "window", window_id, pid}`), `fps` (30, 60, 120), `codec` (`h264`, `hevc`) and `quality` (`standard`, `high`). ScreenCaptureKit captures the selected surface at backing resolution. AVAssetWriter preserves source timestamps and the final still interval. This mode produces a silent MP4 and a manifest without recording desktop cursor logs or per-action traces. An unavailable target or encoder fails the request. Omitting `video_options` preserves the trajectory recorder and its optional default-display video (macOS 15+).

An unmodified single click from the interactive desktop viewer uses a short pointer-settle and button gap. It checks the protected-prompt boundary before moving the pointer. Modifier clicks, multi-clicks, and cursor-restoring actions use their existing pacing.

Live window clicks, scrolls, and drags translate coordinates using the current WindowServer frame. A single unmodified Viewer left click uses shorter activation and pointer preparation intervals on the standard macOS background route for non-Chromium windows. The target gate and focus restoration still apply.

An unmodified Viewer left drag uses the short activation interval and a shorter replay on the same macOS background route. Short paths use fewer intermediate replay points and keep the settling interval at the exact drop point. The route checks the target, watches window IDs at the native dragging layer through drop, and restores focus.

These click and drag paths reuse focus when WindowServer and Accessibility confirm the exact target is already frontmost and key. Background pixel scrolling with deferred observation retains the intervals between notches and returns without a pause after the final notch. Focus protection still applies.

The macOS stream reports capture, encoder submissions, completed encodes and encoder turnaround in `stream.stats.pipeline`. Window geometry fallback and static PNG compression run outside the capture callback and video delivery loop, respectively. A static refresh is discarded when motion resumes before it is ready.

When capture pacing defers a sample, the media loop wakes for its deadline. This delivers the last visual change before an idle period without waiting for the next media poll. A newer live sample can supersede the deferred sample.

When the macOS encoder output queue fills, the callback skips packaging unusable frames and resumes delivery at a keyframe. Rate changes update only the affected VideoToolbox settings.

Each media subscriber has a bounded queue. If its queue drops a video frame, that subscriber resumes at a keyframe once it has capacity. Other subscribers can keep receiving the same stream.

PCM audio has its own queue and frame sequence. Delayed or dropped audio does not interrupt the video decoder's prediction chain. Optional region refreshes include an 8-byte little-endian header with the crop origin and the full source dimensions, followed by the cropped PNG.

The Linux video source currently emits lossless frames. X11 retains refresh requests and damage notifications until it can deliver a frame. It polls for changes when the X server does not accept XDamage registration. X11 and Wayland reserve delivery capacity before copying or encoding pixels and fit the live frame to the requested dimensions. Lossless region requests use the original source resolution.

## Build & Verification Tiers

`pnpm verify` / `pnpm verify:changed` cover the JS/TS workspace only and intentionally exclude `native/computer/`. Because this Cargo workspace contains 10 crates (~4,500 unit tests) with no `default-members` and `[profile.release]` enables `lto = "fat"` with `codegen-units = 1`, always scope Cargo commands to the change:

```sh
# 1. Scoped unit tests (always pass -p <crate>; add a filter when iterating)
cargo test --manifest-path native/computer/Cargo.toml -p <crate> [test_filter]

# 2. Fast compile check of the daemon binary
cargo check --manifest-path native/computer/Cargo.toml -p ramulus-computer

# 3. Debug daemon build (only when daemon / IPC / runtime / OS-backend code changed)
pnpm computer:build
# Pin debug output explicitly when running isolated Host/Desktop tests
# (default lookup prefers target/release over target/debug):
export RAMULUS_COMPUTER_BIN="$PWD/native/computer/target/debug/ramulus-computer"

# 4. License audit (only when Cargo.toml, Cargo.lock, or deny.toml changed)
pnpm computer:check-licenses
```

- **TS-only Computer edits** (`native/computer/` untouched): skip all Cargo commands and license checks; reuse an existing binary (`RAMULUS_COMPUTER_BIN` or `--skip-cargo` when staging bundles).
- **Pure-logic Rust edits** (`contract`, `motion`, `overlay`, pure logic in `core`, `uia` policy): run scoped `cargo test -p <crate>` + `cargo check -p ramulus-computer` (T0); skip `--workspace`, `--release`, and live T3 sessions.
- **Hardware / display-server `#[ignore]` tests**: run selectively (`-- --ignored <test_name>`) only when modifying the matching OS capture, overlay, or input path on that target OS. Non-host OS crates compile stubs only and never prove native OS behavior.
- **Full workspace & release builds** (`cargo test --workspace`, `cargo build --release`, Desktop release packaging): reserve for cross-crate refactors, Rust toolchain/workspace dependency upgrades, or release packaging. See [Verification](../../docs/en/engineering/verification.md).

## License & Attribution

The [MIT license](LICENSE.md) applies to this fork of the [Cua Rust driver](https://github.com/trycua/cua/tree/d9566517240c77bbeda2415ca0b1c1b7c0e41bfe/libs/cua-driver/rust). Retain the copyright lines, license text and [third-party notices](../../THIRD_PARTY_NOTICES.md) when redistributing it. The upstream Hyprland packaging examples target the original Cua checkout and are outside the Ramulus Desktop build.
