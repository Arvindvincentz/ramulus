---
name: ramulus-genui
version: "1.6.1"
description: "Charts, diagrams, animation/interaction replays, screenshot comparisons, video, code/diff/table cards, timelines, math, 3D, choices, diagnostics, audits, acceptance summaries, risk rankings & performance findings (fenced `genui` or `::genui`)."
domain: genui
---

# Ramulus GenUI (`ramulus-genui`)

## When to use vs. skip
| Use GenUI | Stay in Markdown |
| --- | --- |
| ≥3 options / trade-offs, scorecards | Brief Q&A, 1–3 bullets |
| Trends, benchmarks (`libs=chart`, `.rm-kpi`) | Simple 2-column tables |
| Architecture, state machines, flows (`data-rm-mermaid`) | Routine edits / short snippets |
| Animations, complex interactions, dynamic flows (`data-rm-video`) | A single timing value |
| UI/style shots, diffs, ≥2 shots, MP4/audio (`data-rm-showcase`/`compare`/`video`/`audio`) | Single plain image (`![alt](path)`) |
| Pickers, calculators, timelines, code/diff/table, diagnostics, audits, acceptance summaries, risk rankings (`ramulus.submit`, `data-rm-*`) | Raw HTML to copy (`html` fence) |

Default **1 card/reply** (max 8) + 1–2 sentences. **Visual media:** prefer a short [replay](references/motion-replay.md) (`data-rm-video`, normal + optional slow pass) for animations, complex interactions, or dynamic UI flows; screenshots/before-after (`data-rm-showcase`/`compare`) for frontend/style changes; and supporting images when visuals aid understanding.

## 3 ways to emit
1. **Inline fence** (0 tool calls, add `summary="..."`):
   ````markdown
   ```genui title="Latency" summary="US 42ms, EU 68ms" kind=chart libs=chart
   <div class="rm-card rm-stack">
     <div class="rm-between"><div class="rm-title">Latency</div><span class="rm-badge is-ok">P95 ms</span></div>
     <canvas id="c" height="190"></canvas>
   </div>
   <script>window.ramulus.chart("c",{type:"bar",data:{labels:["US","EU"],datasets:[{label:"P95 ms",data:[42,68]}]}});</script>
   ```
   ````
2. **Engine (`create_genui`)**: persists & archives media (`bundle_assets: true`); emit `::genui{id="..." title="..."}` on its own line.
3. **CLI**: `"$RAMULUS_CLI_BIN" genui validate --file card.html --json`, then `genui publish --title "..." --kind report --summary "..." --file card.html` (`--no-bundle-assets` opts out).

## Primitives, paths & sandbox
- Use `.rm-card`, tokens & `data-rm-*` widgets.
- **Icons**: `<i data-rm-ic="check" data-size="14"></i>` auto-hydrates; `ramulus.icon()` returns SVG HTML string — use in HTML/`innerHTML`, never `replaceWith()`/`appendChild()`/`textContent`.
- **Paths (offline CSP)**:
  - **Media** (`data-rm-img`/`video`/`audio`, `data-src`/`before`/`after`/`poster`, `loadImage`/`loadMedia`): **abs paths only** (no `<img/video/audio src>`, `file://`, `./`, `../`, bare names); `publish`/`create_genui` archive temp files (`genui-asset:...`).
  - **Workspace files** (`data-rm-code`/`diff`, `data-file`, `read*`/`openFile`): repo-relative or abs (no `./`, `../`, `fetch()`, `<a href="./...">`).
- **Bridge**: `ramulus.state`/`localStorage`, `submit()`, `openUri`/`openUrl`/`openFile`/`openDiff`, `read*`, `loadImage`/`loadMedia`.
- **Sandbox** (`connect-src 'none'`): no CDNs/fetches/Tailwind/`100vh` (`80–1500px`), no `:root`/hardcoded bg, `360–900px`, `<style>` → HTML → `<script>`.

## References
| Need | Read |
| --- | --- |
| Tokens, `.rm-*` classes & 127 icons | [Design system & native kit](references/design-system.md) |
| Offline `chart`/`d3`/`katex`/`marked`/`react`/`three` & bridge | [Libraries & native bridge](references/libs-and-bridge.md) |
| Motion & interaction capture/replay | [Motion replay](references/motion-replay.md) |
| `[data-rm-*]` widgets, paths, state & media RPCs | [Widgets, state & media RPC](references/widgets-and-media.md) |
