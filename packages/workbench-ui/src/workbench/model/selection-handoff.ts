// Unified file-selection → Agent handoff model:
// - Normalizes selections from Source (CodeMirror), Markdown Preview, Diff hunks/ranges, and JSON Tree
// - Resolves smart default & selectable targets (adjacent split pane Agent > session memory > open tab > recent workspace Agent > reusable/new draft > Companion)
// - Delivers structured snippet materials without duplicating chips or spawning orphan drafts,
//   supports stay-in-file batch collection and inline Quick Ask for live Agents.
import type { EditorState } from "@codemirror/state";
import {
  type Agent,
  isActiveAgentState,
  parseCompanionFsWorkspaceId,
  parseHostFsWorkspaceId,
  parseSpecFsWorkspaceId,
} from "@ramulus/core";
import { useSyncExternalStore } from "react";
import { runCommand } from "../../host.tsx";
import type { T } from "../../i18n.tsx";
import { DRAFT_PREFIX, type ShellApi } from "../../shell/api.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import type { DraftMaterial } from "../../state/draft-store.ts";
import { allKeys, panes } from "../../state/layout.ts";
import { newId } from "../../state/ui-store.ts";
import { focusComposerForTarget, openAgentDraftWithContext } from "../actions.tsx";
import { agentKey, fileKey, wsAndRest } from "../keys.ts";
import type { DiffHunk, DiffLine } from "../preview/diff.ts";
import { formatSnippetForPrompt } from "./composer-snippet.ts";
import { findWorktreeFamily, hostFsDraftWorkspace } from "./file-navigation.ts";
import { fileMentions } from "./mentions.ts";

/** Selections above this character threshold default to clean path+range references (toggleable in SnippetPopover). */
export const LARGE_SELECTION_INLINE_CHARS = 8_000;
/** Hard cap for stored snippet preview text. */
export const MAX_STORED_SNIPPET_CHARS = 24_000;
const RECENT_AGENT_DEFAULT_MS = 30 * 60 * 1000;
const MAX_RECENT_WORKSPACE_AGENTS = 5;
const MAX_SIBLING_WORKTREE_AGENTS = 3;

export type SelectionOrigin = "source" | "markdown" | "diff" | "json" | "table" | "pdf";

export interface FileSelectionPayload {
  sourceWorkspaceId: string;
  /** Workspace-relative path (or absolute fullPath for HostFS). */
  path: string;
  /** Optional absolute filesystem path (for HostFS copy / display). */
  fullPath?: string | undefined;
  /** Basename for compact badges. */
  name: string;
  /** 1-based inclusive start line (when line-addressable). */
  fromLine?: number | undefined;
  /** 1-based inclusive end line (when line-addressable). */
  toLine?: number | undefined;
  /** Non-line logical location (e.g. JSONPath `$.scripts.dev`, diff hunk header, PDF page). */
  locationLabel?: string | undefined;
  /** Selected text (may be truncated to MAX_STORED_SNIPPET_CHARS for huge selections). */
  text: string;
  /** Original selected character count before storage cap. */
  charCount: number;
  /** Explicit language hint for code fence / syntax highlighting. */
  lang?: string | null | undefined;
  /** True when content exceeds LARGE_SELECTION_INLINE_CHARS and should default to reference-only emission. */
  referenceOnly?: boolean | undefined;
  /** Source Git branch when file belongs to a sibling Worktree different from the target Agent's Workspace. */
  sourceBranch?: string | null | undefined;
  origin?: SelectionOrigin | undefined;
}

export type HandoffTarget =
  | {
      kind: "agent";
      id: string;
      agentId: string;
      workspaceId: string;
      title: string;
      state: Agent["state"];
      executor: Agent["executor"];
      inAdjacentPane: boolean;
      inOpenTab: boolean;
      crossWorktree: boolean;
      branch?: string | null | undefined;
    }
  | {
      kind: "draft";
      id: string;
      draftTabKey: string;
      workspaceId: string;
      title: string;
      inAdjacentPane: boolean;
      inOpenTab: boolean;
      hasContent: boolean;
    }
  | {
      kind: "new_agent";
      id: string;
      workspaceId: string;
      title: string;
    }
  | {
      kind: "companion";
      id: string;
      companionId: string;
      name: string;
    };

export interface ResolvedHandoffTargets {
  targets: HandoffTarget[];
  defaultTarget: HandoffTarget | null;
  adjacentTabKey: string | null;
  targetWorkspaceId: string | null;
}

// ── Session-scoped explicit target memory & chip pulse store ──

const explicitTargetByContext = new Map<string, string>();
let handoffMemoryVersion = 0;
const memoryListeners = new Set<() => void>();

function notifyHandoffMemory() {
  handoffMemoryVersion += 1;
  for (const listener of memoryListeners) listener();
}

export function subscribeHandoffMemory(listener: () => void): () => void {
  memoryListeners.add(listener);
  return () => memoryListeners.delete(listener);
}

export function useHandoffMemoryVersion(): number {
  return useSyncExternalStore(
    subscribeHandoffMemory,
    () => handoffMemoryVersion,
    () => handoffMemoryVersion,
  );
}

function memoryContextKey(sourceWorkspaceId: string, adjacentTabKey: string | null): string {
  return `${sourceWorkspaceId}\0${adjacentTabKey ?? ""}`;
}

export function rememberHandoffTarget(
  sourceWorkspaceId: string,
  adjacentTabKey: string | null,
  target: HandoffTarget,
): void {
  explicitTargetByContext.set(memoryContextKey(sourceWorkspaceId, adjacentTabKey), target.id);
  notifyHandoffMemory();
}

