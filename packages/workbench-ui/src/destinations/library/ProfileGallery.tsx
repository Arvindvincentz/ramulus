import { newCommandId } from "@ramulus/client";
import {
  type ExecutorId,
  type LibraryEntry,
  type LibraryExecutor,
  type LibraryProfile,
  type NativeSyncStatus,
  type ProfilePackage,
  type RoleArchetype,
  resolveLibraryTarget,
  type SuitePackage,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { saveClientFile } from "../../platform-io.ts";
import { draftKey } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { composerOf, useUi } from "../../state/ui-store.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { currentWs } from "../../workbench/actions.tsx";
import { localizeBuiltinProfileMeta } from "./builtin-l10n.ts";
import type { GallerySelection } from "./gallery-selection.ts";
import { ProfileDetailSheet, profileDisplayTitle } from "./ProfileDetailSheet.tsx";
import { ARCHETYPE_ICON, inferArchetype, ROLE_ARCHETYPES, useHorizontalFade } from "./SuiteMiniTopology.tsx";
import { EXECUTOR_NAMES, promptPathDialog, type useLibraryMutation, useLibrarySettings } from "./shared.tsx";

function profilePackageToResource(pkg: ProfilePackage, customName?: string): LibraryProfile {
  return {
    kind: "profile",
    name: customName ?? pkg.name,
    description: pkg.description,
    ...(pkg.category ? { category: pkg.category } : {}),
    ...(pkg.whenToUse ? { whenToUse: pkg.whenToUse } : {}),
    ...(pkg.starters ? { starters: pkg.starters } : {}),
    text: pkg.entryMarkdown,
    ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
    bundledSkills: pkg.bundledSkills.map((s) => ({
      kind: "skill",
      name: s.name,
      description: s.description,
      text: s.entryMarkdown,
      ...(Object.keys(s.references).length ? { references: s.references } : {}),
      version: s.version,
      digest: s.digest,
      source: "bundled",
    })),
    bundledMcp: pkg.bundledMcp,
    optionalLibrarySkills: pkg.optionalLibrarySkills,
    optionalLibraryMcp: pkg.optionalLibraryMcp,
    access: pkg.access,
    ...(pkg.archetype ? { archetype: pkg.archetype } : {}),
    ...(pkg.executor !== undefined ? { executor: pkg.executor } : {}),
    ...(pkg.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: pkg.preferHeterogeneousFrom } : {}),
    ...(pkg.requiredHostTags?.length ? { requiredHostTags: pkg.requiredHostTags } : {}),
    ...(pkg.model !== undefined ? { model: pkg.model } : {}),
    ...(pkg.effort !== undefined ? { effort: pkg.effort } : {}),
    nativeSubagentEligible: pkg.nativeSubagentEligible,
    version: pkg.version,
  };
}

function libraryEntryToProfilePackage(entry: LibraryEntry): ProfilePackage | null {
  if (entry.resource.kind !== "profile") return null;
  const r = entry.resource;
  return {
    kind: "profile",
    name: r.name,
    source: "library",
    version: r.version ?? `${entry.revision}.0.0`,
    digest: r.digest ?? `sha256:${"0".repeat(64)}`,
    description: r.description,
    category: r.category ?? "delivery",
    ...(r.whenToUse ? { whenToUse: r.whenToUse } : {}),
    ...(r.starters ? { starters: r.starters } : {}),
    entryMarkdown: r.text,
    references: r.references ?? {},
    bundledSkills: (r.bundledSkills ?? []).map((s) => ({
      kind: "skill",
      name: s.name,
      source: "bundled",
      version: s.version ?? "1.0.0",
      digest: s.digest ?? `sha256:${"0".repeat(64)}`,
      description: s.description,
      domain: "custom",
      entryMarkdown: s.text,
      references: s.references ?? {},
      readOnly: false,
    })),
    bundledMcp: r.bundledMcp ?? [],
    optionalLibrarySkills: r.optionalLibrarySkills ?? [],
    optionalLibraryMcp: r.optionalLibraryMcp ?? [],
    access: r.access ?? "workspace",
    ...(r.archetype ? { archetype: r.archetype } : {}),
    ...(r.executor !== undefined ? { executor: r.executor } : {}),
    ...(r.model !== undefined ? { model: r.model } : {}),
    ...(r.effort !== undefined ? { effort: r.effort } : {}),
    ...(r.preferHeterogeneousFrom ? { preferHeterogeneousFrom: r.preferHeterogeneousFrom } : {}),
    ...(r.requiredHostTags ? { requiredHostTags: r.requiredHostTags } : {}),
    nativeSubagentEligible: r.nativeSubagentEligible ?? true,
    readOnly: false,
  };
}

