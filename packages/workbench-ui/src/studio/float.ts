import { type ReactNode, useSyncExternalStore } from "react";
import type { ShellApi } from "../shell/api.ts";

// The existing renderer owns device permissions, the active workspace and the
// camera stream. A floating recording must not mount a blocking Workbench veil.
const outlets = new WeakMap<ShellApi, ReturnType<typeof createOutlet>>();
function createOutlet() {
  let view: ReactNode = null;
  let workspace: string | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => view,
    workspace: () => workspace,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    set(next: ReactNode, owner?: string) {
      workspace = owner;
      view = next;
      for (const fn of listeners) fn();
    },
  };
}
export function studioOutlet(api: ShellApi) {
  let outlet = outlets.get(api);
  if (!outlet) {
    outlet = createOutlet();
    outlets.set(api, outlet);
  }
  return outlet;
}
export function useStudioOutlet(api: ShellApi) {
  const o = studioOutlet(api);
  return useSyncExternalStore(o.subscribe, o.get);
}
export type StudioStep = "record" | "recent" | "import";
export type PickAction = {
  action: string;
  id?: string;
  value?: number;
  region?: { x: number; y: number; width: number; height: number };
};
export type DesktopWallpaper = { id: string; name: string; source: string };
export interface StudioBridge {
  wallpapers?: () => Promise<DesktopWallpaper[]>;
  wallpaperPreviews?: (ids: string[]) => Promise<Record<string, string>>;
  wallpaper?: (id: string) => Promise<ArrayBuffer | null>;
  local: boolean;
  claimCapture?: () => Promise<boolean>;
  meter?: (n: number) => void;
  prepare: (state: unknown) => Promise<boolean>;
  conceal: (reveal?: boolean) => Promise<void>;
  notesId?: (canExclude: boolean) => Promise<number | null>;
  portrait?: (enabled: boolean, editable: boolean) => void;
  cancelControls?: () => Promise<void>;
  controlsId?: () => Promise<number | null>;
  previewId?: () => Promise<number | null>;
  leave: (reveal: boolean) => Promise<void>;
  highlight: () => Promise<void>;
}
export const recorder = () =>
  typeof window === "undefined" ? undefined : (window as Window & { ramulusStudio?: StudioBridge }).ramulusStudio;
