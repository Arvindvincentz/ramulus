// Reactive reference bridge for CompanionComposer:
// allows Companion's Workspaces panel, Files/Changes views, and sibling split tabs inside Companion Stage
// to attach structured `CompanionMessageRef` chips (and optional starter prompts) directly into Companion's draft.
import type { HostState } from "@ramulus/client";
import { type CompanionMessageRef, isCompanionFsWorkspaceId, unscopeIdentifier } from "@ramulus/core";
import { useSyncExternalStore } from "react";
import type { IconName } from "../icons.tsx";
import { keyArg, keyType, type ShellApi } from "../shell/api.ts";
import { diffTarget, wsAndRest, wtDiffTarget } from "../workbench/keys.ts";
import { openCompanionViewTab } from "./keys.ts";

export interface CompanionAttachedRefItem {
  key: string;
  ref: CompanionMessageRef;
  label: string;
  sub?: string | undefined;
  icon: IconName;
  workspaceId?: string | null | undefined;
}

export interface CompanionStageContextItem extends CompanionAttachedRefItem {
  tabKey: string;
}

export function companionRefKey(ref: CompanionMessageRef): string {
  switch (ref.kind) {
    case "matter":
      return `matter:${ref.matterId}`;
    case "agent":
      return `agent:${ref.agentId}`;
    case "file":
      return `file:${ref.workspaceId ?? ""}:${ref.path}`;
    case "diff":
      return `diff:${ref.workspaceId}:${ref.path ?? ""}`;
    case "coordination":
      return `coord:${ref.coordinationId}`;
    case "spec":
      return `spec:${ref.sourceId}:${ref.relPath}`;
    case "delegation":
      return `delegation:${ref.delegationId}`;
  }
}

export function companionRefIcon(kind: CompanionMessageRef["kind"]): IconName {
  switch (kind) {
    case "matter":
      return "goal";
    case "agent":
      return "agent";
    case "file":
      return "file";
    case "diff":
      return "compare";
    case "coordination":
      return "diagram";
    case "spec":
      return "spec";
    case "delegation":
      return "child";
  }
}

const EMPTY_ATTACHED: readonly CompanionAttachedRefItem[] = [];
const attachedByCompanion = new Map<string, readonly CompanionAttachedRefItem[]>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCompanionAttachedRefs(companionId: string | null | undefined): readonly CompanionAttachedRefItem[] {
  return useSyncExternalStore(
    subscribe,
    () => (companionId ? (attachedByCompanion.get(companionId) ?? EMPTY_ATTACHED) : EMPTY_ATTACHED),
    () => EMPTY_ATTACHED,
  );
}

export function addCompanionAttachedRef(companionId: string, item: Omit<CompanionAttachedRefItem, "key">): void {
  const key = companionRefKey(item.ref);
  const cur = attachedByCompanion.get(companionId) ?? EMPTY_ATTACHED;
  if (cur.some((existing) => existing.key === key)) return;
  attachedByCompanion.set(companionId, [...cur, { ...item, key }]);
  emit();
}

export function removeCompanionAttachedRef(companionId: string, key: string): void {
  const cur = attachedByCompanion.get(companionId);
  if (!cur) return;
  const next = cur.filter((item) => item.key !== key);
  if (next.length === cur.length) return;
  if (next.length === 0) attachedByCompanion.delete(companionId);
  else attachedByCompanion.set(companionId, next);
  emit();
}

export function clearCompanionAttachedRefs(companionId: string): void {
  if (!attachedByCompanion.has(companionId)) return;
  attachedByCompanion.delete(companionId);
  emit();
}

/**
 * Attaches a structured `CompanionMessageRef` (and optional starter prompt text) to the target Companion's
 * composer, reveals Talk if needed without clobbering sibling splits, and focuses the composer.
 */