function ProfileCard({
  selection,
  profile,
  entry,
  usedSuites,
  scopeWorkspaceId,
  targetExecutors,
  mutationLocked,
  onOpenDetail,
  onStartChat,
  onDuplicate,
  onExport,
  onEdit,
  onHistory,
  onTogglePause,
  onRemove,
}: {
  profile: ProfilePackage;
  entry?: LibraryEntry | undefined;
  selection?: GallerySelection | undefined;
  usedSuites: readonly string[];
  scopeWorkspaceId: string | null;
  targetExecutors: readonly ExecutorId[];
  mutationLocked: boolean;
  onOpenDetail: () => void;
  onStartChat: () => void;
  onDuplicate: () => void;
  onExport: () => void;
  onEdit?: (() => void) | undefined;
  onHistory?: (() => void) | undefined;
  onTogglePause?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const settings = useLibrarySettings();

  const arch = inferArchetype(profile.name, profile.archetype);
  const displayTitle = profileDisplayTitle(t, profile.name);
  const normName = (s: string) => s.replace(/[-_]+/g, " ").trim().toLowerCase();
  const showSlug = normName(displayTitle) !== normName(profile.name);
  const shortArchLabel = t(`library.archetype.short.${arch}` as "library.archetype.short.planner");
  const isTurnedOff = Boolean(entry && (entry.disabled || entry.offHere));

  const slotExec =
    profile.executor ??
    (settings.capabilityRouting.enabled !== false ? settings.capabilityRouting.slots?.[arch]?.executor : null) ??
    null;

  const syncedTargets = useMemo(() => {
    if (!entry || isTurnedOff) return [];
    return targetExecutors.filter((ex) => resolveLibraryTarget(entry, scopeWorkspaceId, ex).enabled);
  }, [entry, isTurnedOff, scopeWorkspaceId, targetExecutors]);

  const openCardMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      { label: t("library.suite.gallery.details"), icon: "read", run: onOpenDetail },
      { label: t("library.profile.startNow"), icon: "spark", disabled: isTurnedOff, run: onStartChat },
      { sep: true },
    ];
    if (entry) {
      if (onEdit) items.push({ label: t("common.edit"), icon: "edit", disabled: mutationLocked, run: onEdit });
      items.push({
        label: t("library.profile.detail.duplicateCustom"),
        icon: "copy",
        disabled: mutationLocked,
        run: onDuplicate,
      });
      if (onTogglePause) {
        items.push({
          label: entry.disabled ? t("library.resume") : t("library.pause"),
          icon: entry.disabled ? "play" : "pause",
          disabled: mutationLocked,
          run: onTogglePause,
        });
      }
      if (onHistory) items.push({ label: t("library.revisions.btn"), icon: "history", run: onHistory });
    } else {
      items.push({
        label: t("library.profile.duplicate"),
        icon: "duplicate",
        disabled: mutationLocked,
        run: onDuplicate,
      });
    }
    items.push({ label: t("library.profile.exportPkg"), icon: "download", run: onExport });
    if (entry && onRemove) {
      items.push(
        { sep: true },
        { label: t("library.remove"), icon: "trash", danger: true, disabled: mutationLocked, run: onRemove },
      );
    }
    api.overlays.menu(anchor, items, { align: "end" });
  };

  return (
    <article
      data-library-entry={entry?.id}
      data-picked={(entry && selection?.ids.has(entry.id)) || undefined}
      className={`prof-card${isTurnedOff ? " is-paused" : ""}`}
      data-profile={profile.name}
      data-archetype={arch}
    >
      <button
        type="button"
        className="prof-card-body"
        aria-pressed={selection && entry ? selection.ids.has(entry.id) : undefined}
        onClick={(e) => (selection && entry ? selection.toggle(entry.id, e.shiftKey) : onOpenDetail())}
      >
        <div className="prof-card-head">
          <span className="prof-card-tile" data-archetype={arch}>
            <Icon name={ARCHETYPE_ICON[arch]} cls="sm" />
          </span>
          <div className="prof-card-titles">
            <div className="prof-card-title-row">
              <strong className="prof-card-name ell">{displayTitle}</strong>
              {isTurnedOff ? <span className="orch-pill is-warn">{t("library.paused")}</span> : null}
              {profile.access === "read-only" ? (
                <span className="prof-readonly-pill" title={t("library.profile.readOnlyRoleSub")}>
                  <Icon name="lock" cls="xs" />
                  <span>{t("library.profile.readOnlyTag")}</span>
                </span>
              ) : null}
            </div>
            <div className="prof-card-sub">
              {showSlug ? <span className="mono">{profile.name}</span> : null}
              {showSlug ? <span aria-hidden="true">·</span> : null}
              <span>{shortArchLabel}</span>
            </div>
          </div>
        </div>

        <p className="prof-card-desc">{localizeBuiltinProfileMeta(profile, t).description}</p>
      </button>

      <div className="prof-card-foot">
        <div className="prof-card-meta">
          {slotExec ? (
            <span className="prof-meta-item" title={EXECUTOR_NAMES[slotExec as ExecutorId] ?? slotExec}>
              <span className="prof-meta-logo">
                <ExecLogo executor={slotExec} />
              </span>
              <span className="ell">{EXECUTOR_NAMES[slotExec as ExecutorId] ?? slotExec}</span>
            </span>
          ) : null}
          {usedSuites.length > 0 ? (
            <span className="prof-meta-item" title={`${t("library.profile.usedBySuites")}: ${usedSuites.join(", ")}`}>
              <Icon name="suites" cls="xs" />
              <span className="num">
                {usedSuites.length === 1
                  ? t("library.profile.suiteCountOne", { count: 1 })
                  : t("library.profile.suitesCount", { count: usedSuites.length })}
              </span>
            </span>
          ) : null}
          {syncedTargets.length > 0 ? (
            <span
              className="prof-meta-item"
              title={`${t("library.profile.syncTargets")}: ${syncedTargets.map((ex) => EXECUTOR_NAMES[ex] ?? ex).join(", ")}`}
            >
              <span className="prof-meta-logos">
                {syncedTargets.slice(0, 3).map((ex) => (
                  <span key={ex} className="prof-meta-logo" title={EXECUTOR_NAMES[ex] ?? ex}>
                    <ExecLogo executor={ex} />
                  </span>
                ))}
              </span>
              {syncedTargets.length > 3 ? <span className="num">+{syncedTargets.length - 3}</span> : null}
            </span>
          ) : null}
        </div>

        {selection && entry ? (
          <label className="lib-gallery-check">
            <input
              type="checkbox"
              className="lib-select-cb"
              aria-label={entry.resource.name}
              checked={selection.ids.has(entry.id)}
              onChange={(e) =>
                selection.toggle(entry.id, "shiftKey" in e.nativeEvent && e.nativeEvent.shiftKey === true)
              }
            />
          </label>
        ) : (
          <div className="prof-card-acts">
            <button type="button" className="btn xs lib-soft-btn" disabled={isTurnedOff} onClick={onStartChat}>
              <Icon name="spark" cls="xs" />
              <span>{t("library.profile.startShort")}</span>
            </button>
            <button
              type="button"
              className="ibtn sm prof-card-more"
              aria-label={t("common.more")}
              aria-haspopup="menu"
              onClick={(e) => openCardMenu(e.currentTarget)}
            >
              <Icon name="more" cls="xs" />
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

export function ProfileGallery({
  selection,
  onMatches,
  query,
  hasDiscoveredMatches = false,
  customEntries,
  scopeWorkspaceId,
  workspaceName,
  targetExecutors,
  nativeStatus,
  mutation,
  onOpenWizard,
  onOpenHistory,
  onTogglePause,
  onRemoveEntry,
  onSetTarget,
  onClearQuery,
}: {
  query: string;
  selection?: GallerySelection | undefined;
  onMatches?: (ids: string[]) => void;
  hasDiscoveredMatches?: boolean;
  customEntries: readonly LibraryEntry[];
  scopeWorkspaceId: string | null;
  workspaceName: string | null;
  targetExecutors: readonly ExecutorId[];
  nativeStatus?: NativeSyncStatus | null | undefined;
  mutation: ReturnType<typeof useLibraryMutation>;
  onOpenWizard: (entry?: LibraryEntry) => void;
  onOpenHistory: (entry: LibraryEntry) => void;
  onTogglePause: (entry: LibraryEntry) => void;
  onRemoveEntry: (entry: LibraryEntry) => void;
  onSetTarget: (entry: LibraryEntry, executor: LibraryExecutor, enabled: boolean, inherit?: boolean) => void;
  onClearQuery?: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const library = useHostTree((s) => s.library);
  const focusProfile = useUi((s) => s.filter["library:focusProfile"]);
  const filterBarRef = useRef<HTMLDivElement>(null);

  const [archFilter, setArchFilter] = useState<"all" | RoleArchetype>("all");
  const [customOnly, setCustomOnly] = useState(false);
  const [activeDetail, setActiveDetail] = useState<{
    profile: ProfilePackage;
    entry?: LibraryEntry | undefined;
  } | null>(null);
  const [retainedDetail, setRetainedDetail] = useState<{
    profile: ProfilePackage;
    entry?: LibraryEntry | undefined;
  } | null>(null);

  const openDetail = useCallback((next: { profile: ProfilePackage; entry?: LibraryEntry | undefined }) => {
    setRetainedDetail(next);
    setActiveDetail(next);
  }, []);

  const listProfilesFn = host.client.listProfiles;
  const res = useHostResource<ProfilePackage[]>(
    host,
    listProfilesFn ? "library:profiles" : null,
    (signal) => (listProfilesFn ? listProfilesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(listProfilesFn) },
  );
  const listSuitesFn = host.client.listSuites;
  const suitesRes = useHostResource<SuitePackage[]>(
    host,
    listSuitesFn ? "library:suites" : null,
    (signal) => (listSuitesFn ? listSuitesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(listSuitesFn) },
  );

  const customPairs = useMemo(
    () =>
      customEntries
        .map((entry) => {
          const pkg = libraryEntryToProfilePackage(entry);
          return pkg ? { entry, profile: pkg } : null;
        })
        .filter((x): x is { entry: LibraryEntry; profile: ProfilePackage } => x !== null),
    [customEntries],
  );

  const customNameSet = useMemo(() => new Set(customPairs.map((p) => p.profile.name)), [customPairs]);
  const builtins = useMemo(
    () => (res.data ?? []).filter((p) => p.source === "builtin" && !customNameSet.has(p.name)),
    [customNameSet, res.data],
  );

  useEffect(() => {
    if (customPairs.length === 0 && customOnly) {
      setCustomOnly(false);
    }
  }, [customOnly, customPairs.length]);

  // Keep open detail sheet in sync when a custom entry updates or gets deleted
  useEffect(() => {
    if (!activeDetail?.entry) return;
    const updated = customPairs.find((p) => p.entry.id === activeDetail.entry?.id);
    if (!updated) {
      setActiveDetail(null);
    } else if (updated.entry !== activeDetail.entry) {
      openDetail({ profile: updated.profile, entry: updated.entry });
    }
  }, [activeDetail, customPairs, openDetail]);

  useEffect(() => {
    if (!focusProfile) return;
    const customHit = customPairs.find((p) => p.profile.name === focusProfile);
    const builtinHit = builtins.find((p) => p.name === focusProfile);
    const hit = customHit
      ? { profile: customHit.profile, entry: customHit.entry }
      : builtinHit
        ? { profile: builtinHit }
        : null;
    if (!hit) return;
    setArchFilter("all");
    setCustomOnly(false);
    openDetail(hit);
    api.ui.getState().set((s) => {
      const next = { ...s.filter };
      delete next["library:focusProfile"];
      return { filter: next };
    });
  }, [api.ui, builtins, customPairs, focusProfile, openDetail]);

  const suitesByProfile = useMemo(() => {
    const map = new Map<string, string[]>();
    const addUsage = (profileName: string, suiteName: string) => {
      const list = map.get(profileName) ?? [];
      if (!list.includes(suiteName)) list.push(suiteName);
      map.set(profileName, list);
    };
    for (const s of suitesRes.data ?? []) {
      addUsage(s.orchestration.entryProfile, s.name);
      for (const p of s.profiles) addUsage(p.name, s.name);
      for (const req of s.requiresProfiles ?? []) addUsage(req, s.name);
      for (const r of s.orchestration.delegationRules) {
        addUsage(r.fromProfile, s.name);
        for (const to of r.toProfiles) addUsage(to, s.name);
      }
      for (const g of s.orchestration.acceptanceGates) {
        if (g.requiredProfile) addUsage(g.requiredProfile, s.name);
      }
    }
    for (const e of library) {
      if (e.resource.kind !== "suite") continue;
      addUsage(e.resource.orchestration.entryProfile, e.resource.name);
      for (const p of e.resource.profiles) addUsage(p.name, e.resource.name);
      for (const req of e.resource.requiresProfiles ?? []) addUsage(req, e.resource.name);
      for (const r of e.resource.orchestration.delegationRules) {
        addUsage(r.fromProfile, e.resource.name);
        for (const to of r.toProfiles) addUsage(to, e.resource.name);
      }
      for (const g of e.resource.orchestration.acceptanceGates) {
        if (g.requiredProfile) addUsage(g.requiredProfile, e.resource.name);
      }
    }
    return map;
  }, [library, suitesRes.data]);

  const needle = query.trim().toLowerCase();
  const matchesSearch = useCallback(
    (prof: ProfilePackage) => {
      if (!needle) return true;
      const title = profileDisplayTitle(t, prof.name);
      const loc = localizeBuiltinProfileMeta(prof, t);
      return `${title} ${prof.name} ${prof.description} ${prof.whenToUse ?? ""} ${loc.description} ${loc.whenToUse ?? ""} ${prof.archetype ?? ""} ${prof.category ?? ""}`
        .toLowerCase()
        .includes(needle);
    },
    [needle, t],
  );

  const searchedCustom = useMemo(
    () => customPairs.filter((p) => matchesSearch(p.profile)),
    [customPairs, matchesSearch],
  );
  const searchedBuiltins = useMemo(() => builtins.filter(matchesSearch), [builtins, matchesSearch]);

  const archetypeCounts = useMemo(() => {
    const base = customOnly
      ? searchedCustom.map((p) => p.profile)
      : [...searchedCustom.map((p) => p.profile), ...searchedBuiltins];
    const counts: Record<"all" | RoleArchetype, number> = {
      all: base.length,
      planner: 0,
      scout: 0,
      builder: 0,
      critic: 0,
      chronicler: 0,
    };
    for (const prof of base) {
      counts[inferArchetype(prof.name, prof.archetype)]++;
    }
    return counts;
  }, [customOnly, searchedBuiltins, searchedCustom]);

  const matchedCustom = useMemo(
    () =>
      archFilter === "all"
        ? searchedCustom
        : searchedCustom.filter((p) => inferArchetype(p.profile.name, p.profile.archetype) === archFilter),
    [archFilter, searchedCustom],
  );

  useEffect(() => onMatches?.(matchedCustom.map((p) => p.entry.id)), [matchedCustom, onMatches]);
  const filteredCustom = selection?.only ? customPairs.filter((p) => selection.ids.has(p.entry.id)) : matchedCustom;
  const filteredBuiltins = useMemo(
    () =>
      customOnly
        ? []
        : archFilter === "all"
          ? searchedBuiltins
          : searchedBuiltins.filter((p) => inferArchetype(p.name, p.archetype) === archFilter),
    [archFilter, customOnly, searchedBuiltins],
  );

  const { fade: filterFade, onScroll: onFilterScroll } = useHorizontalFade(filterBarRef, [
    archetypeCounts,
    customPairs.length,
  ]);

  const existingNames = useMemo(
    () => new Set(library.filter((e) => e.resource.kind === "profile").map((e) => e.resource.name)),
    [library],
  );

  const startChatWithProfile = (profileName: string, prompt?: string) => {
    const ws = currentWs(api);
    if (ws) {
      const key = draftKey(ws);
      api.ui.getState().set((s) => ({
        ...(prompt ? { drafts: { ...s.drafts, [key]: prompt } } : {}),
        comp: {
          ...s.comp,
          [key]: {
            ...composerOf(s, key),
            workspaceId: ws,
            suite: null,
            profile: profileName,
            orchTouched: true,
          },
        },
      }));
      api.openTab(key, { dest: "workbench" });
    } else {
      api.overlays.toast(t("library.suite.detail.noWorkspaceHint"), { kind: "info" });
      api.actions.newAgent();
    }
  };

  const duplicateProfile = async (pkg: ProfilePackage) => {
    let candidate = `${pkg.name}-custom`;
    let n = 2;
    while (existingNames.has(candidate)) {
      candidate = `${pkg.name}-custom-${n++}`;
    }
    const ok = await mutation.perform({
      type: "library.add",
      commandId: newCommandId(),
      resource: profilePackageToResource(pkg, candidate),
    });
    if (ok) {
      api.overlays.toast(candidate, { kind: "ok" });
      setActiveDetail(null);
      const created = host
        .getState()
        .library.find((e) => e.resource.kind === "profile" && e.resource.name === candidate);
      if (created) onOpenWizard(created);
    }
  };

  const exportProfile = async (pkg: ProfilePackage, entry?: LibraryEntry) => {
    if (entry && host.client.libraryPackageExport) {
      const outDir = await promptPathDialog(overlays, {
        title: t("library.profile.exportPkg"),
        label: t("library.skill.exportPkg"),
        placeholder: `/tmp/${pkg.name}`,
        okLabel: t("library.skill.exportPkg"),
        cancelLabel: t("common.cancel"),
      });
      if (!outDir) return;
      try {
        const res = await host.client.libraryPackageExport(entry.id, outDir);
        api.overlays.toast(`${t("library.skill.exported")}: ${res.path}`, { kind: "ok" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return;
    }
    if (host.client.libraryPackageExportCatalog) {
      const outDir = await promptPathDialog(overlays, {
        title: t("library.profile.exportPkg"),
        label: t("library.skill.exportPkg"),
        placeholder: `/tmp/${pkg.name}`,
        okLabel: t("library.skill.exportPkg"),
        cancelLabel: t("common.cancel"),
      });
      if (!outDir) return;
      try {
        const res = await host.client.libraryPackageExportCatalog({
          kind: "profile",
          name: pkg.name,
          outDir,
        });
        api.overlays.toast(`${t("library.skill.exported")}: ${res.path}`, { kind: "ok" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return;
    }
    void saveClientFile(
      {
        filename: `${pkg.name}.profile.json`,
        text: JSON.stringify(entry ? entry.resource : pkg, null, 2),
        mimeType: "application/json;charset=utf-8",
      },
      api.platform,
    );
    api.overlays.toast(t("library.skill.exported"), { kind: "ok" });
  };

  const jumpToSuite = (suiteName: string) => {
    api.ui.getState().set((s) => ({
      filter: {
        ...s.filter,
        "library:sec": "suites",
        "library:focusSuite": suiteName,
      },
    }));
  };

  const jumpToSkill = (skillName: string) => {
    api.ui.getState().set((s) => ({
      filter: {
        ...s.filter,
        "library:sec": "skills",
        "library:focusSkill": skillName,
      },
    }));
  };

  const showSkeleton = res.loading && !res.data && customPairs.length === 0;

  return (
    <div className="prof-gallery-wrap">
      <div
        ref={filterBarRef}
        className="prof-filter-bar"
        data-fade-left={filterFade.left ? "true" : undefined}
        data-fade-right={filterFade.right ? "true" : undefined}
        onScroll={onFilterScroll}
      >
        <div className="prof-filter-tabs" role="tablist" aria-label={t("library.profile.filterAll")}>
          {(["all", ...ROLE_ARCHETYPES] as const).map((arch) => {
            if (arch !== "all" && archetypeCounts[arch] === 0 && archFilter !== arch && !showSkeleton) return null;
            const active = archFilter === arch;
            return (
              <button
                key={arch}
                type="button"
                role="tab"
                aria-selected={active}
                className={`prof-filter-pill${active ? " is-on" : ""}`}
                data-archetype={arch === "all" ? undefined : arch}
                onClick={() => setArchFilter(arch)}
              >
                {arch !== "all" ? <Icon name={ARCHETYPE_ICON[arch]} cls="xs" /> : null}
                <span>
                  {t(
                    arch === "all"
                      ? "library.profile.filterAllShort"
                      : (`library.archetype.short.${arch}` as "library.archetype.short.planner"),
                  )}
                </span>
                <span className="prof-filter-count num">{archetypeCounts[arch]}</span>
              </button>
            );
          })}
        </div>
        {customPairs.length > 0 ? (
          <button
            type="button"
            className={`prof-filter-pill${customOnly ? " is-on" : ""}`}
            aria-pressed={customOnly}
            onClick={() => setCustomOnly((v) => !v)}
          >
            <span>{t("library.suite.cat.customOnly")}</span>
            <span className="prof-filter-count num">{searchedCustom.length}</span>
          </button>
        ) : null}
      </div>

      {showSkeleton ? (
        <div className="prof-gallery" aria-busy="true">
          {[0, 1, 2, 3, 4, 5].map((idx) => (
            <div key={idx} className="prof-card is-skeleton" aria-hidden="true" />
          ))}
        </div>
      ) : null}

      {filteredCustom.length > 0 ? (
        <section className="prof-section">
          <div className="lib-subhead">
            <h2>{t("library.profile.customTitle")}</h2>
            <span className="orch-pill is-muted num">{filteredCustom.length}</span>
          </div>
          <div className="prof-gallery">
            {filteredCustom.map(({ profile, entry }) => (
              <ProfileCard
                key={entry.id}
                selection={selection}
                profile={profile}
                entry={entry}
                usedSuites={suitesByProfile.get(profile.name) ?? []}
                scopeWorkspaceId={scopeWorkspaceId}
                targetExecutors={targetExecutors}
                mutationLocked={mutation.locked}
                onOpenDetail={() => openDetail({ profile, entry })}
                onStartChat={() => startChatWithProfile(profile.name)}
                onDuplicate={() => void duplicateProfile(profile)}
                onExport={() => void exportProfile(profile, entry)}
                onEdit={() => onOpenWizard(entry)}
                onHistory={() => onOpenHistory(entry)}
                onTogglePause={() => onTogglePause(entry)}
                onRemove={() => onRemoveEntry(entry)}
              />
            ))}
          </div>
        </section>
      ) : null}

      {!selection && filteredBuiltins.length > 0 ? (
        <section className="prof-section">
          {filteredCustom.length > 0 ? (
            <div className="lib-subhead">
              <h2>{t("library.profile.builtinTitleClean")}</h2>
              <span className="orch-pill is-muted num">{filteredBuiltins.length}</span>
            </div>
          ) : null}
          <div className="prof-gallery">
            {filteredBuiltins.map((profile) => (
              <ProfileCard
                key={profile.name}
                profile={profile}
                usedSuites={suitesByProfile.get(profile.name) ?? []}
                scopeWorkspaceId={scopeWorkspaceId}
                targetExecutors={targetExecutors}
                mutationLocked={mutation.locked}
                onOpenDetail={() => openDetail({ profile })}
                onStartChat={() => startChatWithProfile(profile.name)}
                onDuplicate={() => void duplicateProfile(profile)}
                onExport={() => void exportProfile(profile)}
              />
            ))}
          </div>
        </section>
      ) : null}

      {selection && !filteredCustom.length ? <p className="empty-note">{t("library.noMatches")}</p> : null}
      {!selection &&
      filteredCustom.length === 0 &&
      filteredBuiltins.length === 0 &&
      !res.loading &&
      !hasDiscoveredMatches ? (
        <EmptyState
          surface="doc"
          scene={needle ? "search" : "library"}
          title={t("library.noMatches")}
          actions={
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setArchFilter("all");
                setCustomOnly(false);
                onClearQuery?.();
              }}
            >
              {t("right.clearFilter")}
            </button>
          }
        />
      ) : null}

      {retainedDetail ? (
        <ProfileDetailSheet
          open={Boolean(activeDetail)}
          profile={retainedDetail.profile}
          entry={retainedDetail.entry}
          usedSuites={suitesByProfile.get(retainedDetail.profile.name) ?? []}
          scopeWorkspaceId={scopeWorkspaceId}
          workspaceName={workspaceName}
          targetExecutors={targetExecutors}
          nativeStatus={nativeStatus}
          mutation={mutation}
          onClose={() => setActiveDetail(null)}
          onExited={() => setRetainedDetail(null)}
          onStartChat={startChatWithProfile}
          onDuplicate={(pkg) => void duplicateProfile(pkg)}
          onEdit={retainedDetail.entry ? onOpenWizard : undefined}
          onHistory={retainedDetail.entry ? onOpenHistory : undefined}
          onRemove={retainedDetail.entry ? onRemoveEntry : undefined}
          onTogglePause={retainedDetail.entry ? onTogglePause : undefined}
          onSetTarget={retainedDetail.entry ? onSetTarget : undefined}
          onJumpToSuite={jumpToSuite}
          onJumpToSkill={jumpToSkill}
        />
      ) : null}
    </div>
  );
}
