// GPU-composited motion for Stage splits, panes, tabs, divider resets, and the mobile Create handoff.
// Uses Web Animations API (`transform` + `opacity` only — zero `grid-template-columns` or layout
// thrash, zero text-stretching scaleX/scaleY on surviving panes, zero residual inline styles).
// Automatically disables under `prefers-reduced-motion: reduce`, active drag resize, or non-layout DOMs.
import type { LayoutNode } from "../state/layout.ts";
import type { MobileTabId } from "../state/ui-store.ts";
import { motionTime } from "../ui/gesture-motion.ts";
import type { Seats } from "./context.ts";

const EASE_EXPO = "cubic-bezier(0.16, 1, 0.3, 1)";
const SPLIT_ENTER_MS = 240;
const SPLIT_SETTLE_MS = 220;
const SPLIT_SWAP_MS = 240;
const TAB_FLIP_MS = 190;
const TAB_REVEAL_MS = 140;
const MOBILE_TAB_ORDER: MobileTabId[] = ["workbench", "companion", "create", "computer", "more"];
const SIDEBAR_DOCK_ENTER_MS = 240;
export const SIDEBAR_DOCK_EXIT_MS = 210;
const STAGE_DOCK_SETTLE_MS = 230;
const RAIL_ENTER_MS = 220;

