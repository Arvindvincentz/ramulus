// Lightweight Companion identity helpers and Shell chrome summary hook with ZERO dependency on
// `@ramulus/companion` (315 KB 10-language species/colorway/pat-line catalog) or the full 85 KB `use-companion.ts`.
import type { HostState } from "@ramulus/client";
import {
  type Assignment,
  type CompanionAppearance,
  type CompanionPoseState,
  type CompanionRef,
  type CompanionStreamPhase,
  type CompanionSummary,
  type CompanionTurn,
  DEFAULT_COMPANION_APPEARANCE,
  extractHostIdFromScopeKey,
  splitHostScope,
} from "@ramulus/core";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useUi } from "../state/ui-store.ts";
import { foregroundCompanionTurn, resolveCompanionDisplayStatus, resolveForegroundPhase } from "./display-status.ts";

const EMPTY_COMPANIONS: readonly CompanionSummary[] = [];
const EMPTY_TURNS: readonly CompanionTurn[] = [];

/** Strips any `source~` HostDirectory scope prefix from a Companion ID. */
export function rawCompanionId(companionId: string): string {
  const split = companionId.indexOf("~");
  return split >= 0 ? decodeURIComponent(companionId.slice(split + 1)) : companionId;
}

/** Builds a canonical `CompanionRef` from a `CompanionSummary` or `CompanionInstanceConfig`. */
export function toCompanionRef(
  companion: Pick<CompanionSummary, "hostId" | "dataEpoch" | "companionId">,
): CompanionRef {
  return {
    hostId: companion.hostId,
    dataEpoch: companion.dataEpoch,
    companionId: companion.companionId,
  };
}

/** Compares two `CompanionRef` values across scoped and unscoped `companionId` forms. */
export function sameCompanionRef(a: CompanionRef | null | undefined, b: CompanionRef | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.hostId !== b.hostId) return false;
  if (a.dataEpoch && b.dataEpoch && a.dataEpoch !== b.dataEpoch) return false;
  return a.companionId === b.companionId || rawCompanionId(a.companionId) === rawCompanionId(b.companionId);
}

/** Resolves a `CompanionSummary` from a multi-Host list given an optional `CompanionRef` and `primaryCompanionId`. */
export function resolveCompanionFromList(
  companions: readonly CompanionSummary[],
  ref: CompanionRef | null | undefined,
  primaryCompanionId?: string | null,
): CompanionSummary | null {
  if (companions.length === 0) return null;
  if (ref) {
    const exact = companions.find((p) => p.companionId === ref.companionId);
    if (exact) return exact;
    const byParts = companions.find(
      (p) =>
        p.hostId === ref.hostId &&
        (!ref.dataEpoch || !p.dataEpoch || p.dataEpoch === ref.dataEpoch) &&
        rawCompanionId(p.companionId) === rawCompanionId(ref.companionId),
    );
    if (byParts) return byParts;
  }
  if (primaryCompanionId) {
    const byPrimaryId = companions.find(
      (p) =>
        p.companionId === primaryCompanionId || rawCompanionId(p.companionId) === rawCompanionId(primaryCompanionId),
    );
    if (byPrimaryId) return byPrimaryId;
  }
  return companions.find((p) => p.isPrimary) ?? companions[0] ?? null;
}

/** No primary/default fallback for provenance. An assignment may point
 * across Hosts or to an earlier data epoch of the same Host. */
