import type { HostState } from "@ramulus/client";

// Both pickers use the same account-, version- and binding-scoped native effort cache.
export const effortCache = { staleTimeMs: 24 * 60 * 60_000, gcTimeMs: 7 * 24 * 60 * 60_000 };

export function effortKey(state: HostState, workspaceId: string, executor: string | undefined, model: string | null) {
  if (!executor || !model) return null;
  const info = state.executors.find((e) => e.id === executor);
  const bindings = state.executorBindings?.filter((b) => b.executor === executor).map((b) => [b.id, b.updatedAt]);
  const identity = JSON.stringify([
    info?.auth?.activeAccountId,
    info?.readiness.version,
    info?.readiness.modelRevision,
    bindings,
  ]);
  return `effort:${workspaceId}:${executor}:${model}:${identity}`;
}
