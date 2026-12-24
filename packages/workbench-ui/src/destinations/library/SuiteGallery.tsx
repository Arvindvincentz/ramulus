import { newCommandId } from "@ramulus/client";
import type {
  ExecutorId,
  LibraryEntry,
  LibraryProfile,
  LibrarySuite,
  ProfilePackage,
  SuiteCategory,
  SuitePackage,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useComposerMemory } from "../../model/host-composer-memory.ts";
import { useHostResource } from "../../model/use-host-resource.ts";
import { saveClientFile } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { currentWs } from "../../workbench/actions.tsx";
import { suiteShortTitle } from "../../workbench/DraftOrchPickers.tsx";
import { localizeBuiltinSuiteMeta } from "./builtin-l10n.ts";
import { CapabilityRoutingStrip } from "./CapabilityRoutingPage.tsx";
import type { GallerySelection } from "./gallery-selection.ts";
import { collectResolvedSuiteProfiles, computeLocalSuitePreview, SuiteDetailSheet } from "./SuiteDetailSheet.tsx";
import {
  CATEGORY_ICON,
  inferArchetype,
  profileDisplayTitle,
  resolvePreviewParentExecutor,
  useHorizontalFade,
} from "./SuiteMiniTopology.tsx";
import { EXECUTOR_NAMES, promptPathDialog, useLibraryMutation, useLibrarySettings } from "./shared.tsx";

const SUITE_CATEGORIES: readonly SuiteCategory[] = ["delivery", "quality", "knowledge", "multi-host"];