export function assignmentCompanion(
  assignment: Assignment,
  companions: readonly CompanionSummary[] = EMPTY_COMPANIONS,
) {
  const { agentId, hostId, dataEpoch } = assignment.fromAgent;
  const { rawId, sourceKey } = splitHostScope(agentId);
  if (sourceKey && extractHostIdFromScopeKey(sourceKey) !== hostId) return undefined;
  const id = rawId === "operator" ? assignment.fromCompanionId : /^companion:([^:]+)$/.exec(rawId)?.[1];
  if (!id || !dataEpoch) return undefined;
  const matches = companions.filter((c) => {
    const parts = splitHostScope(c.companionId);
    return (
      c.hostId === hostId &&
      c.dataEpoch === dataEpoch &&
      parts.rawId === id &&
      parts.sourceKey === sourceKey &&
      c.name.trim() &&
      c.status !== "archived"
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Avatar expression for a Companion: the pose of its unified display status (see `display-status.ts`). */
export function computeCompanionPose(
  companion: CompanionSummary | null,
  phase?: CompanionStreamPhase | null,
  quiet?: boolean,
): CompanionPoseState {
  return resolveCompanionDisplayStatus(companion, { phase: phase ?? null, quiet: Boolean(quiet) }).pose;
}

export function useCompanionSlice<T>(companionId: string | null | undefined, selector: (state: HostState) => T): T {
  const hostStore = useHostStore();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!companionId) return () => {};
      if (hostStore.subscribeCompanion) return hostStore.subscribeCompanion(companionId, listener, false);
      return hostStore.subscribe(listener);
    },
    [hostStore, companionId],
  );
  return useSyncExternalStore(
    subscribe,
    () => selector(hostStore.getState()),
    () => selector(hostStore.getState()),
  );
}

/** Project a single foreground activity for the name, avatar and composer. */
export function useCompanionPhase(companionId: string | null | undefined) {
  const turn = useCompanionSlice(companionId, (s) => {
    if (!companionId) return null;
    const turns = s.companionTurns?.[companionId] ?? EMPTY_TURNS;
    const waiting = s.companionPhases?.[companionId]?.phase === "waiting";
    return foregroundCompanionTurn(turns, waiting ? undefined : s.companionConversations?.[companionId]?.messages);
  });
  const phase = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionPhases?.[companionId] ?? null) : null,
  );
  return useMemo(() => resolveForegroundPhase(turn, phase), [turn, phase]);
}

export interface CompanionChromeSummary {
  companion: CompanionSummary | null;
  primaryCompanion: CompanionSummary | null;
  allCompanions: readonly CompanionSummary[];
  configured: boolean;
  enabled: boolean;
  quiet: boolean;
  name: string;
  appearance: CompanionAppearance;
  pose: CompanionPoseState;
  activeWorkerCount: number;
  activeDelegationCount: number;
  unreadCount: number;
  blockingCount: number;
}

/** Lightweight chrome-only Companion summary hook used by Shell (never bundles `@ramulus/companion`). */
export function useCompanionChromeSummary(targetRef?: CompanionRef | null): CompanionChromeSummary {
  const allCompanions = useHostTree((s) => s.allCompanions ?? s.companions ?? EMPTY_COMPANIONS);
  const primaryCompanionId = useHostTree((s) => s.primaryCompanionId);
  const selectedRef = useUi((s) => s.selectedCompanionRef);

  const primaryCompanion = useMemo(
    () => resolveCompanionFromList(allCompanions, null, primaryCompanionId),
    [allCompanions, primaryCompanionId],
  );
  const effectiveCompanion = useMemo(() => {
    const activeCompanion =
      targetRef !== undefined
        ? resolveCompanionFromList(allCompanions, targetRef, primaryCompanionId)
        : primaryCompanion;
    return (
      activeCompanion ?? resolveCompanionFromList(allCompanions, selectedRef, primaryCompanionId) ?? primaryCompanion
    );
  }, [allCompanions, primaryCompanion, primaryCompanionId, selectedRef, targetRef]);

  const effectiveCompanionId = effectiveCompanion?.companionId ?? null;
  const config = useCompanionSlice(effectiveCompanionId, (s) =>
    effectiveCompanionId ? (s.companionConfigs?.[effectiveCompanionId] ?? null) : null,
  );
  const livePhase = useCompanionPhase(effectiveCompanionId);

  return useMemo(() => {
    const appearance = effectiveCompanion?.appearance ?? DEFAULT_COMPANION_APPEARANCE;
    const enabled = effectiveCompanion
      ? effectiveCompanion.status !== "paused" && effectiveCompanion.status !== "archived"
      : false;
    const quiet = Boolean(config?.quiet);
    const configured = Boolean(
      effectiveCompanion &&
        (effectiveCompanion.configured !== false || effectiveCompanion.name !== "Ramulus" || config?.configured),
    );
    const pose = computeCompanionPose(effectiveCompanion, livePhase, quiet);
    return {
      companion: effectiveCompanion,
      primaryCompanion,
      allCompanions,
      configured,
      enabled,
      quiet,
      name: effectiveCompanion?.name || "Ramulus",
      appearance,
      pose,
      activeWorkerCount: effectiveCompanion?.activeWorkerCount ?? 0,
      activeDelegationCount: effectiveCompanion?.activeDelegationCount ?? 0,
      unreadCount: effectiveCompanion?.unreadCount ?? 0,
      blockingCount: effectiveCompanion?.blockingCount ?? 0,
    };
  }, [allCompanions, config, effectiveCompanion, livePhase, primaryCompanion]);
}
