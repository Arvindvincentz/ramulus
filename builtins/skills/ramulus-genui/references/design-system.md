# Ramulus GenUI Design System, Liquid Glass & Native UI Kit

GenUI surfaces receive Ramulus tokens, Liquid Glass styles, icons, and `genui-kit.css` primitives. Palette, appearance, translucency, density, and typography update live.

## 4-Tier Liquid Glass hierarchy (synced with Settings › Appearance)
- **Tier 2 — Stage-adaptive reading sheet (`.rm-card`)**: Use `--stage-card` with `--stage-border`, `--stage-shadow`, `--stage-rim`, and zero `backdrop-filter`. Stage glass off or reduced transparency makes `--stage-card` solid `--raised`; `data-glass` controls chrome and overlays.
- **Tier 3 — Translucent sheet (`.rm-glass-sheet`)**: Slide-in drawers or detail panels (`--glass-sheen-sheet`, `--glass-sheet`, `--glass-blur-sheet`, `--glass-highlight`).
- **Tier 4 — Floating frosted overlays (`.rm-glass`, `.rm-glass-pill`)**: Floating HUD cards, legends, controls, and capsules over `.rm-stage`, D3 graphs, or Three.js canvases. Collapse to opaque when `data-glass="off"`, during radial theme transitions, or under `prefers-reduced-transparency: reduce`.
- **Liquid Lens active pills (`.rm-seg`, `.rm-tab`)**: Active segmented controls and tab pills use `--glass-lens-bg` and `--glass-lens-shadow`.

## Live CSS tokens (provide standalone fallbacks; never redefine on `:root`)
- **Surfaces & borders**: `--surface`, `--raised`, `--inset`, `--sidebar`, `--hairline`, `--border`, `--stage-border`, `--stage-shadow`, `--stage-rim`, `--hover`, `--selection`, `--selection-text`
- **Text & brand**: `--text`, `--secondary`, `--text-dim`, `--link`, `--brand-accent`, `--button`, `--button-text`, `--focus`, `--focus-glow`
- **Status & charts**: `--status-running`, `--status-accepted` / `--status-ok`, `--status-attention`, `--status-error`, `--diff-added`, `--diff-removed`; `--chart-1` .. `--chart-6` (also via `window.ramulus.palette()`)
- **Liquid Glass**: `--glass-surface`, `--glass-surface-curve`, `--glass-pop`, `--glass-dialog`, `--glass-sheet`, `--glass-divider`, `--glass-sheen-pop`, `--glass-sheen-sheet`, `--glass-blur`, `--glass-blur-sheet`, `--glass-tip-blur`, `--glass-rim`, `--glass-edge-glow`, `--glass-rim-bottom`, `--glass-highlight`, `--glass-border`, `--glass-pill-bg`, `--glass-pill-shadow`, `--glass-lens-bg`, `--glass-lens-shadow`
- **Typography & numerals**: `--font-sans`, `--font-prose`, `--font-mono`, `--text-scale`, `--text-display`, `--text-heading`, `--text-title`, `--text-body`, `--text-meta`, `--text-caption`, `--text-micro`, `--weight-regular` (400) .. `--weight-bold` (700). Add `.num` for `tabular-nums`.
- **Concentric geometry (`outer = inner + inset`)**: `--radius-pill` (`999px`), `--radius-round` (`50%`), `--radius-mark` (`8px`), `--radius-nav` (`12px`), `--radius-control` (`16px`), `--radius-menu` (`18px`), `--radius-card` (`22px`), `--radius-dialog` (`28px`)
- **Motion**: `--motion-feedback` (`120ms`), `--motion-surface` (`180ms`), `--motion-overlay` (`220ms`), `--ease-standard`, `--ease-expo`, `--ease-spring`

