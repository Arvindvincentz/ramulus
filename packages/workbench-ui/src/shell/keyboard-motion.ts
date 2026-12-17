// Unified GPU-composited soft-keyboard choreography engine across Conversation/Companion/Create/Design docks,
// Modal Dialogs & Wizards (`.veil > .dlg`), BottomSheets (`.rsheet.is-on`, including MobileInspectorSheet),
// and Tablet Sidebars (`.sb`, `.rb`, `.ccommit`, `.sb-dock`).
//
// Core guarantees:
// 1. Zero per-frame layout reflows, zero ResizeObserver storms, zero backdrop-filter re-blur thrash.
// 2. Stage & sidebar docks keep layout fixed during opening and commit once on settle; on closing,
//    commit full-height layout once at frame 0 (eliminating blank gaps underneath the receding keyboard).
// 3. Dialogs & BottomSheets commit their target layout/max-height ONCE atomically and FLIP/stream purely
//    via GPU `transform: translate3d(...)`, eliminating `max-height` snap vs `padding-bottom` crawl flashes.
// 4. Seamless mid-flight retargeting, reversals, and `waapi <-> stream` handoffs with zero snap-to-0 glitches.
// 5. Supports discrete WAAPI curves (iOS native UIKit spring / Web H5 jump / pre-API-30 Android) and
//    frame-synced streaming (Android API 30+ WindowInsetsAnimationCompat / streaming H5 visualViewport).
import { isEditableElement, type KeyboardState } from "./keyboard.ts";
import {
  bumpKeyboardMotionCount,
  flushPendingMorphFinishes,
  getActiveDockMorph,
  isKeyboardAnimating,
  subscribeDockMorphChange,
  subscribeKeyboardAnimating,
  syncDismissal,
} from "./keyboard-anim-state.ts";

export { isKeyboardAnimating, subscribeKeyboardAnimating };

function parseCubicBezier(easing: string): [number, number, number, number] | null {
  const m = /cubic-bezier\(\s*([\d.-]+)\s*,\s*([\d.-]+)\s*,\s*([\d.-]+)\s*,\s*([\d.-]+)\s*\)/.exec(easing);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return nums as [number, number, number, number];
}

function sampleBezierAxis(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

function evaluateCubicBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  // Monotonic x(u) bisection guarantees exact convergence even for steep spring-like slopes.
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) * 0.5;
    if (sampleBezierAxis(x1, x2, mid) < t) lo = mid;
    else hi = mid;
  }
  return sampleBezierAxis(y1, y2, (lo + hi) * 0.5);
}

/**
 * Generates compositor-ready linear-eased keyframes for a partially-filled thread so `.scrollInner`
 * waits at `0` until the rising `.dock` (moving along `easing`) physically contacts the bottom message,
 * then rides upward in exact 1:1 lockstep with `< 0.5px` error and zero overlap.
 */
export function buildContactScrollKeyframes(deltaLift: number, scrollShift: number, easing: string): Keyframe[] {
  const gap = Math.max(0, deltaLift - scrollShift);
  const bez = parseCubicBezier(easing);
  const evalEase = (t: number) => (bez ? evaluateCubicBezier(bez[0], bez[1], bez[2], bez[3], t) : t);
  const targetRatio = deltaLift > 0 ? Math.min(1, Math.max(0, gap / deltaLift)) : 0;

  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) * 0.5;
    if (evalEase(mid) < targetRatio) lo = mid;
    else hi = mid;
  }
  const tContact = Math.min(0.98, Math.max(0.01, (lo + hi) * 0.5));

  const keyframes: Keyframe[] = [
    { offset: 0, transform: "translate3d(0, 0, 0)" },
    { offset: Number(tContact.toFixed(4)), transform: "translate3d(0, 0, 0)" },
  ];
  const steps = 10;
  for (let i = 1; i < steps; i++) {
    const t = tContact + ((1 - tContact) * i) / steps;
    const y = -Math.max(0, deltaLift * evalEase(t) - gap);
    keyframes.push({
      offset: Number(t.toFixed(4)),
      transform: `translate3d(0, ${y.toFixed(2)}px, 0)`,
    });
  }
  keyframes.push({ offset: 1, transform: `translate3d(0, ${(-scrollShift).toFixed(2)}px, 0)` });
  return keyframes;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function canUseGpuMotion(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (prefersReducedMotion()) return false;
  if (typeof Element === "undefined" || typeof Element.prototype.animate !== "function") return false;
  return true;
}

function parseTranslateY(el: HTMLElement | null): number {
  if (!el || typeof getComputedStyle !== "function") return 0;
  const raw = getComputedStyle(el).transform;
  if (!raw || raw === "none") return 0;
  const m3d = /^matrix3d\((.+)\)$/.exec(raw);
  if (m3d?.[1]) {
    const parts = m3d[1].split(",");
    const ty = Number.parseFloat(parts[13] ?? "");
    return Number.isFinite(ty) ? ty : 0;
  }
  const m2d = /^matrix\((.+)\)$/.exec(raw);
  if (m2d?.[1]) {
    const parts = m2d[1].split(",");
    const ty = Number.parseFloat(parts[5] ?? "");
    return Number.isFinite(ty) ? ty : 0;
  }
  return 0;
}

function hasModalOverlay(appEl: HTMLElement | null): boolean {
  if (
    appEl &&
    (appEl.dataset.settings === "on" || appEl.dataset.onboarding === "on" || appEl.dataset.palette === "on")
  ) {
    return true;
  }
  return Boolean(document.querySelector(".veil, .rsheet.is-on, .ob"));
}

function getOpenTabletSidebarDrawer(appEl: HTMLElement | null): HTMLElement | null {
  if (!appEl || appEl.dataset.tier === "mobile") return null;
  if (appEl.dataset.leftSeat === "sheet" && appEl.dataset.sheet === "on") {
    return appEl.querySelector<HTMLElement>(":scope > .sb");
  }
  if (appEl.dataset.rightSeat === "sheet" && appEl.dataset.right === "on") {
    return appEl.querySelector<HTMLElement>(":scope > .rb");
  }
  return null;
}

function isScrollerPinned(scroller: HTMLElement, sh: number, ch: number, top: number): boolean {
  if (scroller.dataset.pin === "latest") return true;
  if (scroller.dataset.pin === "reading") return false;
  const maxTop = Math.max(0, sh - ch);
  return maxTop - top <= 24;
}

// Guard GPU `.scrollInner` translation against large distances from the tail (e.g. sending
// while scrolled far up in a virtualized thread): translating `.col` by thousands
// of pixels would push mounted rows off-screen into blank void, whereas `finishDockSession` still
// commits `scroller.scrollTop = maxTop` atomically once the keyboard settles.
function isWithinScrollTrackRange(sh: number, ch: number, top: number): boolean {
  const maxTop = Math.max(0, sh - ch);
  return maxTop - top <= Math.max(24, ch * 0.5);
}

// scrollHeight includes the empty space beneath a short conversation. Only the
// content and the scroller's own padding can make contact with the rising dock.
function contentExtent(scroller: HTMLElement, inner: HTMLElement | null, height: number): number {
  const extent = scroller.scrollHeight;
  if (!inner || extent > height) return extent;
  const content = inner.offsetHeight;
  if (!content) return extent;
  const style = getComputedStyle(scroller);
  return Math.min(
    height,
    content + (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0),
  );
}

// The New Agent editor sits in a centered, scrollable welcome page. Track that
// page as one layer, including the workspace picker and the attached action tray.
function draftBounds(wrap: HTMLElement, zoom: number) {
  const scroller = wrap.parentElement;
  const dock = wrap.querySelector<HTMLElement>(":scope > .dock");
  if (!scroller || !dock) return null;
  // A follow-up can precede the editor inside the dock.
  // Let that content scroll above the tabs before clipping any input lines.
  const composer = dock.querySelector<HTMLElement>(".composer");
  const anchor = composer ?? dock;
  const area = scroller.getBoundingClientRect();
  const editor = anchor.getBoundingClientRect();
  const tray = wrap.querySelector<HTMLElement>(":scope > .new-composer-tray");
  const bottom = tray?.getBoundingClientRect().bottom ?? editor.bottom;
  const headroom = Math.max(0, (editor.top - area.top) / zoom - 8);
  const gap = Number.parseFloat(getComputedStyle(wrap).getPropertyValue("--draft-keyboard-gap")) || 10;
  const below = (area.bottom - bottom) / zoom - gap;
  return { anchor, composer, scroller, tray, headroom, below };
}

function measureDraft(wrap: HTMLElement, zoom: number) {
  const bounds = draftBounds(wrap, zoom);
  if (!bounds) return null;
  const { anchor, composer, tray, headroom, below } = bounds;
  const first = wrap.firstElementChild;
  const centered =
    first instanceof HTMLElement ? first.offsetTop - (Number.parseFloat(getComputedStyle(wrap).paddingTop) || 0) : 0;
  const body = composer?.querySelector<HTMLElement>(".composer-editor-wrap, .composer-preview-pane");
  const tools = composer?.querySelector<HTMLElement>(".cbar");
  const crop =
    composer && body && tools ? { composer, body, tools, tray, limit: Math.max(0, body.offsetHeight - 30) } : null;
  return { anchor, headroom, below, centered: Math.max(0, centered), zoom, crop, trim: 0 };
}

type DraftGeometry = NonNullable<ReturnType<typeof measureDraft>>;

// Once the top of a long draft reaches the tab strip, crop the text and
// continue moving the two toolbars. CSS takes over the actual sizing at rest.
function draftTrim(draft: DraftGeometry, loss: number) {
  return Math.min(draft.crop?.limit ?? 0, Math.max(0, loss - draft.below - draft.headroom));
}

function draftLayers(draft: DraftGeometry, trim: number, clear = false) {
  const crop = draft.crop;
  if (!crop) return [];
  const transform = clear ? "" : `translate3d(0, ${-trim}px, 0)`;
  return [
    { el: crop.composer, style: { clipPath: clear ? "" : `inset(0 0 ${trim}px round var(--radius-composer))` } },
    { el: crop.body, style: { clipPath: clear ? "" : `inset(0 0 ${trim}px)` } },
    { el: crop.tools, style: { transform } },
    ...(crop.tray ? [{ el: crop.tray, style: { transform } }] : []),
  ];
}

function setDraftTrim(draft: DraftGeometry, trim: number) {
  if (draft.trim === trim) return;
  draft.trim = trim;
  for (const { el, style } of draftLayers(draft, trim, !trim)) Object.assign(el.style, style);
}

function revealDraft(wrap: HTMLElement, zoom: number) {
  const draft = draftBounds(wrap, zoom);
  if (!draft) return;
  const delta = Math.min(draft.headroom, -draft.below);
  if (delta > 0) draft.scroller.scrollTop += delta;
}

/**
 * Smoothly scrolls ONLY the nearest inner scrollable container of the currently focused input
 * so the caret and control remain comfortably above the soft keyboard without ever scrolling `window`.
 */
export function ensureFocusedEditableVisible(kb: KeyboardState, zoom: number, scope?: ParentNode | null): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  if (!kb.open && kb.inset <= 0) return;
  const active = document.activeElement;
  if (!isEditableElement(active)) return;
  if (scope && !scope.contains(active)) return;
  const z = zoom > 0 ? zoom : 1;
  const draft = active.closest<HTMLElement>(".newwrap");
  if (draft && active.closest(".dock")) {
    revealDraft(draft, z);
    return;
  }
  if (active.closest(".ccommit, .ds-composer-area, .dock")) return;
  const activeRect = active.getBoundingClientRect();
  if (activeRect.width <= 0 || activeRect.height <= 0) return;

  // Walk upward to find the closest vertically scrollable container inside the active overlay/sidebar/page.
  let scroller: HTMLElement | null = null;
  let node = active.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    if (node.scrollHeight > node.clientHeight + 2) {
      const oy = typeof getComputedStyle === "function" ? getComputedStyle(node).overflowY : "";
      if (oy === "auto" || oy === "scroll" || oy === "overlay") {
        scroller = node;
        break;
      }
    }
    node = node.parentElement;
  }
  if (!scroller) return;

  const scrollerRect = scroller.getBoundingClientRect();
  const vv = window.visualViewport;
  const vvBottom = vv ? (vv.offsetTop + vv.height) / z : window.innerHeight / z;
  const insetBottom = window.innerHeight / z - kb.inset;
  // Account for any sticky footer (`.dlg-f` / `.rsheet-foot`) pinned to the bottom of `scroller`
  // so focused inputs in compact/landscape dialogs never remain hidden behind the action bar.
  let stickyFooterTop = Number.POSITIVE_INFINITY;
  const stickyFoot = scroller.querySelector<HTMLElement>(".dlg-f, .rsheet-foot");
  if (stickyFoot && !stickyFoot.contains(active)) {
    const footPos = getComputedStyle(stickyFoot).position;
    if (footPos === "sticky" || footPos === "fixed") {
      const footRect = stickyFoot.getBoundingClientRect();
      if (footRect.height > 0 && footRect.top > scrollerRect.top) {
        stickyFooterTop = footRect.top / z;
      }
    }
  }
  const rawTop = Math.max(scrollerRect.top / z, kb.viewportOffsetTop / z + 8);
  const rawBottom = Math.min(scrollerRect.bottom / z, stickyFooterTop, vvBottom, insetBottom);
  const elTop = activeRect.top / z;
  const elBottom = activeRect.bottom / z;
  const elHeight = elBottom - elTop;
  const slack = Math.max(0, rawBottom - rawTop - elHeight);
  const padBottom = Math.min(16, Math.max(6, Math.floor(slack * 0.45)));
  const padTop = Math.min(8, Math.max(4, Math.floor(slack * 0.25)));
  const visibleBottom = rawBottom - padBottom;
  const visibleTop = rawTop + padTop;

  let delta = 0;
  if (elBottom > visibleBottom) {
    delta = elBottom - visibleBottom;
    // Never push the top of a tall textarea above the visible container top.
    if (elTop - delta < visibleTop) {
      delta = Math.max(0, elTop - visibleTop);
    }
  } else if (elTop < visibleTop) {
    delta = elTop - visibleTop;
  }

  if (Math.abs(delta) < 2) return;
  const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
  try {
    if (typeof scroller.scrollBy === "function") {
      scroller.scrollBy({ top: delta, behavior });
    } else {
      scroller.scrollTop += delta;
    }
  } catch {
    scroller.scrollTop += delta;
  }
}

