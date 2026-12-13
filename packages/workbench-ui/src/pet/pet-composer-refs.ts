// Reactive reference bridge for PetComposer:
// allows Pet's Workspaces panel, Files/Changes views, and sibling split tabs inside Pet Stage
// to attach structured `PetMessageRef` chips (and optional starter prompts) directly into Pet's draft.
import type { HostState } from "@ramulus/client";
import { isPetFsWorkspaceId, type PetMessageRef, unscopeIdentifier } from "@ramulus/core";
import { useSyncExternalStore } from "react";
import type { IconName } from "../icons.tsx";
import { keyArg, keyType, type ShellApi } from "../shell/api.ts";
import { diffTarget, wsAndRest, wtDiffTarget } from "../workbench/keys.ts";
import { openPetViewTab } from "./keys.ts";

export interface PetAttachedRefItem {
  key: string;
  ref: PetMessageRef;
  label: string;
  sub?: string | undefined;
  icon: IconName;
  workspaceId?: string | null | undefined;
}

export interface PetStageContextItem extends PetAttachedRefItem {
  tabKey: string;
}

export function petRefKey(ref: PetMessageRef): string {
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

export function petRefIcon(kind: PetMessageRef["kind"]): IconName {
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

const EMPTY_ATTACHED: readonly PetAttachedRefItem[] = [];
const attachedByPet = new Map<string, readonly PetAttachedRefItem[]>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePetAttachedRefs(petId: string | null | undefined): readonly PetAttachedRefItem[] {
  return useSyncExternalStore(
    subscribe,
    () => (petId ? (attachedByPet.get(petId) ?? EMPTY_ATTACHED) : EMPTY_ATTACHED),
    () => EMPTY_ATTACHED,
  );
}

export function addPetAttachedRef(petId: string, item: Omit<PetAttachedRefItem, "key">): void {
  const key = petRefKey(item.ref);
  const cur = attachedByPet.get(petId) ?? EMPTY_ATTACHED;
  if (cur.some((existing) => existing.key === key)) return;
  attachedByPet.set(petId, [...cur, { ...item, key }]);
  emit();
}

export function removePetAttachedRef(petId: string, key: string): void {
  const cur = attachedByPet.get(petId);
  if (!cur) return;
  const next = cur.filter((item) => item.key !== key);
  if (next.length === cur.length) return;
  if (next.length === 0) attachedByPet.delete(petId);
  else attachedByPet.set(petId, next);
  emit();
}

export function clearPetAttachedRefs(petId: string): void {
  if (!attachedByPet.has(petId)) return;
  attachedByPet.delete(petId);
  emit();
}

/**
 * Attaches a structured `PetMessageRef` (and optional starter prompt text) to the target Pet's
 * composer, reveals Talk if needed without clobbering sibling splits, and focuses the composer.
 */
export function attachRefToPetComposer(
  api: ShellApi,
  petId: string,
  input: {
    ref: PetMessageRef;
    label: string;
    sub?: string | undefined;
    icon?: IconName | undefined;
    workspaceId?: string | null | undefined;
    promptText?: string | undefined;
    revealTalk?: boolean | undefined;
  },
): void {
  addPetAttachedRef(petId, {
    ref: input.ref,
    label: input.label,
    sub: input.sub,
    icon: input.icon ?? petRefIcon(input.ref.kind),
    workspaceId: input.workspaceId,
  });

  if (input.promptText !== undefined) {
    const existing = api.host.getState().petDrafts?.[petId]?.text ?? "";
    const trimmed = input.promptText.trim();
    const nextText = existing.trim() ? `${existing.trimEnd()}\n${trimmed}` : trimmed;
    void api.host.savePetDraft?.(petId, {
      text: nextText,
      matterId: api.host.getState().petDrafts?.[petId]?.matterId ?? null,
      mode: "queue",
    });
  }

  if (input.revealTalk !== false) {
    openPetViewTab(api, "talk", { petId });
  }
  requestAnimationFrame(() => api.focusComposer());
}

/**
 * Derives a soft contextual `PetMessageRef` from a borrowed Workbench tab currently open
 * in a sibling split pane inside Pet Stage (so Pet automatically knows what you're looking at).
 */
export function deriveStageContextRef(tabKey: string | null | undefined, host: HostState): PetStageContextItem | null {
  if (!tabKey) return null;
  const type = keyType(tabKey);
  const arg = keyArg(tabKey);

  if (type === "file") {
    const { ws, rest } = wsAndRest(tabKey);
    if (!ws || !rest || isPetFsWorkspaceId(ws)) return null;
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
