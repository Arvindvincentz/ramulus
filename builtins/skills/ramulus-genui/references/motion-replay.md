# Capture and replay UI motion and interactions

Choose the lightest way to show what the user wants to judge. A short replay helps with animations, complex interactions, multi-step UI flows, dynamic visual effects, timing, easing, focus changes, and interrupted transitions. A still screenshot or before/after comparison works well for static frontend/styling changes or spacing, and supporting images help whenever visuals speed up understanding. If capture is unavailable, share the frames or observations you have and say what remains unverified.

## Choose a capture method

- **Live recording** works well for gestures, keyboard movement, canvas animation and perceived responsiveness. For macOS, follow the `ramulus-computer` recording workflow on the exact task-owned window at its native resolution. With `capabilities.targetedRecording`, use `ramulus computer record start <sessionId> --fps 60 --quality high --json`, then `ramulus computer record stop <sessionId> --json`. Use the final `path` and report the measured `video.averageFps`. Capture a little stillness around the action. Try reversing midway when interruption matters.
- **Sampled browser frames** let you inspect a brief CSS transition or Web Animation at precise points. They show how the rendered states change over the animation timeline. Only a live run can reveal an input delay or dropped frame. Label the result as a sampled replay.

Use a safe scene with no private content. Keep the same viewport, theme and crop across a comparison. Leave enough context to see the moving edges, shadows and nearby controls.

## One way to sample a browser transition

Adapt this example to the component and available tools. In a task-owned browser session with evaluation available, run `ramulus browser eval <session> --file <script> --json` **before** triggering the real interaction. For a component that adds a motion attribute as it starts, this example pauses the new animations before the first paint.

```js
const panel = document.querySelector(".panel") // Replace with the actual target.
if (!panel) throw Error("Motion target missing")
const existing = new Set(panel.getAnimations({ subtree: true }))
const observer = new MutationObserver(() => {
  const group = panel.getAnimations({ subtree: true }).filter(a =>
    !existing.has(a) && a.playState === "running" &&
    Number.isFinite(a.effect?.getComputedTiming().endTime)
  )
  if (!group.length) return
  observer.disconnect()
  for (const a of group) a.pause()
  window.seekPanel = ms => {
    for (const a of group) a.currentTime = ms
  }
  window.resumePanel = () => {
    for (const a of group) a.play()
  }
  window.seekPanel(0)
})
observer.observe(panel, { attributes: true, attributeFilter: ["data-morphing"] })
```

1. Replace the selector and trigger with the component's actual signal. A `transitionrun` listener or a frame callback may suit other components. Limit the group to the motion under review. The example assumes a shared start time. Preserve delays and relative start offsets for staggered effects.
2. Trigger the action and confirm the intended animations paused. If nothing moves, check the trigger, focus, reduced motion and page reloads. Label any simulated input. Inspect the durations and seek within the transition, e.g. `ramulus browser eval <session> --expr 'window.seekPanel(80)' --json`. Let the browser paint, then capture with `ramulus browser screenshot <session> --format png --output <absolute-path> --json`. Avoid waits that force animations to settle. Call `window.resumePanel()` to capture the real settled state, then rearm for the return trip. Clean up listeners and helpers or close the task session.
3. Pick an interval that resolves the motion. For example, sampling every 20 ms gives 50 frames per second. This command encodes consecutively numbered PNGs starting at zero.

   ```sh
   ffmpeg -framerate 50 -i "$frames/%d.png" -vf "pad=ceil(iw/2)*2:ceil(ih/2)*2" -c:v libx264 -pix_fmt yuv420p -movflags +faststart "$out/replay.mp4"
   ```

   Match the rate to your sample interval. Choose a fixed crop if it improves readability. Repeat the action or append a slow pass only when helpful. For example, holding each frame three times as long gives one-third speed. Keep pauses at settled states and label any speed changes.
4. Inspect the frames and encoded result. Check for missing states, clipped edges, duplicate frames from a missed trigger and unexpected page reloads. Pick a clear poster. Use the media limits and archival guidance in [Widgets and media](widgets-and-media.md).

## Deliver a single clip

Use the actual retained paths and describe the observed interaction in the user's language. This example shows one possible sequence.

````markdown
```genui title="Composer motion" summary="Open and close at normal speed, then slow motion" kind=report
<div class="rm-card">
  <div data-rm-video="/abs/replay.mp4" data-poster="/abs/expanded.png" data-title="Open and close" data-caption="Sampled browser frames · normal speed, then ⅓ speed"></div>
</div>
```
````
