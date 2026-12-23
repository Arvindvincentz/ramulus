// Companion Stage tab keys — mirrors workbench/keys.ts so Companion reuses the shared Shell windowing & split-pane system.
// Keys:
// - companion-talk:<companionId>         (primary companion conversation, seeded & auto-filled)
// - companion-matters:<companionId>      (Matters Panorama)
// - companion-triggers:<companionId>     (Triggers & Notification Rules)
// - companion-memory:<companionId>       (Private Memory Studio)
// - companion-market:<companionId>       (legacy alias for the capability view)
// - companion-capabilities:<companionId> (Per-Companion Skills, MCP & Connectors)
// - companion-settings:<companionId>     (Per-Companion & Host Defaults Settings)
// - companion-studio:<companionId>       (Interactive Look & Color Studio)
// - companion-turn:<companionId>|<turnId>(Full-Stage Turn Trace Inspector)
// - companion-empty:none           (Welcome / Sanctuary empty tab when 0 Companions exist)
// - file:companionfs_<companionId>:<path>(Reused Workbench FileView tab for <companionDir>)
import { isCompanionFsWorkspaceId, parseCompanionFsWorkspaceId } from "@ramulus/core";
import type { OpenBesideOption, ShellApi } from "../shell/api.ts";
import { keyArg, keyType } from "../shell/api.ts";
import type { CompanionViewId } from "../state/ui-store.ts";

export const COMPANION_EMPTY_KEY = "companion-empty:none";

export const companionTalkKey = (companionId: string) => `companion-talk:${companionId}`;
const companionMattersKey = (companionId: string) => `companion-matters:${companionId}`;
const companionTriggersKey = (companionId: string) => `companion-triggers:${companionId}`;
const companionMemoryKey = (companionId: string) => `companion-memory:${companionId}`;
const companionCapabilitiesKey = (companionId: string) => `companion-capabilities:${companionId}`;
const companionSettingsKey = (companionId: string) => `companion-settings:${companionId}`;
const companionStudioKey = (companionId: string) => `companion-studio:${companionId}`;
export const companionTurnKey = (companionId: string, turnId: string) => `companion-turn:${companionId}|${turnId}`;

const COMPANION_VIEW_TAB_TYPES = new Set([
  "companion-talk",
  "companion-matters",
  "companion-triggers",
  "companion-memory",
  "companion-market",
  "companion-capabilities",
  "companion-settings",
  "companion-studio",
]);

const COMPANION_TAB_TYPES = new Set([...COMPANION_VIEW_TAB_TYPES, "companion-turn", "companion-empty"]);

const BORROWED_WORKBENCH_TAB_TYPES = new Set([
  "agent",
  "new",
  "diff",
  "wtdiff",
  "term",
  "browser",
  "computer",
  "context",
  "goal",
  "graph",
  "project",
]);

function fileWorkspaceId(key: string): string {
  const arg = keyArg(key);
  const i = arg.indexOf(":");
  return i < 0 ? arg : arg.slice(0, i);
}

export const COMPANION_FLEX_TYPES = new Set([
  ...COMPANION_TAB_TYPES,
  "agent",
  "new",
  "file",
  "diff",
  "wtdiff",
  "term",
  "context",
  "browser",
  "computer",
  "goal",
  "graph",
]);

/** True when `key` is a Companion top-level view tab that drives `ui.companionView`. */
export function isCompanionViewTabKey(key: string): boolean {
  return COMPANION_VIEW_TAB_TYPES.has(keyType(key));
}

/** True when `key` is a borrowed Workbench tab (file/diff/agent/graph/computer/etc.) hosted inside Companion Stage. */
export function isBorrowedWorkbenchTabKey(key: string): boolean {
  const type = keyType(key);
  if (type === "file") {
    return !isCompanionFsWorkspaceId(fileWorkspaceId(key));
  }
  return BORROWED_WORKBENCH_TAB_TYPES.has(type);
}

export function companionTurnTarget(key: string): { companionId: string; turnId: string } {
  const arg = keyArg(key);
  const bar = arg.indexOf("|");
  if (bar < 0) return { companionId: arg, turnId: "" };
  return { companionId: arg.slice(0, bar), turnId: arg.slice(bar + 1) };
}

/** Extracts the owning `companionId` from any Companion tab key (including `file:companionfs_<companionId>:<path>`). */
export function companionIdOfTabKey(key: string): string | null {
  const type = keyType(key);
  if (type === "companion-empty") return null;
  if (type === "companion-turn") return companionTurnTarget(key).companionId || null;
  if (COMPANION_TAB_TYPES.has(type)) return keyArg(key) || null;
  if (type === "file") return parseCompanionFsWorkspaceId(fileWorkspaceId(key));
  return null;
}

function companionTabKeyForView(companionId: string, view: CompanionViewId): string {
  switch (view) {
    case "talk":
      return companionTalkKey(companionId);
    case "matters":
      return companionMattersKey(companionId);
    case "triggers":
      return companionTriggersKey(companionId);
    case "workspace":
      return companionMemoryKey(companionId);
    case "market":
      return companionCapabilitiesKey(companionId);
    case "capabilities":
      return companionCapabilitiesKey(companionId);
    case "settings":
      return companionSettingsKey(companionId);
  }
}

export function companionViewOfTabKey(key: string | null): CompanionViewId {
  if (!key) return "talk";
  switch (keyType(key)) {
    case "companion-matters":
      return "matters";
    case "companion-triggers":
      return "triggers";
    case "companion-memory":
      return "workspace";
    case "companion-market":
      return "capabilities";
    case "companion-capabilities":
      return "capabilities";
    case "companion-settings":
    case "companion-studio":
      return "settings";
    default:
      return "talk";
  }
}

/** Opens a Companion view tab (talk, matters, triggers, memory, market, capabilities, settings, studio) on the shared Companion Stage. */
export function openCompanionViewTab(
  api: ShellApi,
  view: CompanionViewId | "studio",
  opts?: { companionId?: string | null; beside?: OpenBesideOption; paneId?: string; matterSlug?: string | null },
): void {
  const uiState = api.ui.getState();
  if (!uiState.companionPreviewAccepted && uiState.dest !== "companion") {
    api.requestCompanionPreview(() => openCompanionViewTab(api, view, opts));
    return;
  }
  const hostState = api.host.getState();
  const list = hostState.allCompanions ?? hostState.companions ?? [];
  const companionId =
    opts?.companionId ??
    uiState.selectedCompanionRef?.companionId ??
    list.find((p) => p.companionId === hostState.primaryCompanionId)?.companionId ??
    list[0]?.companionId ??
    null;

  if (opts?.matterSlug !== undefined) {
    if (companionId)
      api.ui.getState().set((s) => ({
        matterPreview: { ...s.matterPreview, [companionId]: opts.matterSlug ?? null },
      }));
  }
  if (!companionId) {
    api.go("companion");
    return;
  }

  const key = view === "studio" ? companionStudioKey(companionId) : companionTabKeyForView(companionId, view);
  api.ui.getState().set(() => ({
    companionView: view === "studio" || view === "market" ? "capabilities" : view,
  }));
  api.openTab(key, {
    dest: "companion",
    ...(opts?.paneId ? { paneId: opts.paneId } : view === "talk" ? {} : { beside: opts?.beside ?? true }),
  });
}
