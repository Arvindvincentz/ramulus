// Lightweight keyboard & composer morph animation coordination split out of keyboard-motion.ts so
// Desktop startup never bundles the 72 KB mobile/tablet soft-keyboard choreography engine.

let activeMotionCount = 0;
let activeComposerMorphCount = 0;
const motionListeners = new Set<(animating: boolean) => void>();

/** The keyboard already started moving. Give the dock, clip and composer
 * one clock instead of waiting for separate compositor ready frames. */
export function syncDismissal(animations: readonly Animation[], startTime: number | undefined): void {
  if (startTime === undefined) return;
  for (const animation of animations) {
    if (animation.timeline === document.timeline) animation.startTime = startTime;
  }
}

export interface MorphFinishOptions {
  /** True when stopping mid-flight for a reversal, reset, or unmount (do not commit end-of-expand scrollTop). */
  aborted?: boolean;
  /** Scrollers whose final `scrollTop = maxTop` write will be performed atomically by the caller. */
  skipScrollScrollers?: ReadonlySet<HTMLElement>;
}

const pendingMorphFinishes = new Set<(opts?: MorphFinishOptions) => void>();

export interface ActiveDockMorph {
  dock: HTMLElement;
  /** Live extra bottom clip (CSS px) needed on `.scroll-stage` while this dock holds `marginTop = -shift`. */
  getLiveShift: () => number;
  /** Final extra bottom clip (CSS px) at morph completion (`shift` on expand, `0` on collapse). */
  endShift: number;
  /** Cancel standalone scroller clip once `keyboard-motion.ts` takes ownership of `.scroll-stage`'s clip-path. */
  handOffClip: () => void;
}

const activeDockMorphs = new Map<HTMLElement, ActiveDockMorph>();
const dockMorphChangeListeners = new Set<(dock: HTMLElement, morph: ActiveDockMorph | null) => void>();

export function isKeyboardAnimating(): boolean {
  return activeMotionCount > 0;
}

export function isComposerMorphing(): boolean {
  return activeComposerMorphCount > 0;
}

export function subscribeKeyboardAnimating(listener: (animating: boolean) => void): () => void {
  motionListeners.add(listener);
  return () => {
    motionListeners.delete(listener);
  };
}

export function setKeyboardMotionCount(next: number): void {
  const prevActive = activeMotionCount > 0;
  activeMotionCount = Math.max(0, next);
  const nextActive = activeMotionCount > 0;
  if (prevActive !== nextActive) {
    if (typeof document !== "undefined") {
      if (nextActive) document.documentElement.dataset.kbAnimating = "true";
      else delete document.documentElement.dataset.kbAnimating;
    }
    for (const fn of motionListeners) fn(nextActive);
  }
}

export function bumpKeyboardMotionCount(delta: number): void {
  setKeyboardMotionCount(activeMotionCount + delta);
}

export function bumpComposerMorphCount(delta: number): void {
  activeComposerMorphCount = Math.max(0, activeComposerMorphCount + delta);
}

/**
 * Registers a completed composer morph waiting for the active keyboard session to commit its layout.
 * `keyboard-motion.ts` flushes all ready morphs inside `finishDockSession` BEFORE writing the single
 * atomic `scroller.scrollTop = maxTop` so layout + scroll settle in ONE frame with zero double-jump.
 */
export function registerPendingMorphFinish(fn: (opts?: MorphFinishOptions) => void): () => void {
  pendingMorphFinishes.add(fn);
  return () => {
    pendingMorphFinishes.delete(fn);
  };
}

export function flushPendingMorphFinishes(opts?: MorphFinishOptions): void {
  if (pendingMorphFinishes.size === 0) return;
  const fns = [...pendingMorphFinishes];
  pendingMorphFinishes.clear();
  for (const fn of fns) fn(opts);
}

export function setActiveDockMorph(dock: HTMLElement, morph: ActiveDockMorph | null): void {
  if (morph) activeDockMorphs.set(dock, morph);
  else activeDockMorphs.delete(dock);
  for (const fn of dockMorphChangeListeners) fn(dock, morph);
}

export function getActiveDockMorph(dock: HTMLElement): ActiveDockMorph | null {
  return activeDockMorphs.get(dock) ?? null;
}

export function subscribeDockMorphChange(fn: (dock: HTMLElement, morph: ActiveDockMorph | null) => void): () => void {
  dockMorphChangeListeners.add(fn);
  return () => {
    dockMorphChangeListeners.delete(fn);
  };
}
