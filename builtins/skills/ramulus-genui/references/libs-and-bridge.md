# Offline Libraries, Mermaid Bridge & Core `window.ramulus` API

## Offline bundled libraries (`--libs` / `libs`)
Declare only needed libraries (`--libs chart,katex` or `libs: ["chart", "d3"]`). Loaded lazily from the local bundle (`connect-src 'none'`).

### 1. `libs: ["chart"]` — Chart.js v4 + Ramulus Theme & Annotations
- Give each responsive chart its own container, e.g. `<div style="position:relative;height:240px"><canvas id="c"></canvas></div>`. Keep titles and controls outside it. When the canvas shares its parent with other content, `ramulus.chart` uses its inline pixel height or numeric `height` attribute (default 240px, bounded to 120–640px). Fixed-size and aspect-ratio charts retain their own sizing.
- Injects `window.Chart` with Ramulus typography, rounded bars, hairline grids, and Liquid Glass tooltips.
- `window.ramulus.chart(canvasOrId, config)`: auto-assigns `--chart-1..6`, updates live on palette/theme switches, and supports `plugins.ramulusAnnotations`:
  ```js
  window.ramulus.chart("c", {
    type: "bar",
    data: { labels: ["US", "EU", "AP"], datasets: [{ label: "P95 ms", data: [42, 68, 115] }] },
    options: {
      plugins: {
        ramulusAnnotations: {
          valueLabels: { format: (v) => v + "ms" },
          lines: [{ value: 100, label: "SLO 100ms", color: "var(--status-attention)", dash: [5, 4] }],
        },
      },
    },
  });
  ```

### 2. `libs: ["d3"]` — D3 v7
- Injects offline `window.d3` (scales, shapes, hierarchy, force, sankey/chord/geo/treemap).
- Helpers: `window.ramulus.d3.colors()` and `window.ramulus.d3.svg(containerOrId, { width, height, pad })`.

### 3. `libs: ["katex"]` — Offline KaTeX MathML
- Injects offline `window.katex` (`output: "mathml"`, zero font downloads).
- Helpers: `window.ramulus.math(elOrId, latex, { displayMode: true })`, `window.ramulus.mathToHtml(latex, opts)`, and declarative `<span data-rm-math="E = mc^2"></span>` / `<div data-rm-math-block="..."></div>`.

### 4. `libs: ["marked"]` — Offline Sanitized Markdown
- Injects offline `window.marked` with built-in DOM sanitizer.
- Helpers: `window.ramulus.markdown(elOrId, md)` (adds `.rm-md`) and `window.ramulus.markdownToHtml(md)`.

### 5. `libs: ["react"]` — Offline micro-React runtime
- Injects `React`, `h`, `createElement`, `Fragment`, `createRoot`, and hooks (`useState`, `useReducer`, `useEffect`, `useMemo`, `useCallback`, `useRef`, `useId`, `createContext`, `useContext`).

### 6. `libs: ["three"]` — Offline Three.js WebGL 3D
- Injects offline `window.THREE`.
- `window.ramulus.three.createScene(containerOrId, { height, fov, cameraPos, target, alpha, orbit, zoom })` creates a DPI-capped scene with orbit on, wheel zoom off, and reduced-motion support, returning `{ scene, camera, renderer, container, isDragging(), resetCamera(), loop(fn), animate(fn), dispose() }`. Pair `.rm-stage` with `.rm-glass-pill` controls.

## Mermaid diagrams (no `libs` required — Host RPC Bridge)
Reuses Host's lazy-loaded, DOMPurify-sanitized, palette-synced renderer:
- **Imperative**: `await window.ramulus.mermaid("arch-diagram", "flowchart LR\n  A[Client] --> B[Host]")`
- **Declarative**: `<div class="rm-mermaid" data-rm-mermaid>flowchart LR; A-->B</div>`
- Re-themes live, opens Studio Lightbox on click (`data-no-zoom="true"` disables), and preserves SVGs on export.

## Core `window.ramulus` theme, navigation & feedback bridge
All calls are nonce-authenticated and validated by the Workbench host:
- `window.ramulus.theme`: `{ palette, appearance, density, glass, glassSurface, tier, locale, reducedMotion, reducedTransparency, tokens, chartColors }`
- `window.ramulus.palette()` / `window.ramulus.token(name)` / `window.ramulus.iconNames()`
- `window.ramulus.icon(name, opts?)`: **returns an SVG HTML string (not a DOM Node)** — interpolate into HTML or set via `innerHTML` / `outerHTML` / `insertAdjacentHTML`; never pass to `replaceWith()`, `appendChild()`, `append()`, or `textContent` (which print raw `<svg ...>` text). For declarative markup (including JS-inserted HTML), prefer `<i data-rm-ic="name" data-size="14"></i>`.
- `window.ramulus.onThemeChange(fn)`: subscribe to live theme/typography changes (returns unsubscribe; also fires `window` `"ramulus:theme"`).
- `window.ramulus.openFile(path, line?, endLine?)` / `window.ramulus.openDiff(path)`: open workspace file or diff viewer beside conversation (pass a clean workspace-root-relative path like `"packages/core/src/genui.ts"` or exact absolute path; never use raw `<a href="./...">` links).
- `window.ramulus.openUri(ramulusUri)`: navigate natively to safe `ramulus://` entities (`spec`, `agent`, `plan`, `file`, `diff`, `computer`, `session`).
- `window.ramulus.openUrl(httpsUrl)`: opens external `http(s)` URL after explicit Workbench confirmation dialog.
- `window.ramulus.fillComposer(text, { append?: boolean })`: insert text into active composer without auto-sending.
- `window.ramulus.submit({ text?, title?, summary?, choices?, note?, data?, send?, append? })`: structured decision handoff (sends when `send: true`, fills composer when `send: false`).
- `window.ramulus.copy(text, label?)`, `window.ramulus.toast(message, kind?)`, `window.ramulus.haptic(style?)`, `window.ramulus.openLightbox(srcOrElOrItems, nameOrOpts?)`, `window.ramulus.openMedia(pathOrOpts)`.