// ── Strategy A · Dock & Sidebar Footer Surfaces ──────────────────────────────

type DockLiftKind = "mobile-dock" | "tablet-stage" | "sidebar-sheet" | "sidebar-dock";

interface CapturedSurface {
  dock: HTMLElement;
  anchor: HTMLElement;
  draft: ReturnType<typeof measureDraft>;
  centeredContent: boolean;
  floatingPills: HTMLElement[];
  scroller: HTMLElement | null;
  scrollInner: HTMLElement | null;
  /** Scroll viewport clipped in lockstep with `.dock` lift so translucent/backdrop stages never flash an opaque mask slab. */
  scrollClipEl: HTMLElement | null;
  /** Rounded stage `.pane` card whose bottom edge clips in 1:1 lockstep with `.dock` in Tablet `fitViewport` mode. */
  paneClipEl: HTMLElement | null;
  isMobile: boolean;
  liftKind: DockLiftKind;
  baseGap: number;
  /** Baseline dock padding-bottom + hub pane-body padding-bottom at inset = 0 (or at capture). */
  restBottomOffset: number;
  /** Tablet Capacitor `.stage` padding-bottom at inset = 0. */
  stagePad0: number;
  /** Maximum upward travel before the editor meets the top of its container. */
  maxLiftPx: number;
  /** Scroller metrics captured at session start. */
  ch0: number;
  sh0: number;
  top0: number;
  wasPinned: boolean;
  /** True when `wasPinned` AND already close enough to tail that GPU-translating `.scrollInner` stays inside mounted rows. */
  trackScrollGpu: boolean;
  userScrolled: boolean;
  onUserScroll: (() => void) | null;
}

// A drag can detach the thread before the first scroll event, including
// during the grace period for programmatic keyboard or virtualizer writes.
function stillPinned(surface: CapturedSurface): boolean {
  return surface.wasPinned && !surface.userScrolled && surface.scroller?.dataset.pin !== "reading";
}

function createDockSurfaceEntry({
  dock,
  parent,
  floatingPills,
  scroller,
  scrollInner,
  scrollClipEl = null,
  paneClipEl = null,
  isMobile,
  liftKind,
  baseGap,
  restBottomOffset,
  stagePad0,
  z,
}: {
  dock: HTMLElement;
  parent: HTMLElement | null;
  floatingPills: HTMLElement[];
  scroller: HTMLElement | null;
  scrollInner: HTMLElement | null;
  scrollClipEl?: HTMLElement | null;
  paneClipEl?: HTMLElement | null;
  isMobile: boolean;
  liftKind: DockLiftKind;
  baseGap: number;
  restBottomOffset: number;
  stagePad0: number;
  z: number;
}): CapturedSurface {
  const draft = dock.classList.contains("newwrap") ? measureDraft(dock, z) : null;
  const anchor = draft?.anchor ?? dock;
  const dockRect = anchor.getBoundingClientRect();
  const parentRect = parent?.getBoundingClientRect();
  const availableAbove =
    parentRect && parentRect.height > 0 ? Math.max(0, (dockRect.top - parentRect.top) / z) : Number.POSITIVE_INFINITY;
  const ch0 = scroller?.clientHeight ?? 0;
  const sh0 = scroller ? contentExtent(scroller, scrollInner, ch0) : 0;
  const top0 = scroller?.scrollTop ?? 0;
  const wasPinned = scroller ? isScrollerPinned(scroller, sh0, ch0, top0) : false;
  const trackScrollGpu = wasPinned && isWithinScrollTrackRange(sh0, ch0, top0);
  return {
    dock,
    anchor,
    draft,
    centeredContent: scrollInner?.classList.contains("mob-create-body") ?? false,
    floatingPills,
    scroller,
    scrollInner,
    scrollClipEl,
    paneClipEl,
    isMobile,
    liftKind,
    baseGap,
    restBottomOffset,
    stagePad0,
    maxLiftPx: availableAbove,
    ch0,
    sh0,
    top0,
    wasPinned,
    trackScrollGpu,
    userScrolled: false,
    onUserScroll: null,
  };
}

function findDockSurfaces(
  appEl: HTMLElement | null,
  committedInset: number,
  committedVpH: number,
  stableHeight: number,
  zoom: number,
  fitViewport: boolean,
): CapturedSurface[] {
  if (hasModalOverlay(appEl)) return [];
  const z = zoom > 0 ? zoom : 1;

  // When a Tablet `medium-sheet` left or right sidebar drawer is open, NEVER glide the inert stage behind it.
  // Instead, glide the open drawer's own bottom-docked controls (`.ccommit` / `.sb-dock`).
  const openDrawer = getOpenTabletSidebarDrawer(appEl);
  if (openDrawer) {
    const out: CapturedSurface[] = [];
    const drawerBottomNow = Number.parseFloat(getComputedStyle(openDrawer).bottom) || 10;
    const restDrawerBottom = committedInset === 0 ? drawerBottomNow : Math.max(10, drawerBottomNow - committedInset);
    const footer =
      openDrawer.querySelector<HTMLElement>(".ccommit") ?? openDrawer.querySelector<HTMLElement>(":scope > .sb-dock");
    if (footer) {
      const rect = footer.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const scroller =
          openDrawer.querySelector<HTMLElement>(
            '.ctree, .sbb:not([data-sb-active="false"]), .rbody:not([data-rb-active="false"])',
          ) ?? null;
        out.push(
          createDockSurfaceEntry({
            dock: footer,
            parent: openDrawer,
            floatingPills: [],
            scroller,
            scrollInner: null,
            isMobile: false,
            liftKind: "sidebar-sheet",
            baseGap: 10,
            restBottomOffset: restDrawerBottom,
            stagePad0: 0,
            z,
          }),
        );
      }
    }
    return out;
  }

  if (appEl && appEl.dataset.mobileHubCover === "true" && appEl.dataset.mobileTab !== "create") {
    return [];
  }

  const root = appEl ?? document;
  const stageScopes = root.querySelectorAll<HTMLElement>('.stage > [data-stage-scope][data-stage-active="true"]');
  const searchRoots: ParentNode[] = stageScopes.length > 0 ? Array.from(stageScopes) : [root];
  const docks: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();

  if (appEl?.dataset.mobileTab === "create" && appEl.dataset.mobileView === "hub") {
    for (const dock of root.querySelectorAll<HTMLElement>(".mob-create-stage > .dock")) {
      if (seen.has(dock)) continue;
      if (dock.closest('[aria-hidden="true"]')) continue;
      const rect = dock.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      seen.add(dock);
      docks.push(dock);
    }
  } else {
    for (const scope of searchRoots) {
      for (const dock of scope.querySelectorAll<HTMLElement>(
        ".conv > .dock, .companion-talk-stage > .dock, .ds-chat > .ds-composer-area, .scroll > .newwrap",
      )) {
        if (seen.has(dock)) continue;
        if (dock.closest('[data-inactive="true"], [data-stage-active="false"]')) continue;
        const rect = dock.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        seen.add(dock);
        docks.push(dock);
      }
    }
  }

  const isMobile = appEl?.dataset.tier === "mobile";
  const baseGap = typeof window !== "undefined" && window.innerHeight <= 500 ? 6 : 10;
  const stageEl = appEl?.querySelector<HTMLElement>(":scope > .stage") ?? null;
  const stagePadNow = stageEl ? Number.parseFloat(getComputedStyle(stageEl).paddingBottom) || 0 : 0;
  const stagePad0 = fitViewport ? 0 : stagePadNow;
  const atRestViewport = fitViewport ? committedVpH >= stableHeight - 1 : committedInset === 0;

  const out: CapturedSurface[] = [];
  for (const dock of docks) {
    const parent = dock.parentElement;
    let scroller: HTMLElement | null = null;
    let scrollInner: HTMLElement | null = null;
    let floatingPills: HTMLElement[] = [];
    let scrollClipEl: HTMLElement | null = null;
    if (parent?.classList.contains("conv")) {
      const scrollStage = parent.querySelector<HTMLElement>(":scope > .scroll-stage");
      scroller = scrollStage?.querySelector<HTMLElement>(":scope > .scroll") ?? null;
      scrollInner = scroller?.querySelector<HTMLElement>(":scope > .col") ?? null;
      floatingPills = scrollStage
        ? [...scrollStage.querySelectorAll<HTMLElement>(":scope > :is(.jump-dock, .conv-fork-dock, .conv-history-bar)")]
        : [];
      scrollClipEl = scrollStage ?? scroller;
    } else if (parent?.classList.contains("companion-talk-stage")) {
      scroller = parent.querySelector<HTMLElement>(".companion-stream-scroll");
      scrollInner = scroller?.querySelector<HTMLElement>(":scope > .companion-stream-inner") ?? null;
      floatingPills = [...parent.querySelectorAll<HTMLElement>(".companion-stream-jump-pill")];
      scrollClipEl = parent.querySelector<HTMLElement>(".companion-stream-wrap") ?? scroller;
    } else if (parent?.classList.contains("mob-create-stage")) {
      scroller = parent.querySelector<HTMLElement>(":scope > .mob-create-scroll");
      scrollInner = scroller?.querySelector<HTMLElement>(":scope > .mob-create-body") ?? null;
      scrollClipEl = scroller;
    } else if (parent?.classList.contains("ds-chat")) {
      scroller = parent.querySelector<HTMLElement>(":scope > .ds-chat-scroll");
      scrollClipEl = scroller;
    }

    const paneBody = dock.closest<HTMLElement>(".pane-body");
    const paneEl = fitViewport && !isMobile ? dock.closest<HTMLElement>(".pane") : null;
    let paneClipEl: HTMLElement | null = null;
    if (paneEl && !seen.has(paneEl)) {
      const paneRect = paneEl.getBoundingClientRect();
      const dockRect = dock.getBoundingClientRect();
      if (
        paneRect.height > 0 &&
        (dock.classList.contains("newwrap") || Math.abs(paneRect.bottom - dockRect.bottom) <= 28)
      ) {
        seen.add(paneEl);
        paneClipEl = paneEl;
      }
    }
    const dockPadNow = Number.parseFloat(getComputedStyle(dock).paddingBottom) || 0;
    const panePadNow = paneBody ? Number.parseFloat(getComputedStyle(paneBody).paddingBottom) || 0 : 0;
    const restBottomOffset = atRestViewport
      ? dockPadNow + panePadNow
      : fitViewport
        ? Math.max(baseGap, dockPadNow + panePadNow)
        : Math.max(baseGap, dockPadNow - committedInset);

    out.push(
      createDockSurfaceEntry({
        dock,
        parent,
        floatingPills,
        scroller,
        scrollInner,
        scrollClipEl,
        paneClipEl,
        isMobile,
        liftKind: isMobile ? "mobile-dock" : "tablet-stage",
        baseGap,
        restBottomOffset,
        stagePad0,
        z,
      }),
    );
  }

  // On non-mobile docked layouts (wide / medium-dock), include visible docked sidebar footers
  // (Changes commit dock `.ccommit` and Left sidebar `.sb-dock`) so they glide in unison with stage docks.
  if (appEl && !isMobile) {
    const dockedFooters: Array<{ footer: HTMLElement; container: HTMLElement; scrollClipEl: HTMLElement | null }> = [];
    if (appEl.dataset.rightSeat === "dock" && appEl.dataset.right === "on") {
      const rb = appEl.querySelector<HTMLElement>(":scope > .rb");
      const commit = rb?.querySelector<HTMLElement>(".ccommit");
      if (rb && commit) {
        const scrollClipEl = rb.querySelector<HTMLElement>('.rbody:not([data-rb-active="false"]), .ctree') ?? null;
        dockedFooters.push({ footer: commit, container: rb, scrollClipEl });
      }
    }
    if (appEl.dataset.leftSeat === "dock" && appEl.dataset.left === "on") {
      const sb = appEl.querySelector<HTMLElement>(":scope > .sb");
      const sbDock = sb?.querySelector<HTMLElement>(":scope > .sb-dock");
      if (sb && sbDock) {
        const scrollClipEl = sb.querySelector<HTMLElement>('.sbb:not([data-sb-active="false"])') ?? null;
        dockedFooters.push({ footer: sbDock, container: sb, scrollClipEl });
      }
    }
    for (const { footer, container, scrollClipEl } of dockedFooters) {
      if (seen.has(footer)) continue;
      const rect = footer.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      seen.add(footer);
      out.push(
        createDockSurfaceEntry({
          dock: footer,
          parent: container,
          floatingPills: [],
          scroller: null,
          scrollInner: null,
          scrollClipEl,
          isMobile: false,
          liftKind: fitViewport ? "tablet-stage" : "sidebar-dock",
          baseGap: 0,
          restBottomOffset: 0,
          stagePad0: 0,
          z,
        }),
      );
    }
  }

  return out;
}