## Ready-made native `.rm-*` classes
- **Containers**: `.rm-card`, `.rm-subcard` (`data-interactive="true"` for spring press), `.rm-glass`, `.rm-glass-pill`, `.rm-glass-sheet`, `.rm-stage`, `.rm-stack`, `.rm-row`, `.rm-between`, `.rm-grid` (`--rm-min: 180px`)
- **Typography & metrics**: `.rm-eyebrow`, `.rm-title`, `.rm-sub`, `.rm-kpi` + `.rm-kpi-val.num` + `.rm-kpi-delta.is-up|.is-down`
- **Controls**: `.rm-btn` (`.is-primary`, `.is-ghost`, `.is-sm`), `.rm-seg` (`button[aria-pressed="true"]`), `.rm-tabs` + `.rm-tab[aria-selected="true"]`, `.rm-input`, `.rm-select`, `.rm-range`, `.rm-pill`, `.rm-badge` (`.is-ok`, `.is-warn`, `.is-err`, `.is-info`, `.is-accent`), `.rm-progress` (`<div class="rm-progress"><i style="width:68%"></i></div>`)
- **Rich content**: `.rm-table-wrap > table.rm-table` (plain `<table>` and `marked` `.rm-md` tables auto-wrap into a responsive scroll shell with `.rm-table`; `<ul>`/`<ol>`/checklists, `<dl>`, and inline `<code>` inherit zero-specificity Ramulus styling automatically), `.rm-list` (`.is-cards` / `.is-centered`, with `<li/>` or `.rm-list-item` `[data-interactive="true"]` → `.rm-list-icon` `[.is-ok|.is-warn|.is-err|.is-info|.is-accent]` or `.rm-list-num` + `.rm-list-body` > `.rm-list-title` + `.rm-list-desc` + `.rm-list-end`), `.rm-disc-group`, `.rm-callout` (`.is-tip`, `.is-warn`, `.is-err`), `.rm-chip`, `.rm-mermaid`, `.rm-math`, `.rm-math-block`, `.rm-md`, `.rm-timeline > .rm-step` (`.is-ok|.is-active|.is-warn|.is-err` with `.rm-step-head`/`.rm-step-title`/`.rm-step-time`/`.rm-step-desc`), `.rm-kv > .rm-kv-row > (.rm-kv-k + .rm-kv-v)` (auto-stacks cleanly on phones and narrow panes `≤520px`)

## Scope custom styles

GenUI inserts widget controls into your card. A rule like `.report button` can add rounded borders to every thumbnail and playback control in the report. Similarly, `.report img` can resize gallery previews.

Keep the native `.rm-btn` styling and add a dedicated class to align only the reset button at the end of the row.

```html
<style>.report-action { margin-inline-start: auto; }</style>
<form class="rm-row">
  <label><input type="checkbox"> Failures only</label>
  <button type="reset" class="rm-btn report-action">Reset filters</button>
</form>
```

## Native Ramulus icons (127 built-in, zero external dependencies)
- **Declarative HTML (preferred)**: `<i data-rm-ic="check" data-size="14"></i>`, `<i data-rm-ic="branch"></i>`, `<i data-rm-ic="compare"></i>` — auto-hydrates on initial load **and** after dynamic JS `innerHTML` updates (via live `MutationObserver`).
- **Programmatic JS (returns an SVG HTML string, NOT a DOM Node)**: `window.ramulus.icon("compare", { size: 16, label: "Open diff" })` — interpolate into HTML templates or assign via `el.innerHTML = ...` / `el.outerHTML = ...` / `insertAdjacentHTML`. **Never** pass the return value to `el.replaceWith()`, `el.appendChild()`, `el.append()`, or `el.textContent`, which insert escaped literal `<svg ...>` source text. (Common names: `check`, `checks`, `sparkles`, `spark`, `bolt`, `info`, `file`, `folder`, `branch`, `commit`, `compare`, `diagram`, `spec`, `wiki`, `suites`, `palette`, `sun`, `moon`, `sliders`, `server`, `agent`, `clock`, `target`, `shield`, `code`, `play`, `pause`, `arrowR`, `download`, `copy`; list all via `window.ramulus.iconNames()`).
