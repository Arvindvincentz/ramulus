# Ramulus visual & frontend acceptance checklist

Use this checklist when inspecting rendered screenshots or live views for **T1** (and any UI-touching **T2–T5**) changes. Every visual claim must be backed by actually opening and inspecting the captured images — never by DOM assertions alone.

Start with `pnpm verify:remote collect <id> --media`. Inspect the visual manifest and PNGs against the actual PR revision. The shell and Library sweeps pair English Light with Chinese Dark on live H5. Record review findings separately. Cover other states, languages, touch, real PWA, transitions, target devices and feature paths as relevant. Use `--baseline <reviewed-visual-directory>` with `collect --media` to compare captures from the same scenario. Never auto-accept a new image hash.

## 1. Responsive viewport matrix

Ramulus uses four strictly monotonic shell tiers measured in effective CSS pixels (`packages/workbench-ui/src/shell/context.ts`):

| Tier | Representative viewport | Breakpoint rule | Key behaviors to inspect |
| --- | --- | --- | --- |
| **Wide** | `1440 × 900` (Desktop) · `1180 × 820` (Landscape Tablet PWA) | `w ≥ 1040` | Fixed `54px` rail (or `rail=off` bottom-left dock), cooperative dual-dock (left sidebar + stage + right inspector), smooth proportional yield without overlapping stage; on landscape tablet PWA verify coarse-pointer hit targets, `formFactor="tablet"`, and corner clearance. |
| **Medium-Dock** | `1024 × 640` / `860 × 640` (Landscape Tablet H5) | `860 ≤ w < 1040` | Mutual-exclusion single-dock (zero stage overlap); constrained `600–700px` landscape H5 height (`data-vh-band="tight"`/`"compact"`): verify bottom-left `AvatarMenu`, popovers, dialogs, and `rail=off`/`rail=on` fit cleanly without clipping or covering the top header under coarse touch targets. |
| **Medium-Sheet** | `820 × 1180` (Portrait Tablet) | `720 ≤ w < 860` | Full-width stage; left/right panels slide over as symmetric scrimmed frosted glass drawers (dimmed topbar controls stay `inert`); Settings uses single-column `push` navigation. |
| **Mobile** | `390 × 844` (Phone) | `w < 720` | Master–Detail (`Hub ↔ Detail`), floating frosted bottom tab bar, 3-slot Detail header + Open-Tabs bottom sheet, thumb-zone composer, GPU-composited `BottomSheet`s. |

Additional boundary viewports when touching shell, splits, overlays, or mobile gestures:
- **Exact tier boundaries**: `1039px` vs `1040px`, `859px` vs `860px`, `719px` vs `720px` (verify `<Stage>` stays mounted across the `720px` transition and split state survives round-trip).
- **Landscape tablet H5/PWA stress**: `1024 × 640` and `860 × 640` with `pointer: coarse` (emulating real Android/iPad browser toolbars + touch targets) — verify bottom-left `AvatarMenu` (root + in-place Language & Display subviews), `rail=off` ↔ `rail=on` live re-anchoring, and `Settings` fit without overflow clipping.
- **Narrow pane inside a wide window**: split pane width `≤ 600px` inside `1440×900` (verify container queries and vertical row-split stacking at `w ≤ 600 && h ≥ 460`).
- **Short phone landscape**: e.g., `844 × 390` (`w ≤ 900 && h ≤ 500`) — verify mobile tier activates cleanly without clipping composer, headers, or sheets.

**Minimum viewport rule**:
- Scoped component/style edits: at least affected **Desktop (`1440×900`) + Phone (`390×844`)** (plus **Landscape Tablet** `1024×640` / `1180×820` if the component or overlay height adapts there).
- Shell, navigation, header, sidebar, composer, overlay, or multi-column layout edits: **all 4 core tiers** above, explicitly including both **landscape tablet H5/PWA** (`1180×820`, `1024×640`/`860×640`) and **portrait tablet** (`820×1180`).

## 2. State & interaction matrix

Do not stop at the default initial render. Navigate into the changed surface and capture the states that apply:

- **Populated / realistic data**: typical items, badges, metadata, multi-line titles, active selections.
- **Empty state**: warm, welcoming, actionable, well-centered, zero broken icon/layout alignment.
- **Loading / streaming state**: skeleton/spinner alignment, streaming Markdown stability (no jitter, no unmounted code/table jumps), stop/queue controls clearly positioned.
- **Dense / overflow edge cases**: very long titles/paths/URLs, many rows/tabs/chips, scroll container boundaries, no horizontal page overflow or double scrollbars.
- **Error & recovery state**: inline validation, failed turn / `outcome_unknown` recovery cards, disconnected/stale banner clarity, readable contrast on semantic error tints.
- **Overlays & nesting**: dialogs, `.dlg.wiz` steps (first step, middle step, completion `WizardDone`), bottom-left `AvatarMenu` (root + in-place Language and Display & scale subviews, especially on landscape tablet `600–700px` height), popovers/trigger menus (`@`/`/`/`#`), dropdowns, context menus, slide-over sheets, lightboxes — verify backdrop dimming, z-index order, and **viewport clamping** near screen edges without covering the top header.
- **Interactive lifecycle**: keyboard `:focus-visible` glow, hover washes (fine pointer only), `:active` tactile press, **open → close → interrupted transition**, and completing the primary action **after resizing**.

