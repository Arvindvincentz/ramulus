import type { DropTarget } from "./state/layout.ts";

/** Keep the boot entry light. The photo store and its decoder are only needed for a visible custom backdrop. */
export async function preloadWindowBackdrop(
  shell: HTMLElement,
  { opacity, blur, native }: { opacity: number | null; blur: number | null; native: boolean },
) {
  const { watchWorkbenchBackdrop, defaultBackdropOpacity, DEFAULT_BACKDROP_BLUR, MAX_BACKDROP_BLUR } = await import(
    "./state/ambient-backdrop.ts"
  );
  const root = shell.parentElement;
  if (!root || !shell.isConnected || shell.dataset.bootState === "error") return;
  const strength = (opacity ?? defaultBackdropOpacity(native)) / 100;
  shell.style.setProperty("--photo-blur", `${Math.min(blur ?? DEFAULT_BACKDROP_BLUR, MAX_BACKDROP_BLUR)}px`);
  shell.style.setProperty("--photo-bleed", `${2 * MAX_BACKDROP_BLUR}px`);
  const release = watchWorkbenchBackdrop((url) => {
    shell.style.setProperty("--boot-photo-opacity", url ? String(strength) : "0");
    shell.style.setProperty("--boot-photo", url ? `url(${url})` : "none");
  });
  // React may commit after the bootstrap promise resolves. Keep the URL alive through that commit.
  const observer = new MutationObserver(() => {
    if (shell.isConnected && shell.dataset.bootState !== "error") return;
    observer.disconnect();
    release();
  });
  observer.observe(root, { childList: true });
  observer.observe(shell, { attributes: true, attributeFilter: ["data-boot-state"] });
}

export const sharedWindowKey = "ramulus.desktop.shared.v1";
export const legacyWindowKey = "ramulus.workbench.v1";
export function windowStorageKey(id?: string) {
  return !id || id === "initial" ? legacyWindowKey : `ramulus.window.v1.${id}`;
}
export function outboxKey(key: string) {
  return key === legacyWindowKey ? "ramulus.outbox.v1" : `ramulus.outbox.v1:${key}`;
}
const localFields = new Set([
  "glass",
  "darkGlass",
  "stageGlass",
  "darkStageGlass",
  "zoom",
  "stageScale",
  "textScale",
  "cornerFit",
  "fontSmoothing",
  "openMode",
  "webLinks",
  "tabRows",
  "workbenchView",
  "mobileWorkbenchView",
]);
export function sharedPrefs(prefs: object) {
  const shared = Object.fromEntries(Object.entries(prefs).filter(([key]) => !localFields.has(key)));
  if (shared.rail) {
    shared.rail = { ...shared.rail };
    delete shared.rail.visible;
    delete shared.rail.showGuide;
  }
  return shared;
}

/** Native Mac windows and the opt-in Soft preset use independent reading tints. */
export const softGlass = { glass: 50, stageGlass: 10, darkGlass: 25, darkStageGlass: 5 } as const;

/** Only for a window with no local record. Shared preferences come from the desktop profile. */
export function windowPreferenceSeed(storage: Pick<Storage, "getItem"> | null | undefined, sourceId?: string) {
  if (!storage || !sourceId) return;
  try {
    const raw = storage.getItem(windowStorageKey(sourceId));
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const prefs = (parsed?.state ?? parsed)?.prefs;
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return;
    const seed = Object.fromEntries(Object.entries(prefs).filter(([key]) => localFields.has(key)));
    if (prefs.rail) seed.rail = { visible: prefs.rail.visible, showGuide: prefs.rail.showGuide };
    return seed;
  } catch {
    return;
  }
}

export type WindowRestore = "all" | "last" | "empty";
export interface WindowIdentity {
  id: string;
  kind: "workbench" | "float";
  parent?: string;
  /** One-time preference source, independent of floating-window ownership. */
  preferencesFrom?: string;
  compact: boolean;
  pinned: boolean;
}

export interface WindowTab {
  key: string;
  resource?: string;
  scope: string;
  pane: string;
  title: string;
  context?: string;
  workspace?: string;
  host?: string;
  visible: boolean;
}

export interface WindowSummary {
  title: string;
  newWindowChord?: string | null;
  tabs: WindowTab[];
  workspace?: string;
  workspaceHost?: string;
  protected: boolean;
}

export type WindowAction =
  | { type: "new"; workspace?: string; project?: string }
  | { type: "focus"; id: string; tab?: WindowTab }
  | { type: "close" | "reopen" | "ready" | "suspend" }
  | { type: "list"; point?: WindowPoint }
  | { type: "configure"; compact?: boolean; pinned?: boolean; restore?: WindowRestore }
  | { type: "report"; summary: WindowSummary; roots?: { workspace: string; path: string }[] }
  | {
      type: "offer";
      token: string;
      target: "float" | "return" | "drop" | "window";
      id?: string;
      point?: WindowPoint;
      placement?: WindowPlacement;
      browsers?: string[];
    }
  | { type: "stop-capture" }
  | { type: "hover"; point?: WindowPoint }
  | { type: "prepared" | "commit" | "done" | "abort"; token: string }
  | { type: "referenced"; token: string }
  | { type: "permit-close" }
  | { type: "can-quit"; allow: boolean };

export interface WindowPoint {
  x: number;
  y: number;
}

export interface WindowPlacement {
  scope: string;
  drop: DropTarget;
}

export interface WindowList {
  dropTarget?: string;
  windows: (WindowIdentity & WindowSummary)[];
  restore: WindowRestore;
  recent: boolean;
}

export type WindowEvent =
  | { type: "flush-preferences" }
  | { type: "destination"; token: string; title: string }
  | { type: "focus"; tab: WindowTab }
  | { type: "open"; workspace?: string; project?: string }
  | { type: "hover"; point?: WindowPoint }
  | { type: "offer"; token: string; point?: WindowPoint; placement?: WindowPlacement; created?: boolean }
  | { type: "prepared" | "commit" | "done" | "abort"; token: string }
  | { type: "close" | "quit" | "return" | "changed" | "capture" | "unsaved" };

export interface DesktopWindows {
  identity: WindowIdentity;
  send(action: WindowAction): Promise<WindowList | undefined>;
  listen(listener: (event: WindowEvent) => void): () => void;
}

export interface WindowDropEvent {
  point?: WindowPoint;
  target?: DropTarget;
}

export function collectWindowBlobKeys(storage: Storage, keys: Set<string>) {
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key || !/^ramulus\.(?:workbench\.v1|window\.v1\.|transfer\.v1\.|outbox\.v1)/.test(key)) continue;
      const value = storage.getItem(key);
      if (value?.includes('"blobKey"'))
        JSON.parse(value, (field, item: unknown) => {
          if (field === "blobKey" && typeof item === "string") keys.add(item);
          return item;
        });
    }
    return true;
  } catch {
    return false;
  }
}
