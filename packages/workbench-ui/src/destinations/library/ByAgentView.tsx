import { type ExecutorId, type LibraryEntry, type LibraryKind, resolveLibraryTarget } from "@ramulus/core";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { matchesAgent } from "./AgentAssignments.tsx";
import { LibraryItemIcon, libraryEntryIconProps } from "./LibraryItemIcon.tsx";
import {
  buildToggleTargetCommand,
  EXECUTOR_NAMES,
  LibraryError,
  type NativeStatusSummary,
  useLibraryMutation,
  useLibraryScope,
  useLibrarySettings,
} from "./shared.tsx";
import { useLibraryEntries, useTargetCatalog } from "./TargetSelection.tsx";
import { inheritsParentTarget, type LibraryAgent, readsSharedSkill } from "./target-catalog.ts";

const KIND_ORDER: readonly { kind: LibraryKind; labelKey: Parameters<ReturnType<typeof useT>>[0] }[] = [
  { kind: "skill", labelKey: "library.section.skills" },
  { kind: "mcp", labelKey: "library.section.short.mcp" },
  { kind: "instruction", labelKey: "library.section.instructions" },
  { kind: "hook", labelKey: "library.section.hooks" },
  { kind: "profile", labelKey: "library.section.profiles" },
];

function entrySummary(entry: LibraryEntry): string {
  const resource = entry.resource;
  switch (resource.kind) {
    case "instruction":
      return resource.linkedFile ?? resource.text.split("\n").find((line) => line.trim()) ?? "";
    case "skill":
      return resource.description;
    case "hook":
      return [resource.event, resource.matcher].filter(Boolean).join(" · ");
    case "mcp":
      return resource.server.transport === "stdio"
        ? `${resource.server.command} ${resource.server.args.join(" ")}`.trim()
        : resource.server.url;
    case "profile":
      return [resource.model ?? null, resource.description].filter(Boolean).join(" · ");
    case "suite":
      return resource.description;
  }
}

