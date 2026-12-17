# Timeline contract

The Host accepts a JSON document like this one. Replace sample identifiers and ranges with the actual project, version and take. Times are milliseconds, intervals are half-open, and camera and focus coordinates are fractions.

```json
{
  "action": "render",
  "id": "PROJECT_ID",
  "version": 1,
  "timeline": {
    "aspect": "16:9",
    "fps": 30,
    "padding": 0.05,
    "radius": 22,
    "background": "#63847e",
    "normalize": true,
    "subtitles": true,
    "clips": [
      {
        "id": "intro",
        "take": "take-1",
        "startMs": 0,
        "endMs": 6000,
        "rate": 1,
        "camera": {"layout":"overlay","x":1,"y":1,"size":0.21,"zoomFactor":0.67},
        "zoom": {"scale":1.45,"x":0.73,"y":0.3,"startMs":1500,"endMs":5200},
        "reason": "Show the marked control and its result together"
      }
    ]
  }
}
```

- Use unique alphanumeric clip IDs with optional hyphen and underscore. Retain the take ID and source bounds. Duration is (endMs − startMs) ÷ rate. Leave at least one output frame. Set muted on accelerated silent waits. Use caption for one verified sentence at a time. Keep cuts outside syllables. Preserve numbers, units, negatives, product names and permission requirements.
- Valid aspect values are 16:9, 9:16, 1:1 and source. Use 30 or 60 fps. Use format mp4 by default. GIF drops sound. Padding is 0 through 0.2. Radius is in pixels. Use a six-digit hex color.
- Choose a built-in backdrop such as lagoon, indigo, ember or alpenglow when the project has no preferred style. Keep the user's own wallpaper if present. For a solid fill use backdrop solid with a six-digit background color.
- Set cursorStyle to classic, rounded, dot, sunny or white only on a separate cursor track. Use cursorSmooth to reduce jitter and cursorHideIdle to hide the pointer after one second of inactivity. An embedded cursor is already in the video. Avoid duplicate pointers and synthetic clicks without events.
- Zoom times are relative to the clip in output time. Choose classic, loupe or instant. Ease into nearby actions once. Avoid moving the camera for unrelated pointer motion. Anchor x and y to visible source content. Check bounds after cropping. Prefer a wide shot over cropping a prerequisite.
- Use overlay, split, fullscreen or hidden per clip with a camera track. Cutout may fall back to overlay. Camera x and y denote position in remaining space. Keep margins around important controls. Set round or mirror only on request. Hide the camera for an important result when needed.
- Rectangular masks use normalized x, y, width, height and kind cover or highlight. Review the covered region after zoom. Never infer that other material is safe from one mask.
- A save creates a revision without rendering. The get action accepts version for history. Restore an older timeline by saving it against the latest version after reviewing intervening changes.