## 3. Theme, material & locale coverage

- **Appearance polarity (mandatory)**: always inspect both **Light** and **Dark** modes.
  - In Dark mode specifically check: muted secondary text legibility, surface separation between Tier 1 chrome / Tier 2 stage / Tier 4 popovers, softened top specular glass rims (`--glass-rim`), inline code/diff/badge contrast, and dark-mode swatch polarity.
- **Curated palettes (spot check)**: when editing palette/surface/border/accent tokens or shared components, verify at least one non-default palette alongside default `ramulus` (from `ramulus`, `paper`, `rose`, `iris`, `slate`, `neutral`), confirming no hardcoded off-palette blues or unstyled browser defaults appear.
- **Four-tier translucency & opaque fallback**:
  - Tier 1 (window chrome/rail/sidebars) feels cohesive; Tier 2 (reading stage, threads, editors, Settings body) stays strictly **solid opaque** with full text contrast; Tier 3 (slide-over sheets) and Tier 4 (floating popovers/dialogs/HUDs) stay crisp and legible.
  - Spot-check `--tl: 0` (or `prefers-reduced-transparency: reduce`) when touching glass/surface CSS so opaque mode has no missing borders, washed-out separation, or broken shadows.
- **Bilingual fit (`zh-CN` & `en`)**: when editing copy, buttons, tabs, headers, or rail items, check both locales to confirm no awkward line wraps, clipped pills, or widened `54px` destination rail.

## 4. Ramulus visual craft audit (pixel-level inspection)

While looking closely at each screenshot, check every applicable item against [DESIGN.md](../../../../DESIGN.md):

- **Concentric geometry**:
  - Controls (buttons, pills, tags, switches, single-line inputs, segmented controls) remain true capsules (`--radius-pill: 999px`).
  - Icon-only buttons, avatars, status dots, and knobs remain true circles (`--radius-round: 50%`).
  - Nested containers follow `outer = inner + inset` using shared tokens (`--radius-mark` `8px`, `--radius-nav` `12px`, `--radius-control` `16px`, `--radius-menu` `18px`, `--radius-card`/`--radius-message` `22px`, `--radius-composer`/`--radius-dialog` `28px`) — no sharp-box regressions, pinched corners, or arbitrary one-off radii.
- **Interaction surface grammar**:
  - Multi-decision setup/scoping/pairing/scheduling uses `.dlg.wiz` (`WizardRail`, `WizardHead`, `WizardOptionCard`, `WizardToggleList`, `WizardDone`) — not a stacked raw form.
  - Meaningful 2–6 option selections use visual option cards or segmented controls — not naked `<select>` dropdowns or raw checkbox walls.
  - `formDialog` is used only for 1–2 field atomic edits; `.dlg.confirm` is used for concise confirmations.
- **Hierarchy & uncluttered copy**:
  - Clear visual hierarchy, generous breathing room, readable body text and contrast, tabular numerals (`.num`) where counts/timings align.
  - No redundant helper copy repeating headings, button labels, or obvious state.
- **Touch & pointer craft**:
  - No hover-only primary actions hidden on coarse-pointer/mobile views.
  - Coarse-pointer interactive targets meet `≥ 44 × 44px` spacing/hit area without cramped adjacent taps.
- **Motion & boot hygiene**:
  - Radial theme transition runs cleanly without glass flicker; `prefers-reduced-motion` disables non-essential animation cleanly.
  - Zero flash of unstyled/wrong-theme content (FOUC), zero unexpected layout shift (CLS), and clean thin pill scrollbars without stray OS scrollbar chrome.

## 5. Inspect-fix-recapture & sharing loop

1. Save screenshots outside the Git repository using clear names: `<surface>-<state>-<viewport>-<theme>.png`.
2. Open and visually examine **every** screenshot before forming conclusions.
3. For each screenshot, note concrete visual observations (alignment, contrast, spacing, overflow, radii, layering).
4. If any defect is visible — even subtle alignment, contrast, or clipping issues — fix the code, rebuild/reload, and **re-capture the exact view** to confirm the fix before reporting completion.
5. **Share visual evidence directly in your reply (and in PRs)**:
   - **Animations, complex interactions, multi-step interaction flows, or dynamic visual effects**: prefer a short video/replay (normal speed first, optional slow pass; label sampled frames or speed changes; if recording is unavailable, state why and share key frames).
   - **Frontend, layout, theme, or styling changes (static visuals)**: share key final screenshots (including before/after comparisons when defects were fixed).
   - **Whenever visuals aid understanding**: include supporting screenshots or annotated images even outside pure styling changes when they help users or reviewers grasp the context faster.
   - Deliver via `ramulus-genui` (`data-rm-video`, `data-rm-showcase`, `data-rm-compare`, `data-rm-img`) inside Ramulus, follow the documented inline HTML spec when another chat environment supports it, attach/embed media directly if supported, or provide readable out-of-repo file paths (keeping referenced screenshots and videos intact after teardown) in plain-text environments.