function handleTablistArrows(event: KeyboardEvent<HTMLDivElement>) {
  if (!(event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End")) return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)')];
  const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0 || tabs.length < 2) return;
  event.preventDefault();
  const nextIndex =
    event.key === "ArrowRight"
      ? (index + 1) % tabs.length
      : event.key === "ArrowLeft"
        ? (index - 1 + tabs.length) % tabs.length
        : event.key === "Home"
          ? 0
          : tabs.length - 1;
  tabs[nextIndex]?.focus();
  tabs[nextIndex]?.click();
}

function agentName(agent: LibraryAgent): string {
  return agent.name || EXECUTOR_NAMES[agent.id] || agent.id;
}

export function ByAgentView({
  nativeStatus,
  query,
  onEditEntry,
  onSwitchToItems,
  onChanged,
}: {
  nativeStatus?: NativeStatusSummary | null | undefined;
  query?: string | undefined;
  onEditEntry?: ((entry: LibraryEntry) => void) | undefined;
  onSwitchToItems?: (() => void) | undefined;
  onChanged?: (() => void) | undefined;
}) {
  const t = useT();
  const scope = useLibraryScope();
  const settings = useLibrarySettings();
  const entries = useLibraryEntries(scope.scopeWorkspaceId);
  const catalog = useTargetCatalog(nativeStatus?.full, scope.scopeWorkspaceId);
  const mutation = useLibraryMutation(scope.scopeWorkspaceId);
  const [selectedAgent, setSelectedAgent] = useState<ExecutorId | null>(null);
  const [kindFilter, setKindFilter] = useState<LibraryKind | "all">("all");

  const agents = useMemo(() => [...catalog.values()].filter((agent) => agent.id !== "ramulus"), [catalog]);
  useEffect(() => {
    if (selectedAgent && catalog.has(selectedAgent)) return;
    setSelectedAgent(agents[0]?.id ?? null);
  }, [agents, catalog, selectedAgent]);

  const visibleEntries = useMemo(
    () =>
      entries.filter((entry) => {
        if (entry.resource.kind === "suite" || entry.disabled || entry.offHere) return false;
        return (
          entry.resource.kind !== "instruction" ||
          (entry.resource.setId ?? "default") === settings.activeInstructionSetId
        );
      }),
    [entries, settings.activeInstructionSetId],
  );
  const needle = query?.trim().toLowerCase() ?? "";
  const matchesQuery = useCallback(
    (entry: LibraryEntry) =>
      !needle ||
      [entry.resource.name, entry.resource.kind, entry.note, entry.group, entrySummary(entry)]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle),
    [needle],
  );

  const selected = selectedAgent ? catalog.get(selectedAgent) : undefined;
  const countsByAgent = useMemo(() => {
    const result = new Map<ExecutorId, number>();
    for (const agent of agents) {
      result.set(
        agent.id,
        visibleEntries.filter((entry) =>
          matchesAgent(entry, agent, scope.scopeWorkspaceId, settings.nativeSync.sharedAgentsSkillsDir),
        ).length,
      );
    }
    return result;
  }, [agents, scope.scopeWorkspaceId, settings.nativeSync.sharedAgentsSkillsDir, visibleEntries]);

  const grouped = useMemo(() => {
    const result = new Map<LibraryKind, LibraryEntry[]>();
    if (!selected) return result;
    for (const entry of visibleEntries) {
      if (
        !matchesQuery(entry) ||
        !matchesAgent(entry, selected, scope.scopeWorkspaceId, settings.nativeSync.sharedAgentsSkillsDir)
      )
        continue;
      const list = result.get(entry.resource.kind) ?? [];
      list.push(entry);
      result.set(entry.resource.kind, list);
    }
    for (const list of result.values()) list.sort((a, b) => a.resource.name.localeCompare(b.resource.name));
    return result;
  }, [matchesQuery, scope.scopeWorkspaceId, selected, settings.nativeSync.sharedAgentsSkillsDir, visibleEntries]);

  const total = [...grouped.values()].reduce((sum, list) => sum + list.length, 0);
  const shownCount = kindFilter === "all" ? total : (grouped.get(kindFilter)?.length ?? 0);
  const selectedName = selected ? agentName(selected) : t("library.byAgent.noAgents");
  const disableForAgent = async (entry: LibraryEntry) => {
    if (!selectedAgent) return;
    const resource = resolveLibraryTarget(entry, scope.scopeWorkspaceId, selectedAgent);
    if (
      !resource.enabled ||
      readsSharedSkill(entry, selected, settings.nativeSync.sharedAgentsSkillsDir, scope.scopeWorkspaceId) ||
      inheritsParentTarget(entry, selected, scope.scopeWorkspaceId)
    )
      return;
    const ok = await mutation.performItem(
      `${entry.id}:${selectedAgent}`,
      buildToggleTargetCommand(entry, scope.scopeWorkspaceId, selectedAgent, false),
    );
    if (ok) onChanged?.();
  };

  if (agents.length === 0) {
    return <EmptyState surface="doc" scene="library" title={t("library.byAgent.noAgents")} />;
  }

  return (
    <div className="lib-by-agent">
      <LibraryError mutation={mutation} onRecovered={() => onChanged?.()} />
      <div className="lib-agent-strip-row">
        <div
          className="lib-agent-strip"
          role="tablist"
          aria-label={t("library.byAgent.agentsAria")}
          onKeyDown={handleTablistArrows}
        >
          {agents.map((agent) => {
            const active = agent.id === selectedAgent;
            const count = countsByAgent.get(agent.id) ?? 0;
            return (
              <button
                key={agent.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={`lib-agent-pill${active ? " is-active" : ""}`}
                onClick={() => setSelectedAgent(agent.id)}
              >
                <ExecLogo executor={agent.logo} />
                <span>{agentName(agent)}</span>
                <span className="lib-count-badge num">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="lib-by-agent-head">
        <div className="lib-sync-agent-id">
          {selected ? <ExecLogo executor={selected.logo} /> : <Icon name="agent" cls="sm" />}
          <h2>{selectedName}</h2>
          <span className="orch-pill is-muted num">{total}</span>
          <span className="lib-by-agent-scope">
            {scope.isGlobal ? t("library.scope.global") : (scope.workspace?.name ?? t("lib.selectWorkspace"))}
          </span>
        </div>
      </div>

      <div
        className="lib-by-agent-kinds"
        role="tablist"
        aria-label={t("library.group.capabilities")}
        onKeyDown={handleTablistArrows}
      >
        <button
          type="button"
          role="tab"
          aria-selected={kindFilter === "all"}
          tabIndex={kindFilter === "all" ? 0 : -1}
          className={`lib-mini-pill${kindFilter === "all" ? " is-on" : ""}`}
          onClick={() => setKindFilter("all")}
        >
          <span>{t("library.byAgent.allKinds")}</span>
          <span className="num">({total})</span>
        </button>
        {KIND_ORDER.map(({ kind, labelKey }) => {
          const count = grouped.get(kind)?.length ?? 0;
          return (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={kindFilter === kind}
              tabIndex={kindFilter === kind ? 0 : -1}
              className={`lib-mini-pill${kindFilter === kind ? " is-on" : ""}`}
              onClick={() => setKindFilter(kind)}
            >
              <span>{t(labelKey)}</span>
              <span className="num">({count})</span>
            </button>
          );
        })}
      </div>

      {shownCount === 0 ? (
        <EmptyState
          surface="doc"
          scene={needle ? "search" : "library"}
          title={needle ? t("library.noMatches") : t("library.byAgent.empty", { agent: selectedName })}
          actions={
            onSwitchToItems ? (
              <button type="button" className="btn sm" onClick={onSwitchToItems}>
                {t("library.byAgent.switchToItems")}
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="lib-sync-stack">
          {KIND_ORDER.map(({ kind, labelKey }) => {
            if (kindFilter !== "all" && kindFilter !== kind) return null;
            const list = grouped.get(kind);
            if (!list?.length) return null;
            return (
              <section key={kind} className="lib-agent-kind">
                <div className="lib-subhead">
                  <h3>{t(labelKey)}</h3>
                  <span className="orch-pill is-muted num">{list.length}</span>
                </div>
                <ul className="library-rows">
                  {list.map((entry) => {
                    const target = selectedAgent
                      ? resolveLibraryTarget(entry, scope.scopeWorkspaceId, selectedAgent)
                      : null;
                    const viaShared = Boolean(
                      selected &&
                        readsSharedSkill(
                          entry,
                          selected,
                          settings.nativeSync.sharedAgentsSkillsDir,
                          scope.scopeWorkspaceId,
                        ),
                    );
                    const viaParent = Boolean(
                      selected && inheritsParentTarget(entry, selected, scope.scopeWorkspaceId),
                    );
                    const inherited = target?.source === "global" && scope.scopeWorkspaceId !== null;
                    return (
                      <li key={entry.id} className="lib-flat-row">
                        <div className="lib-row-lead">
                          <button
                            type="button"
                            className="library-entry"
                            disabled={!onEditEntry || !!mutation.problem?.unresolved}
                            onClick={() => onEditEntry?.(entry)}
                          >
                            <LibraryItemIcon {...libraryEntryIconProps(entry)} size={34} />
                            <span className="library-entry-copy lib-entry-grow">
                              <strong>
                                <span className="ell">{entry.resource.name}</span>
                                {inherited ? (
                                  <span className="orch-pill is-muted lib-inline-pill">
                                    {t("library.assignment.inherited")}
                                  </span>
                                ) : null}
                              </strong>
                              <small>
                                {entry.note ? `${entry.note} · ${entrySummary(entry)}` : entrySummary(entry)}
                              </small>
                            </span>
                          </button>
                        </div>
                        <div className="acts lib-row-actions">
                          {viaShared || viaParent ? (
                            <span className="orch-pill is-muted">
                              {t(viaShared ? "library.delivery.shared" : "library.delivery.parent")}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="ibtn sm"
                              aria-label={t("library.byAgent.disableForAgent", { agent: selectedName })}
                              title={t("library.byAgent.disableForAgent", { agent: selectedName })}
                              disabled={mutation.locked || mutation.pendingKeys.has(`${entry.id}:${selectedAgent}`)}
                              onClick={() => void disableForAgent(entry)}
                            >
                              <Icon name="x" cls="xs" />
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