/** Exact upward pixel displacement of `.dock` content at keyboard inset `K` relative to rest (`K = 0`). */
export function computeDockLiftPx(
  surface: Pick<CapturedSurface, "isMobile" | "baseGap" | "restBottomOffset" | "stagePad0"> & {
    liftKind?: DockLiftKind;
  },
  insetPx: number,
  fitViewport: boolean,
  viewportDeltaPx: number,
): number {
  if (fitViewport) {
    if (surface.isMobile && surface.restBottomOffset > surface.baseGap) {
      const released = Math.min(Math.max(0, viewportDeltaPx), surface.restBottomOffset - surface.baseGap);
      return Math.max(0, viewportDeltaPx - released);
    }
    return Math.max(0, viewportDeltaPx);
  }
  if (insetPx <= 0) return 0;
  if (surface.liftKind === "sidebar-dock") {
    return Math.max(0, insetPx);
  }
  if (surface.liftKind === "sidebar-sheet" || surface.isMobile) {
    return Math.max(0, surface.baseGap + insetPx - surface.restBottomOffset);
  }
  return Math.max(0, insetPx - surface.stagePad0);
}

/** Exact upward message shift when `.scroll` is pinned and visible height shrinks by `liftPx`. */
export function computeScrollShiftPx(
  sh0: number,
  ch0: number,
  top0: number,
  wasPinned: boolean,
  liftPx: number,
  centered = false,
): number {
  if (!wasPinned || liftPx <= 0 || ch0 <= 0) return 0;
  const visibleAfter = Math.max(0, ch0 - liftPx);
  const targetTop = Math.max(0, sh0 - visibleAfter);
  // The phone's Create page has auto margins above and below its contents.
  // Both shrink equally before any overflow needs to be scrolled.
  const centerShift = centered ? Math.min(liftPx, Math.max(0, ch0 - sh0)) / 2 : 0;
  return centerShift + Math.max(0, targetTop - top0);
}

function scrollShiftFor(s: CapturedSurface, lift: number) {
  return computeScrollShiftPx(s.sh0, s.ch0, s.top0, s.trackScrollGpu, lift, s.centeredContent);
}

// ── Strategy B · Overlay Surfaces (Dialogs, BottomSheets, Floating Sheets) ───

type OverlayAnchor = "bottom" | "center" | "top";

interface CapturedOverlay {
  el: HTMLElement;
  footer: HTMLElement | null;
  anchor: OverlayAnchor;
  isSheet: boolean;
  /** Resting detent percentage for `.rsheet` (`0` for full/autoHeight, `30` for half, `64` for peek). */
  baseDetentPct: number;
  /** Max upward travel before hitting top safe area during uncommitted H5 streaming. */
  maxLiftPx: number;
}

interface OverlayBox {
  top: number;
  bottom: number;
  height: number;
  anchor: number;
}

const SHEET_DETENT_PCT: Record<string, number> = {
  auto: 0,
  full: 0,
  half: 30,
  peek: 64,
};

function overlayTransform(basePct: number, dyPx: number): string {
  const rounded = Math.round(dyPx * 100) / 100;
  if (basePct === 0) {
    return Math.abs(rounded) < 0.05 ? "translate3d(0, 0, 0)" : `translate3d(0, ${rounded}px, 0)`;
  }
  return Math.abs(rounded) < 0.05
    ? `translate3d(0, ${basePct}%, 0)`
    : `translate3d(0, calc(${basePct}% + ${rounded}px), 0)`;
}

function measureOverlayAnchor(el: HTMLElement, anchor: OverlayAnchor): number {
  const r = el.getBoundingClientRect();
  if (anchor === "bottom") return r.bottom;
  if (anchor === "center") return r.top + r.height * 0.5;
  return r.top;
}

function measureOverlayBox(el: HTMLElement, anchor: OverlayAnchor): OverlayBox {
  const r = el.getBoundingClientRect();
  return {
    top: r.top,
    bottom: r.bottom,
    height: r.height,
    anchor: anchor === "bottom" ? r.bottom : anchor === "center" ? r.top + r.height * 0.5 : r.top,
  };
}

function findOverlayFooter(el: HTMLElement, isSheet: boolean): HTMLElement | null {
  if (isSheet) {
    return el.querySelector<HTMLElement>(":scope > .rsheet-foot");
  }
  return (
    el.querySelector<HTMLElement>(":scope > .dlg-f") ??
    el.querySelector<HTMLElement>(":scope > .dlg-b > form > .dlg-f") ??
    el.querySelector<HTMLElement>(":scope > .dlg-b > .wiz-form > .dlg-f")
  );
}

function cancelEntryAnimations(el: HTMLElement): void {
  if (typeof el.getAnimations !== "function") return;
  try {
    for (const anim of el.getAnimations()) {
      if (anim.id === "rm-sheet-enter") anim.cancel();
    }
  } catch {
    // Ignore unsupported getAnimations in synthetic DOMs
  }
}

/** Scales mid-flight reversal duration by remaining travel so partial interruptions feel crisp, never sluggish. */
function scaleReversalDuration(baseMs: number, liveTravelPx: number, fullTravelPx: number): number {
  if (baseMs <= 0) return 0;
  const full = Math.max(120, Math.abs(fullTravelPx));
  const ratio = Math.min(1, Math.max(0.15, Math.abs(liveTravelPx) / full));
  return Math.max(120, Math.min(baseMs, Math.round(baseMs * Math.sqrt(ratio))));
}

function findOverlaySurfaces(zoom: number): CapturedOverlay[] {
  if (typeof document === "undefined") return [];
  const z = zoom > 0 ? zoom : 1;
  const out: CapturedOverlay[] = [];
  const seen = new Set<HTMLElement>();

  const pushEl = (el: HTMLElement, anchor: OverlayAnchor, isSheet: boolean) => {
    if (seen.has(el)) return;
    if (el.dataset.dragging === "true" || el.getAttribute("aria-hidden") === "true") return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    seen.add(el);
    const detentKey = isSheet ? (el.dataset.detent ?? "auto") : "auto";
    const baseDetentPct = isSheet ? (SHEET_DETENT_PCT[detentKey] ?? 0) : 0;
    const topSafeFloor = 12;
    const maxLiftPx = Math.max(0, rect.top / z - topSafeFloor);
    const footer = findOverlayFooter(el, isSheet);
    out.push({ el, footer, anchor, isSheet, baseDetentPct, maxLiftPx });
  };

  // 1. Modal dialogs & mobile sheet dialogs (`.veil > .dlg`, keeping top-aligned `.pal.is-mobile` pinned at top).
  for (const veil of document.querySelectorAll<HTMLElement>(".veil")) {
    if (veil.dataset.overlayExit === "true" || veil.getAttribute("aria-hidden") === "true") continue;
    const dlg = veil.querySelector<HTMLElement>(":scope > .dlg");
    if (!dlg) continue;
    if (veil.classList.contains("is-mobile-dlg") || dlg.classList.contains("is-mobile-sheet")) {
      pushEl(dlg, "bottom", false);
    } else if (veil.classList.contains("pal") && veil.classList.contains("is-mobile")) {
      pushEl(dlg, "top", false);
    } else if (veil.classList.contains("centered")) {
      pushEl(dlg, "center", false);
    } else {
      pushEl(dlg, "top", false);
    }
  }

  // 2. Open BottomSheets (`.rsheet.is-on` — MobileInspectorSheet, Popover sheets, Spec/History sidebar sheets).
  for (const sheet of document.querySelectorAll<HTMLElement>(".rsheet.is-on")) {
    if (sheet.dataset.overlayExit === "true") continue;
    const detentKey = sheet.dataset.detent ?? "auto";
    const isPromotingFromHalfOrPeek = detentKey === "half" || detentKey === "peek";
    pushEl(sheet, isPromotingFromHalfOrPeek ? "top" : "bottom", true);
  }

  // 3. Standalone mobile sheets (`.pop.is-sheet` outside `.rsheet`, mobile `.suite-detail-sheet`).
  for (const pop of document.querySelectorAll<HTMLElement>(".pop.is-sheet")) {
    if (pop.closest(".rsheet") || pop.closest('[data-overlay-exit="true"]')) continue;
    pushEl(pop, "bottom", false);
  }
  if (document.documentElement.dataset.tier === "mobile") {
    for (const detail of document.querySelectorAll<HTMLElement>(".suite-detail-sheet")) {
      pushEl(detail, "bottom", false);
    }
  }

  return out;
}

// ── Unified Controller ───────────────────────────────────────────────────────

export type KeyboardLayoutCommit = (kb: KeyboardState, opts?: { stateOnly?: boolean }) => void;

interface DockSession {
  category: "dock";
  kind: "opening" | "closing";
  mode: "waapi" | "stream";
  surfaces: CapturedSurface[];
  animations: Animation[];
  scrollClipAnims: Map<HTMLElement, Animation>;
  scrollClipTargets: Map<HTMLElement, { startBase: number; endBase: number; timing: KeyframeAnimationOptions }>;
  settleTimer: ReturnType<typeof setTimeout> | null;
  baseInset: number;
  baseVpH: number;
  targetInset: number;
  targetVpH: number;
  pendingKb: KeyboardState;
  closeDockDeltas: number[];
  closeScrollDeltas: number[];
}

// In a fitted shell the viewport delta is *already* relative to the
// committed height. Subtracting the old keyboard inset again loses the entire
// second movement when changing keyboards or toggling the suggestion row.
function dockTravel(
  s: CapturedSurface,
  cur: DockSession,
  kb: KeyboardState,
  loss: number,
  fitViewport: boolean,
  zoom: number,
) {
  if (s.draft) {
    // Native tablets give the stage its bottom padding back as the IME rises.
    // Use the resulting reduction in the pane for both travel and text clipping.
    const paneLoss = fitViewport ? loss : Math.max(0, loss - s.stagePad0);
    const { centered, headroom, below } = s.draft;
    return {
      lift: Math.min(headroom, Math.max(Math.min(centered, paneLoss / 2), paneLoss - below, 0)),
      trim: draftTrim(s.draft, paneLoss),
    };
  }
  const delta = fitViewport
    ? s.isMobile && s.restBottomOffset > s.baseGap
      ? computeDockLiftPx(s, 0, true, Math.max(0, (kb.stableHeight - kb.viewportHeight) / zoom)) -
        computeDockLiftPx(s, 0, true, Math.max(0, (kb.stableHeight - cur.baseVpH) / zoom))
      : loss
    : computeDockLiftPx(s, kb.inset, false, 0) - computeDockLiftPx(s, cur.baseInset, false, 0);
  return { lift: Math.min(s.maxLiftPx, Math.max(0, delta)), trim: 0 };
}

interface OverlaySession {
  category: "overlay";
  kind: "opening" | "closing";
  mode: "waapi" | "stream";
  /** True when target layout is already committed (WAAPI FLIP, Android API 30+ onStart, or streaming close). */
  layoutCommittedAtTarget: boolean;
  surfaces: CapturedOverlay[];
  animations: Animation[];
  settleTimer: ReturnType<typeof setTimeout> | null;
  startInset: number;
  targetInset: number;
  startVpH: number;
  targetVpH: number;
  /** Per-surface travel delta (`startAnchor - targetAnchor`) when `layoutCommittedAtTarget === true`. */
  travelDeltas: number[];
  pendingKb: KeyboardState;
}

interface SidebarDrawerSession {
  category: "drawer";
  kind: "opening" | "closing";
  drawer: HTMLElement;
  settleTimer: ReturnType<typeof setTimeout> | null;
  pendingKb: KeyboardState;
}

type ActiveSession = DockSession | OverlaySession | SidebarDrawerSession;

export interface KeyboardMotionController {
  apply(kb: KeyboardState, zoom: number, fitViewport: boolean, isStreaming: boolean): void;
  revealFocused(kb: KeyboardState, zoom: number): void;
  dispose(): void;
}

