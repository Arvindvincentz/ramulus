import type { ExecutorId, LibraryTarget, NativeSyncStatus } from "@ramulus/core";
import { useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useUi } from "../../state/ui-store.ts";
import { useLibraryScope } from "./shared.tsx";
import { TargetSelection, useTargetCatalog } from "./TargetSelection.tsx";
import { type TargetResource, targetEligibility } from "./target-catalog.ts";

/** Keep the scope fixed for the lifetime of the form. A workspace disappearing
 * during a save must never promote a private assignment to a global one. */
export function useInitialCatalog() {
  const host = useHostStore();
  const scope = useLibraryScope();
  const agentFilter = useUi((s) => s.filter["library:agentFilter"]);
  const [initialAgent] = useState(agentFilter);
  const [workspaceId] = useState(scope.scopeWorkspaceId);
  const [workspaceName] = useState(scope.workspace?.name);
  const { data: status } = useHostResource<NativeSyncStatus>(
    host,
    host.client.libraryNativeStatus ? "library:nativeStatus" : null,
    (signal) =>
      host.client.libraryNativeStatus?.(signal) ?? Promise.reject(new Error("libraryNativeStatus unavailable")),
    { staleTimeMs: 15_000, tags: ["library:native"] },
  );
  const catalog = useTargetCatalog(status, workspaceId);
  return { catalog, workspaceId, workspaceName, status, initialAgent };
}

export function useInitialTargets(resource: TargetResource) {
  const t = useT();
  const { catalog, workspaceId, workspaceName, status, initialAgent } = useInitialCatalog();
  const [selected, setSelected] = useState<ExecutorId[]>(() =>
    initialAgent && catalog.has(initialAgent) ? [initialAgent] : [],
  );
  // Retain invalidated selections for review and removal if the draft transport
  // changes, an Agent disappears, or the Host refreshes its capabilities.
  const executors = Array.from(new Set([...catalog.keys(), ...selected]));
  const invalid = selected.some((id) => targetEligibility(catalog.get(id), resource, workspaceId, status));
  const targets: LibraryTarget[] = selected.map((executor) => ({ executor, workspaceId, mode: "enable" }));
  const field = (disabled: boolean, label = t("library.byAgent.agentsAria")) => (
    <div className="field">
      <div className="lib-initial-targets">
        <span className="lbl">
          {label} · {workspaceId ? workspaceName : t("library.scope.global")}
        </span>
        <TargetSelection
          label={label}
          executors={executors}
          nativeStatus={status}
          workspaceId={workspaceId}
          resource={resource}
          selected={selected}
          onChange={setSelected}
          disabled={disabled}
        />
      </div>
      {invalid ? (
        <div className="notice err" role="alert">
          {t("library.delivery.review")}
        </div>
      ) : null}
    </div>
  );
  return { catalog, field, targets, invalid, workspaceId, status };
}
