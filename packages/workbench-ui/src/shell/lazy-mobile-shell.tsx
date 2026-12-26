// Lazy wrapper for the 147 KB MobileShell chunk backed by one shared `lazyModule`.
// Desktop and tablet cold boots never fetch or parse MobileShell; phone viewports kick off a
// parallel preload at module evaluation so first paint stays fast.
import { lazyModule } from "../ui/lazy-chunk.tsx";
import { resolveFormTier } from "./context.ts";

const mobileShellMod = lazyModule(() => import("./MobileShell.tsx"));

export function preloadMobileShell(): Promise<void> {
  return mobileShellMod.preload();
}

export const LazyMobileTopBar = mobileShellMod.pick("MobileTopBar", null);
export const LazyMobileSubStrip = mobileShellMod.pick("MobileSubStrip", null);
// The shell chooses the fallback based on whether the Hub covers the Stage.
export const LazyMobileHubOverlay = mobileShellMod.pick("MobileHubOverlay");
export const LazyMobileBottomNav = mobileShellMod.pick("MobileBottomNav", null);
export const LazyMobileInspectorSheet = mobileShellMod.pick("MobileInspectorSheet", null);

if (typeof window !== "undefined" && resolveFormTier(window.innerWidth, window.innerHeight) === "mobile") {
  void preloadMobileShell();
}