function profilePackageToResource(pkg: ProfilePackage): LibraryProfile {
  return {
    kind: "profile",
    name: pkg.name,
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

function suitePackageToLibraryResource(pkg: SuitePackage, customName?: string): LibrarySuite {
  return {
    kind: "suite",
    name: customName ?? pkg.name,
    description: pkg.description,
    category: pkg.category ?? "delivery",
    ...(pkg.whenToUse ? { whenToUse: pkg.whenToUse } : {}),
    ...(pkg.starters ? { starters: pkg.starters } : {}),
    text: pkg.entryMarkdown,
    orchestration: {
      ...pkg.orchestration,
      delegationRules: pkg.orchestration.delegationRules.map((rule) => ({
        ...rule,
        allowedScopes: rule.allowedScopes.length > 0 ? rule.allowedScopes : (["same-workspace"] as const),
      })),
    },
    profiles: pkg.profiles.map((p) => profilePackageToResource(p)),
    ...(pkg.requiresProfiles?.length ? { requiresProfiles: pkg.requiresProfiles } : {}),
    ...(pkg.requiresSkills?.length ? { requiresSkills: pkg.requiresSkills } : {}),
    sharedSkills: pkg.sharedSkills.map((s) => ({
      kind: "skill",
      name: s.name,
      description: s.description,
      text: s.entryMarkdown,
      ...(Object.keys(s.references).length ? { references: s.references } : {}),
      version: s.version,
      digest: s.digest,
      source: "bundled",
    })),
    ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
    ...(Object.keys(pkg.templates).length ? { templates: pkg.templates } : {}),
    version: pkg.version,
  };
}

function libraryEntryToSuitePackage(entry: LibraryEntry): SuitePackage | null {
  if (entry.resource.kind !== "suite") return null;
  const r = entry.resource;
  return {
    kind: "suite",
    name: r.name,
    source: "library",
    version: r.version ?? `${entry.revision}.0.0`,
    digest: r.digest ?? `sha256:${"0".repeat(64)}`,
    description: r.description,
    category: r.category ?? "delivery",
    ...(r.whenToUse ? { whenToUse: r.whenToUse } : {}),
    ...(r.starters ? { starters: r.starters } : {}),
    entryMarkdown: r.text,
    orchestration: r.orchestration,
    profiles: r.profiles.map((p) => ({
      kind: "profile",
      name: p.name,
      source: "suite",
      version: p.version ?? "1.0.0",
      digest: p.digest ?? `sha256:${"0".repeat(64)}`,
      description: p.description,
      category: p.category ?? r.category ?? "delivery",
      ...(p.whenToUse ? { whenToUse: p.whenToUse } : {}),
      ...(p.starters ? { starters: p.starters } : {}),
      entryMarkdown: p.text,
      references: p.references ?? {},
      bundledSkills: (p.bundledSkills ?? []).map((s) => ({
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
      bundledMcp: p.bundledMcp ?? [],
      optionalLibrarySkills: p.optionalLibrarySkills ?? [],
      optionalLibraryMcp: p.optionalLibraryMcp ?? [],
      access: p.access ?? "workspace",
      ...(p.archetype ? { archetype: p.archetype } : {}),
      ...(p.executor !== undefined ? { executor: p.executor } : {}),
      ...(p.model !== undefined ? { model: p.model } : {}),
      ...(p.effort !== undefined ? { effort: p.effort } : {}),
      ...(p.preferHeterogeneousFrom ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
      ...(p.requiredHostTags ? { requiredHostTags: p.requiredHostTags } : {}),
      nativeSubagentEligible: p.nativeSubagentEligible ?? true,
      readOnly: false,
    })),
    ...(r.requiresProfiles?.length ? { requiresProfiles: r.requiresProfiles } : {}),
    ...(r.requiresSkills?.length ? { requiresSkills: r.requiresSkills } : {}),
    sharedSkills: (r.sharedSkills ?? []).map((s) => ({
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
    references: r.references ?? {},
    templates: r.templates ?? {},
    readOnly: false,
  };
}

function SuiteCard({
  selection,
  suite,
  entry,
  profileCatalog,
  mutationLocked,
  onOpenDetail,
  onStartChat,
  onEdit,
  onFork,
  onExport,
  onDelete,
}: {
  suite: SuitePackage;
  entry?: LibraryEntry | undefined;
  selection?: GallerySelection | undefined;
  profileCatalog?: readonly ProfilePackage[] | null | undefined;
  mutationLocked: boolean;
  onOpenDetail: () => void;
  onStartChat: () => void;
  onEdit?: (() => void) | undefined;
  onFork: () => void;
  onExport: () => void;
  onDelete?: (() => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const settings = useLibrarySettings();
  const executors = useHostTree((s) => s.executors);
  const activeWs = currentWs(api);
  const composerMemory = useComposerMemory(activeWs);

  const parentExecutor = useMemo<ExecutorId | null>(
    () => resolvePreviewParentExecutor({ executors, composerMemory, workspaceId: activeWs }),
    [activeWs, composerMemory, executors],
  );

  const resolvedProfiles = useMemo(() => collectResolvedSuiteProfiles(suite, profileCatalog), [profileCatalog, suite]);

  const preview = useMemo(
    () => computeLocalSuitePreview(suite, settings.capabilityRouting, executors, parentExecutor, profileCatalog),
    [executors, parentExecutor, profileCatalog, settings.capabilityRouting, suite],
  );

  const cat = suite.category ?? "delivery";
  const worktree = suite.orchestration.worktreePolicy === "parallel-writes-require-worktree";
  const hetero =
    settings.capabilityRouting.preferHeterogeneousReview !== false &&
    resolvedProfiles.some(
      (p) => Boolean(p.preferHeterogeneousFrom?.length) || inferArchetype(p.name, p.archetype) === "critic",
    );
  const humanGate =
    suite.orchestration.acceptanceGates.some((g) => g.humanApprovalRequired) ||
    suite.orchestration.delegationRules.some((r) => r.defaultGate === "human");
  const crossHost =
    suite.orchestration.mode === "cross-host-hybrid" ||
    suite.orchestration.delegationRules.some((r) => r.allowedScopes.includes("cross-host"));

  const displayTitle = suiteShortTitle(t, suite.name);
  const showSlug = displayTitle.toLowerCase() !== suite.name.toLowerCase();
  const visibleRoles = preview.roles.slice(0, 4);
  const overflowRoles = Math.max(0, preview.roles.length - visibleRoles.length);

  const policyLabels: Array<{ key: string; label: string; tone: string }> = [];
  if (worktree) policyLabels.push({ key: "wt", label: t("library.suite.policy.worktree"), tone: "ok" });
  if (hetero) policyLabels.push({ key: "het", label: t("library.suite.policy.heterogeneous"), tone: "run" });
  if (humanGate) policyLabels.push({ key: "gate", label: t("library.suite.policy.humanGate"), tone: "warn" });
  if (crossHost) policyLabels.push({ key: "host", label: t("library.suite.policy.crossHost"), tone: "muted" });

  const locMeta = localizeBuiltinSuiteMeta(suite, t);

  const openCardMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      { label: t("library.suite.gallery.details"), icon: "read", run: onOpenDetail },
      { label: t("library.suite.gallery.startNow"), icon: "spark", run: onStartChat },
      { sep: true },
    ];
    if (entry && onEdit) {
      items.push({ label: t("common.edit"), icon: "edit", disabled: mutationLocked, run: onEdit });
    }
    items.push(
      { label: t("library.suite.detail.forkEdit"), icon: "fork", disabled: mutationLocked, run: onFork },
      { label: t("library.suite.detail.exportDir"), icon: "download", run: onExport },
    );
    if (entry && onDelete) {
      items.push(
        { sep: true },
        {
          label: t("library.suite.detail.deleteCustom"),
          icon: "trash",
          danger: true,
          disabled: mutationLocked,
          run: onDelete,
        },
      );
    }
    api.overlays.menu(anchor, items, { align: "end" });
  };

  return (
    <article
      data-library-entry={entry?.id}
      data-picked={(entry && selection?.ids.has(entry.id)) || undefined}
      className="suite-card"
      data-suite={suite.name}
      data-category={cat}
    >
      <button
        type="button"
        className="suite-card-body"
        aria-pressed={selection && entry ? selection.ids.has(entry.id) : undefined}
        onClick={(e) => (selection && entry ? selection.toggle(entry.id, e.shiftKey) : onOpenDetail())}
      >
        <div className="suite-card-head">
          <span className="suite-card-tile" data-category={cat}>
            <Icon name={CATEGORY_ICON[cat]} cls="sm" />
          </span>
          <div className="suite-card-title-wrap">
            <div className="suite-card-title-row">
              <strong className="suite-card-name ell">{displayTitle}</strong>
              {entry ? <span className="orch-pill is-accent">{t("library.suite.badge.custom")}</span> : null}
              <span className="suite-card-count num">
                {t("library.suite.rolesCount", { count: preview.roles.length })}
              </span>
            </div>
            <div className="suite-card-sub">
              {showSlug ? <span className="mono">{suite.name}</span> : null}
              {showSlug ? <span aria-hidden="true">·</span> : null}
              <span>{t(`library.suite.mode.${suite.orchestration.mode}` as "library.suite.mode.worktree-fanout")}</span>
            </div>
          </div>
        </div>

        <p className="suite-card-desc">{locMeta.whenToUse || locMeta.description}</p>

        <div className="suite-flow-strip">
          {visibleRoles.map((role) => {
            const arch = role.archetype ?? inferArchetype(role.role);
            return (
              <span
                key={role.role}
                className="suite-flow-node"
                data-archetype={arch}
                title={profileDisplayTitle(t, role.role)}
              >
                <span className="suite-flow-dot" data-archetype={arch} aria-hidden="true" />
                <span className="mono">{role.role}</span>
                {role.resolvedExecutor ? (
                  <span
                    className="orch-chip-logo"
                    title={EXECUTOR_NAMES[role.resolvedExecutor] ?? role.resolvedExecutor}
                  >
                    <ExecLogo executor={role.resolvedExecutor} />
                  </span>
                ) : null}
              </span>
            );
          })}
          {overflowRoles > 0 ? <span className="suite-flow-more num">+{overflowRoles}</span> : null}
        </div>

        {policyLabels.length > 0 ? (
          <div className="suite-card-policies">
            {policyLabels.map((p) => (
              <span key={p.key} className={`suite-policy-dot is-${p.tone}`}>
                <i aria-hidden="true" />
                <span>{p.label}</span>
              </span>
            ))}
          </div>
        ) : null}
      </button>

      <div className="suite-card-foot">
        <button type="button" className="btn xs ghost" onClick={onOpenDetail}>
          <span>{t("library.suite.gallery.details")}</span>
          <Icon name="arrowR" cls="xs" />
        </button>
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
          <div className="suite-card-acts">
            <button type="button" className="btn xs lib-soft-btn" onClick={onStartChat}>
              <Icon name="spark" cls="xs" />
              <span>{t("library.suite.gallery.startNow")}</span>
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

export function SuiteGallery({
  selection,
  onMatches,
  query,
  customEntries,
  onOpenWizard,
  onOpenRouting,
  onStartChat,
  onClearQuery,
  onRemoveEntry,
}: {
  query: string;
  selection?: GallerySelection | undefined;
  onMatches?: (ids: string[]) => void;
  customEntries: readonly LibraryEntry[];
  onOpenWizard: (entry?: LibraryEntry) => void;
  onOpenRouting: () => void;
  onStartChat: (suiteName: string) => void;
  onClearQuery?: (() => void) | undefined;
  onRemoveEntry?: ((entry: LibraryEntry) => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const library = useHostTree((s) => s.library);
  const focusSuite = useUi((s) => s.filter["library:focusSuite"]);
  const mutation = useLibraryMutation(null);
  const filterBarRef = useRef<HTMLDivElement>(null);

  const [category, setCategory] = useState<"all" | SuiteCategory>("all");
  const [customOnly, setCustomOnly] = useState(false);
  const [activeDetail, setActiveDetail] = useState<{ suite: SuitePackage; entry?: LibraryEntry | undefined } | null>(
    null,
  );
  const [retainedDetail, setRetainedDetail] = useState<{
    suite: SuitePackage;
    entry?: LibraryEntry | undefined;
  } | null>(null);

  const openDetail = useCallback((next: { suite: SuitePackage; entry?: LibraryEntry | undefined }) => {
    setRetainedDetail(next);
    setActiveDetail(next);
  }, []);

  const listSuitesFn = host.client.listSuites;
  const res = useHostResource<SuitePackage[]>(
    host,
    listSuitesFn ? "library:suites" : null,
    (signal) => (listSuitesFn ? listSuitesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(listSuitesFn) },
  );
  const listProfilesFn = host.client.listProfiles;
  const profilesRes = useHostResource<ProfilePackage[]>(
    host,
    listProfilesFn ? "library:profiles" : null,
    (signal) => (listProfilesFn ? listProfilesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(listProfilesFn) },
  );

  const customPairs = useMemo(
    () =>
      customEntries
        .map((entry) => {
          const pkg = libraryEntryToSuitePackage(entry);
          return pkg ? { entry, suite: pkg } : null;
        })
        .filter((x): x is { entry: LibraryEntry; suite: SuitePackage } => x !== null),
    [customEntries],
  );

  const customNameSet = useMemo(() => new Set(customPairs.map((p) => p.suite.name)), [customPairs]);
  const builtins = useMemo(
    () => (res.data ?? []).filter((s) => s.source === "builtin" && !customNameSet.has(s.name)),
    [customNameSet, res.data],
  );

  // Reset customOnly if no custom suites remain
  useEffect(() => {
    if (customPairs.length === 0 && customOnly) {
      setCustomOnly(false);
    }
  }, [customOnly, customPairs.length]);

  // Keep open detail sheet in sync when a custom Suite updates or gets deleted
  useEffect(() => {
    if (!activeDetail?.entry) return;
    const updated = customPairs.find((p) => p.entry.id === activeDetail.entry?.id);
    if (!updated) {
      setActiveDetail(null);
    } else if (updated.entry !== activeDetail.entry) {
      openDetail({ suite: updated.suite, entry: updated.entry });
    }
  }, [activeDetail, customPairs, openDetail]);

  useEffect(() => {
    if (!focusSuite) return;
    const customHit = customPairs.find((p) => p.suite.name === focusSuite);
    const builtinHit = builtins.find((s) => s.name === focusSuite);
    const hit = customHit
      ? { suite: customHit.suite, entry: customHit.entry }
      : builtinHit
        ? { suite: builtinHit }
        : null;
    if (!hit) return;
    setCategory("all");
    setCustomOnly(false);
    openDetail(hit);
    api.ui.getState().set((s) => {
      const next = { ...s.filter };
      delete next["library:focusSuite"];
      return { filter: next };
    });
  }, [api.ui, builtins, customPairs, focusSuite, openDetail]);

  const needle = query.trim().toLowerCase();
  const matchesSearch = useCallback(
    (suite: SuitePackage) => {
      if (!needle) return true;
      const roleNames = [
        suite.orchestration.entryProfile,
        ...suite.profiles.map((p) => p.name),
        ...(suite.requiresProfiles ?? []),
        ...suite.orchestration.delegationRules.flatMap((r) => [r.fromProfile, ...r.toProfiles]),
      ].join(" ");
      const title = suiteShortTitle(t, suite.name);
      const loc = localizeBuiltinSuiteMeta(suite, t);
      return `${title} ${suite.name} ${suite.description} ${suite.whenToUse ?? ""} ${loc.description} ${loc.whenToUse ?? ""} ${suite.orchestration.mode} ${roleNames}`
        .toLowerCase()
        .includes(needle);
    },
    [needle, t],
  );

  const searchedCustom = useMemo(() => customPairs.filter((p) => matchesSearch(p.suite)), [customPairs, matchesSearch]);
  const searchedBuiltins = useMemo(() => builtins.filter(matchesSearch), [builtins, matchesSearch]);

  const categoryCounts = useMemo(() => {
    const base = customOnly
      ? searchedCustom.map((p) => p.suite)
      : [...searchedCustom.map((p) => p.suite), ...searchedBuiltins];
    const counts: Record<"all" | SuiteCategory, number> = {
      all: base.length,
      delivery: 0,
      quality: 0,
      knowledge: 0,
      "multi-host": 0,
    };
    for (const s of base) counts[s.category ?? "delivery"]++;
    return counts;
  }, [customOnly, searchedBuiltins, searchedCustom]);

  const matchedCustom = useMemo(
    () =>
      category === "all" ? searchedCustom : searchedCustom.filter((p) => (p.suite.category ?? "delivery") === category),
    [category, searchedCustom],
  );
  useEffect(() => onMatches?.(matchedCustom.map((p) => p.entry.id)), [matchedCustom, onMatches]);
  const filteredCustom = selection?.only ? customPairs.filter((p) => selection.ids.has(p.entry.id)) : matchedCustom;
  const filteredBuiltins = useMemo(
    () =>
      customOnly
        ? []
        : category === "all"
          ? searchedBuiltins
          : searchedBuiltins.filter((s) => (s.category ?? "delivery") === category),
    [category, customOnly, searchedBuiltins],
  );

  const { fade: filterFade, onScroll: onFilterScroll } = useHorizontalFade(filterBarRef, [
    categoryCounts,
    customPairs.length,
  ]);

  const forkSuite = async (pkg: SuitePackage) => {
    const existingNames = new Set(library.filter((e) => e.resource.kind === "suite").map((e) => e.resource.name));
    let candidate = `${pkg.name}-custom`;
    let n = 2;
    while (existingNames.has(candidate)) {
      candidate = `${pkg.name}-custom-${n++}`;
    }
    const ok = await mutation.perform({
      type: "library.add",
      commandId: newCommandId(),
      resource: suitePackageToLibraryResource(pkg, candidate),
    });
    if (ok) {
      api.overlays.toast(candidate, { kind: "ok" });
      setActiveDetail(null);
      const created = host.getState().library.find((e) => e.resource.kind === "suite" && e.resource.name === candidate);
      if (created) onOpenWizard(created);
    }
  };

  const exportSuite = async (pkg: SuitePackage, entry?: LibraryEntry) => {
    if (entry && host.client.libraryPackageExport) {
      const outDir = await promptPathDialog(overlays, {
        title: t("library.suite.detail.exportDir"),
        label: t("library.skill.exportPkg"),
        placeholder: `/tmp/${pkg.name}`,
        okLabel: t("library.skill.exportPkg"),
        cancelLabel: t("common.cancel"),
      });
      if (!outDir) return;
      try {
        const out = await host.client.libraryPackageExport(entry.id, outDir);
        api.overlays.toast(`${t("library.skill.exported")}: ${out.path}`, { kind: "ok" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return;
    }
    if (host.client.libraryPackageExportCatalog) {
      const outDir = await promptPathDialog(overlays, {
        title: t("library.suite.detail.exportDir"),
        label: t("library.skill.exportPkg"),
        placeholder: `/tmp/${pkg.name}`,
        okLabel: t("library.skill.exportPkg"),
        cancelLabel: t("common.cancel"),
      });
      if (!outDir) return;
      try {
        const out = await host.client.libraryPackageExportCatalog({
          kind: "suite",
          name: pkg.name,
          outDir,
        });
        api.overlays.toast(`${t("library.skill.exported")}: ${out.path}`, { kind: "ok" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return;
    }
    void saveClientFile(
      {
        filename: `${pkg.name}.suite.json`,
        text: JSON.stringify(entry ? entry.resource : pkg, null, 2),
        mimeType: "application/json;charset=utf-8",
      },
      api.platform,
    );
    api.overlays.toast(t("library.skill.exported"), { kind: "ok" });
  };

  const handleDeleteSuite = async (entry: LibraryEntry) => {
    if (onRemoveEntry) {
      setActiveDetail((cur) => (cur?.entry?.id === entry.id ? null : cur));
      onRemoveEntry(entry);
      return;
    }
    const confirmed = await overlays.confirm({
      title: t("library.suite.detail.deleteCustom"),
      body: entry.resource.name,
      ok: t("library.remove"),
      danger: true,
    });
    if (!confirmed) return;
    const ok = await mutation.perform({
      type: "library.remove",
      commandId: newCommandId(),
      entryId: entry.id,
      revision: entry.revision,
    });
    if (ok) {
      setActiveDetail((cur) => (cur?.entry?.id === entry.id ? null : cur));
    }
  };

  const showSkeleton = res.loading && !res.data && customPairs.length === 0;

  return (
    <div className="suite-gallery-wrap">
      <CapabilityRoutingStrip onOpenRouting={onOpenRouting} />

      <div
        ref={filterBarRef}
        className="prof-filter-bar"
        data-fade-left={filterFade.left ? "true" : undefined}
        data-fade-right={filterFade.right ? "true" : undefined}
        onScroll={onFilterScroll}
      >
        <div className="prof-filter-tabs" role="tablist" aria-label={t("library.suite.gallery.title")}>
          {(["all", ...SUITE_CATEGORIES] as const).map((cat) => {
            if (cat !== "all" && categoryCounts[cat] === 0 && category !== cat && !showSkeleton) return null;
            const active = category === cat;
            return (
              <button
                key={cat}
                type="button"
                role="tab"
                aria-selected={active}
                className={`prof-filter-pill${active ? " is-on" : ""}`}
                onClick={() => setCategory(cat)}
              >
                {cat !== "all" ? <Icon name={CATEGORY_ICON[cat]} cls="xs" /> : null}
                <span>{t(`library.suite.cat.${cat}`)}</span>
                <span className="prof-filter-count num">{categoryCounts[cat]}</span>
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
        <div className="suite-gallery" aria-busy="true">
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="suite-card is-skeleton" aria-hidden="true" />
          ))}
        </div>
      ) : null}

      {filteredCustom.length > 0 ? (
        <section className="prof-section">
          <div className="lib-subhead">
            <h2>{t("library.suite.customTitle")}</h2>
            <span className="orch-pill is-muted num">{filteredCustom.length}</span>
          </div>
          <div className="suite-gallery">
            {filteredCustom.map(({ suite, entry }) => (
              <SuiteCard
                key={entry.id}
                selection={selection}
                suite={suite}
                entry={entry}
                profileCatalog={profilesRes.data}
                mutationLocked={mutation.locked}
                onStartChat={() => onStartChat(suite.name)}
                onOpenDetail={() => openDetail({ suite, entry })}
                onEdit={() => onOpenWizard(entry)}
                onFork={() => void forkSuite(suite)}
                onExport={() => void exportSuite(suite, entry)}
                onDelete={() => void handleDeleteSuite(entry)}
              />
            ))}
          </div>
        </section>
      ) : null}

      {!selection && filteredBuiltins.length > 0 ? (
        <section className="prof-section">
          {filteredCustom.length > 0 ? (
            <div className="lib-subhead">
              <h2>{t("library.suite.badge.builtin")}</h2>
              <span className="orch-pill is-muted num">{filteredBuiltins.length}</span>
            </div>
          ) : null}
          <div className="suite-gallery">
            {filteredBuiltins.map((suite) => (
              <SuiteCard
                key={suite.name}
                suite={suite}
                profileCatalog={profilesRes.data}
                mutationLocked={mutation.locked}
                onStartChat={() => onStartChat(suite.name)}
                onOpenDetail={() => openDetail({ suite })}
                onFork={() => void forkSuite(suite)}
                onExport={() => void exportSuite(suite)}
              />
            ))}
          </div>
        </section>
      ) : null}

      {selection && !filteredCustom.length ? <p className="empty-note">{t("library.noMatches")}</p> : null}
      {!selection && filteredCustom.length === 0 && filteredBuiltins.length === 0 && !res.loading ? (
        <EmptyState
          surface="doc"
          scene={needle ? "search" : "library"}
          title={
            customOnly && customPairs.length === 0
              ? t("library.suite.gallery.empty")
              : t("library.suite.gallery.emptySearch")
          }
          actions={
            customOnly && customPairs.length === 0 ? (
              <button type="button" className="btn sm primary" onClick={() => onOpenWizard()}>
                <Icon name="plus" cls="xs" />
                <span>{t("library.suite.gallery.newSuite")}</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setCategory("all");
                  setCustomOnly(false);
                  onClearQuery?.();
                }}
              >
                {t("library.suite.gallery.clearFilter")}
              </button>
            )
          }
        />
      ) : null}

      {retainedDetail ? (
        <SuiteDetailSheet
          open={Boolean(activeDetail)}
          suite={retainedDetail.suite}
          entry={retainedDetail.entry}
          onClose={() => setActiveDetail(null)}
          onExited={() => setRetainedDetail(null)}
          onStartChat={onStartChat}
          onFork={(pkg) => void forkSuite(pkg)}
          onEdit={(entry) => onOpenWizard(entry)}
          onDelete={(entry) => void handleDeleteSuite(entry)}
        />
      ) : null}
    </div>
  );
}
