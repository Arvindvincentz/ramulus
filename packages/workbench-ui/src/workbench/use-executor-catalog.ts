import { type ExecutorInfo, executorCatalogNeedsRefresh } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useOptionalHostStore, useOptionalHostTree } from "../host.tsx";
import { usePageHidden } from "./use-now.ts";

function useVisibleHost(enabled: boolean, executor?: string, hostKey?: string) {
  const store = useOptionalHostStore();
  const hidden = usePageHidden();
  const directory = store?.directory;
  const key = directory && hostKey ? hostKey : executor ? directory?.unscopeExecutorId?.(executor).hostKey : undefined;
  const live = useOptionalHostTree((s) => (key ? directory?.hostState?.(key) : s)?.connection === "live", false);
  return { store, key, connected: enabled && live, active: enabled && live && !hidden };
}

/** The Host compares installations. Opening a picker never asks for a full native sweep. */
export function useExecutorInventory(enabled: boolean, executor?: string, hostKey?: string) {
  const { store, key, active } = useVisibleHost(enabled, executor, hostKey);
  const client = key ? store?.directory?.clientForHost?.(key) : store?.client;
  useEffect(() => {
    if (!active || !client?.checkExecutorChanges) return;
    const check = () => void client.checkExecutorChanges?.().catch(() => {});
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [active, client]);
}

/** React to interest, not to every new object published by a probe. The SDK joins
 * concurrent reads and the Host bounds native retries across windows. */
export function useActiveExecutorCatalog(
  exec: ExecutorInfo | null | undefined,
  enabled: boolean,
  options: { hydrate?: boolean; menu?: boolean; id?: string | undefined } = {},
) {
  const id = options.id ?? exec?.id;
  const { store, connected, active: visible } = useVisibleHost(enabled && !!exec, id);
  // An explicit open is user input even when the embedding shell reports the page as hidden.
  const active = options.menu ? connected : visible;
  const [phase, setPhase] = useState<"idle" | "loading" | "failed">("idle");
  const refresh = !!exec && executorCatalogNeedsRefresh(exec, Date.now());
  const revision =
    options.hydrate && exec?.readiness.modelsOmitted && !refresh
      ? (exec.readiness.modelRevision ?? "pending")
      : undefined;
  useEffect(() => {
    if (!active || !store || !id || (!refresh && !revision)) {
      setPhase("idle");
      return;
    }
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = async (allowRetry: boolean) => {
      setPhase("loading");
      try {
        if (refresh) await store.refreshExecutorModels?.(id, undefined, "auto");
        else await store.ensureExecutorModels?.(id);
        if (!stopped) setPhase("idle");
      } catch {
        if (stopped) return;
        setPhase("failed");
        // Only transport failures are retried here. Native failures belong to the Host.
        if (allowRetry) retry = setTimeout(() => void load(false), 5_000);
      }
    };
    void load(true);
    return () => {
      stopped = true;
      clearTimeout(retry);
    };
  }, [active, store, id, refresh, revision]);
  return { active, loading: active && phase === "loading", failed: active && phase === "failed" };
}
