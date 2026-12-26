import { HostRequestError } from "@ramulus/client";
import type { NativeCliReport } from "@ramulus/core";
import { useHostTree } from "../host.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";

type Result = NativeCliReport | "forbidden" | "legacy";
export type NativeCliState = ReturnType<typeof useNativeCliTools>;

// The navigation badge and the details page share one Settings-scoped read.
export function useNativeCliTools(hostKey: string) {
  const { host } = useShell();
  const sources = useHostTree((s) => s.hostSources);
  const connected = useHostTree((s) => s.connection === "live");
  const source = sources?.find((s) => s.key === hostKey) ?? sources?.[0];
  const key = source?.key ?? "local";
  const online = source ? source.enabled && source.connection === "live" : connected;
  const client = host.directory?.clientForHost?.(key) ?? (!source || source.local ? host.client : null);
  const cacheKey = JSON.stringify([
    "nativeCli",
    key,
    source?.reference,
    source?.authorization?.device,
    source?.authorization?.expiresAt,
  ]);
  const resource = useHostResource<Result>(
    host,
    online && client?.getNativeCliTools ? cacheKey : null,
    async (signal) => {
      if (!client?.getNativeCliTools) return "legacy";
      try {
        return await client.getNativeCliTools(signal);
      } catch (error) {
        if (error instanceof HostRequestError) {
          if (error.status === 403 || error.status === 401) return "forbidden";
          if (error.status === 404) return "legacy";
        }
        throw error;
      }
    },
    { staleTimeMs: 30_000, gcTimeMs: 120_000, tags: ["library:skills"] },
  );
  const reason =
    !online || !client
      ? "offline"
      : !client.getNativeCliTools
        ? "legacy"
        : resource.error
          ? "error"
          : typeof resource.data === "string"
            ? resource.data
            : null;
  const tools = !reason && resource.data && typeof resource.data !== "string" ? resource.data.tools : [];
  const setupIds = new Set(
    tools.filter((tool) => tool.status === "missing" || tool.status === "sdk").map((tool) => tool.id),
  );
  return {
    sources,
    key,
    tools,
    setupIds,
    attention: setupIds.size,
    operations: client?.nativeDevices,
    report: !reason && resource.data && typeof resource.data !== "string" ? resource.data : null,
    cacheKey,
    reason,
    canRefresh: Boolean(online && client?.getNativeCliTools),
    busy: resource.loading || resource.refreshing,
    refresh: resource.refresh,
  };
}