export function clearHandoffMemoryForTest(): void {
  explicitTargetByContext.clear();
  pulsedMaterials.clear();
  notifyHandoffMemory();
  notifyPulse();
}

// Transient accent highlight pulse for newly added / deduplicated chips inside Composer.
const pulsedMaterials = new Map<string, ReturnType<typeof setTimeout>>();
let pulseVersion = 0;
const pulseListeners = new Set<() => void>();

function notifyPulse() {
  pulseVersion += 1;
  for (const listener of pulseListeners) listener();
}

export function pulseDraftMaterial(targetKey: string, materialId: string, durationMs = 1100): void {
  const key = `${targetKey}\0${materialId}`;
  const prev = pulsedMaterials.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    pulsedMaterials.delete(key);
    notifyPulse();
  }, durationMs);
  pulsedMaterials.set(key, timer);
  notifyPulse();
}

export function isDraftMaterialPulsed(targetKey: string, materialId: string): boolean {
  return pulsedMaterials.has(`${targetKey}\0${materialId}`);
}

export function useDraftMaterialPulseVersion(): number {
  return useSyncExternalStore(
    (cb) => {
      pulseListeners.add(cb);
      return () => pulseListeners.delete(cb);
    },
    () => pulseVersion,
    () => pulseVersion,
  );
}

// ── Selection normalization helpers ──

export interface NormalizedCodeSelection {
  fromLine: number;
  toLine: number;
  text: string;
  charCount: number;
  referenceOnly: boolean;
}

/**
 * Extracts a clean 1-based line range and text from CodeMirror EditorState:
 * - Fixes col-0 trailing-newline off-by-one (`to === toLine.from` no longer counts the untouched next line)
 * - Supports multi-selection ranges cleanly
 * - Caps stored preview text at MAX_STORED_SNIPPET_CHARS and marks selections > LARGE_SELECTION_INLINE_CHARS
 *   as `referenceOnly: true` instead of hiding the send button.
 */
export function normalizeCodeMirrorSelection(state: EditorState): NormalizedCodeSelection | null {
  const nonEmpty = state.selection.ranges.filter((r) => !r.empty);
  if (nonEmpty.length === 0) return null;

  let minLine = Number.POSITIVE_INFINITY;
  let maxLine = 0;
  let totalChars = 0;
  const parts: string[] = [];

  for (const range of nonEmpty) {
    const startLine = state.doc.lineAt(range.from);
    const rawEndLine = state.doc.lineAt(range.to);
    // If selection stops right at column 0 of a subsequent line, don't count that untouched line.
    const endLineNum =
      range.to > range.from && rawEndLine.number > startLine.number && range.to === rawEndLine.from
        ? rawEndLine.number - 1
        : rawEndLine.number;
    if (startLine.number < minLine) minLine = startLine.number;
    if (endLineNum > maxLine) maxLine = endLineNum;

    const len = range.to - range.from;
    totalChars += len;
    if (parts.reduce((acc, p) => acc + p.length, 0) < MAX_STORED_SNIPPET_CHARS) {
      const remaining = MAX_STORED_SNIPPET_CHARS - parts.reduce((acc, p) => acc + p.length, 0);
      const slice = state.sliceDoc(range.from, Math.min(range.to, range.from + remaining));
      parts.push(slice);
    }
  }

  if (!Number.isFinite(minLine) || maxLine < minLine) return null;
  // Strip single trailing newline when user triple-clicked / dragged full lines cleanly.
  const combined = parts.join("\n...\n").replace(/\r\n?/g, "\n");
  const trimmedTrailingNewline = combined.endsWith("\n") && combined.length > 1 ? combined.slice(0, -1) : combined;
  if (!trimmedTrailingNewline.trim()) return null;

  return {
    fromLine: minLine,
    toLine: maxLine,
    text: trimmedTrailingNewline,
    charCount: totalChars,
    referenceOnly: totalChars > LARGE_SELECTION_INLINE_CHARS,
  };
}

