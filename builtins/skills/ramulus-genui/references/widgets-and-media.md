# Declarative Widgets, Persistent State & Media/Data RPC Bridge

## Path rules (opaque `null` origin & offline CSP)
GenUI runs in `sandbox="allow-scripts allow-forms"` (`img-src`/`media-src: data: blob:`, `connect-src: 'none'`). Relative browser URLs never resolve.

| Need | Do | Don't |
| --- | --- | --- |
| Image / screenshot | `<img data-rm-img="/abs/path/shot.png">` or `<figure data-rm-shot data-src="/abs/path/shot.png">` | `<img src="...">`, relative `shot.png` / `./shot.png` / `../out/shot.png`, `file://` |
| Video / audio | `<div data-rm-video="/abs/path/flow.mp4">` or `<div data-rm-audio="/abs/path/clip.mp3">` | `<video src="...">`, `<video data-rm-video data-src="...">`, relative paths |
| Workspace files / links | `data-path="packages/core/src/genui.ts"`, `data-file="src/App.tsx"`, `ramulus.openFile("src/App.tsx", 42)` | `<a href="./src/App.tsx">`, `./...`, `../...` |
| Local JSON / text | `await window.ramulus.readJson("data/bench.json")` / `readFile(...)` | `fetch("./...")`, external `<script src>` / `<link href>` |
| Native icons | `<i data-rm-ic="check" data-size="14"></i>` or `el.innerHTML = window.ramulus.icon("check")` | `el.replaceWith(ramulus.icon(...))`, `el.appendChild(ramulus.icon(...))`, `el.textContent = ramulus.icon(...)` |

> Always pass **exact absolute filesystem paths** for local images/video/audio so previews and `genui publish` / `create_genui` archival work across subdirs, `/tmp`, Companion turns, and History replay.

## Zero-JS declarative widgets
- **Disclosure (`[data-rm-disclosure]`)**:
  ```html
  <div data-rm-disclosure data-title="Benchmark details" data-meta="12 runs" data-open="false">...</div>
  ```
  Outline chevron (no native triangles); persists open/closed in `ramulus.state`. Group consecutive items in `<div class="rm-disc-group">`.
- **Code Card (`[data-rm-code]`)**:
  ```html
  <div data-rm-code data-path="packages/core/src/genui.ts" data-lines="1-40" data-lang="ts"></div>
  ```
  Line numbers, offline tinting, copy, file jump. Empty body lazy-fetches via `ramulus.readFile`.
- **Diff Card (`[data-rm-diff]`)**:
  ```html
  <div data-rm-diff data-path="apps/host/src/server.ts" data-area="unstaged"></div>
  ```
  `+`/`-` gutters, hunks, `+N/-M` badges, Open Diff. Empty body auto-fetches via `ramulus.readDiff`.
- **Smart Table (`[data-rm-table]`)**:
  ```html
  <table data-rm-table data-searchable="true" data-sortable="true" data-mobile="cards"><thead>...</thead><tbody>...</tbody></table>
  ```
  Applies `.rm-table` (`tbody th`, `tfoot`, `caption`), numeric alignment (`ms`/`%`/`KB`/`MB`), CJK width safety, `<wbr>` code wrapping, sortable headers (`aria-sort`), horizontal edge fades, sticky header (auto ≥14 rows or `data-max-height="320px"`, `"none"` opts out), search + Clear Filter, Copy Markdown (`data-copyable`), and narrow-pane `Table | Cards` switch (`data-mobile="cards|scroll"`). Complex tables (`colspan`/`rowspan`/multi-row `thead`) keep styling/scroll/search/copy while disabling sort/cards. Optional `data-title`, `data-compact="true"`. Bare/Markdown `<table>` also auto-wraps responsively.
- **Showcase & Compare (`[data-rm-showcase]`, `[data-rm-compare]`)**:
  ```html
  <div class="rm-card" data-rm-showcase>
    <div class="rm-between"><div class="rm-title">Visual acceptance</div><span class="rm-badge is-ok">Pass</span></div>
    <figure data-rm-shot data-src="/abs/shot1.png" data-before="/abs/before.png" data-group="Desktop" data-tags="Light,1440×900" data-status="ok" data-file="packages/workbench-ui/src/workbench/FileView.tsx">
      <figcaption>Single-row preview header</figcaption>
      <p>Optional 1-line note.</p>
    </figure>
  </div>
  ```
  Spotlight+Filmstrip (≥4 shots) or Grid (2–3), group filter pills, arrow keys, file-jump chips, persisted view state, drag-to-wipe compare, and full-res Lightbox. Single image: `<img data-rm-img="/abs/image.png">`.
- **Video & Audio (`[data-rm-video]`, `[data-rm-audio]`)**:
  ```html
  <div data-rm-video="/abs/recording.mp4" data-title="Computer replay" data-caption="End-to-end (12s)" data-poster="/abs/thumb.png"></div>
  <div data-rm-audio="/abs/sample.mp3" data-title="Voice check"></div>
  ```
  Zero-copy `loadMedia` player with Ramulus frosted-glass HUD (interactive pill scrubber, frame step, loop, automatic silent-track mute hiding, speed pills `0.75x/1x/1.5x/2x`, and fullscreen handoff into the global Workbench `MediaPreview` overlay via `ramulus.openMedia`). Pass exact absolute path in `data-rm-video`/`data-rm-audio`.

## Persistent state, workspace data & media RPCs
- `window.ramulus.state`: `{ get(key, fallback?), set(key, value), remove(key), all(), clear(), onChange(fn) }` — persisted in Workbench storage (120 surfaces × 32 KiB LRU), live-synced inline ↔ Fullscreen. `localStorage` delegates here transparently.
- `window.ramulus.readFile(path, { startLine?, endLine?, maxBytes? })`, `readDiff(path, { area?: "unstaged"|"staged" })`, `readJson(path)`: workspace-scoped read-only RPCs (64 KiB / 400 lines).
- `window.ramulus.loadImage(path, { maxEdge?: 960 })`: Host-authorized RPC loader for workspace, worktree, `genui-asset:...`, and Host-FS images (`png/jpg/webp/gif/avif/svg`, 240–1600px, cached; full P0 in Lightbox).
- `window.ramulus.loadMedia(path)`: Host-authorized zero-copy `ArrayBuffer` → `blob:` loader for video (`mp4/webm/mov/m4v/ogv`) and audio (`mp3/wav/ogg/m4a/aac/flac/opus`, max 25 MiB, 8/frame, auto-revoked).
- **Archival & Validation**: `ramulus genui publish` / `create_genui` auto-archive referenced local media into Host storage (`genui-asset:<sha256>.<ext>` via `GET /api/genui/:id/assets/:key`) so History & mobile keep working after temp cleanup (`--no-bundle-assets` / `bundle_assets: false` opts out). Validate offline with `ramulus genui validate --file <path> --json`.
