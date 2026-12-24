import { newCommandId } from "@ramulus/client";
import {
  type AgentAccessMode,
  type DelegationScope,
  type ExecutorId,
  type LibraryEntry,
  type LibraryProfile,
  LibraryResource,
  type OrchestrationMode,
  PackageSlug,
  type ProfilePackage,
  type RoleArchetype,
  type SuiteAcceptanceGate,
  type SuiteCategory,
  type SuiteDelegationRule,
  type SuitePackage,
  type SuiteStarter,
} from "@ramulus/core";
import { useMemo, useState } from "react";
import { useEnsureExecutorModels, useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon, type IconName } from "../../icons.tsx";
import { useComposerMemory } from "../../model/host-composer-memory.ts";
import { useHostResource } from "../../model/use-host-resource.ts";
import { draftKey } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { composerOf } from "../../state/ui-store.ts";
import { useOverlays } from "../../ui/overlays.tsx";
import {
  WizardDone,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { currentWs } from "../../workbench/actions.tsx";
import { suiteShortTitle } from "../../workbench/DraftOrchPickers.tsx";
import { computeLocalSuitePreview } from "./SuiteDetailSheet.tsx";
import {
  ARCHETYPE_ICON,
  CATEGORY_ICON,
  getOrderedExternalExecutors,
  inferArchetype,
  profileDisplayTitle,
  ROLE_ARCHETYPES,
  resolvePreviewParentExecutor,
  SuiteMiniTopology,
  worktreePolicyLabel,
} from "./SuiteMiniTopology.tsx";
import { EXECUTOR_NAMES, LibraryError, promptPathDialog, useLibraryMutation, useLibrarySettings } from "./shared.tsx";

const SUITE_CATEGORIES: readonly SuiteCategory[] = ["delivery", "quality", "knowledge", "multi-host"];

const ORCHESTRATION_MODES: readonly OrchestrationMode[] = [
  "single",
  "hub-spoke",
  "worktree-fanout",
  "pipeline-dag",
  "council",
  "cross-host-hybrid",
];

const WORKTREE_POLICIES = ["none", "optional", "parallel-writes-require-worktree"] as const;
const DELEGATION_SCOPES: readonly DelegationScope[] = [
  "same-workspace",
  "sibling-worktree",
  "project-workspace",
  "cross-host",
];
const DEFAULT_GATES = ["auto", "coordinator", "human"] as const;
const ACCESS_MODES: readonly AgentAccessMode[] = ["workspace", "read-only"];

const MODE_ICON: Record<OrchestrationMode, IconName> = {
  single: "agent",
  "hub-spoke": "diagram",
  "worktree-fanout": "branch",
  "pipeline-dag": "tree",
  council: "checks",
  "cross-host-hybrid": "server",
};

const ARCHETYPE_ROLE_TEMPLATE: Record<RoleArchetype, Omit<LibraryProfile, "kind" | "name">> = {
  planner: {
    description: "Coordinates tasks, assigns specialists, and validates acceptance gates.",
    text: "# Coordinator\n\nDecompose objectives and verify reports.",
    access: "workspace",
    archetype: "planner",
    nativeSubagentEligible: false,
  },
  scout: {
    description: "Explores codebase and gathers evidence read-only.",
    text: "# Scout\n\nMap affected modules and edge cases read-only.",
    access: "read-only",
    archetype: "scout",
    nativeSubagentEligible: true,
  },
  builder: {
    description: "Implements scoped changes cleanly in an isolated worktree.",
    text: "# Builder\n\nImplement the scoped changes and run targeted tests.",
    access: "workspace",
    archetype: "builder",
    nativeSubagentEligible: true,
  },
  critic: {
    description: "Audits diffs, tests, and invariants independently.",
    text: "# Reviewer\n\nVerify diffs and test evidence without modifying code.",
    access: "read-only",
    archetype: "critic",
    preferHeterogeneousFrom: ["builder"],
    nativeSubagentEligible: true,
  },
  chronicler: {
    description: "Synthesizes specs, technical briefs, and grounded records.",
    text: "# Chronicler\n\nDocument architecture and specs with source citations.",
    access: "workspace",
    archetype: "chronicler",
    nativeSubagentEligible: true,
  },
};

type Keyed<T> = T & { _id: string };
let globalKeySeq = 1;
function withKey<T extends object>(item: T): Keyed<T> {
  return { ...item, _id: `k-${globalKeySeq++}` };
}
function stripKey<T extends { _id: string }>({ _id: _, ...rest }: T): Omit<T, "_id"> {
  return rest;
}
function defaultBlankProfiles(t: ReturnType<typeof useT>): Keyed<LibraryProfile>[] {
  return [
    withKey({
      kind: "profile",
      name: "coordinator",
      ...ARCHETYPE_ROLE_TEMPLATE.planner,
      description: t("library.suite.roleDesc.planner"),
    }),
    withKey({
      kind: "profile",
      name: "builder",
      ...ARCHETYPE_ROLE_TEMPLATE.builder,
      description: t("library.suite.roleDesc.builder"),
    }),
  ];
}

function profilePkgToLib(p: ProfilePackage): LibraryProfile {
  return {
    kind: "profile",
    name: p.name,
    description: p.description,
    text: p.entryMarkdown,
    access: p.access,
    ...(p.archetype ? { archetype: p.archetype } : {}),
    ...(p.executor !== undefined ? { executor: p.executor } : {}),
    ...(p.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
    ...(p.requiredHostTags?.length ? { requiredHostTags: p.requiredHostTags } : {}),
    ...(p.model !== undefined ? { model: p.model } : {}),
    ...(p.effort !== undefined ? { effort: p.effort } : {}),
    nativeSubagentEligible: p.nativeSubagentEligible,
  };
}

function dedupeStrings(items: readonly string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

export function SuiteWizard({
  entry,
  onStartChat,
  close,
}: {
  entry?: LibraryEntry | undefined;
  onStartChat?: (suiteName: string) => void;
  close: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const settings = useLibrarySettings();
  const executorsRaw = useHostTree((s) => s.executors);
  useEnsureExecutorModels(true);
  const library = useHostTree((s) => s.library);
  const mutation = useLibraryMutation(null);
  const existing = entry?.resource.kind === "suite" ? entry.resource : null;

  const listSuitesFn = host.client.listSuites;
  const suitesRes = useHostResource<SuitePackage[]>(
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

  const builtinSuites = useMemo(() => (suitesRes.data ?? []).filter((s) => s.source === "builtin"), [suitesRes.data]);
  const importableProfiles = useMemo<LibraryProfile[]>(() => {
    const out: LibraryProfile[] = [];
    const seen = new Set<string>();
    for (const e of library) {
      if (e.resource.kind === "profile" && !seen.has(e.resource.name)) {
        seen.add(e.resource.name);
        out.push(e.resource);
      }
    }
    for (const p of profilesRes.data ?? []) {
      if (!seen.has(p.name)) {
        seen.add(p.name);
        out.push(profilePkgToLib(p));
      }
    }
    return out;
  }, [library, profilesRes.data]);

  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(existing ? 3 : 0);
  const [savedName, setSavedName] = useState<string | null>(null);
  const [baseTemplateName, setBaseTemplateName] = useState<string>("blank");
  const [selectedTopoRole, setSelectedTopoRole] = useState<string | null>(null);

  const [name, setName] = useState(existing?.name ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [category, setCategory] = useState<SuiteCategory>(existing?.category ?? "delivery");
  const [mode, setMode] = useState<OrchestrationMode>(existing?.orchestration.mode ?? "worktree-fanout");
  const [worktreePolicy, setWorktreePolicy] = useState<"none" | "optional" | "parallel-writes-require-worktree">(
    existing?.orchestration.worktreePolicy ?? "parallel-writes-require-worktree",
  );

  const [profiles, setProfiles] = useState<Keyed<LibraryProfile>[]>(() =>
    existing ? (existing.profiles ?? []).map((p) => withKey(p)) : defaultBlankProfiles(t),
  );
  const [expandedRoleIds, setExpandedRoleIds] = useState<Set<string>>(() => {
    const first = profiles[0]?._id;
    return first ? new Set([first]) : new Set();
  });
  const [showAllExecByRole, setShowAllExecByRole] = useState<Set<string>>(() => new Set());

  const [requiresProfiles, setRequiresProfiles] = useState<string[]>(() => existing?.requiresProfiles ?? []);
  const [requiresSkills, setRequiresSkills] = useState<string[]>(() => existing?.requiresSkills ?? []);
  const [entryProfile, setEntryProfile] = useState(
    existing?.orchestration.entryProfile ?? profiles[0]?.name ?? existing?.requiresProfiles?.[0] ?? "coordinator",
  );
  const [rules, setRules] = useState<Keyed<SuiteDelegationRule>[]>(() =>
    existing?.orchestration.delegationRules
      ? existing.orchestration.delegationRules.map((r) => withKey(r))
      : [
          withKey({
            fromProfile: "coordinator",
            toProfiles: ["builder"],
            allowedScopes: ["sibling-worktree", "same-workspace"],
            defaultGate: "auto",
            requireExplicitReport: true,
          }),
        ],
  );
  const [gates, setGates] = useState<Keyed<SuiteAcceptanceGate>[]>(() =>
    (existing?.orchestration.acceptanceGates ?? []).map((g) => withKey(g)),
  );

  const [text, setText] = useState(existing?.text ?? "# Suite\n\nDescribe how these roles collaborate.\n");
  const [whenToUse, setWhenToUse] = useState(existing?.whenToUse ?? "");
  const [starters, setStarters] = useState<Keyed<SuiteStarter>[]>(() =>
    (existing?.starters ?? []).map((s) => withKey(s)),
  );
  const [templates, setTemplates] = useState<Array<{ _id: string; path: string; text: string }>>(() =>
    Object.entries(existing?.templates ?? {}).map(([path, body]) => withKey({ path, text: body })),
  );
  const [note, setNote] = useState(entry?.note ?? "");
  const [validation, setValidation] = useState<string | null>(null);

  const orderedExecutors = useMemo(() => getOrderedExternalExecutors(executorsRaw, true), [executorsRaw]);

  const toggleRoleExpanded = (id: string) => {
    setExpandedRoleIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const applyBaseTemplate = (templateId: string) => {
    setBaseTemplateName(templateId);
    if (templateId === "blank") {
      const def = defaultBlankProfiles(t);
      setCategory("delivery");
      setMode("worktree-fanout");
      setWorktreePolicy("parallel-writes-require-worktree");
      setProfiles(def);
      setExpandedRoleIds(new Set(def[0] ? [def[0]._id] : []));
      setRequiresProfiles([]);
      setRequiresSkills([]);
      setEntryProfile(def[0]?.name ?? "coordinator");
      setRules([
        withKey({
          fromProfile: "coordinator",
          toProfiles: ["builder"],
          allowedScopes: ["sibling-worktree", "same-workspace"],
          defaultGate: "auto",
          requireExplicitReport: true,
        }),
      ]);
      setGates([]);
      setStarters([]);
      setTemplates([]);
      return;
    }
    const pkg = builtinSuites.find((s) => s.name === templateId);
    if (!pkg) return;
    if (!name.trim()) setName(`${pkg.name}-custom`);
    if (!description.trim()) setDescription(pkg.description);
    setCategory(pkg.category ?? "delivery");
    setMode(pkg.orchestration.mode);
    setWorktreePolicy(pkg.orchestration.worktreePolicy);
    const nextProfiles = pkg.profiles.map((p) => withKey(profilePkgToLib(p)));
    setProfiles(nextProfiles);
    setExpandedRoleIds(new Set(nextProfiles[0] ? [nextProfiles[0]._id] : []));
    setRequiresProfiles([...(pkg.requiresProfiles ?? [])]);
    setRequiresSkills([...(pkg.requiresSkills ?? [])]);
    setEntryProfile(pkg.orchestration.entryProfile);
    setRules(
      pkg.orchestration.delegationRules.map((r) =>
        withKey({
          ...r,
          toProfiles: [...r.toProfiles],
          allowedScopes: [...r.allowedScopes],
        }),
      ),
    );
    setGates(pkg.orchestration.acceptanceGates.map((g) => withKey({ ...g })));
    setText(pkg.entryMarkdown);
    setWhenToUse(pkg.whenToUse ?? "");
    setStarters(pkg.starters ? pkg.starters.map((s) => withKey({ ...s })) : []);
    setTemplates(Object.entries(pkg.templates ?? {}).map(([path, body]) => withKey({ path, text: body })));
  };

  const addArchetypeRole = (arch: RoleArchetype) => {
    const taken = new Set([...profiles.map((p) => p.name), ...requiresProfiles]);
    let slug = arch === "planner" ? "coordinator" : arch === "critic" ? "reviewer" : arch;
    let n = 2;
    while (taken.has(slug)) {
      slug = `${arch}-${n++}`;
    }
    const tpl = ARCHETYPE_ROLE_TEMPLATE[arch];
    const added = withKey({
      kind: "profile" as const,
      name: slug,
      ...tpl,
      description: t(`library.suite.roleDesc.${arch}`),
    });
    setProfiles((prev) => [...prev, added]);
    setExpandedRoleIds((prev) => new Set(prev).add(added._id));
  };

  /** Cascades a role rename cleanly across entryProfile, delegation rules, acceptance gates, and heterogeneous refs. */
  const renameRole = (idx: number, nextName: string) => {
    const prevName = profiles[idx]?.name;
    if (prevName === undefined || prevName === nextName) return;

    setProfiles((prev) =>
      prev.map((p, i) => {
        if (i === idx) return { ...p, name: nextName };
        if (p.preferHeterogeneousFrom?.includes(prevName)) {
          return {
            ...p,
            preferHeterogeneousFrom: dedupeStrings(
              p.preferHeterogeneousFrom.map((slug) => (slug === prevName ? nextName : slug)),
            ).filter((slug) => slug !== p.name),
          };
        }
        return p;
      }),
    );

    if (entryProfile === prevName) {
      setEntryProfile(nextName);
    }

    setRules((prev) =>
      prev.map((r) => {
        const nextFrom = r.fromProfile === prevName ? nextName : r.fromProfile;
        const nextTo = dedupeStrings(r.toProfiles.map((tp) => (tp === prevName ? nextName : tp))).filter(
          (tp) => tp !== nextFrom,
        );
        return { ...r, fromProfile: nextFrom, toProfiles: nextTo };
      }),
    );

    setGates((prev) =>
      prev.map((g) => (g.requiredProfile === prevName ? { ...g, requiredProfile: nextName || undefined } : g)),
    );
  };

  const removeRole = (idx: number) => {
    const removed = profiles[idx];
    if (!removed) return;
    const remaining = profiles.filter((_, i) => i !== idx);
    const nextFallbackEntry = remaining[0]?.name ?? requiresProfiles[0] ?? "";
    setProfiles(
      remaining.map((p) =>
        p.preferHeterogeneousFrom?.includes(removed.name)
          ? {
              ...p,
              preferHeterogeneousFrom: p.preferHeterogeneousFrom.filter((s) => s !== removed.name),
            }
          : p,
      ),
    );
    setExpandedRoleIds((prev) => {
      const next = new Set(prev);
      next.delete(removed._id);
      return next;
    });
    if (entryProfile === removed.name) {
      setEntryProfile(nextFallbackEntry);
    }
    setRules((prev) =>
      prev
        .filter((r) => r.fromProfile !== removed.name)
        .map((r) => ({ ...r, toProfiles: r.toProfiles.filter((tp) => tp !== removed.name) }))
        .filter((r) => r.toProfiles.length > 0),
    );
    setGates((prev) =>
      prev.map((g) => (g.requiredProfile === removed.name ? { ...g, requiredProfile: undefined } : g)),
    );
  };

  const roleTargetsPool = useMemo(() => {
    const names = new Set<string>(profiles.map((p) => p.name).filter(Boolean));
    for (const req of requiresProfiles) if (req) names.add(req);
    for (const r of rules) {
      if (r.fromProfile) names.add(r.fromProfile);
      for (const to of r.toProfiles) if (to) names.add(to);
    }
    for (const p of importableProfiles) {
      if (p.name) names.add(p.name);
    }
    return [...names];
  }, [importableProfiles, profiles, requiresProfiles, rules]);

  const activeSuiteRoles = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of profiles) {
      if (p.name && !seen.has(p.name)) {
        seen.add(p.name);
        out.push(p.name);
      }
    }
    for (const req of requiresProfiles) {
      if (req && !seen.has(req)) {
        seen.add(req);
        out.push(req);
      }
    }
    return out;
  }, [profiles, requiresProfiles]);

  const roleNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of profiles) {
      const trimmed = p.name.trim();
      if (!trimmed) continue;
      counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
    }
    return counts;
  }, [profiles]);

  const validEntry = activeSuiteRoles.includes(entryProfile) ? entryProfile : (activeSuiteRoles[0] ?? "coordinator");
  const defaultRuleTarget =
    activeSuiteRoles.find((r) => r !== validEntry) ?? roleTargetsPool.find((r) => r !== validEntry) ?? null;

  const draftOrchestration = useMemo(
    () => ({
      schemaVersion: 1 as const,
      mode,
      entryProfile: validEntry,
      worktreePolicy,
      delegationRules: rules.map(stripKey),
      acceptanceGates: gates.map(stripKey),
    }),
    [gates, mode, rules, validEntry, worktreePolicy],
  );

  const previewPackage = useMemo<SuitePackage>(() => {
    const dummyDigest = `sha256:${"0".repeat(64)}`;
    return {
      kind: "suite",
      name: name.trim() || "draft-suite",
      source: "library",
      version: "1.0.0",
      digest: dummyDigest,
      description: description.trim() || t("library.suite.customFallback"),
      category,
      ...(whenToUse.trim() ? { whenToUse: whenToUse.trim() } : {}),
      ...(starters.length ? { starters } : {}),
      entryMarkdown: text || "# Suite",
      orchestration: draftOrchestration,
      profiles: profiles.map((p) => ({
        kind: "profile",
        name: p.name,
        source: "suite",
        version: "1.0.0",
        digest: dummyDigest,
        description: p.description,
        category,
        entryMarkdown: p.text,
        references: p.references ?? {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: p.optionalLibrarySkills ?? [],
        optionalLibraryMcp: p.optionalLibraryMcp ?? [],
        access: p.access ?? "workspace",
        ...(p.archetype ? { archetype: p.archetype } : {}),
        ...(p.executor !== undefined ? { executor: p.executor } : {}),
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(p.effort !== undefined ? { effort: p.effort } : {}),
        ...(p.preferHeterogeneousFrom ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
        nativeSubagentEligible: p.nativeSubagentEligible ?? true,
        readOnly: false,
      })),
      ...(requiresProfiles.length ? { requiresProfiles } : {}),
      ...(requiresSkills.length ? { requiresSkills } : {}),
      sharedSkills: [],
      references: {},
      templates: {},
      readOnly: false,
    };
  }, [
    category,
    description,
    draftOrchestration,
    name,
    profiles,
    requiresProfiles,
    requiresSkills,
    starters,
    t,
    text,
    whenToUse,
  ]);

  const activeWs = currentWs(api);
  const composerMemory = useComposerMemory(activeWs);
  const parentExecutor = useMemo<ExecutorId | null>(
    () => resolvePreviewParentExecutor({ executors: executorsRaw, composerMemory, workspaceId: activeWs }),
    [activeWs, composerMemory, executorsRaw],
  );

  const livePreview = useMemo(
    () =>
      computeLocalSuitePreview(
        previewPackage,
        settings.capabilityRouting,
        executorsRaw,
        parentExecutor,
        profilesRes.data,
      ),
    [executorsRaw, parentExecutor, previewPackage, profilesRes.data, settings.capabilityRouting],
  );

  const hasHumanApprovalGate = gates.some((g) => g.humanApprovalRequired);

  const toggleHumanApprovalGate = (required: boolean) => {
    if (required) {
      if (gates.length === 0) {
        setGates([
          withKey({
            id: "human-signoff",
            description: t("library.suite.wizard.requireHumanApprovalDesc"),
            requiredReportStatus: "done",
            humanApprovalRequired: true,
          }),
        ]);
      } else {
        setGates((prev) => prev.map((g, i) => (i === prev.length - 1 ? { ...g, humanApprovalRequired: true } : g)));
      }
    } else {
      setGates((prev) => prev.map((g) => ({ ...g, humanApprovalRequired: false })));
    }
  };

  const steps = useMemo(
    () => [
      { id: "identity", label: t("library.suite.wizard.step1") },
      { id: "roles", label: t("library.suite.wizard.step2") },
      { id: "rules", label: t("library.suite.wizard.step3") },
      { id: "review", label: t("library.suite.wizard.step4") },
    ],
    [t],
  );

  const trimmedSuiteName = name.trim();
  const suiteSlugInvalid = trimmedSuiteName.length > 0 && !PackageSlug.safeParse(trimmedSuiteName).success;
  const step0Valid = Boolean(trimmedSuiteName && !suiteSlugInvalid && description.trim());

  const hasRoleValidationErrors = profiles.some((p) => {
    const rn = p.name.trim();
    if (!rn || !PackageSlug.safeParse(rn).success) return true;
    if ((roleNameCounts.get(rn) ?? 0) > 1) return true;
    if (!p.description.trim()) return true;
    return false;
  });
  const step1Valid = activeSuiteRoles.length > 0 && !hasRoleValidationErrors;

  const submit = async () => {
    const templateMap: Record<string, string> = {};
    for (const row of templates) {
      const p = row.path.trim();
      if (p && row.text.trim()) templateMap[p] = row.text;
    }
    const cleanStarters = starters.map(stripKey).filter((s) => s.label.trim() && s.prompt.trim());
    const bundledNames = new Set(profiles.map((p) => p.name));
    const derivedRequiresProfiles = new Set<string>(requiresProfiles.filter((slug) => !bundledNames.has(slug)));
    if (!bundledNames.has(draftOrchestration.entryProfile)) {
      derivedRequiresProfiles.add(draftOrchestration.entryProfile);
    }
    for (const rule of draftOrchestration.delegationRules) {
      if (!bundledNames.has(rule.fromProfile)) derivedRequiresProfiles.add(rule.fromProfile);
      for (const to of rule.toProfiles) {
        if (!bundledNames.has(to)) derivedRequiresProfiles.add(to);
      }
    }
    for (const gate of draftOrchestration.acceptanceGates) {
      if (gate.requiredProfile && !bundledNames.has(gate.requiredProfile)) {
        derivedRequiresProfiles.add(gate.requiredProfile);
      }
    }
    const parsed = LibraryResource.safeParse({
      kind: "suite",
      name: trimmedSuiteName,
      description: description.trim(),
      category,
      ...(whenToUse.trim() ? { whenToUse: whenToUse.trim() } : {}),
      ...(cleanStarters.length ? { starters: cleanStarters } : {}),
      text: text.trim() || `# ${trimmedSuiteName}\n\n${description.trim()}`,
      orchestration: draftOrchestration,
      profiles: profiles.map(stripKey),
      ...(derivedRequiresProfiles.size > 0 ? { requiresProfiles: [...derivedRequiresProfiles] } : {}),
      ...(requiresSkills.length ? { requiresSkills } : {}),
      ...(existing?.sharedSkills?.length ? { sharedSkills: existing.sharedSkills } : {}),
      ...(existing?.references && Object.keys(existing.references).length ? { references: existing.references } : {}),
      ...(Object.keys(templateMap).length ? { templates: templateMap } : {}),
      ...(existing?.version ? { version: existing.version } : {}),
    });
    if (!parsed.success) {
      setValidation(t("library.invalid"));
      return;
    }
    setValidation(null);
    const commandId = newCommandId();
    const ok = await mutation.perform(
      entry
        ? {
            type: "library.update",
            commandId,
            entryId: entry.id,
            revision: entry.revision,
            resource: parsed.data,
            note: note.trim() || null,
          }
        : {
            type: "library.add",
            commandId,
            resource: parsed.data,
            ...(note.trim() ? { note: note.trim() } : {}),
          },
    );
    if (ok) setSavedName(parsed.data.name);
  };

  const handleStartFromDone = (suiteName: string) => {
    if (onStartChat) {
      onStartChat(suiteName);
      close();
      return;
    }
    const ws = currentWs(api);
    if (ws) {
      const key = draftKey(ws);
      api.ui.getState().set((s) => ({
        comp: {
          ...s.comp,
          [key]: {
            ...composerOf(s, key),
            workspaceId: ws,
            suite: suiteName,
            profile: null,
            orchTouched: true,
          },
        },
      }));
      api.openTab(key, { dest: "workbench" });
    } else {
      api.actions.newAgent();
    }
    close();
  };

  const exportPkg = async () => {
    if (!entry || !host.client.libraryPackageExport) return;
    const outDir = await promptPathDialog(overlays, {
      title: t("library.skill.exportPkg"),
      label: t("library.importDirLabel"),
      defaultValue: `/tmp/${entry.resource.name}`,
      okLabel: t("library.skill.exportPkg"),
      cancelLabel: t("common.cancel"),
    });
    if (!outDir) return;
    try {
      const res = await host.client.libraryPackageExport(entry.id, outDir);
      api.overlays.toast(res.path, { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  if (savedName) {
    return (
      <div className="library-editor wiz-form">
        <div className="library-editor-body">
          <WizardDone
            icon={CATEGORY_ICON[category]}
            title={t("library.suite.wizard.doneTitle")}
            sub={t("library.suite.wizard.doneSub", { name: savedName })}
            actions={
              <>
                <button type="button" className="btn ghost" onClick={close}>
                  {t("library.suite.wizard.doneClose")}
                </button>
                <button type="button" className="btn primary" onClick={() => handleStartFromDone(savedName)}>
                  <Icon name="play" cls="xs" />
                  <span>{t("library.suite.wizard.doneStartAgent")}</span>
                </button>
              </>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <form
      className="library-editor wiz-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (step === 0 && !step0Valid) {
          setValidation(suiteSlugInvalid ? t("library.suite.wizard.slugError") : t("library.invalid"));
          return;
        }
        if (step === 1 && !step1Valid) {
          setValidation(t("library.invalid"));
          return;
        }
        setValidation(null);
        if (step < 3) {
          const next = step + 1;
          setStep(next);
          setHighest((h) => Math.max(h, next));
          return;
        }
        if (!mutation.locked) void submit();
      }}
    >
      <div className="library-editor-body">
        <WizardRail
          steps={steps}
          current={step}
          highest={highest}
          disabled={mutation.locked}
          onSelect={(idx) => {
            setValidation(null);
            setStep(idx);
          }}
        />

        <fieldset disabled={mutation.locked}>
          {step === 0 ? (
            <WizardStep stepKey="suite-step-1">
              <WizardHead title={t("library.suite.wizard.step1Head")} sub={t("library.suite.wizard.step1Sub")} />

              {!existing && builtinSuites.length > 0 ? (
                <WizardSection title={t("library.suite.wizard.baseTemplate")}>
                  <div className="suite-wiz-pill-row">
                    <button
                      type="button"
                      className={`lib-mini-pill${baseTemplateName === "blank" ? " is-on" : ""}`}
                      aria-pressed={baseTemplateName === "blank"}
                      onClick={() => applyBaseTemplate("blank")}
                    >
                      {t("library.suite.wizard.baseBlank")}
                    </button>
                    {builtinSuites.map((s) => (
                      <button
                        key={s.name}
                        type="button"
                        className={`lib-mini-pill${baseTemplateName === s.name ? " is-on" : ""}`}
                        aria-pressed={baseTemplateName === s.name}
                        onClick={() => applyBaseTemplate(s.name)}
                      >
                        {suiteShortTitle(t, s.name)}
                      </button>
                    ))}
                  </div>
                </WizardSection>
              ) : null}

              <div className="lib-form-grid-2">
                <label className="field">
                  <span className="lbl">{t("library.suite.wizard.name")}</span>
                  <input
                    className="input mono"
                    required
                    maxLength={64}
                    aria-invalid={suiteSlugInvalid || undefined}
                    placeholder={t("library.suite.wizard.namePlaceholder")}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  {suiteSlugInvalid ? (
                    <span className="lib-field-err" role="alert">
                      {t("library.suite.wizard.slugError")}
                    </span>
                  ) : null}
                </label>
                <label className="field">
                  <span className="lbl">{t("library.suite.wizard.description")}</span>
                  <input
                    className="input"
                    required
                    maxLength={256}
                    placeholder={t("library.suite.wizard.descriptionPlaceholder")}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </label>
              </div>

              <div className="field">
                <span className="lbl">{t("library.suite.wizard.category")}</span>
                <WizardOptionGroup mode="radio" layout="grid" label={t("library.suite.wizard.category")}>
                  {SUITE_CATEGORIES.map((cat) => (
                    <WizardOptionCard
                      key={cat}
                      compact
                      icon={CATEGORY_ICON[cat]}
                      title={t(`library.suite.cat.${cat}`)}
                      selected={category === cat}
                      onSelect={() => setCategory(cat)}
                    />
                  ))}
                </WizardOptionGroup>
              </div>

              <div className="field">
                <span className="lbl">{t("library.suite.wizard.mode")}</span>
                <WizardOptionGroup mode="radio" layout="grid" label={t("library.suite.wizard.mode")}>
                  {ORCHESTRATION_MODES.map((m) => (
                    <WizardOptionCard
                      key={m}
                      compact
                      icon={MODE_ICON[m]}
                      title={t(`library.suite.mode.${m}` as "library.suite.mode.worktree-fanout")}
                      selected={mode === m}
                      onSelect={() => setMode(m)}
                    />
                  ))}
                </WizardOptionGroup>
              </div>

              <div className="field">
                <span className="lbl">{t("library.suite.worktreePolicy")}</span>
                <fieldset className="seg" aria-label={t("library.suite.worktreePolicy")}>
                  {WORKTREE_POLICIES.map((wp) => (
                    <button
                      key={wp}
                      type="button"
                      aria-pressed={worktreePolicy === wp}
                      onClick={() => setWorktreePolicy(wp)}
                    >
                      {worktreePolicyLabel(t, wp)}
                    </button>
                  ))}
                </fieldset>
              </div>
            </WizardStep>
          ) : step === 1 ? (
            <WizardStep stepKey="suite-step-2">
              <WizardHead title={t("library.suite.wizard.step2Head")} sub={t("library.suite.wizard.step2Sub")} />

              <WizardSection title={t("library.suite.wizard.addRole")}>
                <div className="suite-wiz-archetype-strip">
                  {ROLE_ARCHETYPES.map((arch) => (
                    <button
                      key={arch}
                      type="button"
                      className="btn xs"
                      data-archetype={arch}
                      onClick={() => addArchetypeRole(arch)}
                    >
                      <Icon name={ARCHETYPE_ICON[arch]} cls="xs" />
                      <span>{t(`library.archetype.${arch}`)}</span>
                    </button>
                  ))}
                </div>
              </WizardSection>

              {importableProfiles.length > 0 ? (
                <WizardSection title={t("library.suite.wizard.importProfile")}>
                  <div className="suite-wiz-pill-row">
                    {importableProfiles.map((p) => {
                      const isBundled = profiles.some((cur) => cur.name === p.name);
                      const isReferenced = requiresProfiles.includes(p.name);
                      const active = isBundled || isReferenced;
                      const arch = inferArchetype(p.name, p.archetype);
                      return (
                        <button
                          key={p.name}
                          type="button"
                          className={`lib-mini-pill${active ? " is-on" : ""}`}
                          aria-pressed={active}
                          onClick={() => {
                            if (isBundled) return;
                            setRequiresProfiles((prev) =>
                              prev.includes(p.name) ? prev.filter((slug) => slug !== p.name) : [...prev, p.name],
                            );
                          }}
                        >
                          <Icon name={ARCHETYPE_ICON[arch]} cls="xs" />
                          <span>{profileDisplayTitle(t, p.name)}</span>
                        </button>
                      );
                    })}
                  </div>
                </WizardSection>
              ) : null}

              <div className="field">
                <span className="lbl">{t("library.suite.wizard.entryRole")}</span>
                <div className="suite-wiz-pill-row">
                  {activeSuiteRoles.map((roleName) => (
                    <button
                      key={roleName}
                      type="button"
                      className={`lib-mini-pill${validEntry === roleName ? " is-on" : ""}`}
                      aria-pressed={validEntry === roleName}
                      onClick={() => setEntryProfile(roleName)}
                    >
                      {profileDisplayTitle(t, roleName)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="suite-wiz-role-list">
                {profiles.map((prof, idx) => {
                  const arch = inferArchetype(prof.name, prof.archetype);
                  const otherRoles = roleTargetsPool.filter((r) => r !== prof.name);
                  const trimmedRole = prof.name.trim();
                  const roleSlugBad = trimmedRole.length > 0 && !PackageSlug.safeParse(trimmedRole).success;
                  const roleDup = trimmedRole.length > 0 && (roleNameCounts.get(trimmedRole) ?? 0) > 1;
                  const roleInvalid = !trimmedRole || roleSlugBad || roleDup || !prof.description.trim();
                  const isOpen = expandedRoleIds.has(prof._id);

                  const primaryRoleExecs = orderedExecutors.filter((e) => e.ready || e.id === prof.executor);
                  const baseRoleExecs = primaryRoleExecs.length > 0 ? primaryRoleExecs : orderedExecutors.slice(0, 6);
                  const roleExecExpanded = showAllExecByRole.has(prof._id);
                  const visibleRoleExecs = roleExecExpanded ? orderedExecutors : baseRoleExecs;
                  const hiddenRoleExecCount = Math.max(0, orderedExecutors.length - baseRoleExecs.length);

                  const pinnedExecOpt = orderedExecutors.find((e) => e.id === prof.executor) ?? null;
                  const roleModels = pinnedExecOpt?.info?.readiness.models ?? [];
                  const activeRoleModel = prof.model
                    ? roleModels.find((m) => m.id === prof.model)
                    : roleModels.find((m) => m.isDefault);
                  const roleEfforts = activeRoleModel?.efforts ?? [];

                  const execSummary = prof.executor
                    ? (pinnedExecOpt?.name ?? EXECUTOR_NAMES[prof.executor] ?? prof.executor)
                    : t("library.profile.wizard.executorFollowRouting");

                  return (
                    <div
                      key={prof._id}
                      className={`suite-wiz-role-card${isOpen ? " is-open" : ""}${roleInvalid ? " is-invalid" : ""}`}
                      data-archetype={arch}
                    >
                      <div className="suite-wiz-role-accordion-head">
                        <button
                          type="button"
                          className="suite-wiz-role-toggle"
                          aria-expanded={isOpen}
                          onClick={() => toggleRoleExpanded(prof._id)}
                        >
                          <Icon name="chev" cls="rm-disc-chev" />
                          <span className="lib-arch-tile sm" data-archetype={arch}>
                            <Icon name={ARCHETYPE_ICON[arch]} cls="xs" />
                          </span>
                          <span className="suite-wiz-role-summary">
                            <strong className="mono ell">{prof.name || t("library.suite.wizard.roleName")}</strong>
                            <span className="orch-arch-badge" data-archetype={arch}>
                              {t(`library.archetype.short.${arch}` as "library.archetype.short.planner")}
                            </span>
                            {prof.access === "read-only" ? (
                              <span className="orch-pill is-muted">{t("library.profile.readOnlyTag")}</span>
                            ) : null}
                            <span className="suite-wiz-role-exec-summary ell">{execSummary}</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("common.delete")}
                          disabled={profiles.length <= 1 && requiresProfiles.length === 0}
                          onClick={() => removeRole(idx)}
                        >
                          <Icon name="trash" cls="xs" />
                        </button>
                      </div>

                      {isOpen ? (
                        <div className="suite-wiz-role-body">
                          <div className="lib-form-grid-2">
                            <label className="field">
                              <span className="lbl">{t("library.suite.wizard.roleName")}</span>
                              <input
                                className="input sm mono"
                                aria-label={t("library.suite.wizard.roleName")}
                                aria-invalid={roleSlugBad || roleDup || undefined}
                                value={prof.name}
                                onChange={(e) => renameRole(idx, e.target.value)}
                              />
                              {roleSlugBad ? (
                                <span className="lib-field-err" role="alert">
                                  {t("library.suite.wizard.slugError")}
                                </span>
                              ) : roleDup ? (
                                <span className="lib-field-err" role="alert">
                                  {t("library.suite.wizard.dupRoleError")}
                                </span>
                              ) : null}
                            </label>
                            <label className="field">
                              <span className="lbl">{t("library.suite.wizard.roleDesc")}</span>
                              <input
                                className="input sm"
                                placeholder={t("library.suite.wizard.roleDesc")}
                                value={prof.description}
                                onChange={(e) =>
                                  setProfiles((prev) =>
                                    prev.map((p, i) => (i === idx ? { ...p, description: e.target.value } : p)),
                                  )
                                }
                              />
                            </label>
                          </div>

                          <div className="field">
                            <span className="lbl">{t("library.suite.wizard.roleArchetype")}</span>
                            <div className="suite-wiz-pill-row">
                              {ROLE_ARCHETYPES.map((a) => (
                                <button
                                  key={a}
                                  type="button"
                                  className={`lib-mini-pill${(prof.archetype ?? arch) === a ? " is-on" : ""}`}
                                  data-archetype={a}
                                  title={t(`library.archetype.${a}` as "library.archetype.planner")}
                                  aria-pressed={(prof.archetype ?? arch) === a}
                                  onClick={() =>
                                    setProfiles((prev) => prev.map((p, i) => (i === idx ? { ...p, archetype: a } : p)))
                                  }
                                >
                                  <Icon name={ARCHETYPE_ICON[a]} cls="xs" />
                                  <span>{t(`library.archetype.short.${a}` as "library.archetype.short.planner")}</span>
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="field">
                            <span className="lbl">{t("library.suite.wizard.roleGrant")}</span>
                            <div className="suite-wiz-pill-row">
                              {ACCESS_MODES.map((am) => (
                                <button
                                  key={am}
                                  type="button"
                                  className={`lib-mini-pill${(prof.access ?? "workspace") === am ? " is-on" : ""}`}
                                  aria-pressed={(prof.access ?? "workspace") === am}
                                  onClick={() =>
                                    setProfiles((prev) => prev.map((p, i) => (i === idx ? { ...p, access: am } : p)))
                                  }
                                >
                                  {t(
                                    am === "read-only" ? "library.profile.readOnlyTag" : "library.profile.workspaceTag",
                                  )}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="field">
                            <span className="lbl">{t("library.profile.wizard.executorBind")}</span>
                            <div className="suite-wiz-pill-row">
                              <button
                                type="button"
                                className={`lib-mini-pill${!prof.executor ? " is-on" : ""}`}
                                aria-pressed={!prof.executor}
                                onClick={() =>
                                  setProfiles((prev) =>
                                    prev.map((p, i) =>
                                      i === idx ? { ...p, executor: null, model: null, effort: null } : p,
                                    ),
                                  )
                                }
                              >
                                {t("library.profile.wizard.executorFollowRouting")}
                              </button>
                              {visibleRoleExecs.map((ex) => (
                                <button
                                  key={ex.id}
                                  type="button"
                                  className={`lib-mini-pill${prof.executor === ex.id ? " is-on" : ""}`}
                                  aria-pressed={prof.executor === ex.id}
                                  onClick={() =>
                                    setProfiles((prev) =>
                                      prev.map((p, i) =>
                                        i === idx
                                          ? {
                                              ...p,
                                              executor: ex.id,
                                              model: p.executor === ex.id ? p.model : null,
                                              effort: p.executor === ex.id ? p.effort : null,
                                            }
                                          : p,
                                      ),
                                    )
                                  }
                                >
                                  <ExecLogo executor={ex.id} />
                                  <span>{ex.name}</span>
                                </button>
                              ))}
                              {hiddenRoleExecCount > 0 ? (
                                <button
                                  type="button"
                                  className="routing-slot-more-btn num"
                                  onClick={() =>
                                    setShowAllExecByRole((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(prof._id)) next.delete(prof._id);
                                      else next.add(prof._id);
                                      return next;
                                    })
                                  }
                                >
                                  {roleExecExpanded
                                    ? t("library.routing.lessRefs")
                                    : t("library.routing.moreRefs", { count: hiddenRoleExecCount })}
                                </button>
                              ) : null}
                            </div>
                          </div>

                          {prof.executor ? (
                            <div className="lib-form-grid-2">
                              {roleModels.length > 0 ? (
                                <label className="field">
                                  <span className="lbl">{t("library.profile.model")}</span>
                                  <select
                                    className="input sm mono"
                                    value={prof.model ?? ""}
                                    onChange={(e) => {
                                      const nextModel = e.target.value || null;
                                      const opt = roleModels.find((m) => m.id === nextModel);
                                      setProfiles((prev) =>
                                        prev.map((p, i) =>
                                          i === idx
                                            ? {
                                                ...p,
                                                model: nextModel,
                                                effort:
                                                  p.effort &&
                                                  opt &&
                                                  opt.efforts.length > 0 &&
                                                  !opt.efforts.includes(p.effort)
                                                    ? null
                                                    : p.effort,
                                              }
                                            : p,
                                        ),
                                      );
                                    }}
                                  >
                                    <option value="">{t("library.routing.followDefault")}</option>
                                    {prof.model && !roleModels.some((m) => m.id === prof.model) ? (
                                      <option value={prof.model}>{prof.model}</option>
                                    ) : null}
                                    {roleModels.map((m) => (
                                      <option key={m.id} value={m.id}>
                                        {m.label || m.id}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              ) : (
                                <label className="field">
                                  <span className="lbl">{t("library.profile.model")}</span>
                                  <input
                                    className="input sm mono"
                                    placeholder={t("library.routing.followDefault")}
                                    value={prof.model ?? ""}
                                    onChange={(e) =>
                                      setProfiles((prev) =>
                                        prev.map((p, i) => (i === idx ? { ...p, model: e.target.value || null } : p)),
                                      )
                                    }
                                  />
                                </label>
                              )}

                              {roleEfforts.length > 0 ? (
                                <label className="field">
                                  <span className="lbl">{t("library.profile.effort")}</span>
                                  <select
                                    className="input sm"
                                    value={prof.effort ?? ""}
                                    onChange={(e) =>
                                      setProfiles((prev) =>
                                        prev.map((p, i) => (i === idx ? { ...p, effort: e.target.value || null } : p)),
                                      )
                                    }
                                  >
                                    <option value="">{t("library.routing.followDefault")}</option>
                                    {roleEfforts.map((eff) => (
                                      <option key={eff} value={eff}>
                                        {eff}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              ) : null}
                            </div>
                          ) : null}

                          {otherRoles.length > 0 ? (
                            <div className="field">
                              <span className="lbl">{t("library.suite.wizard.roleHetero")}</span>
                              <div className="suite-wiz-pill-row">
                                {otherRoles.map((target) => {
                                  const selected = prof.preferHeterogeneousFrom?.includes(target) ?? false;
                                  return (
                                    <button
                                      key={target}
                                      type="button"
                                      className={`lib-mini-pill mono${selected ? " is-on" : ""}`}
                                      aria-pressed={selected}
                                      onClick={() =>
                                        setProfiles((prev) =>
                                          prev.map((p, i) => {
                                            if (i !== idx) return p;
                                            const cur = new Set(p.preferHeterogeneousFrom ?? []);
                                            if (cur.has(target)) cur.delete(target);
                                            else cur.add(target);
                                            return { ...p, preferHeterogeneousFrom: [...cur] };
                                          }),
                                        )
                                      }
                                    >
                                      {target}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          ) : null}

                          <label className="field">
                            <span className="lbl">{t("library.profile.wizard.instructions")}</span>
                            <textarea
                              className="input mono"
                              rows={3}
                              value={prof.text}
                              onChange={(e) =>
                                setProfiles((prev) =>
                                  prev.map((p, i) => (i === idx ? { ...p, text: e.target.value } : p)),
                                )
                              }
                            />
                          </label>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </WizardStep>
          ) : step === 2 ? (
            <WizardStep stepKey="suite-step-3">
              <WizardHead title={t("library.suite.wizard.step3Head")} sub={t("library.suite.wizard.step3Sub")} />

              <SuiteMiniTopology
                orchestration={draftOrchestration}
                profiles={profiles}
                rolePreviews={livePreview.roles}
                selectedRole={selectedTopoRole}
                onSelectRole={setSelectedTopoRole}
              />

              <WizardSection
                title={t("library.suite.topology")}
                aside={
                  <button
                    type="button"
                    className="btn xs"
                    disabled={!defaultRuleTarget}
                    onClick={() => {
                      if (!defaultRuleTarget) return;
                      setRules((prev) => [
                        ...prev,
                        withKey({
                          fromProfile: validEntry,
                          toProfiles: [defaultRuleTarget],
                          allowedScopes: ["same-workspace", "sibling-worktree"],
                          defaultGate: "auto",
                          requireExplicitReport: true,
                        }),
                      ]);
                    }}
                  >
                    <Icon name="plus" cls="xs" />
                    <span>{t("library.suite.addRule")}</span>
                  </button>
                }
              >
                {rules.map((r, idx) => (
                  <div key={r._id} className="suite-wiz-rule-card">
                    <div className="suite-wiz-rule-top">
                      <div className="field suite-wiz-rule-field">
                        <span className="lbl">{t("library.suite.wizard.fromLabel")}</span>
                        <div className="suite-wiz-pill-row">
                          {activeSuiteRoles.map((roleName) => (
                            <button
                              key={roleName}
                              type="button"
                              className={`lib-mini-pill mono${r.fromProfile === roleName ? " is-on" : ""}`}
                              aria-pressed={r.fromProfile === roleName}
                              onClick={() =>
                                setRules((prev) =>
                                  prev.map((x, i) => {
                                    if (i !== idx) return x;
                                    const filteredTo = x.toProfiles.filter((tp) => tp !== roleName);
                                    const fallbackTo =
                                      filteredTo.length > 0
                                        ? filteredTo
                                        : roleTargetsPool.filter((tp) => tp !== roleName).slice(0, 1);
                                    return { ...x, fromProfile: roleName, toProfiles: fallbackTo };
                                  }),
                                )
                              }
                            >
                              {roleName}
                            </button>
                          ))}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("common.delete")}
                        onClick={() => setRules((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Icon name="trash" cls="xs" />
                      </button>
                    </div>

                    <div className="field">
                      <span className="lbl">{t("library.suite.wizard.toLabel")}</span>
                      <div className="suite-wiz-pill-row">
                        {roleTargetsPool
                          .filter((target) => target !== r.fromProfile)
                          .map((target) => {
                            const on = r.toProfiles.includes(target);
                            return (
                              <button
                                key={target}
                                type="button"
                                className={`lib-mini-pill mono${on ? " is-on" : ""}`}
                                aria-pressed={on}
                                onClick={() =>
                                  setRules((prev) =>
                                    prev.map((x, i) => {
                                      if (i !== idx) return x;
                                      const next = new Set(x.toProfiles);
                                      if (next.has(target)) {
                                        if (next.size > 1) next.delete(target);
                                      } else {
                                        next.add(target);
                                      }
                                      return { ...x, toProfiles: [...next] };
                                    }),
                                  )
                                }
                              >
                                {target}
                              </button>
                            );
                          })}
                      </div>
                    </div>

                    <div className="suite-wiz-rule-grid">
                      <div className="field">
                        <span className="lbl">{t("library.suite.wizard.scopesLabel")}</span>
                        <div className="suite-wiz-pill-row">
                          {DELEGATION_SCOPES.map((sc) => {
                            const on = r.allowedScopes.includes(sc);
                            return (
                              <button
                                key={sc}
                                type="button"
                                className={`lib-mini-pill${on ? " is-on" : ""}`}
                                aria-pressed={on}
                                onClick={() =>
                                  setRules((prev) =>
                                    prev.map((x, i) => {
                                      if (i !== idx) return x;
                                      const next = new Set(x.allowedScopes);
                                      if (next.has(sc)) {
                                        if (next.size > 1) next.delete(sc);
                                      } else {
                                        next.add(sc);
                                      }
                                      return { ...x, allowedScopes: [...next] };
                                    }),
                                  )
                                }
                              >
                                {t(`library.suite.wizard.scope.${sc}` as "library.suite.wizard.scope.same-workspace")}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="field">
                        <span className="lbl">{t("library.suite.wizard.gateLabel")}</span>
                        <fieldset className="seg" aria-label={t("library.suite.wizard.gateLabel")}>
                          {DEFAULT_GATES.map((dg) => (
                            <button
                              key={dg}
                              type="button"
                              aria-pressed={r.defaultGate === dg}
                              onClick={() =>
                                setRules((prev) => prev.map((x, i) => (i === idx ? { ...x, defaultGate: dg } : x)))
                              }
                            >
                              {t(`library.suite.wizard.gate.${dg}` as "library.suite.wizard.gate.auto")}
                            </button>
                          ))}
                        </fieldset>
                      </div>
                    </div>
                  </div>
                ))}
              </WizardSection>

              <WizardToggleList>
                <WizardToggleRow
                  icon="lock"
                  title={t("library.suite.wizard.requireHumanApproval")}
                  description={t("library.suite.wizard.requireHumanApprovalDesc")}
                  checked={hasHumanApprovalGate}
                  onChange={toggleHumanApprovalGate}
                />
              </WizardToggleList>

              <WizardSection
                title={t("library.suite.wizard.gatesTitle")}
                aside={
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() =>
                      setGates((prev) => [
                        ...prev,
                        withKey({
                          id: `gate-${prev.length + 1}`,
                          description: t("library.suite.defaultGateDesc"),
                          requiredReportStatus: "done",
                          humanApprovalRequired: false,
                        }),
                      ])
                    }
                  >
                    <Icon name="plus" cls="xs" />
                    <span>{t("library.suite.addGate")}</span>
                  </button>
                }
              >
                {gates.map((g, idx) => (
                  <div key={g._id} className="lib-ref-row">
                    <div className="lib-form-grid-2">
                      <input
                        className="input sm mono"
                        aria-label={t("library.suite.wizard.gatesTitle")}
                        value={g.id}
                        onChange={(e) =>
                          setGates((prev) => prev.map((x, i) => (i === idx ? { ...x, id: e.target.value } : x)))
                        }
                      />
                      <div className="acts">
                        <input
                          className="input sm"
                          style={{ flex: 1 }}
                          aria-label={t("library.suite.wizard.description")}
                          value={g.description}
                          onChange={(e) =>
                            setGates((prev) =>
                              prev.map((x, i) => (i === idx ? { ...x, description: e.target.value } : x)),
                            )
                          }
                        />
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("common.delete")}
                          onClick={() => setGates((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Icon name="trash" cls="xs" />
                        </button>
                      </div>
                    </div>
                    <label className="field">
                      <span className="lbl">{t("library.suite.wizard.roleName")}</span>
                      <select
                        className="input sm"
                        value={g.requiredProfile ?? ""}
                        onChange={(e) => {
                          const nextProf = e.target.value || undefined;
                          setGates((prev) => prev.map((x, i) => (i === idx ? { ...x, requiredProfile: nextProf } : x)));
                        }}
                      >
                        <option value="">{t("effort.none")}</option>
                        {activeSuiteRoles.map((roleName) => (
                          <option key={roleName} value={roleName}>
                            {profileDisplayTitle(t, roleName)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <WizardToggleList>
                      <WizardToggleRow
                        icon="lock"
                        title={t("library.suite.detail.humanApproval")}
                        checked={g.humanApprovalRequired}
                        onChange={(checked) =>
                          setGates((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, humanApprovalRequired: checked } : x)),
                          )
                        }
                      />
                    </WizardToggleList>
                  </div>
                ))}
              </WizardSection>
            </WizardStep>
          ) : (
            <WizardStep stepKey="suite-step-4">
              <WizardHead title={t("library.suite.wizard.step4Head")} sub={t("library.suite.wizard.step4Sub")} />

              <WizardSection title={t("library.suite.wizard.previewTitle")}>
                <div className="suite-roster-list">
                  {livePreview.roles.map((role) => {
                    const arch = role.archetype ?? inferArchetype(role.role);
                    return (
                      <div key={role.role} className="suite-roster-row">
                        <span className="suite-roster-tile" data-archetype={arch}>
                          <Icon name={ARCHETYPE_ICON[arch]} cls="xs" />
                        </span>
                        <div className="suite-roster-main">
                          <div className="orch-title-row">
                            <strong className="mono">{role.role}</strong>
                            {role.access === "read-only" ? (
                              <span className="orch-pill is-muted">{t("library.profile.readOnlyTag")}</span>
                            ) : null}
                          </div>
                        </div>
                        <span className="orch-chip">
                          {role.resolvedExecutor ? (
                            <>
                              <span className="orch-chip-logo">
                                <ExecLogo executor={role.resolvedExecutor} />
                              </span>
                              <span>{EXECUTOR_NAMES[role.resolvedExecutor] ?? role.resolvedExecutor}</span>
                            </>
                          ) : (
                            <span>{t("library.routing.statusNone")}</span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </WizardSection>

              <label className="field">
                <span className="lbl">{t("library.suite.wizard.whenToUse")}</span>
                <input
                  className="input"
                  maxLength={240}
                  placeholder={t("library.suite.wizard.whenToUsePlaceholder")}
                  value={whenToUse}
                  onChange={(e) => setWhenToUse(e.target.value)}
                />
              </label>

              <label className="field">
                <span className="lbl">SUITE.md</span>
                <textarea
                  className="input mono"
                  rows={5}
                  maxLength={32_768}
                  required
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </label>

              <WizardSection
                title={t("library.suite.wizard.startersTitle")}
                aside={
                  starters.length < 4 ? (
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => setStarters((prev) => [...prev, withKey({ label: "", prompt: "" })])}
                    >
                      <Icon name="plus" cls="xs" />
                      <span>{t("library.suite.wizard.addStarter")}</span>
                    </button>
                  ) : null
                }
              >
                {starters.map((st, idx) => (
                  <div key={st._id} className="suite-wiz-starter-row">
                    <div className="lib-ref-head">
                      <input
                        className="input sm"
                        placeholder={t("library.suite.wizard.starterLabel")}
                        value={st.label}
                        onChange={(e) =>
                          setStarters((prev) => prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))
                        }
                      />
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("common.delete")}
                        onClick={() => setStarters((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Icon name="trash" cls="xs" />
                      </button>
                    </div>
                    <input
                      className="input sm"
                      placeholder={t("library.suite.wizard.starterPrompt")}
                      value={st.prompt}
                      onChange={(e) =>
                        setStarters((prev) => prev.map((x, i) => (i === idx ? { ...x, prompt: e.target.value } : x)))
                      }
                    />
                  </div>
                ))}
              </WizardSection>

              <WizardSection
                title={t("library.suite.templates")}
                aside={
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() =>
                      setTemplates((prev) => [
                        ...prev,
                        withKey({ path: `template-${prev.length + 1}.md`, text: "# Template\n\n" }),
                      ])
                    }
                  >
                    <Icon name="plus" cls="xs" />
                    <span>{t("library.suite.addTemplate")}</span>
                  </button>
                }
              >
                {templates.map((tpl, idx) => (
                  <div key={tpl._id} className="lib-ref-row">
                    <div className="lib-ref-head">
                      <input
                        className="input sm mono"
                        value={tpl.path}
                        onChange={(e) =>
                          setTemplates((prev) => prev.map((x, i) => (i === idx ? { ...x, path: e.target.value } : x)))
                        }
                      />
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("common.delete")}
                        onClick={() => setTemplates((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Icon name="trash" cls="xs" />
                      </button>
                    </div>
                    <textarea
                      className="input mono"
                      rows={3}
                      value={tpl.text}
                      onChange={(e) =>
                        setTemplates((prev) => prev.map((x, i) => (i === idx ? { ...x, text: e.target.value } : x)))
                      }
                    />
                  </div>
                ))}
              </WizardSection>

              <label className="field">
                <span className="lbl">{t("library.note")}</span>
                <input className="input" maxLength={240} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
            </WizardStep>
          )}
        </fieldset>

        {validation ? <div className="notice err">{validation}</div> : null}
        <LibraryError mutation={mutation} done={close} />
      </div>

      <WizardFooter
        stepLabel={`${step + 1} / 4`}
        onBack={step > 0 ? () => setStep((s) => s - 1) : undefined}
        left={
          entry ? (
            <>
              <button
                type="button"
                className="btn ghost"
                disabled={mutation.locked}
                onClick={async () => {
                  if (
                    !(await overlays.confirm({ title: t("library.remove"), body: entry.resource.name, danger: true }))
                  )
                    return;
                  if (
                    await mutation.perform({
                      type: "library.remove",
                      commandId: newCommandId(),
                      entryId: entry.id,
                      revision: entry.revision,
                    })
                  )
                    close();
                }}
              >
                {t("library.remove")}
              </button>
              {host.client.libraryPackageExport ? (
                <button type="button" className="btn ghost" onClick={() => void exportPkg()}>
                  <Icon name="download" cls="xs" />
                  <span>{t("library.skill.exportPkg")}</span>
                </button>
              ) : null}
            </>
          ) : null
        }
        onCancel={close}
        primaryType="submit"
        primaryArrow={step < 3}
        primaryDisabled={mutation.locked || (step === 0 && !step0Valid) || (step === 1 && !step1Valid)}
        primaryLabel={
          step < 3 ? t("wizard.next") : entry ? t("library.suite.wizard.saveBtn") : t("library.suite.wizard.createBtn")
        }
      />
    </form>
  );
}