function normalizeForLineMatch(line: string): string {
  return line
    .replace(/^[ \t>*-]+/, "")
    .replace(/[`*_~[\]()#]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Best-effort maps rendered Markdown selection text back to 1-based source line numbers.
 */
export function findMarkdownSelectionLines(
  sourceText: string,
  selectedText: string,
): { fromLine: number; toLine: number } | null {
  const clean = selectedText.replace(/\r\n?/g, "\n").trim();
  if (!clean || !sourceText) return null;

  const srcLines = sourceText.replace(/\r\n?/g, "\n").split("\n");
  const selLines = clean
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (selLines.length === 0) return null;

  const firstRaw = selLines[0] ?? "";
  const firstNeedle = firstRaw.slice(0, 72);
  const firstNorm = normalizeForLineMatch(firstRaw).slice(0, 64);

  let startIdx = -1;
  // Pass 1: exact substring match
  for (let i = 0; i < srcLines.length; i++) {
    if (firstNeedle.length >= 3 && srcLines[i]?.includes(firstNeedle)) {
      startIdx = i;
      break;
    }
  }
  // Pass 2: markdown-stripped normalized match (handles bold/code/heading/link formatting)
  if (startIdx < 0 && firstNorm.length >= 3) {
    for (let i = 0; i < srcLines.length; i++) {
      const normLine = normalizeForLineMatch(srcLines[i] ?? "");
      if (normLine && (normLine.includes(firstNorm) || firstNorm.includes(normLine))) {
        startIdx = i;
        break;
      }
    }
  }
  if (startIdx < 0) return null;

  let endIdx = startIdx;
  if (selLines.length > 1) {
    const lastRaw = selLines[selLines.length - 1] ?? "";
    const lastNeedle = lastRaw.slice(0, 72);
    const lastNorm = normalizeForLineMatch(lastRaw).slice(0, 64);
    const searchLimit = Math.min(srcLines.length - 1, startIdx + Math.max(selLines.length * 4, 40));
    for (let j = startIdx; j <= searchLimit; j++) {
      const line = srcLines[j] ?? "";
      if (lastNeedle.length >= 3 && line.includes(lastNeedle)) {
        endIdx = j;
        break;
      }
      if (lastNorm.length >= 3) {
        const normLine = normalizeForLineMatch(line);
        if (normLine && (normLine.includes(lastNorm) || lastNorm.includes(normLine))) {
          endIdx = j;
          break;
        }
      }
    }
  }

  return { fromLine: startIdx + 1, toLine: Math.max(startIdx + 1, endIdx + 1) };
}

export function buildDiffHunkSelection(opts: {
  sourceWorkspaceId: string;
  path: string;
  hunk: DiffHunk;
  sourceBranch?: string | null;
}): FileSelectionPayload {
  const { sourceWorkspaceId, path, hunk, sourceBranch } = opts;
  const name = path.split("/").at(-1) ?? path;
  const bodyLines = hunk.lines.map((line: DiffLine) => {
    const prefix = line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " ";
    return `${prefix}${line.text}`;
  });
  const raw = `${hunk.header}\n${bodyLines.join("\n")}`;
  const charCount = raw.length;
  const newLines = hunk.lines.map((l) => l.newLine).filter((n): n is number => n != null && n > 0);
  const oldLines = hunk.lines.map((l) => l.oldLine).filter((n): n is number => n != null && n > 0);
  const fromLine =
    newLines.length > 0 ? Math.min(...newLines) : oldLines.length > 0 ? Math.min(...oldLines) : hunk.newStart;
  const toLine =
    newLines.length > 0
      ? Math.max(...newLines)
      : oldLines.length > 0
        ? Math.max(...oldLines)
        : Math.max(hunk.newStart, hunk.newStart + Math.max(0, hunk.lines.length - 1));

  return {
    sourceWorkspaceId,
    path,
    name,
    fromLine: fromLine > 0 ? fromLine : undefined,
    toLine: toLine > 0 ? toLine : undefined,
    locationLabel: hunk.header.match(/^@@[^@]+@@/)?.[0] ?? hunk.header,
    text: raw.slice(0, MAX_STORED_SNIPPET_CHARS),
    charCount,
    lang: "diff",
    referenceOnly: charCount > LARGE_SELECTION_INLINE_CHARS,
    sourceBranch: sourceBranch ?? null,
    origin: "diff",
  };
}

export function buildJsonNodeSelection(opts: {
  sourceWorkspaceId: string;
  path: string;
  jsonPath: string;
  value: unknown;
  sourceBranch?: string | null;
}): FileSelectionPayload {
  const { sourceWorkspaceId, path, jsonPath, value, sourceBranch } = opts;
  const name = path.split("/").at(-1) ?? path;
  const raw = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  const charCount = raw.length;
  return {
    sourceWorkspaceId,
    path,
    name,
    locationLabel: jsonPath,
    text: raw.slice(0, MAX_STORED_SNIPPET_CHARS),
    charCount,
    lang: "json",
    referenceOnly: charCount > LARGE_SELECTION_INLINE_CHARS,
    sourceBranch: sourceBranch ?? null,
    origin: "json",
  };
}

export function formatSelectionRangeLabel(
  sel: Pick<FileSelectionPayload, "fromLine" | "toLine" | "locationLabel">,
): string {
  if (sel.fromLine != null) {
    return sel.toLine != null && sel.toLine !== sel.fromLine ? `L${sel.fromLine}–${sel.toLine}` : `L${sel.fromLine}`;
  }
  if (sel.locationLabel) return sel.locationLabel;
  return "";
}

export function formatSelectionCopyRef(
  sel: Pick<FileSelectionPayload, "path" | "fullPath" | "fromLine" | "toLine" | "locationLabel"> & {
    sourceWorkspaceId?: string | undefined;
  },
): string {
  const basePath =
    sel.fullPath && sel.sourceWorkspaceId && parseHostFsWorkspaceId(sel.sourceWorkspaceId)
      ? sel.fullPath
      : sel.path || sel.fullPath || "";
  if (sel.fromLine != null) {
    return sel.toLine != null && sel.toLine !== sel.fromLine
      ? `${basePath}:${sel.fromLine}-${sel.toLine}`
      : `${basePath}:${sel.fromLine}`;
  }
  if (sel.locationLabel) return `${basePath} (${sel.locationLabel})`;
  return basePath;
}

export function buildSnippetMaterialFromSelection(
  sel: FileSelectionPayload,
  targetWorkspaceId?: string | null,
  note?: string | null,
): Extract<DraftMaterial, { kind: "snippet" }> {
  const rangePart =
    sel.fromLine != null
      ? sel.toLine != null && sel.toLine !== sel.fromLine
        ? `${sel.name}:${sel.fromLine}-${sel.toLine}`
        : `${sel.name}:${sel.fromLine}`
      : sel.locationLabel
        ? `${sel.name} · ${sel.locationLabel}`
        : sel.name;

  const isCrossWorktree = Boolean(
    targetWorkspaceId &&
      sel.sourceWorkspaceId &&
      sel.sourceWorkspaceId !== targetWorkspaceId &&
      !parseHostFsWorkspaceId(sel.sourceWorkspaceId) &&
      !parseCompanionFsWorkspaceId(sel.sourceWorkspaceId) &&
      !parseSpecFsWorkspaceId(sel.sourceWorkspaceId) &&
      sel.sourceBranch,
  );
  const ext = sel.lang ?? (sel.path.includes(".") ? (sel.path.split(".").pop()?.toLowerCase() ?? null) : null);
  const trimmedNote = note?.trim() || undefined;

  return {
    id: newId("snip"),
    kind: "snippet",
    name: rangePart,
    content: sel.text,
    sourceKind: "file",
    sourcePath: sel.fullPath && parseHostFsWorkspaceId(sel.sourceWorkspaceId) ? sel.fullPath : sel.path,
    sourceWorkspaceId: sel.sourceWorkspaceId,
    ...(isCrossWorktree ? { sourceBranch: sel.sourceBranch ?? null } : {}),
    ...(sel.fromLine != null ? { lineStart: sel.fromLine } : {}),
    ...(sel.toLine != null ? { lineEnd: sel.toLine } : {}),
    ...(sel.locationLabel ? { locationLabel: sel.locationLabel } : {}),
    ...(sel.referenceOnly ? { referenceOnly: true } : {}),
    ...(trimmedNote ? { note: trimmedNote } : {}),
    lineCount: sel.text ? sel.text.split("\n").length : 0,
    pasteMode: sel.origin === "markdown" ? "text" : "code",
    ...(ext ? { lang: ext } : {}),
  };
}

// ── Target resolution engine ──

export function shortTargetLabel(target: HandoffTarget, t: T, compact = false): string {
  switch (target.kind) {
    case "agent":
      return target.title;
    case "draft":
      return compact ? t("sel.target.draftShort") : t("sel.target.draft");
    case "new_agent":
      return t("sel.target.newAgent");
    case "companion":
      return target.name;
  }
}

export function resolveHandoffTargets(
  api: ShellApi,
  sourceWorkspaceId: string,
  paneId?: string,
): ResolvedHandoffTargets {
  const hostState = api.host.getState();
  const uiState = api.ui.getState();
  const t = api.t;

  const companionId = parseCompanionFsWorkspaceId(sourceWorkspaceId);
  const specId = parseSpecFsWorkspaceId(sourceWorkspaceId);
  const hostFs = parseHostFsWorkspaceId(sourceWorkspaceId);
  const allCompanions = (hostState.allCompanions ?? hostState.companions ?? []).filter((p) => p.status !== "archived");
  const specOwner = specId ? (hostState.specs ?? []).find((sp) => sp.id === specId) : undefined;

  // Companion workspace files default directly to their owning Companion.
  if (companionId) {
    const owner = allCompanions.find((p) => p.companionId === companionId);
    if (!owner) {
      return { targets: [], defaultTarget: null, adjacentTabKey: null, targetWorkspaceId: null };
    }
    const companionTarget: HandoffTarget = {
      kind: "companion",
      id: `companion:${owner.companionId}`,
      companionId: owner.companionId,
      name: owner.name,
    };
    return {
      targets: [companionTarget],
      defaultTarget: companionTarget,
      adjacentTabKey: null,
      targetWorkspaceId: null,
    };
  }

  const targetWsId = hostFs
    ? hostFsDraftWorkspace(api, sourceWorkspaceId)
    : specId
      ? (() => {
          if (specOwner?.workspaceId) {
            const linked = hostState.workspaces.find((x) => x.id === specOwner.workspaceId && !x.archived);
            if (linked) return linked.id;
          }
          if (uiState.ws) {
            const active = hostState.workspaces.find((x) => x.id === uiState.ws && !x.archived);
            if (active) return active.id;
          }
          return hostState.workspaces.find((x) => !x.archived)?.id ?? null;
        })()
      : (() => {
          const w = hostState.workspaces.find((x) => x.id === sourceWorkspaceId);
          return w && !w.archived ? w.id : null;
        })();

  if (!targetWsId) {
    return { targets: [], defaultTarget: null, adjacentTabKey: null, targetWorkspaceId: null };
  }

  const targetWs = hostState.workspaces.find((w) => w.id === targetWsId);
  const wtFamily = targetWs ? findWorktreeFamily(targetWs, hostState.workspaces) : [];
  const familyWsIds = new Set<string>([targetWsId, ...wtFamily.map((w) => w.id)]);
  const wsById = new Map(hostState.workspaces.map((w) => [w.id, w]));

  const group =
    uiState.dest === "workbench"
      ? (uiState.groups[`workbench@${uiState.ws ?? "-"}`] ?? uiState.groups[`workbench@${targetWsId}`])
      : uiState.groups[`workbench@${targetWsId}`];

  const openTabKeys = new Set<string>(group ? allKeys(group) : []);
  const adjacentActiveKeys: string[] = [];
  if (group) {
    for (const p of panes(group.root)) {
      if (paneId && p.id === paneId) continue;
      const act = p.tabs[p.act];
      if (act) adjacentActiveKeys.push(act);
    }
  }
  const adjacentTabKey = adjacentActiveKeys[0] ?? null;
  const adjacentKeySet = new Set(adjacentActiveKeys);

  const agentsById = new Map(hostState.agents.filter((a) => !a.archived).map((a) => [a.id, a]));

  const targets: HandoffTarget[] = [];
  const seenIds = new Set<string>();

  const pushAgent = (ag: Agent) => {
    const key = agentKey(ag.id);
    const id = key;
    if (seenIds.has(id)) return;
    seenIds.add(id);
    const agWs = wsById.get(ag.workspaceId);
    targets.push({
      kind: "agent",
      id,
      agentId: ag.id,
      workspaceId: ag.workspaceId,
      title: ag.title || t("sel.target.newAgent"),
      state: ag.state,
      executor: ag.executor,
      inAdjacentPane: adjacentKeySet.has(key),
      inOpenTab: openTabKeys.has(key),
      crossWorktree: ag.workspaceId !== targetWsId,
      branch: agWs?.branch ?? agWs?.name ?? null,
    });
  };

  const pushDraft = (draftTabKey: string) => {
    if (seenIds.has(draftTabKey) || uiState.submissions[draftTabKey]) return;
    const effectiveWs = uiState.comp[draftTabKey]?.workspaceId ?? wsAndRest(draftTabKey).ws;
    if (!effectiveWs || !familyWsIds.has(effectiveWs)) return;
    seenIds.add(draftTabKey);
    const hasContent = Boolean(
      (uiState.drafts[draftTabKey] ?? "").trim() || (uiState.draftMaterials[draftTabKey]?.length ?? 0) > 0,
    );
    targets.push({
      kind: "draft",
      id: draftTabKey,
      draftTabKey,
      workspaceId: effectiveWs,
      title: t("sel.target.draft"),
      inAdjacentPane: adjacentKeySet.has(draftTabKey),
      inOpenTab: true,
      hasContent,
    });
  };

  // 1. Adjacent split-pane active Agents & Drafts (highest priority)
  for (const key of adjacentActiveKeys) {
    if (key.startsWith("agent:")) {
      const ag = agentsById.get(key.slice(6));
      if (ag && familyWsIds.has(ag.workspaceId)) pushAgent(ag);
    } else if (key.startsWith(DRAFT_PREFIX)) {
      pushDraft(key);
    }
  }

  // 1b. Linked Agents on the owning Spec (e.g. active Revision / Implementation / Reviewer sessions)
  if (specOwner?.linkedAgentIds.length) {
    for (const linkedId of [...specOwner.linkedAgentIds].reverse()) {
      const ag = agentsById.get(linkedId);
      if (ag) pushAgent(ag);
    }
  }

  // 2. Other open Agent & Draft tabs in the current workbench group
  for (const key of openTabKeys) {
    if (key.startsWith("agent:")) {
      const ag = agentsById.get(key.slice(6));
      if (ag && familyWsIds.has(ag.workspaceId)) pushAgent(ag);
    } else if (key.startsWith(DRAFT_PREFIX)) {
      pushDraft(key);
    }
  }

  // 3. Recent non-archived Agents in the same workspace
  const sameWsAgents = hostState.agents
    .filter((a) => !a.archived && a.workspaceId === targetWsId)
    .sort((a, b) => {
      const aAct = isActiveAgentState(a.state) ? 1 : 0;
      const bAct = isActiveAgentState(b.state) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
      return b.updatedAt - a.updatedAt;
    })
    .slice(0, MAX_RECENT_WORKSPACE_AGENTS);
  for (const ag of sameWsAgents) pushAgent(ag);

  // 4. Sibling Worktree active/recent Agents (when file belongs to a worktree family)
  if (familyWsIds.size > 1) {
    const siblingAgents = hostState.agents
      .filter((a) => !a.archived && a.workspaceId !== targetWsId && familyWsIds.has(a.workspaceId))
      .sort(
        (a, b) =>
          Number(isActiveAgentState(b.state)) - Number(isActiveAgentState(a.state)) || b.updatedAt - a.updatedAt,
      )
      .slice(0, MAX_SIBLING_WORKTREE_AGENTS);
    for (const ag of siblingAgents) pushAgent(ag);
  }

  // 5. Always offer creating a fresh New Agent
  const newAgentTarget: HandoffTarget = {
    kind: "new_agent",
    id: `new_agent:${targetWsId}`,
    workspaceId: targetWsId,
    title: t("sel.target.newAgent"),
  };
  targets.push(newAgentTarget);

  // 6. Optional Companion target (secondary)
  const activeCompanion =
    allCompanions.find((p) => p.companionId === hostState.primaryCompanionId) ?? allCompanions[0] ?? null;
  if (activeCompanion) {
    targets.push({
      kind: "companion",
      id: `companion:${activeCompanion.companionId}`,
      companionId: activeCompanion.companionId,
      name: activeCompanion.name,
    });
  }

  // Compute smart default target:
  // (a) Explicit session choice for this (workspace, adjacent pane) context if still valid
  const rememberedId = explicitTargetByContext.get(memoryContextKey(sourceWorkspaceId, adjacentTabKey));
  const remembered = rememberedId ? (targets.find((x) => x.id === rememberedId) ?? null) : null;

  // (b) Adjacent split-pane Agent or Draft
  const adjacentTarget = targets.find((x) => (x.kind === "agent" || x.kind === "draft") && x.inAdjacentPane) ?? null;

  // (b2) Explicitly linked Agent on the owning Spec (most recent first)
  const specLinkedTarget = specOwner?.linkedAgentIds.length
    ? (() => {
        const linkedSet = new Set(specOwner.linkedAgentIds);
        return targets.find((x) => x.kind === "agent" && linkedSet.has(x.agentId)) ?? null;
      })()
    : null;

  // (c) Open tab Agent or Draft in same workspace
  const openTarget =
    targets.find((x) => x.kind === "agent" && x.inOpenTab && !x.crossWorktree) ??
    targets.find((x) => x.kind === "draft" && x.inOpenTab) ??
    null;

  // (d) Currently running or recently updated (<30 min) Agent in same workspace
  const now = Date.now();
  const recentWarmAgent =
    targets.find(
      (x) =>
        x.kind === "agent" &&
        !x.crossWorktree &&
        (isActiveAgentState(x.state) || now - (agentsById.get(x.agentId)?.updatedAt ?? 0) <= RECENT_AGENT_DEFAULT_MS),
    ) ?? null;

  const defaultTarget =
    remembered ?? adjacentTarget ?? specLinkedTarget ?? openTarget ?? recentWarmAgent ?? newAgentTarget;

  return {
    targets,
    defaultTarget,
    adjacentTabKey,
    targetWorkspaceId: targetWsId,
  };
}

// ── Delivery & Quick Ask execution ──

function findDuplicateSnippet(
  list: readonly DraftMaterial[],
  incoming: Extract<DraftMaterial, { kind: "snippet" }>,
): DraftMaterial | undefined {
  return list.find(
    (m) =>
      m.kind === "snippet" &&
      m.sourcePath === incoming.sourcePath &&
      m.lineStart === incoming.lineStart &&
      m.lineEnd === incoming.lineEnd &&
      m.locationLabel === incoming.locationLabel &&
      Boolean(m.referenceOnly) === Boolean(incoming.referenceOnly) &&
      m.content === incoming.content,
  );
}

export interface DeliverSelectionOptions {
  paneId?: string | undefined;
  /** Keep user in the current file without focusing or switching tabs (e.g. Alt-click multi-collect or Annotate). */
  stayInFile?: boolean | undefined;
  /** Remember this target as the session default for this context. */
  remember?: boolean | undefined;
  adjacentTabKey?: string | null | undefined;
  /** Optional user annotation attached to the excerpt chip (without sending immediately). */
  note?: string | undefined;
}

export interface DeliverSelectionResult {
  targetKey: string;
  materialId: string;
  duplicate: boolean;
}

/**
 * Attaches a FileSelectionPayload to the chosen target (existing Agent, open Draft, New Agent, or Companion)
 * with deduplication, pulse feedback, smart split-pane preservation, and optional stay-in-file mode.
 */
export function deliverSelectionToTarget(
  api: ShellApi,
  selection: FileSelectionPayload,
  target: HandoffTarget,
  opts?: DeliverSelectionOptions,
): DeliverSelectionResult {
  const t = api.t;
  const stayInFile = Boolean(opts?.stayInFile);
  const trimmedNote = opts?.note?.trim() || undefined;

  if (opts?.remember !== false && target.kind !== "new_agent") {
    rememberHandoffTarget(selection.sourceWorkspaceId, opts?.adjacentTabKey ?? null, target);
  }

  const targetWsId = target.kind === "companion" ? null : target.workspaceId;
  const material = buildSnippetMaterialFromSelection(selection, targetWsId, trimmedNote);
  const locLabel = formatSelectionRangeLabel(selection) || selection.name;
  const targetDisplay = shortTargetLabel(target, t);

  if (target.kind === "companion") {
    const companionTargetKey = `companion-main:${target.companionId}`;
    const existing = api.ui.getState().draftMaterials[companionTargetKey] ?? [];
    const dup = findDuplicateSnippet(existing, material);
    const finalMatId = dup ? dup.id : material.id;
    const updatedDupNote = Boolean(dup && trimmedNote);
    if (!dup) {
      api.ui.getState().set((s) => ({
        draftMaterials: {
          ...s.draftMaterials,
          [companionTargetKey]: [...(s.draftMaterials[companionTargetKey] ?? []), material],
        },
      }));
    } else if (trimmedNote) {
      api.ui.getState().set((s) => ({
        draftMaterials: {
          ...s.draftMaterials,
          [companionTargetKey]: (s.draftMaterials[companionTargetKey] ?? []).map((item) =>
            item.id === dup.id && item.kind === "snippet" ? { ...item, note: trimmedNote } : item,
          ),
        },
      }));
    }
    pulseDraftMaterial(companionTargetKey, finalMatId);
    triggerHaptic(api.platform, api.ui, "light");
    if (!stayInFile) {
      api.openTab(`companion-talk:${target.companionId}`, { dest: "companion" });
      if (selection.sourceWorkspaceId && selection.path && !parseCompanionFsWorkspaceId(selection.sourceWorkspaceId)) {
        api.openTab(fileKey(selection.sourceWorkspaceId, selection.path), { dest: "companion", beside: true });
      }
      focusComposerForTarget(api, companionTargetKey);
    } else {
      api.overlays.toast(
        updatedDupNote
          ? t("sel.annotateUpdatedToast", { loc: locLabel })
          : dup
            ? t("sel.duplicateToast", { loc: locLabel, target: targetDisplay })
            : trimmedNote
              ? t("sel.annotateAddedToast", { loc: locLabel, target: targetDisplay })
              : t("sel.addedToast", { loc: locLabel, target: targetDisplay }),
        {
          kind: dup && !updatedDupNote ? "info" : "ok",
          action: {
            label: t("sel.viewTarget"),
            run: () => {
              api.openTab(`companion-talk:${target.companionId}`, { dest: "companion" });
              if (
                selection.sourceWorkspaceId &&
                selection.path &&
                !parseCompanionFsWorkspaceId(selection.sourceWorkspaceId)
              ) {
                api.openTab(fileKey(selection.sourceWorkspaceId, selection.path), { dest: "companion", beside: true });
              }
              focusComposerForTarget(api, companionTargetKey);
            },
          },
        },
      );
    }
    return { targetKey: companionTargetKey, materialId: finalMatId, duplicate: Boolean(dup) };
  }

  // Resolve exact UiState target key
  let targetKey: string;
  if (target.kind === "agent") {
    targetKey = agentKey(target.agentId);
  } else if (target.kind === "draft") {
    targetKey = target.draftTabKey;
  } else {
    // Explicit "New Agent": create a fresh draft tab, then remember that exact draft tab so subsequent
    // selections accumulate into it cleanly rather than spawning additional drafts.
    const createdKey = openAgentDraftWithContext(api, target.workspaceId, "", material, {
      ...(opts?.paneId ? { paneId: opts.paneId } : {}),
      forceNew: true,
      stayInPlace: stayInFile,
      focus: !stayInFile,
    });
    if (opts?.remember !== false) {
      const nextAdjacentKey = stayInFile ? (opts?.adjacentTabKey ?? null) : createdKey;
      rememberHandoffTarget(selection.sourceWorkspaceId, nextAdjacentKey, {
        kind: "draft",
        id: createdKey,
        draftTabKey: createdKey,
        workspaceId: target.workspaceId,
        title: t("sel.target.draft"),
        inAdjacentPane: !stayInFile,
        inOpenTab: true,
        hasContent: true,
      });
    }
    pulseDraftMaterial(createdKey, material.id);
    triggerHaptic(api.platform, api.ui, "light");
    if (selection.referenceOnly) {
      api.overlays.toast(t("sel.largeRefNotice", { chars: selection.charCount }), { kind: "info", ms: 4200 });
    } else if (stayInFile) {
      api.overlays.toast(
        trimmedNote
          ? t("sel.annotateAddedToast", { loc: locLabel, target: targetDisplay })
          : t("sel.addedToast", { loc: locLabel, target: targetDisplay }),
        {
          kind: "ok",
          action: {
            label: t("sel.viewTarget"),
            run: () => {
              api.openTab(createdKey, { dest: "workbench", beside: opts?.paneId ? { paneId: opts.paneId } : true });
              focusComposerForTarget(api, createdKey);
            },
          },
        },
      );
    }
    return { targetKey: createdKey, materialId: material.id, duplicate: false };
  }

  const existingMaterials = api.ui.getState().draftMaterials[targetKey] ?? [];
  const dup = findDuplicateSnippet(existingMaterials, material);
  const finalMatId = dup ? dup.id : material.id;
  const updatedDupNote = Boolean(dup && trimmedNote);

  if (!dup) {
    api.ui.getState().set((s) => ({
      draftMaterials: {
        ...s.draftMaterials,
        [targetKey]: [...(s.draftMaterials[targetKey] ?? []), material],
      },
    }));
  } else if (trimmedNote) {
    api.ui.getState().set((s) => ({
      draftMaterials: {
        ...s.draftMaterials,
        [targetKey]: (s.draftMaterials[targetKey] ?? []).map((item) =>
          item.id === dup.id && item.kind === "snippet" ? { ...item, note: trimmedNote } : item,
        ),
      },
    }));
  }

  pulseDraftMaterial(targetKey, finalMatId);
  triggerHaptic(api.platform, api.ui, "light");

  const openAndFocus = () => {
    api.openTab(targetKey, { dest: "workbench", beside: opts?.paneId ? { paneId: opts.paneId } : true });
    focusComposerForTarget(api, targetKey);
  };

  if (!stayInFile) {
    openAndFocus();
  }

  if (updatedDupNote) {
    api.overlays.toast(t("sel.annotateUpdatedToast", { loc: locLabel }), {
      kind: "ok",
      ms: 2800,
      ...(stayInFile ? { action: { label: t("sel.viewTarget"), run: openAndFocus } } : {}),
    });
  } else if (dup) {
    api.overlays.toast(t("sel.duplicateToast", { loc: locLabel, target: targetDisplay }), { kind: "info", ms: 2600 });
  } else if (selection.referenceOnly) {
    api.overlays.toast(t("sel.largeRefNotice", { chars: selection.charCount }), {
      kind: "info",
      ms: 4200,
      ...(stayInFile ? { action: { label: t("sel.viewTarget"), run: openAndFocus } } : {}),
    });
  } else if (stayInFile) {
    api.overlays.toast(
      trimmedNote
        ? t("sel.annotateAddedToast", { loc: locLabel, target: targetDisplay })
        : t("sel.addedToast", { loc: locLabel, target: targetDisplay }),
      {
        kind: "ok",
        ms: 3400,
        action: { label: t("sel.viewTarget"), run: openAndFocus },
      },
    );
  } else if (target.kind === "agent" && target.inAdjacentPane) {
    // Companion pane is already visible right beside the file: gentle confirmation without jarring chrome.
    api.overlays.toast(t("sel.addedToast", { loc: locLabel, target: targetDisplay }), { kind: "ok", ms: 2000 });
  }

  return { targetKey, materialId: finalMatId, duplicate: Boolean(dup) };
}

/**
 * Inline Quick Ask:
 * - For a live existing Agent, dispatches `agent.send` directly (staying in file with an "Open" toast)
 *   and falls back cleanly to populating that Agent's Composer draft if offline or rejected.
 * - For a Draft / New Agent / Companion, populates the question + snippet chip and opens the Composer ready to send.
 */
export async function quickAskWithSelection(
  api: ShellApi,
  selection: FileSelectionPayload,
  target: HandoffTarget,
  question: string,
  opts?: { paneId?: string | undefined; adjacentTabKey?: string | null | undefined },
): Promise<{ sent: boolean; targetKey: string }> {
  const t = api.t;
  const trimmedQ = question.trim();
  rememberHandoffTarget(selection.sourceWorkspaceId, opts?.adjacentTabKey ?? null, target);

  const targetWsId = target.kind === "companion" ? null : target.workspaceId;
  const material = buildSnippetMaterialFromSelection(selection, targetWsId);
  const locLabel = formatSelectionRangeLabel(selection) || selection.name;
  const targetDisplay = shortTargetLabel(target, t);

  if (target.kind === "agent") {
    const hostState = api.host.getState();
    const agent = hostState.agents.find((a) => a.id === target.agentId && !a.archived);
    const conn = api.host.connectionForWorkspace?.(target.workspaceId) ?? hostState.connection;
    const canDirectSend = Boolean(agent && agent.state !== "unknown" && conn === "live" && trimmedQ.length > 0);
    const agentTabKey = agentKey(target.agentId);

    if (canDirectSend && agent) {
      const snippetBlock = formatSnippetForPrompt(material);
      const composedText = [trimmedQ, snippetBlock].filter(Boolean).join("\n\n");
      const mentions = fileMentions(composedText, null, hostState.agents, hostState.workspaces);
      const running = isActiveAgentState(agent.state);
      const sendMode = running ? (api.ui.getState().prefs.sendBusy === "steer" ? "steer" : "queue") : "queue";
      const res = await runCommand(api.host, "agent.send", {
        agentId: agent.id,
        text: composedText,
        mentions,
        mode: sendMode,
      });
      if (!res.error) {
        triggerHaptic(api.platform, api.ui, "light");
        api.overlays.toast(
          running
            ? t("sel.askQueuedToast", { target: targetDisplay, loc: locLabel })
            : t("sel.askSentToast", { target: targetDisplay, loc: locLabel }),
          {
            kind: "ok",
            ms: 3600,
            action: {
              label: t("sel.viewTarget"),
              run: () => {
                api.openTab(agentTabKey, { dest: "workbench", beside: opts?.paneId ? { paneId: opts.paneId } : true });
              },
            },
          },
        );
        return { sent: true, targetKey: agentTabKey };
      }
      api.overlays.toast(res.error, { kind: "err" });
    }

    // Fallback (offline / empty question / error): put into Agent's composer draft so user never loses text.
    api.ui.getState().set((s) => {
      const prevText = s.drafts[agentTabKey] ?? "";
      const nextText = !trimmedQ ? prevText : prevText.trim() ? `${prevText.trimEnd()}\n\n${trimmedQ}` : trimmedQ;
      const prevMats = s.draftMaterials[agentTabKey] ?? [];
      const dup = findDuplicateSnippet(prevMats, material);
      return {
        drafts: nextText !== prevText ? { ...s.drafts, [agentTabKey]: nextText } : s.drafts,
        ...(dup ? {} : { draftMaterials: { ...s.draftMaterials, [agentTabKey]: [...prevMats, material] } }),
      };
    });
    pulseDraftMaterial(agentTabKey, material.id);
    api.openTab(agentTabKey, { dest: "workbench", beside: opts?.paneId ? { paneId: opts.paneId } : true });
    focusComposerForTarget(api, agentTabKey);
    return { sent: false, targetKey: agentTabKey };
  }

  if (target.kind === "companion") {
    const companionTargetKey = `companion-main:${target.companionId}`;
    api.ui.getState().set((s) => {
      const prevText = s.drafts[companionTargetKey] ?? "";
      const nextText = !trimmedQ ? prevText : prevText.trim() ? `${prevText.trimEnd()}\n\n${trimmedQ}` : trimmedQ;
      const prevMats = s.draftMaterials[companionTargetKey] ?? [];
      const dup = findDuplicateSnippet(prevMats, material);
      return {
        drafts: nextText !== prevText ? { ...s.drafts, [companionTargetKey]: nextText } : s.drafts,
        ...(dup ? {} : { draftMaterials: { ...s.draftMaterials, [companionTargetKey]: [...prevMats, material] } }),
      };
    });
    if (trimmedQ) {
      const nextDraftText = api.ui.getState().drafts[companionTargetKey] ?? trimmedQ;
      const existingDraft = api.host.getState().companionDrafts?.[target.companionId];
      void api.host.saveCompanionDraft?.(target.companionId, {
        text: nextDraftText,
        matterId: existingDraft?.matterId ?? null,
        mode: existingDraft?.mode ?? "queue",
      });
    }
    api.openTab(`companion-talk:${target.companionId}`, { dest: "companion" });
    if (selection.sourceWorkspaceId && selection.path && !parseCompanionFsWorkspaceId(selection.sourceWorkspaceId)) {
      api.openTab(fileKey(selection.sourceWorkspaceId, selection.path), { dest: "companion", beside: true });
    }
    focusComposerForTarget(api, companionTargetKey);
    return { sent: false, targetKey: companionTargetKey };
  }

  if (target.kind === "draft") {
    api.ui.getState().set((s) => {
      const prevText = s.drafts[target.draftTabKey] ?? "";
      const nextText = !trimmedQ ? prevText : prevText.trim() ? `${prevText.trimEnd()}\n\n${trimmedQ}` : trimmedQ;
      const prevMats = s.draftMaterials[target.draftTabKey] ?? [];
      const dup = findDuplicateSnippet(prevMats, material);
      return {
        drafts: nextText !== prevText ? { ...s.drafts, [target.draftTabKey]: nextText } : s.drafts,
        ...(dup ? {} : { draftMaterials: { ...s.draftMaterials, [target.draftTabKey]: [...prevMats, material] } }),
      };
    });
    pulseDraftMaterial(target.draftTabKey, material.id);
    api.openTab(target.draftTabKey, { dest: "workbench", beside: opts?.paneId ? { paneId: opts.paneId } : true });
    focusComposerForTarget(api, target.draftTabKey);
    return { sent: false, targetKey: target.draftTabKey };
  }

  const openDraftKey = openAgentDraftWithContext(api, target.workspaceId, trimmedQ, material, {
    ...(opts?.paneId ? { paneId: opts.paneId } : {}),
    forceNew: true,
    focus: true,
  });
  rememberHandoffTarget(selection.sourceWorkspaceId, openDraftKey, {
    kind: "draft",
    id: openDraftKey,
    draftTabKey: openDraftKey,
    workspaceId: target.workspaceId,
    title: t("sel.target.draft"),
    inAdjacentPane: true,
    inOpenTab: true,
    hasContent: true,
  });
  pulseDraftMaterial(openDraftKey, material.id);
  return { sent: false, targetKey: openDraftKey };
}
