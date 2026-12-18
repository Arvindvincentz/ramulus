import { newCommandId } from "@ramulus/client";
import { type LibraryAsset, type LibraryEntry, type NativeSyncStatus, resolveLibraryTarget } from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { useEffect, useMemo, useRef, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useShell } from "../../shell/context.ts";
import { useDialogDismiss } from "../../ui/overlays.tsx";
import {
  type AssignmentAction,
  assignmentPlan,
  batchCounts,
  changeSelection,
  countReceipt,
  describeCounts,
  entryChunks,
  needsHookApproval,
} from "./bulk.ts";
import {
  buildToggleTargetCommand,
  confirmHookEnable,
  LibraryError,
  useLibraryMutation,
  useLibrarySettings,
} from "./shared.tsx";
import { useLibraryEntries, useTargetCatalog } from "./TargetSelection.tsx";
import {
  inheritsParentTarget,
  type LibraryAgent,
  readsSharedSkill,
  targetDetails,
  targetEligibility,
} from "./target-catalog.ts";

type Catalog = ReadonlyMap<string, LibraryAgent>;

function AgentSearch({ query, change }: { query: string; change: (q: string) => void }) {
  const t = useT();
  return (
    <label className="lib-ac-search">
      <Icon name="search" cls="sm" />
      <input
        type="search"
        data-escape-clear=""
        aria-label={t("library.picker.search")}
        placeholder={t("library.picker.search")}
        value={query}
        onChange={(e) => change(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && query && !e.nativeEvent.isComposing) {
            e.stopPropagation();
            e.preventDefault();
            change("");
          }
        }}
      />
    </label>
  );
}

function matching(catalog: Catalog, query: string) {
  const q = query.trim().toLowerCase();
  return [...catalog.values()].filter((a) => !q || a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q));
}
function AgentFilterList({
  entries,
  workspaceId,
  value,
  choose,
}: {
  entries: (LibraryEntry | LibraryAsset)[];
  workspaceId: string | null;
  value: string;
  choose: (id: string) => void;
}) {
  const settings = useLibrarySettings();
  const host = useHostStore();
  const fn = host.client.libraryNativeStatus;
  const status = useHostResource(
    host,
    fn ? "library:nativeStatus" : null,
    (signal) => host.client.libraryNativeStatus?.(signal) ?? Promise.resolve(null),
    { staleTimeMs: 15000, tags: ["library:native"], enabled: !!fn },
  );
  const catalog = useTargetCatalog(status.data, workspaceId);
  const counts = useMemo(() => {
    const map = new Map([["", entries.length]]);
    for (const [id, agent] of catalog)
      map.set(
        id,
        entries.filter((e) =>
          "resource" in e
            ? matchesAgent(e, agent, workspaceId, settings.nativeSync.sharedAgentsSkillsDir)
            : e.executors.includes(id),
        ).length,
      );
    return map;
  }, [catalog, entries, workspaceId, settings.nativeSync.sharedAgentsSkillsDir]);
  return <LibraryAgentMenu catalog={catalog} value={value} choose={choose} counts={counts} showAll />;
}

export function LibraryAgentMenu({
  catalog,
  value,
  choose,
  counts,
  showAll = false,
}: {
  catalog: Catalog;
  value: string;
  choose: (id: string) => void;
  counts?: ReadonlyMap<string, number>;
  showAll?: boolean;
}) {
  const t = useT(),
    locale = useLocale();
  const [query, setQuery] = useState("");
  const shown = matching(catalog, query);
  return (
    <div className="lib-ac-filter">
      <AgentSearch query={query} change={setQuery} />
      <div className="lib-ac-options">
        {(showAll && !query.trim() ? [null, ...shown] : shown).map((a) => {
          const id = a?.id ?? "";
          return (
            <button
              key={id}
              type="button"
              className="lib-ac-option"
              aria-pressed={value === id}
              onClick={() => choose(id)}
            >
              {a ? <ExecLogo executor={a.logo} /> : <Icon name="agent" cls="sm" />}
              <span>{a?.name ?? t("library.agents.all")}</span>
              <small>
                {a && !a.installed
                  ? t("set.agents.notInstalled")
                  : counts
                    ? formatNumber(counts.get(id) ?? 0, locale)
                    : null}
              </small>
              {value === id ? <Icon name="check" cls="sm" /> : null}
            </button>
          );
        })}
        {!shown.length ? (
          <p className="empty-note">{t(query ? "library.noMatches" : "library.byAgent.noAgents")}</p>
        ) : null}
      </div>
    </div>
  );
}