export function attachRefToCompanionComposer(
  api: ShellApi,
  companionId: string,
  input: {
    ref: CompanionMessageRef;
    label: string;
    sub?: string | undefined;
    icon?: IconName | undefined;
    workspaceId?: string | null | undefined;
    promptText?: string | undefined;
    revealTalk?: boolean | undefined;
  },
): void {
  addCompanionAttachedRef(companionId, {
    ref: input.ref,
    label: input.label,
    sub: input.sub,
    icon: input.icon ?? companionRefIcon(input.ref.kind),
    workspaceId: input.workspaceId,
  });

  if (input.promptText !== undefined) {
    const existing = api.host.getState().companionDrafts?.[companionId]?.text ?? "";
    const trimmed = input.promptText.trim();
    const nextText = existing.trim() ? `${existing.trimEnd()}\n${trimmed}` : trimmed;
    void api.host.saveCompanionDraft?.(companionId, {
      text: nextText,
      matterId: api.host.getState().companionDrafts?.[companionId]?.matterId ?? null,
      mode: "queue",
    });
  }

  if (input.revealTalk !== false) {
    openCompanionViewTab(api, "talk", { companionId });
  }
  requestAnimationFrame(() => api.focusComposer());
}

/**
 * Derives a soft contextual `CompanionMessageRef` from a borrowed Workbench tab currently open
 * in a sibling split pane inside Companion Stage (for explicit attachment only).
 */
export function deriveStageContextRef(
  tabKey: string | null | undefined,
  host: Pick<HostState, "workspaces" | "agents" | "host">,
): CompanionStageContextItem | null {
  if (!tabKey) return null;
  const type = keyType(tabKey);
  const arg = keyArg(tabKey);

  if (type === "file") {
    const { ws, rest } = wsAndRest(tabKey);
    if (!ws || !rest || isCompanionFsWorkspaceId(ws)) return null;
    const wsObj = host.workspaces.find((w) => w.id === ws);
    const name = rest.split("/").pop() || rest;
    return {
      tabKey,
      key: `file:${ws}:${rest}`,
      ref: { kind: "file", workspaceId: ws, path: rest },
      label: name,
      sub: wsObj ? (wsObj.branch ? `${wsObj.name} (${wsObj.branch})` : wsObj.name) : undefined,
      icon: "file",
      workspaceId: ws,
    };
  }

  if (type === "diff") {
    const { ws, path } = diffTarget(tabKey);
    if (!ws) return null;
    const wsObj = host.workspaces.find((w) => w.id === ws);
    const name = path ? path.split("/").pop() || path : wsObj?.name || "diff";
    return {
      tabKey,
      key: `diff:${ws}:${path}`,
      ref: { kind: "diff", workspaceId: ws, ...(path ? { path } : {}) },
      label: `Diff · ${name}`,
      sub: wsObj ? (wsObj.branch ? `${wsObj.name} (${wsObj.branch})` : wsObj.name) : undefined,
      icon: "compare",
      workspaceId: ws,
    };
  }

  if (type === "wtdiff") {
    const { targetWs, path } = wtDiffTarget(tabKey);
    if (!targetWs) return null;
    const wsObj = host.workspaces.find((w) => w.id === targetWs);
    const name = path ? path.split("/").pop() || path : wsObj?.branch || wsObj?.name || "worktree diff";
    return {
      tabKey,
      key: `diff:${targetWs}:${path ?? ""}`,
      ref: { kind: "diff", workspaceId: targetWs, ...(path ? { path } : {}) },
      label: `Diff · ${name}`,
      sub: wsObj ? (wsObj.branch ? `${wsObj.name} (${wsObj.branch})` : wsObj.name) : undefined,
      icon: "compare",
      workspaceId: targetWs,
    };
  }

  if (type === "agent") {
    const agent = host.agents.find((a) => a.id === arg);
    if (!agent) return null;
    const wsObj = host.workspaces.find((w) => w.id === agent.workspaceId);
    const hostId = wsObj?.hostId || host.host?.id || "local";
    return {
      tabKey,
      key: `agent:${agent.id}`,
      ref: {
        kind: "agent",
        hostId,
        agentId: unscopeIdentifier(agent.id),
        workspaceId: agent.workspaceId,
        title: agent.title,
      },
      label: agent.title,
      sub: wsObj ? (wsObj.branch ? `${wsObj.name} (${wsObj.branch})` : wsObj.name) : undefined,
      icon: "agent",
      workspaceId: agent.workspaceId,
    };
  }

  if (type === "graph") {
    if (!arg) return null;
    return {
      tabKey,
      key: `coord:${arg}`,
      ref: { kind: "coordination", coordinationId: arg },
      label: "Graph",
      icon: "diagram",
      workspaceId: null,
    };
  }

  return null;
}
