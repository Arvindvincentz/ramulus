# Record a display or window

Use the Host CLI from the current Agent session. Recording requires Computer control. Read-only Agents can inspect capabilities and explain the commands.

## Select the source

1. Run `"$RAMULUS_CLI_BIN" computer status --json`. Check screen recording permission and `data.capabilities.targetedRecording`. The latter identifies a driver with source selection, frame rates and bitrate presets on macOS 14 or later. Without it, avoid recording a specific surface. Other platforms retain their original capture scope.
2. Run `"$RAMULUS_CLI_BIN" computer targets --json`. Match the requested screen by its label, bounds and ID. Pass the complete ID, such as `primary`, `display:2` (external display) or `window:456`. For a window, the driver verifies both window ID and process. Never substitute the first screen or pass a bare number.
3. Prefer the exact app window for demonstrations. Record a whole display only when the requested scope includes its entire contents. If a session already targets the desired surface, pass its `cs-…` ID. The recorder uses the session's actual target. Avoid capturing unrelated content or sensitive prompts.

## Start, exercise and stop

For 60 FPS with broad playback support, replace `window:456` with the chosen target.

```sh
"$RAMULUS_CLI_BIN" computer record start window:456 --fps 60 --quality high --codec h264 --json
```

For high-refresh motion on a known session, try HEVC when the playback client supports it.

```sh
"$RAMULUS_CLI_BIN" computer record start "$session_id" --fps 120 --quality high --codec hevc --json
```

Only one recording runs at a time. The defaults are 30 FPS, `standard` quality and H.264. High quality increases the bitrate budget for small text and motion. HEVC improves compression. The driver never changes display modes. A 120 FPS request cannot raise the source refresh rate. The MP4 uses backing pixels, preserves idle time and has no audio. Viewer presets do not affect recording.

Keep the start response's `data.sessionId` as `session_id`. To choose a file, add `--output /absolute/host/path/demo.mp4` at start. Exercise the requested workflow, then stop before closing the session, including after an interrupted action.

```sh
"$RAMULUS_CLI_BIN" computer record stop "$session_id" --json
```

## Verify the result

Copy `data.path` from the **stop** response verbatim when reporting or embedding the MP4. Check that every directory component matches the returned path. The start response points to a staging directory, even with `--output`. Use `data.sizeBytes` and `data.durationMs` to check the file.

Report the actual `data.video.width`, `height`, `codec` and `averageFps`. Compare `targetFps` against `averageFps`. The system can deliver fewer frames on slower screens or static scenes. `sourceFrames` counts complete images before pacing, `frames` counts submitted movie frames, and `droppedFrames` counts encoder backpressure. `targetBitrate` is the requested bits per second.

For animation demos, keep the selected window visible and try a short motion sample at 60 FPS. Check playback during the movement itself. A long still can lower the average, and a smooth ending can hide an earlier stall. For a browser window, check page visibility and the animation's play state during the sample. A hidden tab or minimized window may pause rendering. Leave power-saving settings intact.

If the encoder drops frames at 120 FPS, try 60 FPS or HEVC when the player supports it. If the source delivers few frames, check the display refresh rate and whether the content is moving. Keep the chosen source unless the user requests a change.

If the target disappears, refresh the list and verify its identity before retrying. Stop only recordings you own. For replay use the absolute MP4 path with `ramulus-genui` as described in [Workflows](workflows.md).
