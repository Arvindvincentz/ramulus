import type { ExecutorId, LibraryEntry, NativeSyncStatus } from "@ramulus/core";
import { useEffect, useMemo } from "react";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { syncCustomExecutorIcons } from "../../icons.tsx";
import { groupCoverage } from "./bulk.ts";
import { TargetPicker } from "./TargetPicker.tsx";
import { libraryAgents, type TargetResource, targetDetails } from "./target-catalog.ts";

export function useLibraryOwner(resource?: string | null) {
  const primary = useHostTree(
    (state) => state.hostSources?.find((source) => source.host?.id === state.host?.id)?.reference,
  );
  const owner = resource?.includes("~") ? resource.split("~")[0] : primary;
  return { owner, primary };
}

export function useLibraryEntries(workspaceId: string | null) {
  const { owner } = useLibraryOwner(workspaceId);
  const entries = useHostTree((state) => state.library);
  return useMemo(
    () => (owner ? entries.filter((entry) => entry.id.startsWith(`${owner}~`)) : entries),
    [entries, owner],
  );
}

export function useTargetCatalog(status?: NativeSyncStatus | null, resource?: string | null) {
  const executors = useHostTree((state) => state.executors);
  const profiles = useHostTree((state) => state.agentProfiles);
  const { owner, primary } = useLibraryOwner(resource);
  useEffect(() => {
    syncCustomExecutorIcons(executors);
  }, [executors]);
  return useMemo(
    () =>
      libraryAgents(
        owner ? executors.filter((e) => e.id.startsWith(`${owner}~`)) : executors,
        owner === primary ? status : null,
        owner === primary ? profiles : undefined,
      ),
    [executors, status, profiles, owner, primary],
  );
}

export function useTargetExecutors(status?: NativeSyncStatus | null) {
  const agents = useTargetCatalog(status);
  return useMemo(() => Array.from(agents.keys()), [agents]);
}

export function TargetSelection({
  executors,
  selected,
  onChange,
  label,
  nativeStatus,
  resource,
  disabled,
  workspaceId = null,
}: {
  executors: readonly ExecutorId[];
  selected: readonly ExecutorId[];
  onChange: (ids: ExecutorId[]) => void;
  label: string;
  nativeStatus?: NativeSyncStatus | null | undefined;
  resource?: TargetResource | undefined;
  workspaceId?: string | null | undefined;
  disabled?: boolean | undefined;
}) {
  const t = useT();
  const catalog = useTargetCatalog(nativeStatus, workspaceId);
  const options = executors.map((executor) => {
    const agent = catalog.get(executor);
    const details = targetDetails(t, agent, resource, workspaceId, nativeStatus);
    return { ...details, executor, label: agent?.name ?? executor, enabled: selected.includes(executor) };
  });
  return (
    <TargetPicker
      label={label}
      options={options}
      disabled={disabled}
      onToggle={(id, on) => onChange(on ? [...selected, id] : selected.filter((x) => x !== id))}
      onBatch={(on) => onChange(on ? options.filter((o) => !o.reason).map((o) => o.executor) : [])}
    />
  );
}

export function GroupTargets({
  entries,
  workspaceId,
  status,
  disabled,
  label,
  onOpen,
  sharedDir,
}: {
  entries: LibraryEntry[];
  workspaceId: string | null;
  status?: NativeSyncStatus | null | undefined;
  disabled: boolean;
  label: string;
  onOpen?: (() => void) | undefined;
  sharedDir: boolean;
}) {
  const t = useT();
  const agents = useTargetCatalog(status, workspaceId);
  const coverage = groupCoverage(entries, agents.values(), workspaceId, status, sharedDir);
  const summary = coverage.adjustable
    ? t("library.scope.coverage", coverage)
    : coverage.shared
      ? t("library.delivery.shared")
      : t("library.bulk.offScope");
  if (!onOpen) return <span className="lib-selection-targets">{summary}</span>;
  return (
    <button
      type="button"
      className="btn sm lib-group-coverage"
      disabled={disabled || !agents.size}
      aria-haspopup="dialog"
      aria-label={[label, summary].join(" · ")}
      onClick={onOpen}
    >
      <span
        className="lib-mixed-mark"
        aria-hidden="true"
        data-state={coverage.partial ? "mixed" : coverage.full ? "on" : "off"}
      />
      {summary}
    </button>
  );
}