export interface PaneRectSnap {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TabOffsetSnap {
  left: number;
  top: number;
}

const activeAnimations = new WeakMap<HTMLElement, Animation>();
const dockComposerSelector = ":scope > .dock > .dock-in > .composer";
interface MobileCreateOrigin {
  rect: DOMRect;
  width: number;
}

const mobileCreateHandoffs = new WeakMap<HTMLElement, string>();

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** The layout paints a stationary tint behind each visible pane in this mode. */
function hasGlassBackdrop(): boolean {
  const root = document.documentElement;
  // A solid canvas removes the wallpaper, but the reading tint can still be translucent.
  return (
    root.hasAttribute("data-native-translucency") ||
    root.dataset.backdropActive === "true" ||
    (root.dataset.backdrop === "none" && root.dataset.stageGlass !== "off")
  );
}

export function canAnimateStage(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (document.visibilityState === "hidden" || document.documentElement.dataset.windowInactive === "true") return false;
  if (typeof Element === "undefined" || typeof Element.prototype.animate !== "function") return false;
  if (prefersReducedMotion()) return false;
  if (document.documentElement.classList.contains("is-shell-resizing")) return false;
  return true;
}

function runAnimation(el: HTMLElement, keyframes: Keyframe[], options: KeyframeAnimationOptions): Animation | null {
  activeAnimations.get(el)?.cancel();
  try {
    const anim = el.animate(keyframes, { fill: "none", ...options });
    // Suppress unhandled AbortError rejections when a newer transition cancels this animation.
    anim.finished?.catch?.(() => {});
    activeAnimations.set(el, anim);
    const clear = () => {
      if (activeAnimations.get(el) === anim) activeAnimations.delete(el);
    };
    anim.onfinish = clear;
    anim.oncancel = clear;
    return anim;
  } catch {
    return null;
  }
}

/** Capture the full draft before submission clears the editor and releases the bottom nav. */
export function captureMobileCreateComposer(draft: HTMLElement | null): MobileCreateOrigin | null {
  if (!draft || !canAnimateStage()) return null;
  const app = draft.closest<HTMLElement>('.app[data-tier="mobile"][data-mobile-view="hub"][data-mobile-tab="create"]');
  const rect = draft.querySelector(dockComposerSelector)?.getBoundingClientRect();
  if (!app || !rect?.height || !rect.width) return null;
  return { rect, width: app.clientWidth };
}

export function handoffMobileCreate(draft: HTMLElement, tabKey: string) {
  const app = draft.closest<HTMLElement>('.app[data-tier="mobile"][data-mobile-view="hub"][data-mobile-tab="create"]');
  if (app) mobileCreateHandoffs.set(app, tabKey);
}

/** Move the original composer into the reply position while the Host processes the first send. The keyboard owns the parent dock. */
export function animateMobileCreate(container: HTMLElement, origin: MobileCreateOrigin | null) {
  if (!origin || !canAnimateStage()) return;
  const app = container.closest<HTMLElement>('.app[data-tier="mobile"]');
  if (!app || app.clientWidth !== origin.width) return;
  const style = getComputedStyle(app);
  const duration = motionTime(style, "--motion-sheet", 0);
  if (!(duration > 0)) return;
  const options = { duration, easing: style.getPropertyValue("--ease-standard").trim() };
  const animations: Animation[] = [];
  const play = (el: HTMLElement | null, from: Keyframe, to: Keyframe) => {
    if (!el) return;
    const anim = runAnimation(el, [from, to], options);
    if (anim) animations.push(anim);
  };
  const composer = container.querySelector<HTMLElement>(dockComposerSelector);
  const rect = composer?.getBoundingClientRect();
  if (composer && rect?.height && rect.width) {
    const zoom = Number(style.getPropertyValue("--css-zoom")) || 1;
    // Do not duplicate a large keyboard or viewport displacement.
    const delta = clamp((origin.rect.bottom - rect.bottom) / zoom, -100, 100);
    if (Math.abs(delta) >= 1) play(composer, { transform: `translate3d(0, ${delta}px, 0)` }, { transform: "none" });
    // Scale only the empty surface. The editor and controls stay at their native size.
    const sx = origin.rect.width / rect.width;
    const sy = Math.min(origin.rect.height / rect.height, 2.5);
    if (!composer.hasAttribute("data-morphing"))
      play(composer.querySelector(".composer-surface"), { transform: `scale(${sx}, ${sy})` }, { transform: "none" });
  }
  play(
    container.querySelector(".scroll-stage > .scroll > .col"),
    { opacity: 0.3, transform: "translate3d(0, 16px, 0)" },
    { opacity: 1, transform: "none" },
  );
  if (!animations.length) return;
  // A backgrounded page can suspend the animation timeline. Never hold a receipt on it.
  const finished = new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, duration);
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      clearTimeout(timeout);
      resolve();
    });
  });
  return {
    finished,
    cancel: () => {
      for (const animation of animations) animation.cancel();
    },
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function hasEmbeddedSurface(paneEl: HTMLElement): boolean {
  return Boolean(
    paneEl.querySelector('webview, iframe, .wbb-webview, .wbb-dt-webview, .pane-body[data-key^="browser:"]'),
  );
}

/**
 * Produces a topology-only signature for a Stage `LayoutNode` tree (split IDs, directions, and pane IDs
 * in order, intentionally ignoring `ratio`) so dragging dividers never triggers split choreography.
 */
export function layoutTopologySignature(node: LayoutNode): string {
  if (node.kind === "pane") return `p:${node.id}`;
  return `s:${node.id}:${node.dir}(${layoutTopologySignature(node.a)},${layoutTopologySignature(node.b)})`;
}

/** Captures visible `.pane[data-pane]` rects relative to `grpEl` (scroll- and zoom-invariant). */
export function capturePaneRects(grpEl: HTMLElement): Map<string, PaneRectSnap> {
  const out = new Map<string, PaneRectSnap>();
  const grpRect = grpEl.getBoundingClientRect();
  if (grpRect.width <= 0 || grpRect.height <= 0) return out;
  const nodes = grpEl.querySelectorAll<HTMLElement>(".pane[data-pane]");
  for (const el of nodes) {
    const id = el.dataset.pane;
    if (!id || el.getAttribute("aria-hidden") === "true" || el.style.display === "none") continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) continue;
    out.set(id, {
      left: r.left - grpRect.left,
      top: r.top - grpRect.top,
      width: r.width,
      height: r.height,
    });
  }
  return out;
}

function paneSelectorId(paneId: string) {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(paneId) : paneId;
}

function findPaneElement(grpEl: HTMLElement, paneId: string): HTMLElement | null {
  return grpEl.querySelector<HTMLElement>(`.pane[data-pane="${paneSelectorId(paneId)}"]`);
}

// Desktop renders the pane and its layout slot in separate layers. Touch
// layouts nest the pane in the slot. The slot identifies the *local* seam
// even when the split is several levels deep or the other pane is tucked.
function splitSeam(group: HTMLElement, pane: HTMLElement, id: string) {
  const slot =
    pane.closest(".split > .pane-slot") ?? group.querySelector(`.grp-layout [data-slot-pane="${paneSelectorId(id)}"]`);
  const divider = (slot?.parentElement ?? group).querySelector<HTMLElement>(":scope > .divider");
  if (!divider || divider.style.display === "none") return null;
  return {
    divider,
    vertical: divider.getAttribute("aria-orientation") !== "horizontal",
    direction: slot === divider.previousElementSibling ? 1 : -1,
  };
}

