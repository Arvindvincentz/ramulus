import { useSyncExternalStore } from "react";

/**
 * Returns `true` when the current window is visible (`document.visibilityState === "visible"`)
 * and focused (`document.hasFocus()`). Safe in SSR/non-DOM environments.
 */
export function isWindowInForeground(): boolean {
  if (typeof document === "undefined") return false;
  return document.visibilityState === "visible" && (typeof document.hasFocus !== "function" || document.hasFocus());
}

function subscribeWindowForeground(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  window.addEventListener("focus", onStoreChange);
  window.addEventListener("blur", onStoreChange);
  document.addEventListener("visibilitychange", onStoreChange);
  return () => {
    window.removeEventListener("focus", onStoreChange);
    window.removeEventListener("blur", onStoreChange);
    document.removeEventListener("visibilitychange", onStoreChange);
  };
}

function getServerWindowForegroundSnapshot(): boolean {
  return false;
}

/**
 * Reactively tracks whether the current window is in the foreground (visible and focused),
 * subscribing to `window` focus/blur and `document` visibilitychange events.
 */
export function useWindowForeground(): boolean {
  return useSyncExternalStore(subscribeWindowForeground, isWindowInForeground, getServerWindowForegroundSnapshot);
}
