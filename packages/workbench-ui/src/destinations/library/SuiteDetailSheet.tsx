import { newCommandId } from "@ramulus/client";
import {
  type CapabilityRoutingSettings,
  type CapabilitySlotBinding,
  type ExecutorId,
  type ExecutorInfo,
  type LibraryEntry,
  type ProfilePackage,
  type RoutingSource,
  type SuitePackage,
  type SuitePreview,
  type SuitePreviewRole,
  sortByExecutorOrder,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useComposerMemory } from "../../model/host-composer-memory.ts";
import { useHostResource } from "../../model/use-host-resource.ts";
import { copyClientText, saveClientFile } from "../../platform-io.ts";
import { draftKey } from "../../shell/api.ts";
import { useFormTier, useShell } from "../../shell/context.ts";
import { rawExecutorKey } from "../../state/permissions.ts";
import { composerOf } from "../../state/ui-store.ts";
import { BottomSheet } from "../../ui/BottomSheet.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { usePresence } from "../../ui/use-presence.ts";
import { currentWs } from "../../workbench/actions.tsx";
import { suiteShortTitle } from "../../workbench/DraftOrchPickers.tsx";
import { prefersReducedMotion } from "../../workbench/use-smooth-stream.ts";
import { localizeBuiltinProfileMeta, localizeBuiltinSuiteMeta } from "./builtin-l10n.ts";
import {
  ARCHETYPE_ICON,
  CATEGORY_ICON,
  getOrderedExternalExecutors,
  inferArchetype,
  isDisconnectedBuiltInExecutor,
  profileDisplayTitle,
  resolvePreviewParentExecutor,
  SuiteMiniTopology,
  useDialogFocusTrap,
} from "./SuiteMiniTopology.tsx";
import { EXECUTOR_NAMES, estimateTokens, promptPathDialog, useLibraryMutation, useLibrarySettings } from "./shared.tsx";

export function collectResolvedSuiteProfiles(
  suite: SuitePackage,
  profileCatalog?: readonly ProfilePackage[] | null,
): ProfilePackage[] {
  const catalogByName = new Map<string, ProfilePackage>();
  for (const p of profileCatalog ?? []) {
    if (!catalogByName.has(p.name) || p.source === "library") {
      catalogByName.set(p.name, p);
    }
  }
  const bundledByName = new Map<string, ProfilePackage>(suite.profiles.map((p) => [p.name, p]));
  const collected = new Map<string, ProfilePackage>();
  const ordered: ProfilePackage[] = [];

  const add = (slug: string | undefined): boolean => {
    if (!slug || collected.has(slug)) return false;
    const found = bundledByName.get(slug) ?? catalogByName.get(slug);
    const resolved: ProfilePackage = found ?? {
      kind: "profile",
      name: slug,
      source: "builtin",
      version: "1.0.0",
      digest: `sha256:${"0".repeat(64)}`,
      description: slug,
      category: suite.category ?? "delivery",
      entryMarkdown: "",
      references: {},
      bundledSkills: [],
      bundledMcp: [],
      optionalLibrarySkills: [],
      optionalLibraryMcp: [],
      access: "workspace",
      archetype: inferArchetype(slug),
      nativeSubagentEligible: slug !== suite.orchestration.entryProfile,
      readOnly: true,
    };
    collected.set(slug, resolved);
    ordered.push(resolved);
    return true;
  };

  const queue: string[] = [];
  if (add(suite.orchestration.entryProfile)) queue.push(suite.orchestration.entryProfile);
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    for (const rule of suite.orchestration.delegationRules) {
      if (rule.fromProfile !== cur) continue;
      for (const target of rule.toProfiles) {
        if (add(target)) queue.push(target);
      }
    }
  }
  for (const p of suite.profiles) add(p.name);
  for (const req of suite.requiresProfiles ?? []) add(req);
  for (const rule of suite.orchestration.delegationRules) {
    add(rule.fromProfile);
    for (const target of rule.toProfiles) add(target);
  }
  for (const gate of suite.orchestration.acceptanceGates) {
    if (gate.requiredProfile) add(gate.requiredProfile);
  }
  return ordered;
}