/** A pair fills the stage. Its union is already cached, so merging doesn't need
 * a synchronous layout of the newly widened editor or conversation. */
export function mergedPaneRect(rects: ReadonlyMap<string, PaneRectSnap>, id: string) {
  if (rects.size !== 2 || !rects.has(id)) return;
  const [a, b] = rects.values();
  if (!a || !b) return;
  const left = Math.min(a.left, b.left);
  const top = Math.min(a.top, b.top);
  return new Map([
    [
      id,
      {
        left,
        top,
        width: Math.max(a.left + a.width, b.left + b.width) - left,
        height: Math.max(a.top + a.height, b.top + b.height) - top,
      },
    ],
  ]);
}

/**
 * Animates Stage split open, split close, and split swap transitions synchronously in `useLayoutEffect`
 * before browser paint, keeping DOM mounts/unmounts completely synchronous.
 */
export function animateStageLayoutChange(
  grpEl: HTMLElement,
  prevRects: ReadonlyMap<string, PaneRectSnap>,
  nextRects: ReadonlyMap<string, PaneRectSnap>,
): void {
  if (!canAnimateStage() || prevRects.size === 0 || nextRects.size === 0) return;

  const addedIds: string[] = [];
  const removedIds: string[] = [];
  const persistedIds: string[] = [];

  for (const id of nextRects.keys()) {
    if (prevRects.has(id)) persistedIds.push(id);
    else addedIds.push(id);
  }
  for (const id of prevRects.keys()) {
    if (!nextRects.has(id)) removedIds.push(id);
  }

  // Keep the frame and its tint at the final size. Settle the content from its
  // former side without covering the vacated area or stretching text.
  for (const id of persistedIds) {
    const pane = findPaneElement(grpEl, id);
    const body = pane?.querySelector<HTMLElement>(":scope > .pane-body");
    if (!body || !pane) continue;
    cancelStageMotion(body);
    if (!removedIds.length || addedIds.length) continue;
    cancelStageMotion(pane);
    const prev = prevRects.get(id);
    const next = nextRects.get(id);
    if (!prev || !next || hasEmbeddedSurface(body)) continue;
    const dx = clamp(prev.left - next.left + (prev.width - next.width) / 2, -16, 16);
    const dy = clamp(prev.top - next.top + (prev.height - next.height) / 2, -12, 12);
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    runAnimation(
      body,
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0)`, opacity: 0.94 },
        { transform: "none", opacity: 1 },
      ],
      { duration: SPLIT_SETTLE_MS, easing: EASE_EXPO },
    );
  }
  if (removedIds.length && !addedIds.length) return;

  // Moving transparent panes across one another superimposes their contents.
  // Reveal the changed panes in place and never overlay a second exit tint.
  if (hasGlassBackdrop()) {
    for (const [id, next] of nextRects) {
      const prev = prevRects.get(id);
      if (!prev || prev.left !== next.left || prev.top !== next.top || removedIds.length) {
        animateTabPanelReveal(findPaneElement(grpEl, id));
      }
    }
    return;
  }

  // Keep opaque borders and hit targets on their final grid, too. Only
  // the new pane's own divider should grow when a nested split opens.
  const revealed = new Set<HTMLElement>();
  for (const id of addedIds) {
    const pane = findPaneElement(grpEl, id);
    if (!pane) continue;
    const seam = splitSeam(grpEl, pane, id);
    const target = pane.querySelector<HTMLElement>(":scope > .pane-body") ?? pane;
    const dx = seam?.vertical ? seam.direction * 14 : 0;
    const dy = seam && !seam.vertical ? seam.direction * 12 : 0;
    const timing = { duration: SPLIT_ENTER_MS, easing: EASE_EXPO };
    if (hasEmbeddedSurface(pane) || !seam) {
      runAnimation(target, [{ opacity: 0.68 }, { opacity: 1 }], timing);
    } else {
      runAnimation(
        target,
        [
          { opacity: 0.68, transform: `translate3d(${dx}px, ${dy}px, 0)` },
          { opacity: 1, transform: "none" },
        ],
        timing,
      );
    }
    if (!seam || revealed.has(seam.divider)) continue;
    revealed.add(seam.divider);
    runAnimation(
      seam.divider,
      [
        { opacity: 0, transform: seam.vertical ? "scaleY(0.45)" : "scaleX(0.45)" },
        { opacity: 1, transform: "none" },
      ],
      timing,
    );
  }

  // A swap or insertion can move an existing pane across several columns.
  // Indicate its direction inside its own frame without crossing a neighbor.
  for (const id of persistedIds) {
    const prev = prevRects.get(id);
    const next = nextRects.get(id);
    if (!prev || !next) continue;
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.max(Math.abs(dx), Math.abs(dy)) <= 4) continue;
    const body = findPaneElement(grpEl, id)?.querySelector<HTMLElement>(":scope > .pane-body");
    if (!body || hasEmbeddedSurface(body)) continue;
    runAnimation(
      body,
      [
        { transform: `translate3d(${clamp(dx, -24, 24)}px, ${clamp(dy, -18, 18)}px, 0)`, opacity: 0.9 },
        { transform: "none", opacity: 1 },
      ],
      { duration: addedIds.length ? SPLIT_SETTLE_MS : SPLIT_SWAP_MS, easing: EASE_EXPO },
    );
  }
}

/** Settle the displaced branch when double-clicking a divider to reset 50/50. */
export function animateDividerReset(splitEl: HTMLElement | null, prevRatio: number, nextRatio: number): void {
  if (!splitEl || !canAnimateStage() || Math.abs(prevRatio - nextRatio) < 0.01) return;
  const isCol = splitEl.classList.contains("split-col");
  const delta = (prevRatio - nextRatio) * 32;
  const secondBranch = splitEl.lastElementChild;
  if (!(secondBranch instanceof HTMLElement)) return;
  let target = secondBranch.classList.contains("pane")
    ? secondBranch
    : secondBranch.querySelector<HTMLElement>(".pane");
  if (!target) {
    const slotPaneId =
      secondBranch.dataset.slotPane ?? secondBranch.querySelector<HTMLElement>("[data-slot-pane]")?.dataset.slotPane;
    const grpEl = splitEl.closest<HTMLElement>(".grp");
    if (slotPaneId && grpEl) target = findPaneElement(grpEl, slotPaneId);
  }
  if (!target || hasEmbeddedSurface(target)) return;
  // A translated border would detach from its stationary rounded tint.
  if (hasGlassBackdrop()) {
    animateTabPanelReveal(target);
    return;
  }
  const dx = isCol ? 0 : clamp(delta, -28, 28);
  const dy = isCol ? clamp(delta, -24, 24) : 0;
  runAnimation(
    target.querySelector<HTMLElement>(":scope > .pane-body") ?? target,
    [{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: "none" }],
    {
      duration: 200,
      easing: EASE_EXPO,
    },
  );
}

// Offsets describe final layout. During a second update the user is still
// seeing some of the first translation. Recover it without a style/layout read.
const tabTravel = new WeakMap<Animation, { x: number; y: number; opacity: number }>();

function glideTab(tab: HTMLElement, x: number, y: number, opacity: number) {
  const previous = activeAnimations.get(tab);
  const motion = previous && tabTravel.get(previous);
  if (previous && motion) {
    const remaining = 1 - (previous.effect?.getComputedTiming?.().progress ?? 0);
    x += motion.x * remaining;
    y += motion.y * remaining;
    opacity = 1 - (1 - motion.opacity) * remaining;
  }
  const animation = runAnimation(
    tab,
    [
      { opacity, transform: `translate3d(${x}px, ${y}px, 0)` },
      { opacity: 1, transform: "none" },
    ],
    { duration: TAB_FLIP_MS, easing: EASE_EXPO },
  );
  if (animation) tabTravel.set(animation, { x, y, opacity });
}

/** Newly joined tabs settle into the strip without measuring the widened stage. */
export function animateJoinedTabs(strip: HTMLElement, previous: ReadonlyMap<string, TabOffsetSnap>) {
  if (!canAnimateStage() || !previous.size) return;
  for (const tab of strip.querySelectorAll<HTMLElement>(".tab[data-key]")) {
    if (!tab.dataset.key || previous.has(tab.dataset.key)) continue;
    glideTab(tab, 10, 0, 0.68);
  }
}

/** Read new positions after layout and before paint. A fresh observer also
 * delivers when siblings swap places without resizing their container. */
export function measureAfterLayout(element: HTMLElement, measure: () => void) {
  const observer = new ResizeObserver(() => {
    observer.disconnect();
    measure();
  });
  observer.observe(element);
  return () => observer.disconnect();
}

/** Captures current scroll-independent tab offsets without starting any animations. */
export function measureTabStripOffsets(stripEl: HTMLElement): Map<string, TabOffsetSnap> {
  const nextOffsets = new Map<string, TabOffsetSnap>();
  const tabs = stripEl.querySelectorAll<HTMLElement>(".tab[data-key]");
  for (const el of tabs) {
    const key = el.dataset.key;
    if (key) nextOffsets.set(key, { left: el.offsetLeft, top: el.offsetTop });
  }
  return nextOffsets;
}

/**
 * Performs scroll-independent FLIP sliding for `.tab[data-key]` pills inside a tab strip
 * whenever tabs are added, closed, or reordered, and gently animates newly inserted tabs in.
 */
export function animateTabStripFlip(
  stripEl: HTMLElement,
  prevOffsets: ReadonlyMap<string, TabOffsetSnap>,
  replacedKey?: string | null,
): Map<string, TabOffsetSnap> {
  // Read the entire strip before starting any motion. Alternating offset reads
  // with animations forces style resolution per tab when two large groups join.
  const nextOffsets = measureTabStripOffsets(stripEl);
  const tabs = stripEl.querySelectorAll<HTMLElement>(".tab[data-key]");
  const canAnimate = canAnimateStage() && prevOffsets.size > 0;

  for (const el of tabs) {
    const key = el.dataset.key;
    if (!key) continue;
    const next = nextOffsets.get(key);
    if (!canAnimate || !next) continue;

    const prev = prevOffsets.get(key);
    if (!prev) {
      if (replacedKey && key === replacedKey) continue;
      glideTab(el, -8, 0, 0.68);
      continue;
    }

    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.abs(dy) > 1) {
      // A wrapping tab should not cut diagonally across both rows of titles.
      cancelStageMotion(el);
      glideTab(el, 0, clamp(dy, -10, 10), 0.72);
    } else if (Math.abs(dx) > 1) {
      glideTab(el, clamp(dx, -260, 260), 0, 1);
    }
  }

  return nextOffsets;
}

/**
 * Whisper-fast, pure-opacity tab reveal when switching between warm tabs in a pane.
 * Pure opacity avoids creating any transform containing block; skips panels hosting
 * `<webview>` / `<iframe>` surfaces or columns already running a cold-load crossfade.
 */
export function animateTabPanelReveal(panelEl: HTMLElement | null): void {
  // A kept conversation is already painted in place. Fading the entire
  // transcript and composer again makes rapid switches flash.
  if (panelEl?.dataset.tabPanel?.startsWith("agent:")) return;
  if (!panelEl || !canAnimateStage() || hasEmbeddedSurface(panelEl)) return;
  if (panelEl.querySelector('.col[data-reveal="fade"]')) return;
  const app = panelEl.closest<HTMLElement>('.app[data-tier="mobile"]');
  if (app && panelEl.dataset.tabPanel && mobileCreateHandoffs.get(app) === panelEl.dataset.tabPanel) return;
  runAnimation(panelEl, [{ opacity: 0.84 }, { opacity: 1 }], {
    duration: TAB_REVEAL_MS,
    easing: EASE_EXPO,
  });
}

/**
 * Mirror push-in entrance for Mobile / Web H5 Hub → Detail transitions, symmetric with
 * interactive swipe-back. Uses pure GPU `transform` + `opacity` (or pure opacity when hosting
 * embedded surfaces) with zero residual inline styles.
 */
export function animateMobileDetailEnter(stageEl: HTMLElement | null, tabKey?: string | null): Animation | null {
  if (!stageEl) return null;
  const app = stageEl.closest<HTMLElement>(".app");
  if (app && mobileCreateHandoffs.has(app)) {
    const created = mobileCreateHandoffs.get(app);
    mobileCreateHandoffs.delete(app);
    if (created === tabKey) return null;
  }
  const enter = revealMobilePage(stageEl, 20);
  if (!enter) return null;
  // The bottom bar and reply field occupy the same pixels. Let the bar clear
  // the text before revealing the field, leaving keyboard transforms alone.
  const duration = enter.effect?.getComputedTiming().endTime;
  if (typeof duration === "number" && duration > 0) {
    for (const dock of stageEl.querySelectorAll<HTMLElement>(
      '[data-stage-active="true"] [data-tab-panel]:not([inert]) > .conv > .dock > .dock-in',
    )) {
      runAnimation(dock, [{ opacity: 0 }, { opacity: 0, offset: 0.24, easing: EASE_EXPO }, { opacity: 1 }], {
        duration,
      });
    }
  }
  return enter;
}

/** Tab changes follow the dock, while returning from a detail reveals the list on the left. */
export function animateMobileHubEnter(el: HTMLElement | null, from: MobileTabId | null, to: MobileTabId) {
  if (!el || from === to) return null;
  const x = from === null ? -12 : MOBILE_TAB_ORDER.indexOf(from) < MOBILE_TAB_ORDER.indexOf(to) ? 8 : -8;
  return revealMobilePage(el, x);
}

function revealMobilePage(el: HTMLElement, x: number) {
  if (!canAnimateStage()) return null;
  const style = getComputedStyle(el);
  const duration = motionTime(style, "--motion-overlay", 220);
  const easing = style.getPropertyValue("--ease-sheet").trim() || EASE_EXPO;
  const frames = hasEmbeddedSurface(el)
    ? [{ opacity: 0.86 }, { opacity: 1 }]
    : [
        { opacity: 0.82, transform: `translate3d(${x}px, 0, 0)` },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ];
  return runAnimation(el, frames, { duration, easing });
}

/** Cancels any in-flight WAAPI motion registered on `el`. */
export function cancelStageMotion(el: HTMLElement | null, expected?: Animation): void {
  if (!el) return;
  const anim = activeAnimations.get(el);
  if (!anim || (expected && anim !== expected)) return;
  activeAnimations.delete(el);
  anim.cancel();
}

// Keep the tablet panel, its title and the reading surface on one curve
// across docked and floating layouts. Desktop keeps its faster dock timing.
function dockTiming(el: HTMLElement, fallback: number, exiting = false) {
  const app = el.closest('.app[data-form-factor="tablet"]');
  if (!app) return { duration: fallback, easing: EASE_EXPO };
  const style = getComputedStyle(app);
  return {
    duration: motionTime(style, exiting ? "--motion-sheet-exit" : "--motion-sheet", fallback),
    easing: style.getPropertyValue(exiting ? "--ease-standard" : "--ease-sheet").trim() || EASE_EXPO,
  };
}

// The right dock enters on its inner track and exits on the whole panel.
// Transfer the current eased offset between them without forcing layout.
const dockTravel = new WeakMap<Animation, { from: number; to: number }>();

function takeDockOffset(el: HTMLElement): number | undefined {
  const anim = activeAnimations.get(el);
  if (!anim) return;
  const travel = dockTravel.get(anim);
  const progress = anim.effect?.getComputedTiming?.().progress;
  cancelStageMotion(el);
  if (!travel || progress == null) return;
  return travel.from + (travel.to - travel.from) * progress;
}

/**
 * GPU-composited full-glide dock entrance for Left (`.sb`) and Right (`.rb`) sidebars paired with a
 * single layout pass on `.app` (zero `grid-template-columns` layout storms).
 * Left dock pairs `translate3d(-56%)` with a matching `clip-path: inset(... 56%)` seam clip so the
 * panel glides cleanly out from the Rail / window edge without overlapping `.rail`; Right dock glides
 * `.rb-in` from `translate3d(56%)` inside `.rb`'s clipped track.
 * When pinning from hover-peek (`fromPeek: true`), uses a subtle continuous settle without an opacity dip.
 */
export function animateSidebarDockEnter(
  panelEl: HTMLElement | null,
  side: "left" | "right",
  opts?: { fromPeek?: boolean; headerEl?: HTMLElement | null; exitEl?: HTMLElement | null },
): void {
  if (!panelEl) return;
  const offset = takeDockOffset(opts?.exitEl ?? panelEl);
  if (!canAnimateStage()) return;
  const dir = side === "left" ? -1 : 1;
  const fromPeek = Boolean(opts?.fromPeek);
  const start = offset ?? 56;
  const opacity = offset === undefined ? 0.25 : 1;
  const keyframes: Keyframe[] = fromPeek
    ? [{ transform: `translate3d(${dir * 10}px, 0, 0)` }, { transform: "translate3d(0, 0, 0)" }]
    : side === "left"
      ? [
          {
            opacity,
            transform: `translate3d(-${start}%, 0, 0)`,
            clipPath: `inset(-8px -8px -8px ${start}%)`,
          },
          {
            opacity: 1,
            transform: "translate3d(0, 0, 0)",
            clipPath: "inset(-8px -8px -8px 0%)",
          },
        ]
      : [
          { opacity, transform: `translate3d(${start}%, 0, 0)` },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ];
  const timing = fromPeek ? { duration: 170, easing: EASE_EXPO } : dockTiming(panelEl, SIDEBAR_DOCK_ENTER_MS);
  const anim = runAnimation(panelEl, keyframes, timing);
  if (anim && !fromPeek) dockTravel.set(anim, { from: start, to: 0 });
  if (opts?.headerEl) {
    if (offset !== undefined) {
      cancelStageMotion(opts.headerEl);
      return;
    }
    const headerDx = fromPeek ? dir * 8 : dir * 24;
    runAnimation(
      opts.headerEl,
      fromPeek
        ? [{ transform: `translate3d(${headerDx}px, 0, 0)` }, { transform: "translate3d(0, 0, 0)" }]
        : [
            { opacity: 0.01, transform: `translate3d(${headerDx}px, 0, 0)` },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
      timing,
    );
  }
}

/**
 * GPU-composited full-glide dock exit for a retreating docked Left or Right sidebar while `.stage`
 * reclaims width immediately in one layout pass. Matches translation with edge `clip-path` so the
 * drawer tucks smoothly behind the Rail / window edge without overlapping adjacent chrome or clipping
 * its inner-edge elevation shadow.
 */
export function animateSidebarDockExit(
  panelEl: HTMLElement | null,
  side: "left" | "right",
  enterEl?: HTMLElement | null,
): Animation | null {
  if (!panelEl) return null;
  const start = takeDockOffset(enterEl ?? panelEl) ?? 0;
  if (!canAnimateStage()) return null;
  // The stage has already reclaimed this space. Slide the whole surface out
  // before retiring it so two sets of text never cross-fade over one another.
  const keyframes: Keyframe[] =
    side === "left"
      ? [
          { transform: `translate3d(-${start}%, 0, 0)`, clipPath: `inset(-24px -24px -24px ${start}%)` },
          { transform: "translate3d(-100%, 0, 0)", clipPath: "inset(-24px 0px -24px 100%)" },
        ]
      : [
          { transform: `translate3d(${start}%, 0, 0)`, clipPath: `inset(-24px ${start}% -24px -24px)` },
          { transform: "translate3d(100%, 0, 0)", clipPath: "inset(-24px 100% -24px 0px)" },
        ];
  const anim = runAnimation(panelEl, keyframes, {
    ...dockTiming(panelEl, SIDEBAR_DOCK_EXIT_MS, true),
    fill: "forwards",
  });
  if (anim) dockTravel.set(anim, { from: start, to: 100 });
  return anim;
}

/** Let the grid claim the new dock width immediately. Translating the entire
 * stage exposes a strip along one side and overlaps the opposite sidebar. */
export function animateStageDockSettle(stageEl: HTMLElement | null, deltaX: number): void {
  if (!stageEl) return;
  const animate = canAnimateStage() && Math.abs(deltaX) >= 1 && !hasGlassBackdrop();
  const timing = animate && dockTiming(stageEl, STAGE_DOCK_SETTLE_MS);
  const dx = clamp(deltaX / 2, -16, 16);
  for (const body of stageEl.querySelectorAll<HTMLElement>(
    ':scope > [data-stage-active="true"] .pane:not([inert]) > .pane-body',
  )) {
    // Leave live editors and embedded surfaces anchored in the new column.
    if (!timing || body.contains(document.activeElement) || hasEmbeddedSurface(body)) {
      cancelStageMotion(body);
      continue;
    }
    runAnimation(body, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "none" }], timing);
  }
}

/** A keyboard or browser toolbar usually moves only one edge. A tablet turn
 * exchanges the long and short axes, even with browser chrome on one side. */
export function isTabletTurn(from: Seats, to: Seats): boolean {
  return !from.compact && !to.compact && exchangedAxes(from, to);
}

export function isPhoneTurn(from: Seats, to: Seats): boolean {
  return from.compact && to.compact && exchangedAxes(from, to);
}

function exchangedAxes(from: Seats, to: Seats) {
  const wasPortrait = from.h > from.w;
  const portrait = to.h > to.w;
  if (wasPortrait === portrait) return false;
  const dx = to.w - from.w;
  const dy = to.h - from.h;
  const minTravel = Math.min(from.w, to.w) * 0.1;
  return dx * dy < 0 && Math.min(Math.abs(dx), Math.abs(dy)) >= minTravel;
}

/** The OS rotates the window. Settle the reading surface inside its final
 * frame, without scaling text, covering the caret or reflowing the grid. */
export function animateTabletTurn(app: HTMLElement, from: Seats, to: Seats): void {
  if (!canAnimateStage()) return;
  const style = getComputedStyle(app);
  const duration = motionTime(style, "--motion-sheet", 0);
  if (!(duration > 0)) return;
  const easing = style.getPropertyValue("--ease-standard").trim();
  const settle = (el: HTMLElement, x: number, y: number) => {
    runAnimation(el, [{ transform: `translate3d(${x}px, ${y}px, 0)` }, { transform: "none" }], { duration, easing });
  };
  // Follow the displacement of the reading column relative to screen center.
  // Keep the distance small even when a whole dock disappears.
  const dx = clamp((from.leftW - from.rightW - to.leftW + to.rightW) / 2, -18, 18);
  const keyboard = app.dataset.kbOpen === "true" || document.documentElement.dataset.kbAnimating === "true";
  const dy = keyboard ? 0 : to.h > from.h ? -8 : 8;
  const scope =
    app.dataset.settings === "on"
      ? ".set-stage > :is(.set-main,.set-root):not([inert])"
      : app.dataset.mobileHubCover === "true"
        ? ".mob-hub:not([inert]) > .mob-hub-scroll"
        : ".stage [data-stage-active=true] .pane:not([inert]) > .pane-body, .stage [data-stage-active=true] > .pane-body";
  for (const pane of app.querySelectorAll<HTMLElement>(scope)) {
    cancelStageMotion(pane);
    if (hasEmbeddedSurface(pane)) continue;
    // During IME or live editing, settle only the reading surface. Moving
    // a focused editor's ancestor would shift its caret and selection handles.
    const dock = pane.querySelector<HTMLElement>("[data-tab-panel]:not([inert]) > .conv > .dock");
    const focused = pane.contains(document.activeElement);
    if (keyboard || focused) {
      const reader = dock?.parentElement?.querySelector<HTMLElement>(":scope > .scroll-stage");
      if (reader && dx) settle(reader, dx, 0);
      continue;
    }
    if (dock) {
      const reader = dock.parentElement?.querySelector<HTMLElement>(":scope > .scroll-stage");
      const input = dock.querySelector<HTMLElement>(":scope > .dock-in");
      if (reader && input) {
        settle(reader, dx, dy);
        settle(input, dx * 0.5, dy * 0.5);
        continue;
      }
    }
    settle(pane, dx, dy);
  }
  if (app.dataset.settings === "on" || to.compact) return;
  const left = app.querySelector<HTMLElement>(":scope > .sb");
  const right = app.querySelector<HTMLElement>(":scope > .rb");
  if (left && to.leftDocked && !from.leftDocked) settle(left, -18, 0);
  if (right && to.rightDocked && !from.rightDocked) settle(right, 18, 0);
}

/** Smooth GPU slide-out reveal when the optional Destination Rail is toggled back on. */
export function animateRailReveal(railEl: HTMLElement | null): void {
  if (!railEl || !canAnimateStage()) return;
  runAnimation(
    railEl,
    [
      { opacity: 0.25, transform: "translate3d(-100%, 0, 0)", clipPath: "inset(0 0 0 100%)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)", clipPath: "inset(0 0 0 0%)" },
    ],
    {
      duration: RAIL_ENTER_MS,
      easing: EASE_EXPO,
    },
  );
}
