import type { HostState } from "@ramulus/client";
import type { ModelEffortOptions } from "@ramulus/core";
import { useCallback, useMemo } from "react";
import { useHostStore, useOptionalHostTree } from "../host.tsx";
import { useHostResource } from "../model/use-host-resource.ts";

// Keep the previous tiers visible during a background read after the first day.
const effortCache = { staleTimeMs: 24 * 60 * 60_000, gcTimeMs: 7 * 24 * 60 * 60_000 };

export function useModelEffortOptions(
  workspaceId: string,
  executor: string | undefined,
  model: string | null,
  enabled = true,
) {
  const host = useHostStore();
  const read = host.client.modelEffortOptions;
  const resourceKey = (state: HostState) => {
    if (!read || !executor || !model) return null;
    const info = state.executors.find((e) => e.id === executor);
    const bindings = state.executorBindings?.filter((b) => b.executor === executor).map((b) => [b.id, b.updatedAt]);
    const identity = JSON.stringify([
      info?.auth?.activeAccountId,
      info?.readiness.version,
      info?.readiness.modelRevision,
      bindings,
    ]);
    return `effort:${workspaceId}:${executor}:${model}:${identity}`;
  };
  const key = useOptionalHostTree(resourceKey, null);
  const tags = useMemo(() => ["executors", `effort:${workspaceId}`], [workspaceId]);
  const { data, loading, error, refresh } = useHostResource<ModelEffortOptions>(
    host,
    key,
    (signal) => {
      if (!read || !executor || !model) return Promise.reject(new Error("modelEffortOptions unavailable"));
      return read(workspaceId, executor, model, signal);
    },
    {
      ...effortCache,
      tags,
      enabled: enabled && Boolean(key),
    },
  );
  const retry = useCallback(() => {
    void refresh(true);
  }, [refresh]);
  const load = async (force = false) => {
    // The manual catalog response may already have moved the selection to a new revision.
    const current = resourceKey(host.getState());
    if (!read || !current || !executor || !model) return;
    return host.resources.read(current, (signal) => read(workspaceId, executor, model, signal, force), {
      ...effortCache,
      tags,
      force,
    });
  };
  return {
    load,
    refreshNative: () => load(true),
    key,
    data: data ?? undefined,
    error,
    pending: loading,
    retry,
  };
}