export function computeLocalSuitePreview(
  suite: SuitePackage,
  capabilityRouting: CapabilityRoutingSettings,
  executors: readonly ExecutorInfo[],
  parentExecutor: ExecutorId | null,
  profileCatalog?: readonly ProfilePackage[] | null,
): SuitePreview {
  const resolvedSuiteProfiles = collectResolvedSuiteProfiles(suite, profileCatalog);
  const externalExecutors = executors.filter((e) => !isDisconnectedBuiltInExecutor(e));
  const readySet = new Set<ExecutorId>(
    externalExecutors
      .filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial")
      .map((e) => (rawExecutorKey(e.id) ?? e.id) as ExecutorId),
  );
  const orderedReady = sortByExecutorOrder(
    externalExecutors.filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial"),
  ).map((e) => (rawExecutorKey(e.id) ?? e.id) as ExecutorId);
  const normalizedParent =
    parentExecutor && rawExecutorKey(parentExecutor) !== "ramulus"
      ? ((rawExecutorKey(parentExecutor) ?? parentExecutor) as ExecutorId)
      : null;
  const firstReady = orderedReady[0] ?? normalizedParent ?? null;

  const isUsable = (id: ExecutorId | null | undefined): id is ExecutorId => {
    if (!id) return false;
    const raw = (rawExecutorKey(id) ?? id) as ExecutorId;
    return raw !== ("ramulus" as ExecutorId) && readySet.has(raw);
  };

  const roles: SuitePreviewRole[] = [];
  const resolvedByRole = new Map<string, ExecutorId | null>();
  const entrySlug = suite.orchestration.entryProfile;
  const routingEnabled = capabilityRouting.enabled !== false;
  const heteroEnabled = routingEnabled && capabilityRouting.preferHeterogeneousReview !== false;

  const isDeferredCritic = (p: ProfilePackage): boolean =>
    Boolean(p.preferHeterogeneousFrom?.length || (heteroEnabled && inferArchetype(p.name, p.archetype) === "critic"));

  const entryProfiles = resolvedSuiteProfiles.filter((p) => p.name === entrySlug);
  const nonEntryProfiles = resolvedSuiteProfiles.filter((p) => p.name !== entrySlug);
  const pass1 = nonEntryProfiles.filter((p) => !isDeferredCritic(p));
  const pass2 = nonEntryProfiles.filter((p) => isDeferredCritic(p));

  const byRole = new Map<string, SuitePreviewRole>();

  for (const p of [...entryProfiles, ...pass1, ...pass2]) {
    const isEntry = p.name === entrySlug;
    const archetype = inferArchetype(p.name, p.archetype);
    const override = routingEnabled ? capabilityRouting.suiteOverrides?.[suite.name]?.[p.name] : undefined;
    const slot = routingEnabled ? capabilityRouting.slots?.[archetype] : undefined;
    const entryPreview = isEntry ? undefined : byRole.get(entrySlug);
    const inheritedParentExec: ExecutorId | null = isEntry
      ? normalizedParent
      : (entryPreview?.resolvedExecutor ?? normalizedParent);

    let resolvedExecutor: ExecutorId | null = null;
    let resolvedModel: string | null = null;
    let resolvedEffort: string | null = null;
    let routingSource: RoutingSource = "inherited";
    let routingReason = "";
    let heterogeneousWith: string | null = null;
    let degradedReason: string | null = null;

    if (override?.executor) {
      if (isUsable(override.executor)) {
        resolvedExecutor = override.executor;
        resolvedModel = override.model ?? null;
        resolvedEffort = override.effort ?? null;
        routingSource = "suite-override";
        routingReason = `${suite.name}/${p.name}`;
      } else {
        degradedReason = override.executor;
        if (override.fallback === "any-ready" && firstReady) {
          resolvedExecutor = firstReady;
          routingSource = "degraded-fallback";
        }
      }
    }

    if (!resolvedExecutor && p.executor) {
      if (isUsable(p.executor)) {
        resolvedExecutor = p.executor;
        const overrideMatches = !override?.executor || override.executor === p.executor;
        resolvedModel = (overrideMatches ? override?.model : null) ?? p.model ?? null;
        resolvedEffort = (overrideMatches ? override?.effort : null) ?? p.effort ?? null;
        routingSource = "profile";
        routingReason = p.name;
      } else if (!degradedReason) {
        degradedReason = p.executor;
      }
    }

    if (!resolvedExecutor && slot?.executor) {
      if (isUsable(slot.executor)) {
        resolvedExecutor = slot.executor;
        const overrideMatches = !override?.executor || override.executor === slot.executor;
        resolvedModel = (overrideMatches ? override?.model : null) ?? slot.model ?? null;
        resolvedEffort = (overrideMatches ? override?.effort : null) ?? slot.effort ?? null;
        routingSource = "capability-slot";
        routingReason = archetype;
      } else {
        if (!degradedReason) degradedReason = slot.executor;
        if (slot.fallback === "any-ready" && firstReady) {
          resolvedExecutor = firstReady;
          routingSource = "degraded-fallback";
        }
      }
    }

    if (!resolvedExecutor && !isEntry && heteroEnabled) {
      const avoidTargets =
        p.preferHeterogeneousFrom && p.preferHeterogeneousFrom.length > 0
          ? p.preferHeterogeneousFrom
          : archetype === "critic"
            ? resolvedSuiteProfiles
                .filter((up) => inferArchetype(up.name, up.archetype) === "builder")
                .map((up) => up.name)
            : [];
      const avoidExecutors = new Set<ExecutorId>();
      let matchedTarget: string | null = null;
      for (const target of avoidTargets) {
        const exec = resolvedByRole.get(target);
        if (exec) {
          avoidExecutors.add(exec);
          if (!matchedTarget) matchedTarget = target;
        }
      }
      const fallbackExec = inheritedParentExec ?? firstReady;
      if (fallbackExec && avoidExecutors.has(fallbackExec)) {
        const alt = orderedReady.find((id) => !avoidExecutors.has(id));
        if (alt) {
          resolvedExecutor = alt;
          routingSource = degradedReason ? "degraded-fallback" : "heterogeneous-review";
          heterogeneousWith = matchedTarget;
          routingReason = matchedTarget ?? archetype;
        }
      }
    }

    if (!resolvedExecutor) {
      resolvedExecutor = inheritedParentExec && isUsable(inheritedParentExec) ? inheritedParentExec : firstReady;
      const canUseOverrideModel = Boolean(override && !override.executor);
      const canUseSlotModel = Boolean(slot && !slot.executor);
      const canUseProfileModel = Boolean(!p.executor);
      if (!degradedReason) {
        resolvedModel =
          (canUseOverrideModel ? override?.model : null) ??
          (canUseSlotModel ? slot?.model : null) ??
          (canUseProfileModel ? p.model : null) ??
          (!isEntry && entryPreview?.resolvedExecutor === resolvedExecutor ? entryPreview.resolvedModel : null) ??
          null;
        resolvedEffort =
          (canUseOverrideModel ? override?.effort : null) ??
          (canUseSlotModel ? slot?.effort : null) ??
          (canUseProfileModel ? p.effort : null) ??
          (!isEntry && entryPreview?.resolvedExecutor === resolvedExecutor ? entryPreview.resolvedEffort : null) ??
          null;
      }
      routingSource = degradedReason
        ? "degraded-fallback"
        : canUseOverrideModel && (override?.model || override?.effort)
          ? "suite-override"
          : "inherited";
      routingReason = resolvedExecutor ?? "";
      if (!resolvedExecutor && !degradedReason) {
        degradedReason = "none";
      }
    }

    resolvedByRole.set(p.name, resolvedExecutor);
    byRole.set(p.name, {
      role: p.name,
      description: p.description,
      access: p.access ?? "workspace",
      archetype: p.archetype ?? archetype,
      isEntry: p.name === suite.orchestration.entryProfile,
      resolvedExecutor,
      resolvedModel,
      resolvedEffort,
      routingSource,
      routingReason,
      heterogeneousWith,
      degradedReason,
      ready: Boolean(resolvedExecutor && isUsable(resolvedExecutor)),
      requiredHostTags: p.requiredHostTags ?? [],
    });
  }

  for (const p of resolvedSuiteProfiles) {
    const row = byRole.get(p.name);
    if (row) roles.push(row);
  }

  return {
    suite: suite.name,
    category: suite.category ?? "delivery",
    mode: suite.orchestration.mode,
    entryProfile: suite.orchestration.entryProfile,
    workspaceId: null,
    parentExecutor: normalizedParent,
    readyExecutorCount: readySet.size,
    roles,
  };
}

