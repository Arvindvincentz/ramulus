import type { NativeInventorySource } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { useOverlays } from "../../ui/overlays.tsx";
import type { AggregatedNativeItem } from "./aggregate.ts";
import { describeBringInOutcome, executeNativeBringIn, partitionBringInGroups } from "./bring-in.ts";
import { LibraryItemIcon } from "./LibraryItemIcon.tsx";
import { SkillVariantReview } from "./SkillVariantReview.tsx";
import { AgentSourceCluster, EXECUTOR_NAMES, nativeItemIconProps } from "./shared.tsx";

/**
 * Aggregated inline "In your agents" panel rendered beneath each Library asset list.
 * Groups identical unmanaged items across multiple installed agents into one clean row
 * with combined agent icons and 1-click Manage (Hand Over) / Import / Remove.
 */
export function InYourAgentsSection({
  groups: aggregated,
  loading,
  onRefresh,
  onChanged,
  filtered,
}: {
  groups: AggregatedNativeItem[];
  loading: boolean;
  filtered: boolean;
  onRefresh: () => Promise<boolean>;
  onChanged: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const [searchOpen, setSearchOpen] = useState(true);
  const expanded = filtered ? searchOpen : open;

  const {
    handOverGroups: handOverEligible,
    importGroups: bringInEligible,
    actionableCount: bulkActionableCount,
    coversAll: bulkCoversAll,
  } = useMemo(() => partitionBringInGroups(aggregated, host.client), [aggregated, host.client]);

  if (aggregated.length === 0) return null;

  const sourceLabel = (src: NativeInventorySource) =>
    src === "shared-agents" ? t("library.nativeSync.sharedAgents") : (EXECUTOR_NAMES[src] ?? src);

  const handOverGroups = async (groups: AggregatedNativeItem[], key: string) => {
    if (!host.client.libraryNativeHandOver || groups.length === 0) return;
    setBusyKey(key);
    try {
      const payload = groups.flatMap((g) => g.occurrences.map((occ) => ({ executor: occ.executor, name: occ.name })));
      const res = await host.client.libraryNativeHandOver(payload);
      api.overlays.toast(t("library.found.handOverDone", { count: res.handedOver.length }), { kind: "ok" });
      onChanged();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  const bringAllIn = async () => {
    if (bulkActionableCount === 0) return;
    setBusyKey("all");
    try {
      const res = await executeNativeBringIn({
        client: host.client,
        groups: aggregated,
      });
      const { okMessage, errMessage } = describeBringInOutcome(res, t);
      if (okMessage) api.overlays.toast(okMessage, { kind: "ok" });
      if (errMessage) api.overlays.toast(errMessage, { kind: "err" });
      onChanged();
    } finally {
      setBusyKey(null);
    }
  };

  const bringInGroup = async (group: AggregatedNativeItem) => {
    if (!host.client.libraryNativeImport) return;
    setBusyKey(group.key);
    try {
      await host.client.libraryNativeImport(
        group.primary.executor,
        group.kind,
        group.primary.name,
        undefined,
        group.targetExecutors.length > 0 && group.kind !== "hook"
          ? { targetExecutors: group.targetExecutors }
          : undefined,
      );
      api.overlays.toast(
        group.kind === "hook"
          ? t("library.nativeSync.hookImportHint")
          : t("library.nativeSync.imported", { name: group.name }),
        { kind: "ok" },
      );
      onChanged();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  const removeGroup = async (group: AggregatedNativeItem) => {
    if (!host.client.libraryNativeRemoveFound) return;
    const sourcesText = group.sources.map(sourceLabel).join(", ");
    const ok = await overlays.confirm({
      title: t("library.found.removeNative"),
      body: `${group.name} (${sourcesText}) — ${t("library.found.removeConfirm", { count: group.occurrences.length })}`,
      danger: true,
    });
    if (!ok) return;
    const rmKey = `rm:${group.key}`;
    setBusyKey(rmKey);
    try {
      const res = await host.client.libraryNativeRemoveFound(
        group.occurrences.map((occ) => ({ executor: occ.executor, kind: occ.kind, name: occ.name })),
      );
      api.overlays.toast(t("library.found.removedDone", { count: res.removed }), { kind: "ok" });
      onChanged();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  const sectionHint =
    handOverEligible.length > 0 && bringInEligible.length === 0
      ? t("library.found.handOverHint")
      : t("library.found.importHint");

  return (
    <section className="lib-found-section" aria-label={t("library.found.title")}>
      <div className="lib-subhead">
        <button
          type="button"
          className="lib-group-toggle"
          aria-expanded={expanded}
          onClick={() => (filtered ? setSearchOpen : setOpen)(!expanded)}
        >
          <span className={`lib-chev${expanded ? " is-open" : ""}`} aria-hidden="true">
            <Icon name="chev" cls="xs" />
          </span>
          <h2>{t("library.found.title")}</h2>
          <span className="orch-pill is-muted num">{aggregated.length}</span>
        </button>
        <div className="acts">
          {!filtered && bulkActionableCount > 1 ? (
            <button
              type="button"
              className="btn xs lib-soft-btn"
              data-all={bulkCoversAll || undefined}
              disabled={busyKey !== null}
              title={
                handOverEligible.length > 0 && bringInEligible.length > 0
                  ? t("library.found.bulkMixedHint", {
                      moved: handOverEligible.length,
                      imported: bringInEligible.length,
                    })
                  : sectionHint
              }
              onClick={() => void bringAllIn()}
            >
              {busyKey === "all" ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
              <span>
                {bulkCoversAll
                  ? handOverEligible.length > 0 && bringInEligible.length === 0
                    ? t("library.found.handOverAll", { count: bulkActionableCount })
                    : t("library.found.bringInAll", { count: bulkActionableCount })
                  : t("library.found.bringInSelected", { count: bulkActionableCount })}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn sm"
            disabled={loading}
            aria-label={t("library.nativeSync.inventoryScan")}
            title={t("library.nativeSync.inventoryScan")}
            onClick={() => void onRefresh()}
          >
            {loading ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
          </button>
        </div>
      </div>

      <div
        className={`lib-collapse-grid${expanded ? " is-open" : ""}`}
        aria-hidden={!expanded || undefined}
        inert={!expanded || undefined}
      >
        <div className="lib-collapse-inner">
          {bulkActionableCount > 0 ? <p className="dim lib-found-sub">{sectionHint}</p> : null}
          <ul className="library-rows lib-found-rows">
            {aggregated.map((group) => {
              const rmKey = `rm:${group.key}`;
              const canHandOver = group.canHandOver && Boolean(host.client.libraryNativeHandOver);
              return (
                <li key={group.key} className="lib-flat-row">
                  <div className="lib-row-lead">
                    <LibraryItemIcon {...nativeItemIconProps(group)} size={34} />
                    <div className="library-entry-copy lib-entry-grow">
                      <strong>
                        <span className="mono">{group.name}</span>
                        {group.primary.meta?.skillVariant ? (
                          <span className="orch-pill is-warn">{t("library.variant.tag")}</span>
                        ) : null}
                        {group.isLegacy ? (
                          <span className="orch-pill is-warn lib-inline-pill">{t("library.nativeSync.legacyTag")}</span>
                        ) : null}
                        {group.aliases.length > 0 ? (
                          <span className="orch-pill is-muted lib-inline-pill" title={group.aliases.join(", ")}>
                            +{group.aliases.length}
                          </span>
                        ) : null}
                        {group.occurrences.length > 1 ? (
                          <span
                            className="orch-pill is-muted lib-inline-pill"
                            title={group.sources.map(sourceLabel).join(", ")}
                          >
                            ×{group.occurrences.length}
                          </span>
                        ) : null}
                      </strong>
                      {group.isLegacy ? (
                        <small className="lib-legacy-hint">{t("library.nativeSync.legacyHint")}</small>
                      ) : (
                        <small>{group.summary}</small>
                      )}
                    </div>
                  </div>

                  <div className="acts lib-row-actions">
                    <AgentSourceCluster sources={group.sources} />
                    {group.primary.meta?.skillVariant ? (
                      <SkillVariantReview
                        group={group}
                        disabled={busyKey !== null}
                        changed={() => {
                          onChanged();
                          void onRefresh();
                        }}
                      />
                    ) : canHandOver ? (
                      <button
                        type="button"
                        className="btn xs lib-soft-btn"
                        title={t("library.found.handOverHint")}
                        disabled={busyKey !== null}
                        onClick={() => void handOverGroups([group], group.key)}
                      >
                        {busyKey === group.key ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                        <span>{t("library.found.handOver")}</span>
                      </button>
                    ) : !group.isLegacy && !group.hookUnmapped && host.client.libraryNativeImport ? (
                      <button
                        type="button"
                        className="btn xs lib-soft-btn"
                        title={t("library.found.importHint")}
                        disabled={busyKey !== null}
                        onClick={() => void bringInGroup(group)}
                      >
                        {busyKey === group.key ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                        <span>{t("library.found.bringIn")}</span>
                      </button>
                    ) : group.hookUnmapped ? (
                      <span className="orch-pill is-muted">{t("library.nativeSync.hookUnmapped")}</span>
                    ) : null}

                    {!group.primary.meta?.skillVariant && host.client.libraryNativeRemoveFound ? (
                      <button
                        type="button"
                        className="ibtn sm lib-found-remove-btn"
                        disabled={busyKey !== null}
                        aria-label={`${t("library.found.removeNative")} · ${group.name}`}
                        title={t("library.found.removeNative")}
                        onClick={() => void removeGroup(group)}
                      >
                        {busyKey === rmKey ? <span className="spin" /> : <Icon name="trash" cls="xs" />}
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </section>
  );
}