export function AgentFilterButton({
  catalog,
  value,
  choose,
  entries,
  workspaceId,
}: {
  catalog: Catalog;
  value: string;
  choose: (id: string) => void;
  entries: (LibraryEntry | LibraryAsset)[];
  workspaceId: string | null;
}) {
  const api = useShell(),
    t = useT();
  const current = catalog.get(value);
  return (
    <div className="lib-ac-anchor">
      {" "}
      <button
        type="button"
        className="lib-scope-trigger lib-ac-trigger"
        aria-haspopup="dialog"
        data-active={!!value || undefined}
        onClick={(event) => {
          api.overlays.popover(
            event.currentTarget,
            (close) => (
              <AgentFilterList
                entries={entries}
                workspaceId={workspaceId}
                value={value}
                choose={(id) => {
                  choose(id);
                  close();
                }}
              />
            ),
            { cls: "wide", role: "dialog", align: "end", toggle: true, focus: true },
          );
        }}
      >
        {current ? <ExecLogo executor={current.logo} /> : <Icon name="agent" cls="sm" />}
        <span className="ell">{current?.name ?? t("library.agents.all")}</span>
        <Icon name="down" cls="xs" />
      </button>
      {value ? (
        <button
          type="button"
          aria-label={t("right.clearFilter")}
          title={t("right.clearFilter")}
          className="ibtn sm"
          onClick={() => choose("")}
        >
          <Icon name="x" cls="xs" />
        </button>
      ) : null}
    </div>
  );
}
export function matchesAgent(e: LibraryEntry, a: LibraryAgent, workspaceId: string | null, shared: boolean) {
  return (
    resolveLibraryTarget(e, workspaceId, a.id).enabled ||
    readsSharedSkill(e, a, shared, workspaceId) ||
    inheritsParentTarget(e, a, workspaceId)
  );
}