function RoleOverridePopover({
  suiteName,
  roleName,
  currentOverride,
  executors,
  onSelect,
  onClear,
  close,
}: {
  suiteName: string;
  roleName: string;
  currentOverride: CapabilitySlotBinding | undefined;
  executors: readonly ExecutorInfo[];
  onSelect: (executor: ExecutorId) => void;
  onClear: () => void;
  close: () => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState("");
  const orderedExecutors = useMemo(() => getOrderedExternalExecutors(executors, true), [executors]);
  const filteredExecutors = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return orderedExecutors;
    return orderedExecutors.filter((ex) => `${ex.name} ${ex.id}`.toLowerCase().includes(q));
  }, [filter, orderedExecutors]);

  return (
    <div className="op-view">
      <div className="op-head">
        <h3>
          {suiteShortTitle(t, suiteName)} · {profileDisplayTitle(t, roleName)}
        </h3>
      </div>
      {currentOverride ? (
        <button
          type="button"
          className="op-reset-banner"
          onClick={() => {
            onClear();
            close();
          }}
        >
          <Icon name="reset" cls="xs" />
          <span>{t("library.suite.detail.resetRoleOverride")}</span>
        </button>
      ) : null}
      {orderedExecutors.length > 8 ? (
        <div className="suite-override-search">
          <input
            type="search"
            className="input sm"
            placeholder={t("library.filter")}
            aria-label={t("library.filter")}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      ) : null}
      <div className="op-list" role="menu">
        {filteredExecutors.map((ex) => {
          const selected = currentOverride?.executor === ex.id;
          return (
            <button
              key={ex.id}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              className="mi opt op-row"
              onClick={() => {
                onSelect(ex.id);
                close();
              }}
            >
              <span className="op-tile">
                <ExecLogo executor={ex.id} />
              </span>
              <span className="op-main">
                <span className="op-row-top">
                  <b>{ex.name}</b>
                  <span className={`orch-pill ${ex.ready ? "is-ok" : "is-muted"}`}>
                    {ex.ready ? t("library.routing.statusReady") : t("library.routing.statusUnavailable")}
                  </span>
                </span>
              </span>
              {selected ? (
                <span className="op-trail">
                  <Icon name="check" cls="xs ck" />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function countLines(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\r?\n/).length;
}

export function SuiteDetailSheet({
  open = true,
  suite,
  entry,
  preview: previewProp,
  onClose,
  onExited,
  onStartChat,
  onFork,
  onEdit,
  onDelete,
}: {
  open?: boolean | undefined;
  suite: SuitePackage;
  entry?: LibraryEntry | undefined;
  preview?: SuitePreview | null;
  onClose: () => void;
  onExited?: (() => void) | undefined;
  onStartChat: (suiteName: string) => void;
  onFork: (suite: SuitePackage) => void;
  onEdit?: (entry: LibraryEntry) => void;
  onDelete?: ((entry: LibraryEntry) => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const isMobile = useFormTier() === "mobile";
  const settings = useLibrarySettings();
  const executors = useHostTree((s) => s.executors);
  const mutation = useLibraryMutation(null);
  const [selectedRole, setSelectedRole] = useState<string | null>(suite.orchestration.entryProfile);
  const sheetRef = useRef<HTMLDivElement>(null);

  const presence = usePresence(open, isMobile ? 260 : 160);

  useEffect(() => {
    if (!open && !presence.mounted) {
      onExited?.();
    }
  }, [onExited, open, presence.mounted]);

  useDialogFocusTrap(!isMobile && open, sheetRef, onClose, () => api.overlays.hasOverlay());

  const routingHash = useMemo(() => JSON.stringify(settings.capabilityRouting), [settings.capabilityRouting]);
  const activeWs = currentWs(api);
  const composerMemory = useComposerMemory(activeWs);
  const parentExecutor = useMemo<ExecutorId | null>(
    () => resolvePreviewParentExecutor({ executors, composerMemory, workspaceId: activeWs }),
    [activeWs, composerMemory, executors],
  );
  const previewSuiteFn = host.client.previewSuite;
  const previewKey = previewSuiteFn
    ? `suite:preview:${suite.name}:${activeWs ?? "global"}:${parentExecutor ?? "auto"}:${entry?.revision ?? "builtin"}:${routingHash}`
    : null;

  const previewRes = useHostResource<SuitePreview>(
    host,
    previewKey,
    (signal) =>
      previewSuiteFn
        ? previewSuiteFn(
            suite.name,
            {
              ...(activeWs ? { workspaceId: activeWs } : {}),
              ...(parentExecutor ? { parentExecutor } : {}),
            },
            signal,
          )
        : Promise.reject(new Error("Suite preview unavailable")),
    { staleTimeMs: 15_000, tags: ["library:suites"], enabled: Boolean(previewSuiteFn) },
  );

  const listProfilesFn = host.client.listProfiles;
  const profilesRes = useHostResource<ProfilePackage[]>(
    host,
    listProfilesFn ? "library:profiles" : null,
    (signal) => (listProfilesFn ? listProfilesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(listProfilesFn) },
  );

  const resolvedProfiles = useMemo(
    () => collectResolvedSuiteProfiles(suite, profilesRes.data),
    [profilesRes.data, suite],
  );

  const profileByName = useMemo(() => {
    const map = new Map<string, ProfilePackage>();
    for (const p of resolvedProfiles) map.set(p.name, p);
    return map;
  }, [resolvedProfiles]);

  const effectivePreview = useMemo(() => {
    if (previewProp) return previewProp;
    if (previewRes.data) return previewRes.data;
    return computeLocalSuitePreview(suite, settings.capabilityRouting, executors, parentExecutor, profilesRes.data);
  }, [executors, parentExecutor, previewProp, previewRes.data, profilesRes.data, settings.capabilityRouting, suite]);

  useEffect(() => {
    setSelectedRole(suite.orchestration.entryProfile);
  }, [suite.orchestration.entryProfile]);

  const saveSuiteOverride = useCallback(
    async (roleName: string, binding: CapabilitySlotBinding | null) => {
      const prevRouting = settings.capabilityRouting;
      const prevForSuite = { ...(prevRouting.suiteOverrides?.[suite.name] ?? {}) };
      if (binding) {
        prevForSuite[roleName] = binding;
      } else {
        delete prevForSuite[roleName];
      }
      const nextSuiteOverrides = { ...(prevRouting.suiteOverrides ?? {}) };
      if (Object.keys(prevForSuite).length > 0) {
        nextSuiteOverrides[suite.name] = prevForSuite;
      } else {
        delete nextSuiteOverrides[suite.name];
      }
      const ok = await mutation.perform({
        type: "library.settings.update",
        commandId: newCommandId(),
        settings: {
          ...settings,
          capabilityRouting: {
            ...prevRouting,
            suiteOverrides: nextSuiteOverrides,
          },
        },
      });
      if (ok) {
        api.overlays.toast(t("library.routing.saved"), { kind: "ok" });
        void previewRes.refresh(true);
      }
    },
    [api.overlays, mutation, previewRes, settings, suite.name, t],
  );

  const openRoleOverride = (anchor: HTMLElement, roleName: string) => {
    const current = settings.capabilityRouting.suiteOverrides?.[suite.name]?.[roleName];
    overlays.popover(
      anchor,
      (close) => (
        <RoleOverridePopover
          suiteName={suite.name}
          roleName={roleName}
          currentOverride={current}
          executors={executors}
          onSelect={(executor) => {
            const changedExecutor = current?.executor !== executor;
            void saveSuiteOverride(roleName, {
              executor,
              model: changedExecutor ? null : (current?.model ?? null),
              effort: changedExecutor ? null : (current?.effort ?? null),
              fallback: current?.fallback ?? "inherit",
            });
          }}
          onClear={() => void saveSuiteOverride(roleName, null)}
          close={close}
        />
      ),
      { cls: "orch-pop", align: "end" },
    );
  };

  const allProfilesForTopo = useMemo(
    () =>
      resolvedProfiles.map((p) => ({
        name: p.name,
        archetype: p.archetype ?? inferArchetype(p.name),
      })),
    [resolvedProfiles],
  );

  const sharedSkillNames = useMemo(() => {
    const set = new Set<string>();
    for (const s of suite.sharedSkills ?? []) set.add(s.name);
    for (const s of suite.requiresSkills ?? []) set.add(s);
    for (const p of resolvedProfiles) {
      for (const s of p.bundledSkills ?? []) set.add(s.name);
      for (const s of p.optionalLibrarySkills ?? []) set.add(s);
    }
    return [...set];
  }, [resolvedProfiles, suite.requiresSkills, suite.sharedSkills]);

  const composedProfileNames = useMemo(() => {
    const bundled = new Set(suite.profiles.map((p) => p.name));
    return resolvedProfiles.filter((p) => !bundled.has(p.name)).map((p) => p.name);
  }, [resolvedProfiles, suite.profiles]);

  const templateEntries = useMemo(
    () => [
      ...Object.entries(suite.templates ?? {}).map(([k, v]) => ({ label: `templates/${k}`, text: v })),
      ...Object.entries(suite.references ?? {}).map(([k, v]) => ({ label: `references/${k}`, text: v })),
    ],
    [suite.references, suite.templates],
  );

  const suitePromptTokens = useMemo(
    () => (suite.entryMarkdown?.trim() ? estimateTokens(suite.entryMarkdown) : 0),
    [suite.entryMarkdown],
  );
  const suitePromptLines = useMemo(() => countLines(suite.entryMarkdown ?? ""), [suite.entryMarkdown]);

  const policyFlags = useMemo(() => {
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
    return { worktree, hetero, humanGate, crossHost };
  }, [resolvedProfiles, settings.capabilityRouting.preferHeterogeneousReview, suite]);

  const startWithStarter = (prompt: string) => {
    const ws = currentWs(api);
    if (ws) {
      const key = draftKey(ws);
      api.ui.getState().set((s) => ({
        drafts: { ...s.drafts, [key]: prompt },
        comp: {
          ...s.comp,
          [key]: {
            ...composerOf(s, key),
            workspaceId: ws,
            suite: suite.name,
            profile: null,
            orchTouched: true,
          },
        },
      }));
      api.openTab(key, { dest: "workbench" });
    } else {
      onStartChat(suite.name);
    }
    onClose();
  };

  const handleExport = async (bundleDependencies = false) => {
    if (entry && host.client.libraryPackageExport) {
      const outDir = await promptPathDialog(overlays, {
        title: t(bundleDependencies ? "library.suite.detail.exportBundled" : "library.suite.detail.exportDir"),
        label: t("library.skill.exportPkg"),
        placeholder: `/tmp/${suite.name}`,
        okLabel: t("library.skill.exportPkg"),
        cancelLabel: t("common.cancel"),
      });
      if (!outDir) return;
      try {
        const res = await host.client.libraryPackageExport(entry.id, outDir, { bundleDependencies });
        api.overlays.toast(`${t("library.skill.exported")}: ${res.path}`, { kind: "ok" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return;
    }
    if (host.client.libraryPackageExportCatalog) {
      const outDir = await promptPathDialog(overlays, {
        title: t(bundleDependencies ? "library.suite.detail.exportBundled" : "library.suite.detail.exportDir"),
        label: t("library.skill.exportPkg"),
        placeholder: `/tmp/${suite.name}`,
        okLabel: t("library.skill.exportPkg"),
        cancelLabel: t("common.cancel"),
      });
      if (!outDir) return;
      try {
        const res = await host.client.libraryPackageExportCatalog({
          kind: "suite",
          name: suite.name,
          outDir,
          bundleDependencies,
        });
        api.overlays.toast(`${t("library.skill.exported")}: ${res.path}`, { kind: "ok" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return;
    }
    void saveClientFile(
      {
        filename: `${suite.name}.suite.json`,
        text: JSON.stringify(entry ? entry.resource : suite, null, 2),
        mimeType: "application/json;charset=utf-8",
      },
      api.platform,
    );
    api.overlays.toast(t("library.skill.exported"), { kind: "ok" });
  };

  const openFooterMenu = (anchor: HTMLElement) => {
    const canExportDir = Boolean(
      host.client.libraryPackageExportCatalog || (entry && host.client.libraryPackageExport),
    );
    const items: MenuItem[] = [
      {
        label: t(canExportDir ? "library.suite.detail.exportDir" : "library.suite.detail.exportJson"),
        icon: "download",
        run: () => void handleExport(false),
      },
    ];
    if (canExportDir && composedProfileNames.length > 0) {
      items.push({
        label: t("library.suite.detail.exportBundled"),
        icon: "download",
        run: () => void handleExport(true),
      });
    }
    if (entry) {
      items.push({
        label: t("library.suite.detail.forkEdit"),
        icon: "fork",
        disabled: mutation.locked,
        run: () => onFork(suite),
      });
    }
    if (entry && onDelete) {
      items.push(
        { sep: true },
        {
          label: t("library.suite.detail.deleteCustom"),
          icon: "trash",
          danger: true,
          disabled: mutation.locked,
          run: () => onDelete(entry),
        },
      );
    }
    overlays.menu(anchor, items, { align: "start" });
  };

  const cat = suite.category ?? "delivery";
  const displayTitle = suiteShortTitle(t, suite.name);
  const showSlug = displayTitle.toLowerCase() !== suite.name.toLowerCase();
  const rosterRefs = useRef(new Map<string, HTMLDivElement>());

  const handleSelectTopologyRole = useCallback((role: string) => {
    setSelectedRole(role);
    rosterRefs.current.get(role)?.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "nearest",
    });
  }, []);

  const headerContent = (
    <div className="suite-detail-head">
      <span className="suite-card-tile" data-category={cat}>
        <Icon name={CATEGORY_ICON[cat]} cls="sm" />
      </span>
      <div className="suite-detail-head-copy">
        <div className="orch-title-row">
          <strong className="suite-detail-title">{displayTitle}</strong>
          {showSlug ? <span className="suite-detail-slug mono">{suite.name}</span> : null}
          {entry ? <span className="orch-pill is-accent">{t("library.suite.badge.custom")}</span> : null}
        </div>
        <small className="suite-detail-sub">
          <span>{t(`library.suite.mode.${suite.orchestration.mode}` as "library.suite.mode.worktree-fanout")}</span>
          <span aria-hidden="true">·</span>
          <span>{t(`library.suite.cat.${cat}`)}</span>
        </small>
      </div>
      {!isMobile ? (
        <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
          <Icon name="x" cls="xs" />
        </button>
      ) : null}
    </div>
  );

  const locMeta = localizeBuiltinSuiteMeta(suite, t);
  const bodyContent = (
    <div className="suite-detail-body">
      <div className="suite-detail-sec">
        <p className="suite-detail-desc">{locMeta.description}</p>
        {locMeta.whenToUse ? (
          <div className="suite-detail-when">
            <span className="dim">{t("library.suite.detail.whenToUse")}:</span> <span>{locMeta.whenToUse}</span>
          </div>
        ) : null}
        {Object.values(policyFlags).some(Boolean) ? (
          <div className="suite-detail-policies">
            {policyFlags.worktree ? (
              <span className="orch-pill is-ok">{t("library.suite.policy.worktree")}</span>
            ) : null}
            {policyFlags.hetero ? (
              <span className="orch-pill is-run">{t("library.suite.policy.heterogeneous")}</span>
            ) : null}
            {policyFlags.humanGate ? (
              <span className="orch-pill is-warn">{t("library.suite.policy.humanGate")}</span>
            ) : null}
            {policyFlags.crossHost ? (
              <span className="orch-pill is-muted">{t("library.suite.policy.crossHost")}</span>
            ) : null}
          </div>
        ) : null}
      </div>

      {locMeta.starters && locMeta.starters.length > 0 ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.suite.detail.starters")}</strong>
          </div>
          <div className="suite-detail-starters">
            {locMeta.starters.map((st) => (
              <button
                key={st.label}
                type="button"
                className="suite-detail-starter-btn"
                onClick={() => startWithStarter(st.prompt)}
              >
                <Icon name="spark" cls="xs" />
                <span className="suite-starter-copy">
                  <b>{st.label}</b>
                  <small className="ell">{st.prompt}</small>
                </span>
                <Icon name="arrowR" cls="xs" />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="suite-detail-sec">
        <div className="lib-subhead">
          <strong>{t("library.suite.detail.topology")}</strong>
        </div>
        <SuiteMiniTopology
          orchestration={suite.orchestration}
          profiles={allProfilesForTopo}
          rolePreviews={effectivePreview.roles}
          selectedRole={selectedRole}
          onSelectRole={handleSelectTopologyRole}
          onOverrideRole={mutation.locked ? undefined : openRoleOverride}
        />
      </div>

      <div className="suite-detail-sec">
        <div className="lib-subhead">
          <strong>{t("library.suite.detail.liveRoster")}</strong>
          <small className="dim">{t("library.suite.detail.liveRosterHint")}</small>
        </div>
        <div className="suite-roster-list">
          {effectivePreview.roles.map((role) => {
            const arch = role.archetype ?? inferArchetype(role.role);
            const isSelected = selectedRole === role.role;
            const hasOverride = Boolean(settings.capabilityRouting.suiteOverrides?.[suite.name]?.[role.role]);
            const archLabel = t(`library.archetype.${arch}` as "library.archetype.planner");
            const roleProf = profileByName.get(role.role);
            const roleTitle = profileDisplayTitle(t, role.role);
            const showRoleSlug = roleTitle.toLowerCase() !== role.role.toLowerCase();
            const localizedDesc = roleProf
              ? localizeBuiltinProfileMeta(roleProf, t).description
              : localizeBuiltinProfileMeta({ name: role.role, source: "builtin", description: role.description }, t)
                  .description;
            return (
              <div
                key={role.role}
                ref={(el) => {
                  if (el) rosterRefs.current.set(role.role, el);
                  else rosterRefs.current.delete(role.role);
                }}
                className={`suite-roster-row${isSelected ? " is-selected" : ""}`}
                data-archetype={arch}
              >
                <span className="suite-roster-tile" data-archetype={arch}>
                  <Icon name={ARCHETYPE_ICON[arch]} cls="sm" />
                </span>
                <div className="suite-roster-main">
                  <div className="orch-title-row">
                    <button
                      type="button"
                      className={`orch-title-link${showRoleSlug ? "" : " mono"}`}
                      aria-pressed={isSelected}
                      onClick={() => setSelectedRole(role.role)}
                    >
                      {roleTitle}
                    </button>
                    {showRoleSlug ? <span className="suite-roster-sub-meta mono">{role.role}</span> : null}
                    {role.isEntry ? (
                      <span className="orch-pill is-run">{t("library.suite.detail.entryBadge")}</span>
                    ) : null}
                    <span className="suite-roster-sub-meta">
                      {archLabel}
                      {role.access === "read-only" ? ` · ${t("library.profile.readOnlyTag")}` : ""}
                    </span>
                  </div>
                  <small className="suite-roster-desc">{localizedDesc}</small>
                  {role.heterogeneousWith || role.degradedReason ? (
                    <div className="suite-roster-meta">
                      {role.heterogeneousWith ? (
                        <span className="orch-pill is-ok">
                          {t("orch.card.heterogeneous", { role: role.heterogeneousWith })}
                        </span>
                      ) : null}
                      {role.degradedReason ? (
                        <span className="orch-pill is-warn">{t("orch.card.degradedShort")}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="suite-roster-acts">
                  <button
                    type="button"
                    className={`suite-roster-exec-btn${hasOverride ? " is-overridden" : ""}`}
                    disabled={mutation.locked}
                    title={t("library.suite.detail.overrideRole")}
                    aria-label={`${t("library.suite.detail.overrideRole")}: ${role.role}`}
                    onClick={(e) => openRoleOverride(e.currentTarget, role.role)}
                  >
                    {role.resolvedExecutor ? (
                      <>
                        <span className="orch-chip-logo">
                          <ExecLogo executor={role.resolvedExecutor} />
                        </span>
                        <span className="suite-roster-exec-name">
                          {EXECUTOR_NAMES[role.resolvedExecutor] ?? role.resolvedExecutor}
                        </span>
                      </>
                    ) : (
                      <span>{t("library.routing.statusNone")}</span>
                    )}
                    <span className="suite-roster-exec-src">{t(`library.routingSource.${role.routingSource}`)}</span>
                    <Icon name="down" cls="xs" />
                  </button>
                  {hasOverride ? (
                    <button
                      type="button"
                      className="ibtn xs"
                      disabled={mutation.locked}
                      title={t("library.suite.detail.resetRoleOverride")}
                      aria-label={t("library.suite.detail.resetRoleOverride")}
                      onClick={() => void saveSuiteOverride(role.role, null)}
                    >
                      <Icon name="reset" cls="xs" />
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {composedProfileNames.length > 0 ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.suite.detail.requiresProfiles")}</strong>
          </div>
          <div className="lib-effective-chips">
            {composedProfileNames.map((profName) => {
              const pTitle = profileDisplayTitle(t, profName);
              const showPSlug = pTitle.toLowerCase() !== profName.toLowerCase();
              return (
                <button
                  key={profName}
                  type="button"
                  className="orch-chip is-btn is-lib"
                  onClick={() => {
                    api.ui.getState().set((s) => ({
                      filter: {
                        ...s.filter,
                        "library:sec": "profiles",
                        "library:focusProfile": profName,
                      },
                    }));
                    onClose();
                  }}
                >
                  <Icon name="agent" cls="xs" />
                  <span className={showPSlug ? undefined : "mono"}>{pTitle}</span>
                  {showPSlug ? <span className="dim mono">{profName}</span> : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {sharedSkillNames.length > 0 ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.suite.detail.bundledSkills")}</strong>
          </div>
          <div className="lib-effective-chips">
            {sharedSkillNames.map((sk) => (
              <button
                key={sk}
                type="button"
                className="orch-chip is-btn is-lib mono"
                onClick={() => {
                  api.ui.getState().set((s) => ({
                    filter: {
                      ...s.filter,
                      "library:sec": "skills",
                      "library:focusSkill": sk,
                    },
                  }));
                  onClose();
                }}
              >
                <Icon name="sparkles" cls="xs" />
                <span>{sk}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {suite.orchestration.acceptanceGates.length > 0 ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.suite.detail.acceptanceGates")}</strong>
          </div>
          <div className="suite-detail-gates">
            {suite.orchestration.acceptanceGates.map((gate) => (
              <div key={gate.id} className={`suite-detail-gate-row${gate.humanApprovalRequired ? " is-human" : ""}`}>
                <Icon name={gate.humanApprovalRequired ? "lock" : "checks"} cls="xs" />
                <div className="suite-detail-gate-copy">
                  <div className="orch-title-row">
                    <strong className="mono">{gate.id}</strong>
                    <span className={`orch-pill ${gate.humanApprovalRequired ? "is-warn" : "is-muted"}`}>
                      {t(
                        gate.humanApprovalRequired
                          ? "library.suite.detail.humanApproval"
                          : "library.suite.detail.autoGate",
                      )}
                    </span>
                    {gate.requiredProfile ? (
                      <span className="orch-chip">{profileDisplayTitle(t, gate.requiredProfile)}</span>
                    ) : null}
                  </div>
                  <small className="dim">{gate.description}</small>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {suite.entryMarkdown?.trim() ? (
        <div className="suite-detail-sec">
          <Disclosure
            variant="card"
            summary={t("library.suite.detail.suiteMd")}
            trailing={
              <span className="prof-detail-disc-trail">
                {suitePromptTokens > 0 ? (
                  <span className="orch-pill is-muted num">{t("library.tokens", { count: suitePromptTokens })}</span>
                ) : null}
                {suitePromptLines > 0 ? <span className="orch-pill is-muted num">{suitePromptLines}L</span> : null}
              </span>
            }
          >
            <div className="prof-detail-md-head">
              <span className="mono dim">SUITE.md</span>
              <button
                type="button"
                className="btn xs ghost"
                aria-label={`${t("common.copy")} SUITE.md`}
                onClick={() =>
                  void copyClientText(suite.entryMarkdown, api.platform).then((ok) => {
                    if (ok) api.overlays.toast(t("library.builtin.copiedMd"), { kind: "ok" });
                  })
                }
              >
                <Icon name="copy" cls="xs" />
                <span>{t("common.copy")}</span>
              </button>
            </div>
            <pre className="lib-code-preview">{suite.entryMarkdown}</pre>
          </Disclosure>
        </div>
      ) : null}

      {templateEntries.length > 0 ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.suite.detail.templates")}</strong>
            <small className="dim">{t("library.suite.templatesHint")}</small>
          </div>
          <div className="lib-suite-templates">
            {templateEntries.map((tpl) => {
              const tplTokens = tpl.text.trim() ? estimateTokens(tpl.text) : 0;
              const tplLines = countLines(tpl.text);
              return (
                <Disclosure
                  key={tpl.label}
                  variant="card"
                  mono
                  summary={tpl.label}
                  trailing={
                    <span className="prof-detail-disc-trail">
                      {tplTokens > 0 ? (
                        <span className="orch-pill is-muted num">{t("library.tokens", { count: tplTokens })}</span>
                      ) : null}
                      {tplLines > 0 ? <span className="orch-pill is-muted num">{tplLines}L</span> : null}
                    </span>
                  }
                >
                  <div className="prof-detail-md-head">
                    <span className="sp" />
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() =>
                        void copyClientText(tpl.text, api.platform).then((ok) => {
                          if (ok) api.overlays.toast(t("library.suite.detail.copiedTemplate"), { kind: "ok" });
                        })
                      }
                    >
                      <Icon name="copy" cls="xs" />
                      <span>{t("library.suite.detail.copyTemplate")}</span>
                    </button>
                  </div>
                  <pre className="lib-code-preview">{tpl.text}</pre>
                </Disclosure>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );

  const footerContent = (
    <div className="suite-detail-foot">
      <div className="suite-detail-foot-secondary">
        {entry && onEdit ? (
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              onClose();
              onEdit(entry);
            }}
          >
            <Icon name="edit" cls="xs" />
            <span>{t("common.edit")}</span>
          </button>
        ) : (
          <button type="button" className="btn sm" disabled={mutation.locked} onClick={() => onFork(suite)}>
            <Icon name="branch" cls="xs" />
            <span>{t("library.suite.detail.forkEdit")}</span>
          </button>
        )}
        <button
          type="button"
          className="ibtn sm"
          aria-label={t("common.more")}
          aria-haspopup="menu"
          onClick={(e) => openFooterMenu(e.currentTarget)}
        >
          <Icon name="more" cls="xs" />
        </button>
      </div>
      <button
        type="button"
        className="btn sm primary suite-detail-foot-primary"
        onClick={() => {
          onStartChat(suite.name);
          onClose();
        }}
      >
        <Icon name="spark" cls="xs" />
        <span>{t("library.suite.detail.startHere")}</span>
      </button>
    </div>
  );

  if (isMobile) {
    if (!presence.mounted) return null;
    return (
      <BottomSheet
        open={open}
        onClose={onClose}
        ariaLabel={displayTitle}
        detents={["half", "full"]}
        initialDetent="full"
        cls="suite-detail-mobile-sheet"
        header={headerContent}
        footer={footerContent}
        closeLabel={t("common.close")}
      >
        {bodyContent}
      </BottomSheet>
    );
  }

  if (!presence.mounted) return null;

  const sheetNode = (
    <>
      <div className="suite-detail-backdrop" data-state={presence.state} aria-hidden="true" onClick={onClose} />
      <div
        ref={sheetRef}
        className="suite-detail-sheet"
        data-state={presence.state}
        role="dialog"
        aria-modal="true"
        aria-label={displayTitle}
        tabIndex={-1}
      >
        {headerContent}
        {bodyContent}
        {footerContent}
      </div>
    </>
  );

  return typeof document !== "undefined" ? createPortal(sheetNode, document.body) : sheetNode;
}