export function createKeyboardMotionController({
  getAppEl,
  commitLayout,
}: {
  getAppEl: () => HTMLElement | null;
  commitLayout: KeyboardLayoutCommit;
}): KeyboardMotionController {
  let committedInset = 0;
  let committedVpH = 0;
  let lastCommittedKb: KeyboardState | null = null;
  let hasCommitted = false;
  let session: ActiveSession | null = null;
  let motionTokenActive = false;

  const setAnimatingFlag = (on: boolean) => {
    if (on === motionTokenActive) return;
    motionTokenActive = on;
    bumpKeyboardMotionCount(on ? 1 : -1);
  };

  const commitAndTrack = (kb: KeyboardState) => {
    commitLayout(kb);
    committedInset = kb.inset;
    committedVpH = kb.viewportHeight;
    lastCommittedKb = kb;
    hasCommitted = true;
  };

  const attachScrollCancel = (surface: CapturedSurface) => {
    if (!surface.scroller || !surface.scrollInner || !surface.wasPinned || surface.onUserScroll) return;
    const onScroll = () => {
      const now = Date.now();
      const ds = surface.scroller?.dataset;
      const kbWrittenAt = Number(ds?.kbScrollWriteAt || 0);
      const threadWrittenAt = Number(ds?.threadScrollWriteAt || 0);
      const virtWrittenAt = Number(ds?.virtScrollWriteAt || 0);
      if (
        ds?.pin !== "reading" &&
        ((kbWrittenAt && now - kbWrittenAt < 120) ||
          (threadWrittenAt && now - threadWrittenAt < 120) ||
          (virtWrittenAt && now - virtWrittenAt < 120))
      ) {
        return;
      }
      surface.userScrolled = true;
      if (surface.scrollInner) {
        surface.scrollInner.style.transform = "";
        surface.scrollInner.style.willChange = "";
      }
    };
    surface.onUserScroll = onScroll;
    surface.scroller.addEventListener("scroll", onScroll, { passive: true });
  };

  const cleanupDockStyles = (surfaces: readonly CapturedSurface[]) => {
    for (const s of surfaces) {
      if (s.onUserScroll && s.scroller) {
        s.scroller.removeEventListener("scroll", s.onUserScroll);
        s.onUserScroll = null;
      }
      s.dock.style.transform = "";
      s.dock.style.willChange = "";
      s.dock.style.removeProperty("--kb-lift-mask");
      if (s.draft) setDraftTrim(s.draft, 0);
      delete s.dock.dataset.kbLift;
      for (const pill of s.floatingPills) {
        pill.style.transform = "";
        pill.style.transition = "";
        pill.style.willChange = "";
      }
      if (s.scrollInner) {
        s.scrollInner.style.transform = "";
        s.scrollInner.style.willChange = "";
      }
      if (s.scrollClipEl) {
        s.scrollClipEl.style.clipPath = "";
        s.scrollClipEl.style.willChange = "";
      }
      if (s.paneClipEl) {
        s.paneClipEl.style.clipPath = "";
        s.paneClipEl.style.willChange = "";
      }
    }
  };

  const cleanupOverlayStyles = (surfaces: readonly CapturedOverlay[]) => {
    for (const s of surfaces) {
      delete s.el.dataset.kbGlide;
      s.el.style.willChange = "";
      s.el.style.clipPath = "";
      if (s.footer) {
        s.footer.style.transform = "";
        s.footer.style.willChange = "";
      }
      if (s.isSheet) {
        // Restore BottomSheet's resting detent transform unless user is dragging or sheet closed.
        if (s.el.dataset.dragging !== "true" && s.el.classList.contains("is-on")) {
          const detentKey = s.el.dataset.detent ?? "auto";
          const pct = SHEET_DETENT_PCT[detentKey] ?? s.baseDetentPct;
          s.el.style.transform = `translateY(${pct}%)`;
        }
      } else {
        s.el.style.transform = "";
      }
    }
  };

  const cancelAnimations = (cur: ActiveSession) => {
    if (cur.settleTimer !== null) {
      clearTimeout(cur.settleTimer);
      cur.settleTimer = null;
    }
    if (cur.category === "drawer") return;
    for (const anim of cur.animations) {
      anim.onfinish = null;
      anim.oncancel = null;
      try {
        anim.cancel();
      } catch {
        // Ignore cancel errors in synthetic DOMs
      }
    }
    cur.animations = [];
  };

  const runWaapi = (
    el: HTMLElement,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
    bucket: Animation[],
  ): Animation | null => {
    try {
      const anim = el.animate(keyframes, options);
      anim.finished?.catch?.(() => {});
      bucket.push(anim);
      return anim;
    } catch {
      return null;
    }
  };

  const animateDraftTrim = (cur: DockSession, draft: DraftGeometry, to: number, timing: KeyframeAnimationOptions) => {
    const from = draft.trim;
    if (from === 0 && to === 0) return;
    const start = draftLayers(draft, from);
    setDraftTrim(draft, 0);
    for (const [i, { el, style }] of draftLayers(draft, to).entries()) {
      const prev = start[i];
      if (prev) runWaapi(el, [prev.style, style], timing, cur.animations);
    }
  };

  const finishDockSession = (cur: DockSession, commitKb: KeyboardState | null, syncPinnedScroll: boolean) => {
    if (session !== cur) return;
    session = null;
    if (cur.settleTimer !== null) {
      clearTimeout(cur.settleTimer);
      cur.settleTimer = null;
    }

    const pinnedScrollers = syncPinnedScroll
      ? cur.surfaces.filter((s) => s.scroller && stillPinned(s)).map((s) => s.scroller as HTMLElement)
      : [];

    if (commitKb) commitAndTrack(commitKb);

    cancelAnimations(cur);
    cleanupDockStyles(cur.surfaces);
    // Atomically settle any completed composer morph BEFORE writing the single final scrollTop so
    // `dock.style.marginTop` clears and `.scroll` clamps in ONE frame with zero double-jump.
    flushPendingMorphFinishes(
      pinnedScrollers.length > 0 ? { skipScrollScrollers: new Set(pinnedScrollers) } : undefined,
    );
    if (commitKb && (commitKb.open || commitKb.inset > 0)) {
      for (const s of cur.surfaces) {
        if (s.draft && s.dock.isConnected) revealDraft(s.dock, s.draft.zoom);
      }
    }

    if (pinnedScrollers.length > 0) {
      const nowStr = String(Date.now());
      for (const scroller of pinnedScrollers) {
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        scroller.dataset.kbScrollWriteAt = nowStr;
        scroller.scrollTop = maxTop;
      }
    }

    setAnimatingFlag(false);
  };

  const finishOverlaySession = (cur: OverlaySession, commitKb: KeyboardState | null, zoom: number) => {
    if (session !== cur) return;
    session = null;
    if (cur.settleTimer !== null) {
      clearTimeout(cur.settleTimer);
      cur.settleTimer = null;
    }
    if (commitKb) commitAndTrack(commitKb);
    cancelAnimations(cur);
    cleanupOverlayStyles(cur.surfaces);
    setAnimatingFlag(false);
    const activeKb = commitKb ?? cur.pendingKb;
    if (activeKb.open || activeKb.inset > 0) {
      ensureFocusedEditableVisible(activeKb, zoom);
    }
  };

  const finishDrawerSession = (cur: SidebarDrawerSession, commitKb: KeyboardState | null, zoom: number) => {
    if (session !== cur) return;
    session = null;
    if (cur.settleTimer !== null) {
      clearTimeout(cur.settleTimer);
      cur.settleTimer = null;
    }
    if (commitKb) commitAndTrack(commitKb);
    setAnimatingFlag(false);
    const activeKb = commitKb ?? cur.pendingKb;
    if (activeKb.open || activeKb.inset > 0) {
      ensureFocusedEditableVisible(activeKb, zoom, cur.drawer);
    }
  };

  const abortSessionAndCommit = (kb: KeyboardState, zoom: number) => {
    if (session) {
      const cur = session;
      session = null;
      cancelAnimations(cur);
      if (cur.category === "dock") cleanupDockStyles(cur.surfaces);
      else if (cur.category === "overlay") cleanupOverlayStyles(cur.surfaces);
      setAnimatingFlag(false);
    }
    commitAndTrack(kb);
    if (kb.open || kb.inset > 0) {
      ensureFocusedEditableVisible(kb, zoom);
    }
  };

  // ── Strategy A Runners (Docks & Sidebar Footers) ───────────────────────────

  const startWaapiDockOpening = (
    kb: KeyboardState,
    zoom: number,
    fitViewport: boolean,
    durationMs: number,
    surfaces: CapturedSurface[],
    fromDockYs: number[],
    fromScrollYs: number[],
    baseInsetOverride?: number,
    baseVpHOverride?: number,
    fromPaneClips?: (string | undefined)[],
  ) => {
    const baseInset = baseInsetOverride ?? committedInset;
    const baseVpH = baseVpHOverride ?? committedVpH;
    const cur: DockSession = {
      category: "dock",
      kind: "opening",
      mode: "waapi",
      surfaces,
      animations: [],
      scrollClipAnims: new Map(),
      scrollClipTargets: new Map(),
      settleTimer: null,
      baseInset,
      baseVpH,
      targetInset: kb.inset,
      targetVpH: kb.viewportHeight,
      pendingKb: kb,
      closeDockDeltas: [],
      closeScrollDeltas: [],
    };
    session = cur;
    setAnimatingFlag(true);

    // Keep layout uncommitted during the glide, but mark kb-open & kb-state immediately so bottom nav hides.
    commitLayout(kb, { stateOnly: true });

    let primaryAnim: Animation | null = null;
    let anyMoved = false;

    const loss = fitViewport ? (baseVpH - kb.viewportHeight) / zoom : kb.inset - baseInset;
    for (const [i, s] of surfaces.entries()) {
      const { lift: deltaLift, trim } = dockTravel(s, cur, kb, loss, fitViewport, zoom);
      const startY = fromDockYs[i] ?? 0;
      const endY = -deltaLift;
      if (Math.abs(endY - startY) < 1 && !trim && !s.draft?.trim) continue;
      anyMoved = true;

      s.dock.dataset.kbLift = "true";
      s.dock.style.setProperty(
        "--kb-lift-mask",
        `${Math.ceil(Math.max(Math.abs(endY), Math.abs(startY), 120) + 48)}px`,
      );
      s.dock.style.willChange = "transform";
      s.dock.style.transform = "";
      attachScrollCancel(s);

      const timing: KeyframeAnimationOptions = { duration: durationMs, easing: kb.easing, fill: "both" };
      if (s.draft) animateDraftTrim(cur, s.draft, trim, timing);
      const dockAnim = runWaapi(
        s.dock,
        [{ transform: `translate3d(0, ${startY}px, 0)` }, { transform: `translate3d(0, ${endY}px, 0)` }],
        timing,
        cur.animations,
      );
      if (!primaryAnim && dockAnim) primaryAnim = dockAnim;

      for (const pill of s.floatingPills) {
        pill.style.willChange = "transform";
        pill.style.transform = "";
        runWaapi(
          pill,
          [{ transform: `translate3d(0, ${startY}px, 0)` }, { transform: `translate3d(0, ${endY}px, 0)` }],
          timing,
          cur.animations,
        );
      }

      if (s.scrollClipEl) {
        const morph = getActiveDockMorph(s.dock);
        if (morph) morph.handOffClip();
        const startBase = Math.max(0, -startY);
        const endBase = Math.max(0, -endY);
        const startClip = startBase + (morph ? morph.getLiveShift() : 0);
        const endClip = endBase + (morph ? morph.endShift : 0);
        cur.scrollClipTargets.set(s.dock, { startBase, endBase, timing });
        if (Math.abs(endClip - startClip) >= 1) {
          s.scrollClipEl.style.willChange = "clip-path";
          s.scrollClipEl.style.clipPath = "";
          const clipAnim = runWaapi(
            s.scrollClipEl,
            [
              { clipPath: `inset(0px 0px ${startClip.toFixed(2)}px 0px)` },
              { clipPath: `inset(0px 0px ${endClip.toFixed(2)}px 0px)` },
            ],
            timing,
            cur.animations,
          );
          if (clipAnim) cur.scrollClipAnims.set(s.dock, clipAnim);
        }
      }

      if (s.paneClipEl) {
        const startClip = Math.max(0, -startY);
        const endClip = Math.max(0, (baseVpH - kb.viewportHeight) / zoom);
        const liveClip = fromPaneClips?.[i];
        if (liveClip || Math.abs(endClip - startClip) >= 1) {
          s.paneClipEl.style.willChange = "clip-path";
          s.paneClipEl.style.clipPath = "";
          runWaapi(
            s.paneClipEl,
            [
              { clipPath: liveClip ?? `inset(0px 0px ${startClip.toFixed(2)}px 0px round var(--radius-card))` },
              { clipPath: `inset(0px 0px ${endClip.toFixed(2)}px 0px round var(--radius-card))` },
            ],
            timing,
            cur.animations,
          );
        }
      }

      if (s.scrollInner && s.trackScrollGpu && stillPinned(s)) {
        const scrollShift = scrollShiftFor(s, deltaLift);
        const startScrollY = fromScrollYs[i] ?? 0;
        const endScrollY = -scrollShift;
        if (Math.abs(endScrollY - startScrollY) >= 1) {
          s.scrollInner.style.willChange = "transform";
          s.scrollInner.style.transform = "";
          if (
            !s.centeredContent &&
            Math.abs(startY) < 1 &&
            Math.abs(startScrollY) < 1 &&
            scrollShift > 0 &&
            scrollShift < deltaLift - 2
          ) {
            runWaapi(
              s.scrollInner,
              buildContactScrollKeyframes(deltaLift, scrollShift, kb.easing),
              { duration: durationMs, easing: "linear", fill: "forwards" },
              cur.animations,
            );
          } else {
            runWaapi(
              s.scrollInner,
              [
                { transform: `translate3d(0, ${startScrollY}px, 0)` },
                { transform: `translate3d(0, ${endScrollY}px, 0)` },
              ],
              timing,
              cur.animations,
            );
          }
        }
      }
    }

    if (!anyMoved || !primaryAnim) {
      finishDockSession(cur, kb, true);
      return;
    }

    const settle = () => {
      finishDockSession(cur, cur.pendingKb, true);
    };
    primaryAnim.onfinish = settle;
    cur.settleTimer = setTimeout(settle, durationMs + 70);
  };

  const applyStreamDockFrame = (cur: DockSession, kb: KeyboardState, zoom: number, fitViewport: boolean) => {
    cur.pendingKb = kb;
    const closing = cur.kind === "closing";
    if (!closing) {
      cur.targetInset = kb.inset;
      cur.targetVpH = kb.viewportHeight;
    }
    const loss = fitViewport ? (cur.baseVpH - kb.viewportHeight) / zoom : kb.inset - cur.baseInset;
    for (const [i, s] of cur.surfaces.entries()) {
      const { lift: travel, trim } = dockTravel(s, cur, kb, loss, fitViewport, zoom);
      const deltaLift = closing ? Math.min(Math.abs(cur.closeDockDeltas[i] ?? 0), travel) : travel;
      const transform = deltaLift > 0 ? `translate3d(0, ${-deltaLift}px, 0)` : "";
      s.dock.style.transform = transform;
      if (s.draft) setDraftTrim(s.draft, trim);
      for (const pill of s.floatingPills) {
        pill.style.transition = transform ? "none" : "";
        pill.style.transform = transform;
      }
      if (s.scrollClipEl) {
        const morph = getActiveDockMorph(s.dock);
        if (morph) morph.handOffClip();
        const clip = deltaLift + (morph ? morph.getLiveShift() : 0);
        s.scrollClipEl.style.clipPath = clip > 0 ? `inset(0px 0px ${clip.toFixed(2)}px 0px)` : "";
      }
      if (s.paneClipEl) {
        const clip = (cur.baseVpH - kb.viewportHeight) / zoom;
        s.paneClipEl.style.clipPath =
          clip > 0 ? `inset(0px 0px ${clip.toFixed(2)}px 0px round var(--radius-card))` : "";
      }
      if (s.scrollInner && s.trackScrollGpu && stillPinned(s)) {
        const shift = scrollShiftFor(s, deltaLift);
        const scrollShift = closing ? Math.min(Math.abs(cur.closeScrollDeltas[i] ?? 0), shift) : shift;
        s.scrollInner.style.transform = scrollShift > 0 ? `translate3d(0, ${-scrollShift}px, 0)` : "";
      }
    }
  };

  const startDockClosingFromCommitted = (
    kb: KeyboardState,
    zoom: number,
    mode: "waapi" | "stream",
    durationMs: number,
    surfaces: CapturedSurface[],
  ): DockSession | null => {
    const stageEl = getAppEl()?.querySelector<HTMLElement>(":scope > .stage") ?? null;
    const prevDockTops = surfaces.map((s) => s.anchor.getBoundingClientRect().top);
    const scrollOffset = (s: CapturedSurface) =>
      s.centeredContent && s.scrollInner
        ? -s.scrollInner.getBoundingClientRect().top / zoom
        : (s.scroller?.scrollTop ?? 0);
    const prevScrollTops = surfaces.map(scrollOffset);
    const paneDelta = (committedVpH - kb.viewportHeight) / zoom;

    commitAndTrack(kb);

    const stagePadClosed = stageEl ? Number.parseFloat(getComputedStyle(stageEl).paddingBottom) || 0 : 0;
    const nowStr = String(Date.now());
    const dockDeltas: number[] = [];
    const scrollDeltas: number[] = [];
    let anyMoved = false;

    for (const [i, s] of surfaces.entries()) {
      if (s.draft) {
        const oldLimit = s.draft.crop?.limit ?? 0;
        s.draft = measureDraft(s.dock, zoom);
        if (s.draft?.crop && mode === "waapi") s.draft.trim = Math.max(0, s.draft.crop.limit - oldLimit);
      }
      const nextDockTop = s.anchor.getBoundingClientRect().top;
      const dockDelta = ((prevDockTops[i] ?? nextDockTop) - nextDockTop) / zoom;
      dockDeltas.push(dockDelta);
      // Subsequent frames (including an interrupted close) run against the
      // expanded layout. The old limit only described the tiny open-keyboard pane.
      s.maxLiftPx = Math.max(0, s.maxLiftPx - dockDelta);

      if (s.liftKind === "sidebar-sheet") {
        const drawer = s.dock.closest<HTMLElement>(".sb, .rb");
        const drawerBottom = drawer ? Number.parseFloat(getComputedStyle(drawer).bottom) || 10 : 10;
        s.restBottomOffset = drawerBottom;
      } else if (s.liftKind === "sidebar-dock") {
        s.restBottomOffset = 0;
      } else {
        const paneBody = s.dock.closest<HTMLElement>(".pane-body");
        const dockPadClosed = Number.parseFloat(getComputedStyle(s.dock).paddingBottom) || 0;
        const panePadClosed = paneBody ? Number.parseFloat(getComputedStyle(paneBody).paddingBottom) || 0 : 0;
        s.restBottomOffset = Math.max(s.baseGap, dockPadClosed + panePadClosed - kb.inset);
        s.stagePad0 = stagePadClosed;
      }

      let scrollDelta = 0;
      if (s.scroller && s.scrollInner) {
        const newCh = s.scroller.clientHeight;
        const newSh = s.scroller.scrollHeight;
        if (stillPinned(s)) {
          const nextTop = Math.max(0, newSh - newCh);
          s.scroller.dataset.kbScrollWriteAt = nowStr;
          s.scroller.scrollTop = nextTop;
        }
        const newScrollTop = s.scroller.scrollTop;
        scrollDelta = scrollOffset(s) - (prevScrollTops[i] ?? 0);
        s.ch0 = newCh;
        s.sh0 = contentExtent(s.scroller, s.scrollInner, newCh);
        s.top0 = newScrollTop;
        s.trackScrollGpu = stillPinned(s) && isWithinScrollTrackRange(s.sh0, s.ch0, s.top0);
      }
      scrollDeltas.push(scrollDelta);
      if (Math.abs(dockDelta) >= 1 || s.draft?.trim) anyMoved = true;
    }

    if (!anyMoved) return null;

    const cur: DockSession = {
      category: "dock",
      kind: "closing",
      mode,
      surfaces,
      animations: [],
      scrollClipAnims: new Map(),
      scrollClipTargets: new Map(),
      settleTimer: null,
      baseInset: kb.inset,
      baseVpH: kb.viewportHeight,
      targetInset: kb.inset,
      targetVpH: kb.viewportHeight,
      pendingKb: kb,
      closeDockDeltas: dockDeltas,
      closeScrollDeltas: scrollDeltas,
    };
    session = cur;
    setAnimatingFlag(true);

    if (mode === "stream") {
      for (const [i, s] of surfaces.entries()) {
        s.dock.dataset.kbLift = "true";
        s.dock.style.setProperty("--kb-lift-mask", `${Math.ceil(Math.max(Math.abs(dockDeltas[i] ?? 0), 120) + 48)}px`);
        s.dock.style.willChange = "transform";
        for (const pill of s.floatingPills) pill.style.willChange = "transform";
        if (s.scrollInner && Math.abs(scrollDeltas[i] ?? 0) >= 1) {
          s.scrollInner.style.willChange = "transform";
          attachScrollCancel(s);
        }
      }
      return cur;
    }

    const timing: KeyframeAnimationOptions = { duration: durationMs, easing: kb.easing, fill: "both" };
    let primaryAnim: Animation | null = null;
    for (const [i, s] of surfaces.entries()) {
      const dy = dockDeltas[i] ?? 0;
      if (Math.abs(dy) < 1 && !s.draft?.trim) continue;
      if (s.draft) animateDraftTrim(cur, s.draft, 0, timing);
      s.dock.dataset.kbLift = "true";
      s.dock.style.setProperty("--kb-lift-mask", `${Math.ceil(Math.max(Math.abs(dy), 120) + 48)}px`);
      s.dock.style.willChange = "transform";
      const dockAnim = runWaapi(
        s.dock,
        [{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
        timing,
        cur.animations,
      );
      if (!primaryAnim && dockAnim) primaryAnim = dockAnim;

      for (const pill of s.floatingPills) {
        pill.style.willChange = "transform";
        runWaapi(
          pill,
          [{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
          timing,
          cur.animations,
        );
      }

      if (s.scrollClipEl && dy < -1) {
        const morph = getActiveDockMorph(s.dock);
        if (morph) morph.handOffClip();
        const startBase = Math.abs(dy);
        const startClip = startBase + (morph ? morph.getLiveShift() : 0);
        const endClip = morph ? morph.endShift : 0;
        cur.scrollClipTargets.set(s.dock, { startBase, endBase: 0, timing });
        s.scrollClipEl.style.willChange = "clip-path";
        const clipAnim = runWaapi(
          s.scrollClipEl,
          [
            { clipPath: `inset(0px 0px ${startClip.toFixed(2)}px 0px)` },
            { clipPath: `inset(0px 0px ${endClip.toFixed(2)}px 0px)` },
          ],
          timing,
          cur.animations,
        );
        if (clipAnim) cur.scrollClipAnims.set(s.dock, clipAnim);
      }

      if (s.paneClipEl && paneDelta < -1) {
        s.paneClipEl.style.willChange = "clip-path";
        runWaapi(
          s.paneClipEl,
          [
            { clipPath: `inset(0px 0px ${Math.abs(paneDelta).toFixed(2)}px 0px round var(--radius-card))` },
            { clipPath: "inset(0px 0px 0px 0px round var(--radius-card))" },
          ],
          timing,
          cur.animations,
        );
      }

      const sy = scrollDeltas[i] ?? 0;
      if (s.scrollInner && Math.abs(sy) >= 1) {
        s.scrollInner.style.willChange = "transform";
        attachScrollCancel(s);
        runWaapi(
          s.scrollInner,
          [{ transform: `translate3d(0, ${sy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
          timing,
          cur.animations,
        );
      }
    }

    if (!primaryAnim) {
      finishDockSession(cur, null, false);
      return null;
    }

    const settle = () => {
      finishDockSession(cur, null, false);
    };
    primaryAnim.onfinish = settle;
    cur.settleTimer = setTimeout(settle, durationMs + 70);
    return cur;
  };

  // ── Strategy B Runners (Dialogs, BottomSheets, Floating Sheets) ────────────

  const applyOverlayStreamFrame = (cur: OverlaySession, kb: KeyboardState, zoom: number, fitViewport: boolean) => {
    cur.pendingKb = kb;
    if (cur.layoutCommittedAtTarget) {
      const span = fitViewport ? cur.targetVpH - cur.startVpH : cur.targetInset - cur.startInset;
      const curPos = fitViewport ? kb.viewportHeight - cur.startVpH : kb.inset - cur.startInset;
      const progress = Math.abs(span) >= 1 ? Math.min(1, Math.max(0, curPos / span)) : 1;
      for (const [i, s] of cur.surfaces.entries()) {
        if (s.el.dataset.dragging === "true") continue;
        const travel = cur.travelDeltas[i] ?? 0;
        const dy = travel * (1 - progress);
        s.el.style.transform = overlayTransform(s.baseDetentPct, dy);
      }
      return;
    }

    // Uncommitted H5 streaming opening: lift smoothly via GPU transform without per-frame reflow.
    const rawDelta = fitViewport
      ? Math.max(0, (cur.startVpH - kb.viewportHeight) / zoom)
      : Math.max(0, kb.inset - cur.startInset);
    for (const s of cur.surfaces) {
      if (s.el.dataset.dragging === "true") continue;
      const factor = s.anchor === "center" ? 0.5 : s.anchor === "top" ? 0 : 1;
      const lift = Math.min(s.maxLiftPx, rawDelta * factor);
      s.el.style.transform = overlayTransform(s.baseDetentPct, -lift);
    }
  };

  const startOverlayWaapiFlip = (
    kb: KeyboardState,
    zoom: number,
    durationMs: number,
    surfaces: CapturedOverlay[],
    kind: "opening" | "closing",
  ) => {
    // Capture live visual boxes BEFORE committing new layout (includes any in-flight WAAPI/stream/entry transform!).
    const prevBoxes = surfaces.map((s) => measureOverlayBox(s.el, s.anchor));
    const prevKbSnapshot = lastCommittedKb;
    for (const s of surfaces) cancelEntryAnimations(s.el);

    // When a multi-detent BottomSheet is promoting from `half`/`peek` -> `full` on keyboard open,
    // settle its resting transform to `0%` before measuring the post-commit layout so WAAPI glides
    // smoothly straight to `translate3d(0, 0, 0)` with zero post-animation snap.
    if (kind === "opening") {
      for (const s of surfaces) {
        if (s.isSheet && s.baseDetentPct > 0) {
          s.baseDetentPct = 0;
          s.el.style.transform = "translateY(0%)";
        }
      }
    }

    // Commit final layout ONCE atomically — max-height + bottom/padding settle together with zero two-speed flash.
    commitAndTrack(kb);

    const nextBoxes = surfaces.map((s) => measureOverlayBox(s.el, s.anchor));
    const travelDeltas: number[] = [];
    const topDeltas: number[] = [];
    const heightDeltas: number[] = [];
    let anyMoved = false;
    let hasOpeningHeightShrink = false;

    for (const [i, s] of surfaces.entries()) {
      const prevBox = prevBoxes[i];
      const nextBox = nextBoxes[i];
      if (!prevBox || !nextBox) {
        travelDeltas.push(0);
        topDeltas.push(0);
        heightDeltas.push(0);
        continue;
      }
      const dy = (prevBox.anchor - nextBox.anchor) / zoom;
      const topDy = (prevBox.top - nextBox.top) / zoom;
      const hDelta = (nextBox.height - prevBox.height) / zoom;
      travelDeltas.push(dy);
      topDeltas.push(topDy);
      heightDeltas.push(hDelta);
      if (Math.abs(dy) >= 1 || Math.abs(topDy) >= 1 || Math.abs(hDelta) >= 2) anyMoved = true;
      if (
        kind === "opening" &&
        (s.anchor === "bottom" || s.anchor === "top" || s.anchor === "center") &&
        hDelta <= -2 &&
        prevKbSnapshot
      ) {
        hasOpeningHeightShrink = true;
      }
    }

    // Scroll any obscured input inside the newly sized dialog BEFORE starting WAAPI so `getBoundingClientRect()`
    // measures true layout bounds without WAAPI transform offset pollution.
    if (!hasOpeningHeightShrink && (kb.open || kb.inset > 0)) {
      ensureFocusedEditableVisible(kb, zoom);
    }

    if (!anyMoved) {
      if (kb.open || kb.inset > 0) ensureFocusedEditableVisible(kb, zoom);
      return;
    }

    // When a tall bottom-anchored dialog/sheet shrinks to fit above the rising keyboard, keeping the full-height
    // layout uncommitted during opening while gliding top via `translate3d`, trimming bottom via GPU `clip-path`,
    // and lifting any sticky footer in lockstep eliminates the jarring frame-0 top-edge drop.
    if (hasOpeningHeightShrink && prevKbSnapshot) {
      commitLayout(prevKbSnapshot);
      committedInset = prevKbSnapshot.inset;
      committedVpH = prevKbSnapshot.viewportHeight;
      lastCommittedKb = prevKbSnapshot;
      commitLayout(kb, { stateOnly: true });

      const cur: OverlaySession = {
        category: "overlay",
        kind,
        mode: "waapi",
        layoutCommittedAtTarget: false,
        surfaces,
        animations: [],
        settleTimer: null,
        startInset: prevKbSnapshot.inset,
        targetInset: kb.inset,
        startVpH: prevKbSnapshot.viewportHeight,
        targetVpH: kb.viewportHeight,
        travelDeltas,
        pendingKb: kb,
      };
      session = cur;
      setAnimatingFlag(true);

      const timing: KeyframeAnimationOptions = { duration: durationMs, easing: kb.easing, fill: "forwards" };
      let primaryAnim: Animation | null = null;
      for (const [i, s] of surfaces.entries()) {
        const dy = travelDeltas[i] ?? 0;
        const topDy = topDeltas[i] ?? 0;
        const hDelta = heightDeltas[i] ?? 0;
        if (Math.abs(dy) < 1 && Math.abs(topDy) < 1 && Math.abs(hDelta) < 2) continue;
        s.el.dataset.kbGlide = "true";
        if ((s.anchor === "bottom" || s.anchor === "top" || s.anchor === "center") && hDelta <= -2) {
          const shrinkPx = Math.abs(hDelta);
          const liftTop = -topDy;
          s.el.style.willChange = "transform, clip-path";
          const anim = runWaapi(
            s.el,
            [
              {
                transform: overlayTransform(s.baseDetentPct, 0),
                clipPath: "inset(0px 0px 0px 0px round var(--radius-dialog))",
              },
              {
                transform: overlayTransform(s.baseDetentPct, liftTop),
                clipPath: `inset(0px 0px ${shrinkPx.toFixed(2)}px 0px round var(--radius-dialog))`,
              },
            ],
            timing,
            cur.animations,
          );
          if (!primaryAnim && anim) primaryAnim = anim;
          if (s.footer) {
            s.footer.style.willChange = "transform";
            runWaapi(
              s.footer,
              [{ transform: "translate3d(0, 0, 0)" }, { transform: `translate3d(0, ${(-shrinkPx).toFixed(2)}px, 0)` }],
              timing,
              cur.animations,
            );
          }
        } else {
          s.el.style.willChange = "transform";
          const anim = runWaapi(
            s.el,
            [
              { transform: overlayTransform(s.baseDetentPct, 0) },
              { transform: overlayTransform(s.baseDetentPct, -dy) },
            ],
            timing,
            cur.animations,
          );
          if (!primaryAnim && anim) primaryAnim = anim;
        }
      }

      if (!primaryAnim) {
        finishOverlaySession(cur, kb, zoom);
        return;
      }

      const settle = () => {
        finishOverlaySession(cur, cur.pendingKb, zoom);
      };
      primaryAnim.onfinish = settle;
      cur.settleTimer = setTimeout(settle, durationMs + 70);
      return;
    }

    const cur: OverlaySession = {
      category: "overlay",
      kind,
      mode: "waapi",
      layoutCommittedAtTarget: true,
      surfaces,
      animations: [],
      settleTimer: null,
      startInset: committedInset,
      targetInset: kb.inset,
      startVpH: committedVpH,
      targetVpH: kb.viewportHeight,
      travelDeltas,
      pendingKb: kb,
    };
    session = cur;
    setAnimatingFlag(true);

    const timing: KeyframeAnimationOptions = { duration: durationMs, easing: kb.easing, fill: "none" };
    let primaryAnim: Animation | null = null;
    for (const [i, s] of surfaces.entries()) {
      const dy = travelDeltas[i] ?? 0;
      const topDy = topDeltas[i] ?? 0;
      const hDelta = heightDeltas[i] ?? 0;
      if (Math.abs(dy) < 1 && Math.abs(topDy) < 1 && Math.abs(hDelta) < 2) continue;
      s.el.dataset.kbGlide = "true";
      if (kind === "closing" && (s.anchor === "bottom" || s.anchor === "top" || s.anchor === "center") && hDelta >= 2) {
        // Closing a height-clamped tall dialog/sheet: start visual top at exact `prevTop` (never clipped
        // behind the status bar) while unclipping bottom and gliding the sticky footer down in lockstep.
        s.el.style.willChange = "transform, clip-path";
        const anim = runWaapi(
          s.el,
          [
            {
              transform: overlayTransform(s.baseDetentPct, topDy),
              clipPath: `inset(0px 0px ${hDelta.toFixed(2)}px 0px round var(--radius-dialog))`,
            },
            {
              transform: overlayTransform(s.baseDetentPct, 0),
              clipPath: "inset(0px 0px 0px 0px round var(--radius-dialog))",
            },
          ],
          timing,
          cur.animations,
        );
        if (!primaryAnim && anim) primaryAnim = anim;
        if (s.footer) {
          s.footer.style.willChange = "transform";
          runWaapi(
            s.footer,
            [{ transform: `translate3d(0, ${(-hDelta).toFixed(2)}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
            timing,
            cur.animations,
          );
        }
      } else {
        s.el.style.willChange = "transform";
        const anim = runWaapi(
          s.el,
          [{ transform: overlayTransform(s.baseDetentPct, dy) }, { transform: overlayTransform(s.baseDetentPct, 0) }],
          timing,
          cur.animations,
        );
        if (!primaryAnim && anim) primaryAnim = anim;
      }
    }

    if (!primaryAnim) {
      finishOverlaySession(cur, null, zoom);
      return;
    }

    const settle = () => {
      finishOverlaySession(cur, null, zoom);
    };
    primaryAnim.onfinish = settle;
    cur.settleTimer = setTimeout(settle, durationMs + 70);
  };

  const startOverlayStreamCommitted = (
    targetKb: KeyboardState,
    liveKb: KeyboardState,
    zoom: number,
    fitViewport: boolean,
    surfaces: CapturedOverlay[],
    kind: "opening" | "closing",
    startInset: number,
    startVpH: number,
  ) => {
    const prevAnchors = surfaces.map((s) => measureOverlayAnchor(s.el, s.anchor));
    if (kind === "opening") {
      for (const s of surfaces) {
        if (s.isSheet && s.baseDetentPct > 0) {
          s.baseDetentPct = 0;
          s.el.style.transform = "translateY(0%)";
        }
      }
    }
    commitAndTrack(targetKb);

    const travelDeltas: number[] = [];
    let anyMoved = false;
    for (const [i, s] of surfaces.entries()) {
      const nextAnchor = measureOverlayAnchor(s.el, s.anchor);
      const dy = ((prevAnchors[i] ?? nextAnchor) - nextAnchor) / zoom;
      travelDeltas.push(dy);
      if (Math.abs(dy) >= 1) anyMoved = true;
    }

    if (!anyMoved) {
      if (targetKb.open || targetKb.inset > 0) ensureFocusedEditableVisible(targetKb, zoom);
      return;
    }

    const cur: OverlaySession = {
      category: "overlay",
      kind,
      mode: "stream",
      layoutCommittedAtTarget: true,
      surfaces,
      animations: [],
      settleTimer: null,
      startInset,
      targetInset: targetKb.inset,
      startVpH,
      targetVpH: targetKb.viewportHeight,
      travelDeltas,
      pendingKb: liveKb,
    };
    session = cur;
    setAnimatingFlag(true);

    for (const s of surfaces) {
      s.el.dataset.kbGlide = "true";
      s.el.style.willChange = "transform";
    }
    applyOverlayStreamFrame(cur, liveKb, zoom, fitViewport);
  };

  // When a compact composer morph starts on the same tick AFTER a DockSession began (notably keyboard dismissal
  // triggering simultaneous composer collapse), smoothly fold its extra marginTop clip into `.scroll-stage`'s clip-path.
  const stopDockMorphSync = subscribeDockMorphChange((dock, morph) => {
    if (!morph || !session || session.category !== "dock" || session.mode !== "waapi") return;
    const cur = session;
    const surface = cur.surfaces.find((s) => s.dock === dock);
    const clipEl = surface?.scrollClipEl;
    const target = cur.scrollClipTargets.get(dock);
    if (!clipEl || !target) return;
    morph.handOffClip();
    const prevAnim = cur.scrollClipAnims.get(dock);
    let progress = 0;
    if (prevAnim) {
      const p = Number(prevAnim.effect?.getComputedTiming?.().progress);
      if (Number.isFinite(p)) progress = Math.min(1, Math.max(0, p));
      try {
        prevAnim.cancel();
      } catch {
        // Ignore cancel errors in synthetic DOMs
      }
      cur.scrollClipAnims.delete(dock);
    }
    const baseNow = target.startBase + (target.endBase - target.startBase) * progress;
    const startClip = Math.max(0, baseNow + morph.getLiveShift());
    const endClip = Math.max(0, target.endBase + morph.endShift);
    const fullDur = Number(target.timing.duration) || 0;
    const remDur = Math.max(16, Math.round(fullDur * (1 - progress)));
    const nextAnim = runWaapi(
      clipEl,
      [
        { clipPath: `inset(0px 0px ${startClip.toFixed(2)}px 0px)` },
        { clipPath: `inset(0px 0px ${endClip.toFixed(2)}px 0px)` },
      ],
      { ...target.timing, duration: remDur },
      cur.animations,
    );
    if (nextAnim) {
      if (!progress && dock.closest("[data-phone-talk]")) syncDismissal([nextAnim], cur.pendingKb.dismissalStart);
      cur.scrollClipAnims.set(dock, nextAnim);
    }
  });

  return {
    apply(kb: KeyboardState, zoom: number, fitViewport: boolean, isStreaming: boolean) {
      const z = zoom > 0 ? zoom : 1;
      const appEl = getAppEl();

      // A dock, scroll anchor or sheet captured before a tablet turned no
      // longer belongs to this layout. Retire even an in-flight glide now,
      // before it can write the previous viewport back on its last frame.
      if (!hasCommitted || lastCommittedKb?.stableWidth !== kb.stableWidth || !canUseGpuMotion()) {
        abortSessionAndCommit(kb, z);
        return;
      }

      const effectiveDuration = isStreaming
        ? 0
        : fitViewport
          ? kb.viewportDurationMs || (kb.targetHeight !== null ? kb.durationMs : 0)
          : kb.viewportDurationMs > 0
            ? kb.viewportDurationMs
            : kb.durationMs;
      const isGrowing = fitViewport
        ? kb.viewportHeight < committedVpH - 1
        : kb.inset > committedInset || (kb.phase === "opening" && (kb.targetHeight ?? kb.inset) > committedInset);
      const isShrinking = fitViewport
        ? kb.viewportHeight > committedVpH + 1
        : kb.inset < committedInset || (kb.phase === "closing" && (kb.targetHeight ?? kb.inset) < committedInset);

      // The idle notification after a glide carries no new geometry. Avoid a
      // second scan of every active pane and a forced style/layout read.
      if (
        !session &&
        !isGrowing &&
        !isShrinking &&
        (kb.phase === "open" || kb.phase === "closed") &&
        lastCommittedKb?.open === kb.open
      ) {
        commitAndTrack(kb);
        return;
      }

      // 1. Continue, retarget, or settle an active session.
      if (session) {
        // 1A. Active Sidebar Drawer session (tablet sheet drawer without a bottom footer)
        if (session.category === "drawer") {
          const cur = session;
          cur.pendingKb = kb;
          if (kb.phase === "open" || kb.phase === "closed") {
            finishDrawerSession(cur, cur.kind === "opening" ? kb : null, z);
            return;
          }
          if (cur.kind === "opening" && kb.phase === "closing") {
            finishDrawerSession(cur, kb, z);
            return;
          }
          if (cur.kind === "closing" && kb.phase === "opening") {
            cur.kind = "opening";
            commitLayout(kb, { stateOnly: true });
            return;
          }
          return;
        }

        // 1B. Active Overlay session (Dialog / BottomSheet / Floating Sheet)
        if (session.category === "overlay") {
          const cur = session;
          if (cur.mode === "stream" && isStreaming && (kb.phase === "opening" || kb.phase === "closing")) {
            if (cur.kind === kb.phase) {
              applyOverlayStreamFrame(cur, kb, z, fitViewport);
              return;
            }
            // Mid-flight streaming reversal!
            if (!cur.layoutCommittedAtTarget) {
              // Still at rest layout: just continue reversing back toward 0 cleanly.
              cur.kind = kb.phase;
              commitLayout(kb, { stateOnly: true });
              applyOverlayStreamFrame(cur, kb, z, fitViewport);
              return;
            }
            // Layout was committed at prior target: smoothly retarget from live visual position.
            const liveSurfaces = cur.surfaces.filter((s) => s.el.isConnected);
            const liveInset = kb.inset;
            const liveVpH = kb.viewportHeight;
            session = null;
            cancelAnimations(cur);
            if (liveSurfaces.length > 0) {
              const nextTargetInset =
                kb.phase === "closing" ? (fitViewport ? 0 : (kb.targetHeight ?? 0)) : (kb.targetHeight ?? kb.inset);
              const nextTargetVpH = kb.phase === "closing" && fitViewport ? kb.stableHeight : kb.viewportHeight;
              const targetKb: KeyboardState = {
                ...kb,
                inset: nextTargetInset,
                rawHeight: nextTargetInset,
                open: nextTargetInset >= 100,
                viewportHeight: nextTargetVpH,
              };
              startOverlayStreamCommitted(targetKb, kb, z, fitViewport, liveSurfaces, kb.phase, liveInset, liveVpH);
              return;
            }
            cleanupOverlayStyles(cur.surfaces);
            setAnimatingFlag(false);
          } else if (kb.phase === "open" || kb.phase === "closed") {
            if (
              cur.mode === "waapi" &&
              cur.layoutCommittedAtTarget &&
              Math.abs(kb.inset - cur.targetInset) < 0.75 &&
              (!fitViewport || Math.abs(kb.viewportHeight - cur.targetVpH) < 1)
            ) {
              // Target layout is already committed; let the in-flight WAAPI glide finish smoothly.
              commitLayout(kb, { stateOnly: true });
              cur.pendingKb = kb;
              return;
            }
            finishOverlaySession(cur, cur.layoutCommittedAtTarget ? null : kb, z);
            return;
          } else if (cur.mode === "waapi" && isStreaming && (kb.phase === "opening" || kb.phase === "closing")) {
            // Seamless `waapi -> stream` upgrade: capture live visual anchors without snapping to 0!
            const liveSurfaces = cur.surfaces.filter((s) => s.el.isConnected);
            const liveAnchors = liveSurfaces.map((s) => measureOverlayAnchor(s.el, s.anchor));
            session = null;
            cancelAnimations(cur);
            if (liveSurfaces.length > 0) {
              const hasKnownTarget = kb.phase === "closing" || kb.targetHeight !== null;
              if (hasKnownTarget) {
                const targetInset =
                  kb.phase === "closing" ? (fitViewport ? 0 : (kb.targetHeight ?? 0)) : (kb.targetHeight ?? kb.inset);
                const targetVpH = kb.phase === "closing" && fitViewport ? kb.stableHeight : kb.viewportHeight;
                const targetKb: KeyboardState = {
                  ...kb,
                  inset: targetInset,
                  rawHeight: targetInset,
                  open: targetInset >= 100,
                  viewportHeight: targetVpH,
                };
                commitAndTrack(targetKb);
                const travelDeltas = liveSurfaces.map((s, i) => {
                  const nextAnchor = measureOverlayAnchor(s.el, s.anchor);
                  return ((liveAnchors[i] ?? nextAnchor) - nextAnchor) / z;
                });
                const next: OverlaySession = {
                  category: "overlay",
                  kind: kb.phase,
                  mode: "stream",
                  layoutCommittedAtTarget: true,
                  surfaces: liveSurfaces,
                  animations: [],
                  settleTimer: null,
                  startInset: kb.inset,
                  targetInset: targetKb.inset,
                  startVpH: kb.viewportHeight,
                  targetVpH: targetKb.viewportHeight,
                  travelDeltas,
                  pendingKb: kb,
                };
                session = next;
                applyOverlayStreamFrame(next, kb, z, fitViewport);
                return;
              }
              // H5 streaming opening with unknown final target: keep committed layout fixed and lift via GPU.
              const next: OverlaySession = {
                category: "overlay",
                kind: "opening",
                mode: "stream",
                layoutCommittedAtTarget: false,
                surfaces: liveSurfaces,
                animations: [],
                settleTimer: null,
                startInset: committedInset,
                targetInset: kb.inset,
                startVpH: committedVpH,
                targetVpH: kb.viewportHeight,
                travelDeltas: [],
                pendingKb: kb,
              };
              session = next;
              commitLayout(kb, { stateOnly: true });
              applyOverlayStreamFrame(next, kb, z, fitViewport);
              return;
            }
            cleanupOverlayStyles(cur.surfaces);
            setAnimatingFlag(false);
          } else if (!isStreaming && effectiveDuration > 0 && (isGrowing || isShrinking)) {
            // Mid-flight WAAPI retarget/reversal OR `stream -> waapi` handoff: seamless from live visual anchors!
            const liveSurfaces = cur.surfaces.filter((s) => s.el.isConnected);
            const liveAnchors = liveSurfaces.map((s) => measureOverlayAnchor(s.el, s.anchor));
            session = null;
            cancelAnimations(cur);
            for (const s of liveSurfaces) {
              s.el.style.clipPath = "";
              if (s.footer) {
                s.footer.style.transform = "";
                s.footer.style.willChange = "";
              }
            }
            if (liveSurfaces.length > 0) {
              commitAndTrack(kb);
              const travelDeltas = liveSurfaces.map((s, i) => {
                const nextAnchor = measureOverlayAnchor(s.el, s.anchor);
                return ((liveAnchors[i] ?? nextAnchor) - nextAnchor) / z;
              });
              const anyMoved = travelDeltas.some((d) => Math.abs(d) >= 1);
              if (anyMoved) {
                const maxDelta = Math.max(...travelDeltas.map((d) => Math.abs(d)), 0);
                const retargetDuration = scaleReversalDuration(
                  effectiveDuration,
                  maxDelta,
                  Math.max(Math.abs(cur.targetInset - cur.startInset), 280),
                );
                const next: OverlaySession = {
                  category: "overlay",
                  kind: isGrowing ? "opening" : "closing",
                  mode: "waapi",
                  layoutCommittedAtTarget: true,
                  surfaces: liveSurfaces,
                  animations: [],
                  settleTimer: null,
                  startInset: kb.inset,
                  targetInset: kb.inset,
                  startVpH: kb.viewportHeight,
                  targetVpH: kb.viewportHeight,
                  travelDeltas,
                  pendingKb: kb,
                };
                session = next;
                const timing: KeyframeAnimationOptions = {
                  duration: retargetDuration,
                  easing: kb.easing,
                  fill: "none",
                };
                let primaryAnim: Animation | null = null;
                for (const [i, s] of liveSurfaces.entries()) {
                  const dy = travelDeltas[i] ?? 0;
                  if (Math.abs(dy) < 1) continue;
                  s.el.dataset.kbGlide = "true";
                  s.el.style.willChange = "transform";
                  const a = runWaapi(
                    s.el,
                    [
                      { transform: overlayTransform(s.baseDetentPct, dy) },
                      { transform: overlayTransform(s.baseDetentPct, 0) },
                    ],
                    timing,
                    next.animations,
                  );
                  if (!primaryAnim && a) primaryAnim = a;
                }
                if (primaryAnim) {
                  const settle = () => finishOverlaySession(next, null, z);
                  primaryAnim.onfinish = settle;
                  next.settleTimer = setTimeout(settle, retargetDuration + 70);
                  return;
                }
                finishOverlaySession(next, null, z);
                return;
              }
              cleanupOverlayStyles(liveSurfaces);
              setAnimatingFlag(false);
              return;
            }
            cleanupOverlayStyles(cur.surfaces);
            setAnimatingFlag(false);
          } else {
            session = null;
            cancelAnimations(cur);
            cleanupOverlayStyles(cur.surfaces);
            setAnimatingFlag(false);
          }
        }

        // 1C. Active Dock session (Conversation / Companion / Create / Design / Sidebar Footer)
        if (session?.category === "dock") {
          const cur = session;
          // A pan can change the document inset without changing the fitted
          // tablet height. Keep the active timeline and sync document overlays
          // when the shell is already at the target size.
          if (cur.mode === "waapi" && fitViewport && Math.abs(kb.viewportHeight - cur.targetVpH) < 1) {
            cur.pendingKb = kb;
            if (Math.abs(committedVpH - kb.viewportHeight) < 1) commitAndTrack(kb);
            else commitLayout(kb, { stateOnly: true });
            return;
          }
          if (isStreaming && (kb.phase === "opening" || kb.phase === "closing")) {
            if (cur.mode === "waapi") {
              cancelAnimations(cur);
              cur.mode = "stream";
            }
            if (cur.pendingKb.phase !== kb.phase) commitLayout(kb, { stateOnly: true });
            // An opening session still uses the resting layout even during
            // reversal. A close has already committed the larger viewport.
            if (kb.phase === "opening") cur.kind = "opening";
            applyStreamDockFrame(cur, kb, z, fitViewport);
            return;
          }
          // Settled notification (`open` or `closed`) arrives.
          if (kb.phase === "open" || kb.phase === "closed") {
            if (
              cur.mode === "waapi" &&
              cur.kind === "opening" &&
              kb.phase === "open" &&
              Math.abs(kb.inset - cur.targetInset) < 0.75 &&
              (!fitViewport || Math.abs(kb.viewportHeight - cur.targetVpH) < 1)
            ) {
              cur.pendingKb = kb;
              return;
            }
            if (
              cur.mode === "waapi" &&
              cur.kind === "closing" &&
              ((kb.phase === "closed" && cur.targetInset < 0.75) || (kb.phase === "open" && cur.targetInset >= 0.75)) &&
              Math.abs(kb.inset - cur.targetInset) < 0.75 &&
              (!fitViewport || Math.abs(kb.viewportHeight - cur.targetVpH) < 1)
            ) {
              commitLayout(kb, { stateOnly: true });
              return;
            }
            finishDockSession(cur, kb, cur.kind === "opening");
            return;
          }
          // Mid-flight WAAPI retarget/reversal OR seamless `stream -> waapi` handoff (NEVER snaps to 0!).
          const liveDockYs = cur.surfaces.map((s) => parseTranslateY(s.dock));
          const liveScrollYs = cur.surfaces.map((s) => (s.scrollInner ? parseTranslateY(s.scrollInner) : 0));
          // A centered draft travels less than the pane edge. Preserve the
          // actual rounded clip when changing direction partway through.
          const livePaneClips = cur.surfaces.map((s) =>
            s.draft && s.paneClipEl ? getComputedStyle(s.paneClipEl).clipPath : undefined,
          );
          for (const { draft } of cur.surfaces) {
            if (draft?.crop) draft.trim = Math.max(0, -parseTranslateY(draft.crop.tools));
          }
          const reusedSurfaces = cur.surfaces;
          const prevBaseInset = cur.baseInset;
          const prevBaseVpH = cur.baseVpH;
          session = null;
          cancelAnimations(cur);

          if (!isGrowing && effectiveDuration > 0) {
            commitLayout(kb, { stateOnly: true });
            const maxLiveDy = Math.max(...liveDockYs.map((y) => Math.abs(y)), 0);
            const revDuration = scaleReversalDuration(
              effectiveDuration,
              maxLiveDy,
              Math.max(Math.abs(cur.targetInset - prevBaseInset), 280),
            );
            const rev: DockSession = {
              category: "dock",
              kind: "closing",
              mode: "waapi",
              surfaces: reusedSurfaces,
              animations: [],
              scrollClipAnims: new Map(),
              scrollClipTargets: new Map(),
              settleTimer: null,
              baseInset: committedInset,
              baseVpH: committedVpH,
              targetInset: kb.inset,
              targetVpH: kb.viewportHeight,
              pendingKb: kb,
              closeDockDeltas: liveDockYs,
              closeScrollDeltas: liveScrollYs,
            };
            session = rev;
            const timing: KeyframeAnimationOptions = { duration: revDuration, easing: kb.easing, fill: "both" };
            let primaryAnim: Animation | null = null;
            for (const [i, s] of reusedSurfaces.entries()) {
              const dy = liveDockYs[i] ?? 0;
              if (s.draft) animateDraftTrim(rev, s.draft, 0, timing);
              s.dock.style.transform = "";
              if (Math.abs(dy) >= 1) {
                const a = runWaapi(
                  s.dock,
                  [{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
                  timing,
                  rev.animations,
                );
                if (!primaryAnim && a) primaryAnim = a;
                for (const pill of s.floatingPills) {
                  pill.style.transform = "";
                  runWaapi(
                    pill,
                    [{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
                    timing,
                    rev.animations,
                  );
                }
                if (s.scrollClipEl && dy < -1) {
                  const morph = getActiveDockMorph(s.dock);
                  if (morph) morph.handOffClip();
                  const startBase = Math.abs(dy);
                  const startClip = startBase + (morph ? morph.getLiveShift() : 0);
                  const endClip = morph ? morph.endShift : 0;
                  rev.scrollClipTargets.set(s.dock, { startBase, endBase: 0, timing });
                  s.scrollClipEl.style.clipPath = "";
                  const clipAnim = runWaapi(
                    s.scrollClipEl,
                    [
                      { clipPath: `inset(0px 0px ${startClip.toFixed(2)}px 0px)` },
                      { clipPath: `inset(0px 0px ${endClip.toFixed(2)}px 0px)` },
                    ],
                    timing,
                    rev.animations,
                  );
                  if (clipAnim) rev.scrollClipAnims.set(s.dock, clipAnim);
                }
                if (s.paneClipEl && dy < -1) {
                  s.paneClipEl.style.clipPath = "";
                  runWaapi(
                    s.paneClipEl,
                    [
                      {
                        clipPath:
                          livePaneClips[i] ??
                          `inset(0px 0px ${Math.abs(dy).toFixed(2)}px 0px round var(--radius-card))`,
                      },
                      { clipPath: "inset(0px 0px 0px 0px round var(--radius-card))" },
                    ],
                    timing,
                    rev.animations,
                  );
                }
              }
              const sy = liveScrollYs[i] ?? 0;
              if (s.scrollInner) {
                s.scrollInner.style.transform = "";
                if (Math.abs(sy) >= 1) {
                  runWaapi(
                    s.scrollInner,
                    [{ transform: `translate3d(0, ${sy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
                    timing,
                    rev.animations,
                  );
                }
              }
            }
            if (!primaryAnim) {
              finishDockSession(rev, kb, false);
            } else {
              const settle = () => finishDockSession(rev, kb, false);
              primaryAnim.onfinish = settle;
              rev.settleTimer = setTimeout(settle, revDuration + 70);
            }
            return;
          }

          if (isGrowing && effectiveDuration > 0) {
            startWaapiDockOpening(
              kb,
              z,
              fitViewport,
              effectiveDuration,
              reusedSurfaces,
              liveDockYs,
              liveScrollYs,
              prevBaseInset,
              prevBaseVpH,
              livePaneClips,
            );
            return;
          }

          cleanupDockStyles(reusedSurfaces);
          setAnimatingFlag(false);
        }
      }

      // 2. Start a new GPU Overlay session if a Modal Dialog or BottomSheet is active.
      const overlaySurfaces = findOverlaySurfaces(z);
      if (overlaySurfaces.length > 0) {
        if (isStreaming && (kb.phase === "opening" || kb.phase === "closing")) {
          if (kb.phase === "opening") {
            if (kb.targetHeight !== null && kb.targetHeight > committedInset) {
              // Android API 30+ `onStart`: target height known at frame 0 -> single atomic layout commit + GPU track!
              const targetKb: KeyboardState = {
                ...kb,
                inset: kb.targetHeight,
                rawHeight: kb.targetHeight,
                open: kb.targetHeight >= 100,
              };
              startOverlayStreamCommitted(
                targetKb,
                kb,
                z,
                fitViewport,
                overlaySurfaces,
                "opening",
                committedInset,
                committedVpH,
              );
              return;
            }
            // H5 streaming opening (target unknown): lift on GPU without per-frame reflow, commit once on settle.
            const cur: OverlaySession = {
              category: "overlay",
              kind: "opening",
              mode: "stream",
              layoutCommittedAtTarget: false,
              surfaces: overlaySurfaces,
              animations: [],
              settleTimer: null,
              startInset: committedInset,
              targetInset: kb.inset,
              startVpH: committedVpH,
              targetVpH: kb.viewportHeight,
              travelDeltas: [],
              pendingKb: kb,
            };
            session = cur;
            setAnimatingFlag(true);
            for (const s of overlaySurfaces) {
              s.el.dataset.kbGlide = "true";
              s.el.style.willChange = "transform";
            }
            commitLayout(kb, { stateOnly: true });
            applyOverlayStreamFrame(cur, kb, z, fitViewport);
            return;
          }
          // Streaming closing: commit target once at frame 0, then glide downward on GPU!
          const canStreamClose = fitViewport ? committedVpH < kb.stableHeight - 1 : committedInset > 0;
          if (kb.phase === "closing" && canStreamClose) {
            const targetInset = fitViewport ? 0 : (kb.targetHeight ?? 0);
            const targetVpH = fitViewport ? kb.stableHeight : kb.viewportHeight;
            const closedKb: KeyboardState = {
              ...kb,
              inset: targetInset,
              rawHeight: targetInset,
              open: targetInset >= 100,
              viewportHeight: targetVpH,
            };
            startOverlayStreamCommitted(
              closedKb,
              kb,
              z,
              fitViewport,
              overlaySurfaces,
              "closing",
              committedInset,
              committedVpH,
            );
            return;
          }
        }

        if (!isStreaming && effectiveDuration > 0 && (isGrowing || isShrinking)) {
          startOverlayWaapiFlip(kb, z, effectiveDuration, overlaySurfaces, isGrowing ? "opening" : "closing");
          return;
        }
      }

      // 3. Start a new GPU Dock session for active Stage Composers or Sidebar Footers.
      if (isStreaming && (kb.phase === "opening" || kb.phase === "closing")) {
        const surfaces = findDockSurfaces(appEl, committedInset, committedVpH, kb.stableHeight, z, fitViewport);
        if (surfaces.length > 0) {
          if (kb.phase === "opening") {
            const cur: DockSession = {
              category: "dock",
              kind: "opening",
              mode: "stream",
              surfaces,
              animations: [],
              scrollClipAnims: new Map(),
              scrollClipTargets: new Map(),
              settleTimer: null,
              baseInset: committedInset,
              baseVpH: committedVpH,
              targetInset: kb.targetHeight ?? kb.inset,
              targetVpH: kb.viewportHeight,
              pendingKb: kb,
              closeDockDeltas: [],
              closeScrollDeltas: [],
            };
            session = cur;
            setAnimatingFlag(true);
            for (const s of surfaces) {
              const targetLift =
                kb.targetHeight !== null
                  ? Math.min(s.maxLiftPx, Math.max(0, computeDockLiftPx(s, kb.targetHeight, fitViewport, 0)))
                  : 420;
              s.dock.dataset.kbLift = "true";
              s.dock.style.setProperty("--kb-lift-mask", `${Math.ceil(Math.max(targetLift, 120) + 48)}px`);
              s.dock.style.willChange = "transform";
              for (const pill of s.floatingPills) pill.style.willChange = "transform";
              const willShiftScroll =
                s.scrollInner && s.trackScrollGpu && (kb.targetHeight === null || scrollShiftFor(s, targetLift) >= 1);
              if (willShiftScroll && s.scrollInner) {
                s.scrollInner.style.willChange = "transform";
                attachScrollCancel(s);
              } else if (s.wasPinned) {
                attachScrollCancel(s);
              }
            }
            commitLayout(kb, { stateOnly: true });
            applyStreamDockFrame(cur, kb, z, fitViewport);
            return;
          }
          const canStreamClose = fitViewport ? committedVpH < kb.stableHeight - 1 : committedInset > 0;
          if (kb.phase === "closing" && canStreamClose) {
            const targetInset = fitViewport ? 0 : (kb.targetHeight ?? 0);
            const targetVpH = fitViewport ? kb.stableHeight : kb.viewportHeight;
            const closedKb: KeyboardState = {
              ...kb,
              inset: targetInset,
              rawHeight: targetInset,
              open: targetInset >= 100,
              viewportHeight: targetVpH,
            };
            const closingSession = startDockClosingFromCommitted(closedKb, z, "stream", 0, surfaces);
            if (closingSession) {
              applyStreamDockFrame(closingSession, kb, z, fitViewport);
            }
            return;
          }
        }
      }

      if (!isStreaming && effectiveDuration > 0 && (isGrowing || isShrinking)) {
        const surfaces = findDockSurfaces(appEl, committedInset, committedVpH, kb.stableHeight, z, fitViewport);
        if (surfaces.length > 0) {
          if (isGrowing) {
            startWaapiDockOpening(
              kb,
              z,
              fitViewport,
              effectiveDuration,
              surfaces,
              surfaces.map(() => 0),
              surfaces.map(() => 0),
            );
            return;
          }
          if (isShrinking) {
            const closing = startDockClosingFromCommitted(kb, z, "waapi", effectiveDuration, surfaces);
            if (closing && appEl?.dataset.companionTalk === "true")
              syncDismissal(closing.animations, kb.dismissalStart);
            return;
          }
        }
      }

      // 4. Open Tablet Sidebar Drawer without a bottom footer (e.g. Files tab or Left Sidebar with Rail):
      //    Keep frosted glass drawer layout fixed while keyboard rises over it (0 reflow / 0 blur flicker),
      //    commit once on settle; on closing, commit full height at frame 0 so rows uncover immediately!
      const openDrawer = !hasModalOverlay(appEl) ? getOpenTabletSidebarDrawer(appEl) : null;
      if (openDrawer && (kb.phase === "opening" || kb.phase === "closing")) {
        const rect = openDrawer.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          if (kb.phase === "opening" && isGrowing) {
            const cur: SidebarDrawerSession = {
              category: "drawer",
              kind: "opening",
              drawer: openDrawer,
              settleTimer: null,
              pendingKb: kb,
            };
            session = cur;
            setAnimatingFlag(true);
            commitLayout(kb, { stateOnly: true });
            if (!isStreaming && effectiveDuration > 0) {
              cur.settleTimer = setTimeout(() => finishDrawerSession(cur, cur.pendingKb, z), effectiveDuration + 30);
            }
            return;
          }
          if (kb.phase === "closing" && isShrinking) {
            const targetInset = fitViewport ? 0 : (kb.targetHeight ?? 0);
            const targetVpH = fitViewport ? kb.stableHeight : kb.viewportHeight;
            commitAndTrack({
              ...kb,
              inset: targetInset,
              rawHeight: targetInset,
              open: targetInset >= 100,
              viewportHeight: targetVpH,
            });
            if (isStreaming || effectiveDuration > 0) {
              const cur: SidebarDrawerSession = {
                category: "drawer",
                kind: "closing",
                drawer: openDrawer,
                settleTimer: null,
                pendingKb: kb,
              };
              session = cur;
              setAnimatingFlag(true);
              if (!isStreaming && effectiveDuration > 0) {
                cur.settleTimer = setTimeout(() => finishDrawerSession(cur, null, z), effectiveDuration + 30);
              }
            }
            return;
          }
        }
      }

      // 5. No GPU-tracked surface (terminal / onboarding / instant update / non-layout test DOM): commit directly.
      abortSessionAndCommit(kb, z);
    },

    revealFocused(kb: KeyboardState, zoom: number) {
      ensureFocusedEditableVisible(kb, zoom);
    },

    dispose() {
      stopDockMorphSync();
      if (session) {
        const cur = session;
        session = null;
        cancelAnimations(cur);
        if (cur.category === "dock") cleanupDockStyles(cur.surfaces);
        else if (cur.category === "overlay") cleanupOverlayStyles(cur.surfaces);
        setAnimatingFlag(false);
      }
      hasCommitted = false;
    },
  };
}
