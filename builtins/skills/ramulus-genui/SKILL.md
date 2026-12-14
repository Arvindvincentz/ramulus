---
name: ramulus-genui
version: "1.6.0"
description: "Charts, diagrams, UI motion replays, screenshot comparisons, video, code/diff/table cards, timelines, math, 3D & interactive choices. Includes animation capture and slow playback tips (fenced `genui` or `::genui`)."
domain: genui
---

# Ramulus GenUI (`ramulus-genui`)

Render interactive, themed HTML cards in conversations and Companion replies.

## When to use vs. skip
| Use GenUI | Stay in Markdown |
| --- | --- |
| ≥3 options / trade-off matrices, scorecards | Brief Q&A, confirmations, 1–3 bullets |
| Trends, breakdowns, benchmarks (`libs=chart`, `.rm-kpi`) | Simple 2-column tables |
| Architecture, state machines, flows (`data-rm-mermaid`) | Routine edits or short snippets |
| UI motion replays (`data-rm-video`) | A timing value |
| ≥2 shots, diffs, MP4/audio (`data-rm-showcase`/`compare`/`video`/`audio`) | Single plain image (`![alt](path)`) |
| Pickers, calculators, timelines, code/diff/table (`ramulus.submit`, `data-rm-*`) | Raw HTML to copy (`html` fence) |

Default to **1 card/reply** (max 8) and 1–2 sentences.

For motion feedback, consider a short [UI replay](references/motion-replay.md) at normal speed. Add slow motion if it helps.

## 3 ways to emit
1. **Inline fence (0 tool calls, FTS5-indexed)** — add `summary="..."`:
   ````markdown
   ```genui title="Latency" summary="US 42ms, EU 68ms, APAC 115ms" kind=chart libs=chart
   <div class="rm-card rm-stack">
     <div class="rm-between"><div class="rm-title">Latency</div><span class="rm-badge is-ok">P95 ms</span></div>
     <canvas id="c" height="190"></canvas>
   </div>
   <script>window.ramulus.chart("c",{type:"bar",data:{labels:["US","EU","APAC"],datasets:[{label:"P95 ms",data:[42,68,115]}]}});</script>
   ```
   ````
2. **Engine (`create_genui`)**: Host-persisted, auto-archives media (`bundle_assets: true`); emit `::genui{id="..." title="..."}` on its own line.
3. **CLI**: `"$RAMULUS_CLI_BIN" genui validate --file card.html --json`, then `genui publish --title "..." --kind report --summary "..." --file card.html` (`--no-bundle-assets` opts out).

## Primitives, paths & sandbox
- Use `.rm-card`, theme tokens & `data-rm-*` widgets for media, disclosures, code, diffs & tables.
- **Icons**: `<i data-rm-ic="check" data-size="14"></i>` auto-hydrates (static & JS DOM); `ramulus.icon()` returns an SVG HTML string — use in HTML/`innerHTML`, never `replaceWith()`/`appendChild()`/`textContent`.
- **Paths (offline CSP)**:
  - **Media** (`data-rm-img`/`video`/`audio`, `data-src`/`before`/`after`/`poster`, `loadImage`/`loadMedia`): **abs paths only** (no `<img/video/audio src>`, `file://`, `./`, `../`, bare names); `genui publish`/`create_genui` archive temp files (`genui-asset:...`).
  - **Workspace files** (`data-rm-code`/`diff`, `data-file`, `read*`/`openFile`): repo-relative or abs (no `./`, `../`, `fetch()`, `<a href="./...">`).
- **Bridge**: `ramulus.state`/`localStorage`, `submit()`, `openUri`/`openUrl`/`openFile`/`openDiff`, `read*`, `loadImage`/`loadMedia`.
- **Sandbox** (`connect-src 'none'`): no CDNs/fetches/Tailwind/`100vh` (`80–1500px`), no `:root` overrides or hardcoded bg, responsive `360–900px`, order `<style>` → HTML → `<script>`.

## References
| Need | Read |
| --- | --- |
| Tokens, `.rm-*` classes & 127 icons | [Design system & native kit](references/design-system.md) |
| Offline `chart`/`d3`/`katex`/`marked`/`react`/`three`, Mermaid & bridge | [Libraries & native bridge](references/libs-and-bridge.md) |
| Recording, sampling and playback | [Motion replay](references/motion-replay.md) |
| `[data-rm-*]` widgets, paths, state & media RPCs | [Widgets, state & media RPC](references/widgets-and-media.md) |