export function AgentAssignments({
  ids,
  intent,
  hiddenIds = [],
  focusedId,
  workspaceId,
  workspaceName,
  initial,
  close,
  changed,
}: {
  ids: string[];
  intent?: { action: AssignmentAction; targets: string[] } | undefined;
  hiddenIds?: string[];
  focusedId?: string | undefined;
  workspaceId: string | null;
  workspaceName: string | null;
  initial: NativeSyncStatus | null | undefined;
  close: () => void;
  changed: () => void;
}) {
  const host = useHostStore(),
    api = useShell(),
    t = useT(),
    locale = useLocale();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(() => new Set<string>(intent?.targets ?? (focusedId ? [focusedId] : [])));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const mutation = useLibraryMutation(workspaceId);
  const fn = host.client.libraryNativeStatus;
  const status = useHostResource(
    host,
    fn ? "library:nativeStatus" : null,
    (signal) => host.client.libraryNativeStatus?.(signal) ?? Promise.resolve(null),
    { staleTimeMs: 15000, tags: ["library:native"], enabled: !!fn },
  );
  const snapshot = status.data ?? initial;
  const catalog = useTargetCatalog(snapshot, workspaceId);
  const entries = useLibraryEntries(workspaceId);
  const settings = useLibrarySettings();
  const rows = useMemo(() => {
    const byId = new Map(entries.map((e) => [e.id, e]));
    return ids
      .flatMap((id) => byId.get(id) ?? [])
      .filter(
        (e) =>
          !e.disabled &&
          !e.offHere &&
          e.resource.kind !== "suite" &&
          (e.resource.kind !== "instruction" || (e.resource.setId ?? "default") === settings.activeInstructionSetId),
      );
  }, [entries, ids, settings.activeInstructionSetId]);
  const agents = matching(catalog, query);
  const [excluded, setExcluded] = useState(new Set<string>());
  const [reviewQuery, setReviewQuery] = useState("");
  const [progress, setProgress] = useState(0);
  const [totalProgress, setTotalProgress] = useState(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const locked = busy || mutation.locked || !rows.length;
  const stop = useRef(false);
  const [stopping, setStopping] = useState(false);
  const blocked = busy || mutation.busy || !!mutation.problem?.unresolved;
  useDialogDismiss(() => blocked);
  const receipts = useRef(batchCounts());
  const plan = useMemo(
    () =>
      new Map(
        [...catalog.values()].map((a) => [
          a.id,
          assignmentPlan(rows, a, workspaceId, snapshot, settings.nativeSync.sharedAgentsSkillsDir),
        ]),
      ),
    [catalog, rows, workspaceId, snapshot, settings.nativeSync.sharedAgentsSkillsDir],
  );
  const pickable = agents
    .filter((a) => {
      const info = plan.get(a.id);
      return info && (info.enable.length || info.disable.length || info.inherit.length || picked.has(a.id));
    })
    .map((a) => a.id);
  const allPicked = pickable.length > 0 && pickable.every((id) => picked.has(id));
  const targets = [...picked];
  const signature = JSON.stringify([
    rows.map((e) => [e.id, e.revision]),
    [...plan].map(([id, p]) => [id, p.enable.map((e) => e.id), p.disable.map((e) => e.id), p.inherit.map((e) => e.id)]),
  ]);
  const [review, setReview] = useState<{
    action: AssignmentAction;
    targets: string[];
    signature: string;
    pending?: ReadonlySet<string>;
  } | null>(() => (intent ? { ...intent, signature } : null));
  const slot = (id: string, entryId: string) => JSON.stringify([id, entryId]);
  const eligible = (id: string, action: AssignmentAction) =>
    (plan.get(id)?.[action] ?? []).filter((e) => !review?.pending || review.pending.has(slot(id, e.id)));
  const affected = (ids: string[], action: AssignmentAction) =>
    ids.map((id) => ({ id, items: eligible(id, action).filter((e) => !excluded.has(slot(id, e.id))) }));
  const planCounts = (targets: string[], action: AssignmentAction, work: { id: string; items: LibraryEntry[] }[]) => {
    const active = work.reduce((n, g) => n + g.items.length, 0);
    let unchanged = 0;
    for (const target of targets) {
      const targetPlan = plan.get(target);
      if (!targetPlan) continue;
      const candidates = new Set(
        action === "inherit"
          ? [...targetPlan.enable, ...targetPlan.disable]
          : action === "enable"
            ? targetPlan.disable
            : targetPlan.enable,
      );
      if (action === "inherit") for (const entry of targetPlan.inherit) candidates.delete(entry);
      for (const entry of candidates) {
        const key = slot(target, entry.id);
        if (review?.pending && !review.pending.has(key)) continue;
        if (!excluded.has(key)) unchanged++;
      }
    }
    const skipped = (review?.pending?.size ?? targets.length * ids.length) - active - unchanged;
    return batchCounts(unchanged, skipped);
  };
  const execute = async (ids: string[], action: AssignmentAction) => {
    if (locked || !mounted.current) return;
    stop.current = false;
    setStopping(false);
    setBusy(true);
    setResult("");
    setProgress(0);
    const work = affected(ids, action);
    const pending = new Set(work.flatMap(({ id, items }) => items.map((e) => slot(id, e.id))));
    setTotalProgress(pending.size);
    const counters = planCounts(ids, action, work);
    if (!review?.pending) receipts.current = batchCounts();
    receipts.current.skipped += counters.skipped;
    receipts.current.unchanged += counters.unchanged;
    let processed = 0;
    let committed = false;
    const stillShared = action !== "enable" && ids.some((id) => plan.get(id)?.retained.size);
    const left = new Set(ids);
    // A row may be assigned to several Agents in sequence. Advance the reviewed
    // revision only for our own accepted writes, never for an intervening edit.
    const revisions = new Map(rows.map((row) => [row.id, row.revision]));
    try {
      for (const { id, items } of work) {
        const agent = catalog.get(id);
        if (!agent) return;
        const regular = items.filter((e) => !needsHookApproval(e, id, action));
        for (const batch of entryChunks(regular)) {
          if (!mounted.current || stop.current) return;
          const request = {
            type: "library.targetBatch" as const,
            commandId: newCommandId(),
            entryIds: batch.map((e) => e.id),
            ...(snapshot?.supportsBatchEdit
              ? { revisions: Object.fromEntries(batch.map((e) => [e.id, revisions.get(e.id) ?? e.revision])) }
              : {}),
            workspaceId,
            executor: id,
            enabled: action === "enable",
            ...(action === "inherit" ? { inherit: true } : {}),
          };
          if (
            !(await mutation.perform(request, (receipt) => {
              const n = Number(receipt?.updatedCount);
              if (n === batch.length)
                for (const e of batch) revisions.set(e.id, (revisions.get(e.id) ?? e.revision) + 1);
              countReceipt(receipts.current, batch.length, receipt?.updatedCount);
              committed = true;
            }))
          )
            return;
          for (const e of batch) pending.delete(slot(id, e.id));
          processed += batch.length;
          setProgress(processed);
        }
        for (const item of items) {
          if (!needsHookApproval(item, id, action)) continue;
          if (!mounted.current || stop.current) return;
          const current = host.getState().library.find((e) => e.id === item.id);
          if (
            current?.resource.kind === "hook" &&
            !current.disabled &&
            !current.offHere &&
            !targetEligibility(agent, current.resource, workspaceId, snapshot) &&
            (action === "inherit"
              ? current.targets.some((t) => t.workspaceId === workspaceId && t.executor === id) &&
                resolveLibraryTarget(current, null, id).enabled
              : !resolveLibraryTarget(current, workspaceId, id).enabled)
          ) {
            if (await confirmHookEnable(api.overlays, t, current, id, workspaceName, agent.name)) {
              if (
                !mounted.current ||
                !(await mutation.perform(
                  buildToggleTargetCommand(current, workspaceId, id, true, action === "inherit"),
                  (receipt) => countReceipt(receipts.current, 1, receipt?.updatedCount),
                ))
              )
                return;
              committed = true;
            } else receipts.current.skipped++;
          } else receipts.current.skipped++;
          pending.delete(slot(id, item.id));
          setProgress(++processed);
        }
        left.delete(id);
      }
      left.clear();
      setResult(
        [describeCounts(t, receipts.current), stillShared ? t("library.delivery.otherSource") : ""]
          .filter(Boolean)
          .join(" · "),
      );
    } finally {
      if (left.size) {
        setResult(
          t("library.bulk.partial", {
            done: processed,
            left: pending.size,
          }),
        );
      }
      setPicked(left);
      // On an interruption never expand the retry to all rows on an unfinished Agent.
      setReview(pending.size ? { action, targets: [...left], signature: "", pending } : null);
      setExcluded(new Set());
      setReviewQuery("");
      if (committed) changed();
      setBusy(false);
    }
  };
  const requestChange = (ids: string[], action: AssignmentAction) => {
    if (locked) return;
    setResult("");
    if (rows.length > 1 || ids.length > 1 || action === "inherit") {
      setReview({ targets: ids, action, signature });
    } else void execute(ids, action);
  };
  if (review) {
    const groups = affected(review.targets, review.action);
    const count = groups.reduce((n, row) => n + row.items.length, 0);
    const { skipped, unchanged } = planCounts(review.targets, review.action, groups);
    const retained = groups.some((g) => g.items.some((e) => plan.get(g.id)?.retained.has(e.id)));
    const needle = reviewQuery.trim().toLocaleLowerCase();
    const approvals = groups.reduce(
      (n, row) => n + row.items.filter((e) => needsHookApproval(e, row.id, review.action)).length,
      0,
    );
    const stale = review.signature !== signature || review.targets.some((id) => !catalog.has(id));
    const actionLabel = t(
      review.action === "inherit"
        ? "library.bulk.inherit"
        : review.action === "enable"
          ? "peers.enable"
          : "peers.disable",
    );
    return (
      <div className="lib-ac-panel lib-review-panel">
        <div className="lib-batch-overview">
          <strong>{actionLabel}</strong>
          <span>
            {[
              t("library.bulk.willChange", { count: busy ? totalProgress : count }),
              unchanged ? t("library.bulk.unchanged", { count: unchanged }) : "",
              approvals ? t("library.bulk.approval", { count: approvals }) : "",
              skipped ? t("library.bulk.skip", { count: skipped }) : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
        {review.action === "inherit" ? <div className="lib-batch-summary">{t("library.bulk.inheritHint")}</div> : null}
        {retained && review.action !== "enable" ? (
          <p className="lib-batch-summary">{t("library.delivery.otherSource")}</p>
        ) : null}
        {rows.length > 6 ? (
          <input
            type="search"
            className="input"
            aria-label={t("library.assignment.find")}
            placeholder={t("library.assignment.find")}
            value={reviewQuery}
            onChange={(e) => setReviewQuery(e.target.value)}
          />
        ) : null}
        {review.pending && result ? <div className="lib-batch-summary">{result}</div> : null}
        {mutation.problem?.unresolved ? (
          <LibraryError
            mutation={mutation}
            onRecovered={(receipt) => {
              const cmd = mutation.problem?.unresolved;
              countReceipt(
                receipts.current,
                cmd?.type === "library.targetBatch" ? cmd.entryIds.length : 1,
                receipt?.updatedCount,
              );
              const pending = new Set(review.pending);
              if (cmd?.type === "library.targetBatch")
                for (const id of cmd.entryIds) pending.delete(slot(cmd.executor, id));
              if (cmd?.type === "library.target") pending.delete(slot(cmd.target.executor, cmd.entryId));
              if (!pending.size) {
                setReview(null);
                setPicked(new Set());
                setResult(describeCounts(t, receipts.current));
              } else {
                setReview({ ...review, signature: "", pending });
                setResult(t("library.bulk.partial", { done: totalProgress - pending.size, left: pending.size }));
              }
              changed();
            }}
          />
        ) : null}
        <div className="lib-ac-options">
          {groups.map(({ id, items }) => {
            const a = catalog.get(id);
            return (
              <div className="lib-batch-name" key={id}>
                {a ? <ExecLogo executor={a.logo} /> : null}
                <div>
                  <strong>{a?.name ?? id}</strong>
                  {eligible(id, review.action)
                    .filter((e) => e.resource.name.toLocaleLowerCase().includes(needle))
                    .map((e) => {
                      const key = slot(id, e.id);
                      const before = resolveLibraryTarget(e, workspaceId, id),
                        after = resolveLibraryTarget(e, null, id);
                      const inherited =
                        review.action !== "inherit"
                          ? null
                          : before.enabled !== after.enabled
                            ? t(after.enabled ? "peers.enable" : "peers.disable")
                            : before.pinnedRevision !== after.pinnedRevision
                              ? t("library.scope.versionChange")
                              : t("library.scope.sourceChange");
                      return (
                        <label className="lib-scope-check" key={key}>
                          <input
                            className="lib-select-cb"
                            type="checkbox"
                            aria-label={[a?.name, e.resource.name].join(" · ")}
                            disabled={blocked || stale}
                            checked={!excluded.has(key)}
                            onChange={() => setExcluded((prev) => changeSelection(prev, [key], "invert"))}
                          />
                          <span>{e.resource.name}</span>
                          {hiddenIds.includes(e.id) ? <small>{t("library.scope.hiddenItem")}</small> : null}
                          {inherited ? <small>{inherited}</small> : null}
                          {needsHookApproval(e, id, review.action) ? (
                            <small>{t("library.bulk.reviewHooks")}</small>
                          ) : null}
                        </label>
                      );
                    })}
                  {plan
                    .get(id)
                    ?.skipped.filter((e) => !review.pending || review.pending.has(slot(id, e.id)))
                    .map((e) => {
                      const reason = targetEligibility(a, e.resource, workspaceId, snapshot);
                      return (
                        <small key={e.id}>
                          {e.resource.name} · {t(reason ?? "library.bulk.offScope")}
                        </small>
                      );
                    })}
                  {!plan.get(id)?.[review.action].length && !plan.get(id)?.skipped.length ? (
                    <small>{t("library.bulk.unchanged", { count: rows.length })}</small>
                  ) : null}
                </div>
                <span className="num">{formatNumber(items.length, locale)}</span>
              </div>
            );
          })}
        </div>
        {stale && !busy && !review.pending && !mutation.problem?.unresolved ? (
          <div className="notice" role="alert">
            {t("library.bulk.reviewAgain")}
          </div>
        ) : null}
        <div className="lib-ac-footer">
          <span role="status">
            {busy
              ? t("library.bulk.progress", { done: progress, total: totalProgress })
              : stale
                ? ""
                : t("library.bulk.preview")}
          </span>
          {busy && totalProgress - progress > 1 ? (
            <button
              type="button"
              className="btn sm"
              disabled={stopping}
              onClick={() => {
                stop.current = true;
                setStopping(true);
              }}
            >
              {t("library.scope.stop")}
            </button>
          ) : (
            <button
              type="button"
              className="btn sm"
              disabled={blocked}
              onClick={() => {
                if (intent) {
                  close();
                  return;
                }
                setReview(null);
                setExcluded(new Set());
                setReviewQuery("");
              }}
            >
              {t("common.cancel")}
            </button>
          )}
          <button
            type="button"
            className="btn sm primary"
            disabled={locked || (!stale && !count) || review.targets.some((id) => !catalog.has(id))}
            onClick={() => {
              if (stale) {
                mutation.clearRejected();
                setReview({ ...review, signature });
                return;
              }
              void execute(review.targets, review.action);
            }}
          >
            {t(
              stale && !busy
                ? "library.bulk.preview"
                : busy
                  ? "file.saving"
                  : approvals > 0 && approvals === count
                    ? "library.bulk.reviewHooks"
                    : "library.bulk.apply",
            )}
          </button>
        </div>
      </div>
    );
  }
  const removePicked = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  return (
    <div className="lib-ac-panel">
      <div className="lib-ac-pick">
        <AgentSearch query={query} change={setQuery} />
        <button
          type="button"
          className="btn sm"
          disabled={locked || !pickable.length}
          onClick={() => {
            setResult("");
            setPicked(changeSelection(picked, pickable, allPicked ? "remove" : "add"));
          }}
        >
          {t(
            query.trim()
              ? allPicked
                ? "library.bulk.clearMatches"
                : "library.bulk.selectMatches"
              : allPicked
                ? "library.noneAgents"
                : "library.allAgents",
          )}
        </button>
      </div>
      <LibraryError mutation={mutation} done={changed} />
      {result && picked.size ? (
        <div role="status" className="lib-batch-summary">
          {result}
        </div>
      ) : null}
      {!mutation.live ? <div role="status">{t("library.offline")}</div> : null}
      <fieldset className="lib-ac-options" aria-label={t("library.byAgent.agentsAria")}>
        {agents.map((a) => {
          const details = plan.get(a.id);
          if (!details) return null;
          const { shared } = details;
          const canAdd = details.enable.length,
            on = details.disable.length;
          const checked = picked.has(a.id);
          const mixed = !!on && !!canAdd;
          const unavailable = !a.installed || a.native?.gone;
          return (
            <div key={a.id} className="lib-ac-row" data-picked={checked || undefined}>
              <button
                type="button"
                className="lib-ac-who"
                data-mixed={mixed || undefined}
                aria-pressed={checked}
                aria-label={a.name}
                aria-description={
                  on + canAdd
                    ? t("library.delivery.coverage", {
                        count: formatNumber(on, locale),
                        total: formatNumber(on + canAdd, locale),
                      })
                    : unavailable
                      ? t("set.agents.notInstalled")
                      : shared
                        ? t("library.delivery.otherSource")
                        : t("library.delivery.unsupported")
                }
                disabled={locked || (!on && !canAdd && !details.inherit.length && !checked)}
                onClick={() => {
                  setResult("");
                  setPicked((prev) => {
                    const next = new Set(prev);
                    if (checked) next.delete(a.id);
                    else next.add(a.id);
                    return next;
                  });
                }}
              >
                <span className="lib-ac-mark">{checked ? <Icon name="check" cls="xs" /> : null}</span>
                <ExecLogo executor={a.logo} />
                <span>
                  <strong>{a.name}</strong>
                  <small>
                    {mixed ? <span className="lib-mixed-mark" data-state="mixed" aria-hidden="true" /> : null}
                    {unavailable
                      ? t("set.agents.notInstalled")
                      : !on && !canAdd && !shared
                        ? t("library.delivery.unsupported")
                        : !on && !canAdd
                          ? t("library.delivery.otherSource")
                          : t("library.delivery.coverage", {
                              count: formatNumber(on, locale),
                              total: formatNumber(on + canAdd, locale),
                            })}
                    {details.skipped.length ? (
                      <span> · {t("library.bulk.skip", { count: details.skipped.length })}</span>
                    ) : null}
                    {details.inherit.length ? (
                      <span> · {t("library.bulk.overrides", { count: details.inherit.length })}</span>
                    ) : null}
                    {shared ? ` · ${t("library.agents.shared", { count: shared })}` : null}
                  </small>
                </span>
              </button>
              {workspaceId && details.inherit.length ? (
                <button
                  type="button"
                  className="ibtn sm lib-inherit"
                  disabled={locked || !!picked.size}
                  aria-label={t("library.picker.inherit", { agent: a.name })}
                  title={t("library.bulk.inherit")}
                  onClick={() => requestChange([a.id], "inherit")}
                >
                  <Icon name="undo" cls="xs" />
                </button>
              ) : null}
              <button
                type="button"
                className="btn sm"
                disabled={locked || picked.size > 0 || !canAdd}
                aria-label={t("library.delivery.enable", { agent: a.name })}
                onClick={() => requestChange([a.id], "enable")}
              >
                {mixed ? t("library.scope.fill", { count: canAdd }) : t("peers.enable")}
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={locked || picked.size > 0 || !on}
                aria-label={t("library.byAgent.disableForAgent", { agent: a.name })}
                onClick={() => requestChange([a.id], "disable")}
              >
                {mixed ? t("library.scope.withdraw", { count: on }) : t("peers.disable")}
              </button>
            </div>
          );
        })}
        {!agents.length ? (
          <p className="empty-note">{t(query ? "library.noMatches" : "library.byAgent.noAgents")}</p>
        ) : null}
      </fieldset>
      {targets.length > 0 ? (
        <div className="lib-picked-list">
          {targets.map((id) => {
            const selected = catalog.get(id);
            const name = selected?.name ?? id;
            return (
              <button
                key={id}
                type="button"
                disabled={blocked}
                className="lib-picked-item"
                aria-label={t("library.preview.removeTarget", { agent: name })}
                title={name}
                onClick={() => removePicked(id)}
              >
                {selected ? <ExecLogo executor={selected.logo} /> : null}
                <span className="ell">{name}</span>
                <Icon name="x" cls="xs" />
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="lib-ac-footer" data-multi={picked.size > 0 || undefined}>
        <span role="status">
          {busy
            ? t("file.saving")
            : picked.size
              ? t("library.preview.selected", { resources: rows.length, agents: picked.size })
              : result || t("library.agents.pick")}
        </span>
        {picked.size ? (
          <>
            {workspaceId && targets.some((id) => plan.get(id)?.inherit.length) ? (
              <button
                className="btn sm"
                type="button"
                disabled={locked}
                onClick={() => requestChange(targets, "inherit")}
              >
                {t("library.bulk.inherit")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              disabled={locked || !targets.some((id) => plan.get(id)?.disable.length)}
              onClick={() => requestChange(targets, "disable")}
            >
              {t("peers.disable")}
            </button>
            <button
              type="button"
              className="btn sm primary"
              disabled={locked || !targets.some((id) => plan.get(id)?.enable.length)}
              onClick={() => requestChange(targets, "enable")}
            >
              {t("peers.enable")}
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="btn sm"
          disabled={blocked}
          onClick={picked.size ? () => setPicked(new Set()) : close}
        >
          {t(picked.size ? "library.bulk.resetSelection" : "library.wysiwyg.selectDone")}
        </button>
      </div>
    </div>
  );
}

export function FilteredTarget({
  agent,
  entry,
  mutation,
  workspaceId,
  status,
  change,
  review,
}: {
  agent: LibraryAgent;
  entry: LibraryEntry;
  mutation: ReturnType<typeof useLibraryMutation>;
  workspaceId: string | null;
  status: NativeSyncStatus | null | undefined;
  change: (entry: LibraryEntry, id: string, enabled: boolean, inherit?: boolean) => void;
  review: () => void;
}) {
  const t = useT();
  const current = mutation.projected(entry);
  const { enabled, source } = resolveLibraryTarget(current, workspaceId, agent.id);
  const details = targetDetails(t, agent, current.resource, workspaceId, status, current);
  const shared = readsSharedSkill(entry, agent, useLibrarySettings().nativeSync.sharedAgentsSkillsDir, workspaceId);
  const inherited = inheritsParentTarget(entry, agent, workspaceId);
  const reset = source === "workspace" || source === "workspace-disabled";
  const label = t(enabled ? "library.byAgent.disableForAgent" : "library.delivery.enable", { agent: agent.name });
  const text = [
    shared && t("library.delivery.shared"),
    inherited && t("library.delivery.parent"),
    details.reason,
    reset
      ? t("library.assignment.override")
      : workspaceId && source === "global"
        ? t("library.assignment.inherited")
        : enabled && t("library.delivery.direct"),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="lib-ac-target">
      {details.problem ? (
        <button className="btn xs" title={details.problem} type="button" onClick={review}>
          {t("library.delivery.reviewIssues")}
        </button>
      ) : text ? (
        <span title={text}>{text}</span>
      ) : null}
      {reset ? (
        <button
          className="ibtn sm"
          type="button"
          disabled={mutation.locked}
          title={t("library.picker.inherit", { agent: agent.name })}
          aria-label={t("library.picker.inherit", { agent: agent.name })}
          onClick={() => change(entry, agent.id, resolveLibraryTarget(entry, null, agent.id).enabled, true)}
        >
          <Icon name="undo" cls="xs" />
        </button>
      ) : null}
      <button
        type="button"
        role="switch"
        className={enabled ? "switch on" : "switch"}
        aria-label={`${label} · ${entry.resource.name}`}
        aria-checked={enabled}
        aria-busy={mutation.intentsFor(entry.id)?.has(agent.id) || undefined}
        disabled={mutation.locked || entry.disabled || entry.offHere || (!enabled && !!details.reason)}
        title={details.reason || details.hint || label}
        onClick={() => change(entry, agent.id, !enabled)}
      />
    </div>
  );
}
