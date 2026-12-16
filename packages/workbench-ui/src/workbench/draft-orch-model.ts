// Pure orchestration Suite/Profile selection models and display helpers.
// Kept strictly free of React components and CSS imports so eager shells (Conversation, GraphInspector)
// never pull DraftOrchPickers or new-agent-orchestration.css into the bootstrap bundle.
import type {
  AgentAccessMode,
  ExecutorId,
  GraphLaunchMode,
  LibraryEntry,
  OrchestrationMode,
  ProfilePackage,
  RoleArchetype,
  RoutingSource,
  SuiteCategory,
  SuitePackage,
  SuiteStarter,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import type { T } from "../i18n.tsx";
import type { IconName } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";

export const SUITE_CATEGORIES: readonly SuiteCategory[] = ["delivery", "quality", "knowledge", "multi-host"];
export const ROLE_ARCHETYPES: readonly RoleArchetype[] = ["planner", "scout", "builder", "critic", "chronicler"];

export interface ProfileChoice {
  name: string;
  source: "suite" | "library" | "builtin";
  description: string;
  access: AgentAccessMode;
  archetype?: RoleArchetype | undefined;
  executor?: ExecutorId | null | undefined;
  model?: string | null;
  effort?: string | null;
  preferHeterogeneousFrom?: string[] | undefined;
  requiredHostTags?: string[] | undefined;
  skillsCount: number;
  mcpCount: number;
  nativeSubagentEligible: boolean;
  isEntry?: boolean;
}

export interface SuiteChoice {
  name: string;
  source: "builtin" | "library";
  category: SuiteCategory;
  description: string;
  whenToUse?: string | undefined;
  starters?: SuiteStarter[] | undefined;
  mode: OrchestrationMode;
  entryProfile: string;
  worktreePolicy: "none" | "optional" | "parallel-writes-require-worktree";
  profiles: ProfileChoice[];
  sharedSkillsCount: number;
  gatesCount: number;
  hasHeterogeneous?: boolean;
  hasHumanGate?: boolean;
  isCrossHost?: boolean;
}

export interface DraftOrchSelection {
  suite: string | null;
  profile: string | null;
  graphLaunchMode?: GraphLaunchMode | undefined;
}

export interface GroupedProfileChoices {
  suiteRoles: ProfileChoice[];
  customProfiles: ProfileChoice[];
  builtinProfiles: ProfileChoice[];
}

export interface ResolvedDraftOrchState {
  activeSuite: SuiteChoice | null;
  effectiveProfileName: string | null;
  effectiveProfile: ProfileChoice | null;
  profileInherited: boolean;
  isCustomized: boolean;
}

const FALLBACK_SUITES: readonly SuiteChoice[] = [
  {
    name: "goal-driven",
    source: "builtin",
    category: "delivery",
    description:
      "Goal-driven convergence loop: locks explicit success criteria, drives bounded plan -> execute/debug -> independent verify cycles until every goal criterion passes.",
    mode: "hub-spoke",
    entryProfile: "coordinator",
    worktreePolicy: "optional",
    sharedSkillsCount: 0,
    gatesCount: 1,
    hasHeterogeneous: true,
    profiles: [
      {
        name: "coordinator",
        source: "suite",
        description:
          "Anchors success criteria, coordinates plan/execute/verify loops, and converges on verified goals.",
        access: "workspace",
        archetype: "planner",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: false,
        isEntry: true,
      },
      {
        name: "researcher",
        source: "suite",
        description: "Investigates context, clarifies trade-offs, and defines acceptance criteria read-only.",
        access: "read-only",
        archetype: "scout",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "builder",
        source: "suite",
        description: "Delivers scoped changes and fixes toward the active goal.",
        access: "workspace",
        archetype: "builder",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "reviewer",
        source: "suite",
        description: "Independently verifies tests, diffs, risks, and goal criteria without modifying files.",
        access: "read-only",
        archetype: "critic",
        preferHeterogeneousFrom: ["builder", "writer"],
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
    ],
  },
  {
    name: "spec-driven",
    source: "builtin",
    category: "delivery",
    description:
      "Spec-driven delivery integrated with Ramulus Spec: drafts and validates Specs under Planning Boundary, pauses for human approval, implements tasks in worktrees, and verifies against Spec criteria.",
    mode: "pipeline-dag",
    entryProfile: "coordinator",
    worktreePolicy: "parallel-writes-require-worktree",
    sharedSkillsCount: 1,
    gatesCount: 2,
    hasHeterogeneous: true,
    hasHumanGate: true,
    profiles: [
      {
        name: "coordinator",
        source: "suite",
        description: "Guides Spec authoring, honors human approval gates, and coordinates task implementation.",
        access: "workspace",
        archetype: "planner",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: false,
        isEntry: true,
      },
      {
        name: "researcher",
        source: "suite",
        description: "Drafts, critiques, and revises Ramulus Spec documents under a strict Planning Boundary.",
        access: "read-only",
        archetype: "scout",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "builder",
        source: "suite",
        description: "Implements approved Spec checklist tasks in assigned workspaces or sibling worktrees.",
        access: "workspace",
        archetype: "builder",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "reviewer",
        source: "suite",
        description: "Independently verifies Spec acceptance criteria before tasks are checked off.",
        access: "read-only",
        archetype: "critic",
        preferHeterogeneousFrom: ["builder", "writer"],
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
    ],
  },
  {
    name: "parallel-fanout",
    source: "builtin",
    category: "delivery",
    description:
      "Divide-and-conquer parallel delivery: splits independent tracks across isolated worktrees or deliverables, reviews heterogeneously, and merges cleanly.",
    mode: "worktree-fanout",
    entryProfile: "coordinator",
    worktreePolicy: "parallel-writes-require-worktree",
    sharedSkillsCount: 0,
    gatesCount: 2,
    hasHeterogeneous: true,
    profiles: [
      {
        name: "coordinator",
        source: "suite",
        description:
          "Breaks complex goals into bounded assignments, delegates to specialists, and synthesizes deliverables.",
        access: "workspace",
        archetype: "planner",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: false,
        isEntry: true,
      },
      {
        name: "researcher",
        source: "suite",
        description: "Investigates codebases, documents, notes, and history read-only.",
        access: "read-only",
        archetype: "scout",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "builder",
        source: "suite",
        description: "Delivers scoped changes in an assigned workspace or isolated worktree.",
        access: "workspace",
        archetype: "builder",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "reviewer",
        source: "suite",
        description: "Independently audits diffs, tests, documents, and claims without modifying files.",
        access: "read-only",
        archetype: "critic",
        preferHeterogeneousFrom: ["builder", "writer"],
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
    ],
  },
  {
    name: "pipeline",
    source: "builtin",
    category: "delivery",
    description:
      "Staged sequential DAG: Discover or Diagnose -> Plan, Build, Fix, or Draft -> Independent Verify with explicit handoff reports.",
    mode: "pipeline-dag",
    entryProfile: "coordinator",
    worktreePolicy: "optional",
    sharedSkillsCount: 0,
    gatesCount: 1,
    hasHeterogeneous: true,
    profiles: [
      {
        name: "coordinator",
        source: "suite",
        description: "Orchestrates staged DAG handoffs and validates completion gates.",
        access: "workspace",
        archetype: "planner",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: false,
        isEntry: true,
      },
      {
        name: "researcher",
        source: "suite",
        description: "Maps files, sources, and root causes read-only.",
        access: "read-only",
        archetype: "scout",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "builder",
        source: "suite",
        description: "Implements scoped changes from upstream findings.",
        access: "workspace",
        archetype: "builder",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "reviewer",
        source: "suite",
        description: "Independently verifies tests, citations, and acceptance criteria.",
        access: "read-only",
        archetype: "critic",
        preferHeterogeneousFrom: ["builder", "writer"],
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
    ],
  },
  {
    name: "council",
    source: "builtin",
    category: "knowledge",
    description:
      "Multi-angle deliberation & audit council: fans out parallel read-only researchers and critics, cross-checks heterogeneously, and gates edits on human approval.",
    mode: "council",
    entryProfile: "coordinator",
    worktreePolicy: "none",
    sharedSkillsCount: 0,
    gatesCount: 1,
    hasHeterogeneous: true,
    hasHumanGate: true,
    profiles: [
      {
        name: "coordinator",
        source: "suite",
        description: "Partitions angles, coordinates cross-checking, and synthesizes verdicts.",
        access: "workspace",
        archetype: "planner",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: false,
        isEntry: true,
      },
      {
        name: "researcher",
        source: "suite",
        description: "Explores one assigned perspective read-only.",
        access: "read-only",
        archetype: "scout",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "reviewer",
        source: "suite",
        description: "Verifies claims, security boundaries, and reasoning against ground truth.",
        access: "read-only",
        archetype: "critic",
        preferHeterogeneousFrom: ["builder", "writer"],
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
      {
        name: "writer",
        source: "suite",
        description: "Drafts human-approved decision briefs and polished deliverables.",
        access: "workspace",
        archetype: "chronicler",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: true,
      },
    ],
  },
];

function profileChoiceFromPackage(
  pkg: ProfilePackage,
  sourceOverride?: "suite" | "library" | "builtin",
): ProfileChoice {
  return {
    name: pkg.name,
    source: sourceOverride ?? pkg.source,
    description: pkg.description,
    access: pkg.access ?? "workspace",
    ...(pkg.archetype ? { archetype: pkg.archetype } : {}),
    ...(pkg.executor !== undefined ? { executor: pkg.executor } : {}),
    ...(pkg.model !== undefined ? { model: pkg.model } : {}),
    ...(pkg.effort !== undefined ? { effort: pkg.effort } : {}),
    ...(pkg.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: pkg.preferHeterogeneousFrom } : {}),
    ...(pkg.requiredHostTags?.length ? { requiredHostTags: pkg.requiredHostTags } : {}),
    skillsCount: (pkg.bundledSkills?.length ?? 0) + (pkg.optionalLibrarySkills?.length ?? 0),
    mcpCount: (pkg.bundledMcp?.length ?? 0) + (pkg.optionalLibraryMcp?.length ?? 0),
    nativeSubagentEligible: pkg.nativeSubagentEligible ?? true,
  };
}

function resolveSuiteRoleChoices(
  entry: string,
  bundled: readonly ProfileChoice[],
  requiresProfiles: readonly string[] | undefined,
  delegationRules: readonly { fromProfile: string; toProfiles: readonly string[] }[],
  acceptanceGates: readonly { requiredProfile?: string | undefined }[],
  knownProfiles: ReadonlyMap<string, ProfileChoice>,
): ProfileChoice[] {
  const bundledByName = new Map(bundled.map((p) => [p.name, p]));
  const out: ProfileChoice[] = [];
  const seen = new Set<string>();
  const add = (slug: string | undefined) => {
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    const hit = bundledByName.get(slug) ?? knownProfiles.get(slug);
    if (hit) {
      out.push({ ...hit, source: "suite", isEntry: slug === entry });
    } else {
      out.push({
        name: slug,
        source: "suite",
        description: slug,
        access: "workspace",
        skillsCount: 0,
        mcpCount: 0,
        nativeSubagentEligible: slug !== entry,
        isEntry: slug === entry,
      });
    }
  };
  add(entry);
  for (const p of bundled) add(p.name);
  for (const slug of requiresProfiles ?? []) add(slug);
  for (const rule of delegationRules) {
    add(rule.fromProfile);
    for (const to of rule.toProfiles) add(to);
  }
  for (const gate of acceptanceGates) add(gate.requiredProfile);
  return out;
}

function suiteChoiceFromPackage(pkg: SuitePackage, knownProfiles: ReadonlyMap<string, ProfileChoice>): SuiteChoice {
  const entry = pkg.orchestration.entryProfile;
  const bundled = pkg.profiles.map((p) => ({
    ...profileChoiceFromPackage(p, "suite"),
    isEntry: p.name === entry,
  }));
  const profiles = resolveSuiteRoleChoices(
    entry,
    bundled,
    pkg.requiresProfiles,
    pkg.orchestration.delegationRules,
    pkg.orchestration.acceptanceGates,
    knownProfiles,
  );
  return {
    name: pkg.name,
    source: pkg.source,
    category: pkg.category ?? "delivery",
    description: pkg.description,
    ...(pkg.whenToUse ? { whenToUse: pkg.whenToUse } : {}),
    ...(pkg.starters?.length ? { starters: pkg.starters } : {}),
    mode: pkg.orchestration.mode,
    entryProfile: entry,
    worktreePolicy: pkg.orchestration.worktreePolicy,
    sharedSkillsCount: (pkg.sharedSkills?.length ?? 0) + (pkg.requiresSkills?.length ?? 0),
    gatesCount: pkg.orchestration.acceptanceGates?.length ?? 0,
    hasHeterogeneous: profiles.some((p) => (p.preferHeterogeneousFrom?.length ?? 0) > 0 || p.archetype === "critic"),
    hasHumanGate:
      Boolean(pkg.orchestration.acceptanceGates?.some((g) => g.humanApprovalRequired)) ||
      Boolean(pkg.orchestration.delegationRules?.some((r) => r.defaultGate === "human")),
    isCrossHost:
      pkg.orchestration.mode === "cross-host-hybrid" ||
      Boolean(pkg.orchestration.delegationRules?.some((r) => r.allowedScopes.includes("cross-host"))),
    profiles,
  };
}

export function resolveSuiteChoices(
  catalog: readonly SuitePackage[] | null | undefined,
  library: readonly LibraryEntry[],
  profileCatalog?: readonly ProfilePackage[] | null | undefined,
): SuiteChoice[] {
  const knownProfiles = new Map<string, ProfileChoice>();
  for (const p of profileCatalog ?? []) {
    knownProfiles.set(p.name, profileChoiceFromPackage(p));
  }
  for (const entry of library) {
    if (entry.disabled || entry.resource.kind !== "profile") continue;
    const p = entry.resource;
    knownProfiles.set(p.name, {
      name: p.name,
      source: "library",
      description: p.description,
      access: p.access ?? "workspace",
      ...(p.archetype ? { archetype: p.archetype } : {}),
      ...(p.executor !== undefined ? { executor: p.executor } : {}),
      ...(p.model !== undefined ? { model: p.model } : {}),
      ...(p.effort !== undefined ? { effort: p.effort } : {}),
      ...(p.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
      ...(p.requiredHostTags?.length ? { requiredHostTags: p.requiredHostTags } : {}),
      skillsCount: (p.bundledSkills?.length ?? 0) + (p.optionalLibrarySkills?.length ?? 0),
      mcpCount: (p.bundledMcp?.length ?? 0) + (p.optionalLibraryMcp?.length ?? 0),
      nativeSubagentEligible: p.nativeSubagentEligible ?? true,
    });
  }

  const byName = new Map<string, SuiteChoice>();

  for (const pkg of catalog ?? []) {
    byName.set(pkg.name, suiteChoiceFromPackage(pkg, knownProfiles));
  }

  for (const entry of library) {
    if (entry.disabled || entry.resource.kind !== "suite") continue;
    const r = entry.resource;
    const entryRole = r.orchestration.entryProfile;
    const bundled: ProfileChoice[] = r.profiles.map((p) => ({
      name: p.name,
      source: "suite",
      description: p.description,
      access: p.access ?? "workspace",
      ...(p.archetype ? { archetype: p.archetype } : {}),
      ...(p.executor !== undefined ? { executor: p.executor } : {}),
      ...(p.model !== undefined ? { model: p.model } : {}),
      ...(p.effort !== undefined ? { effort: p.effort } : {}),
      ...(p.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
      ...(p.requiredHostTags?.length ? { requiredHostTags: p.requiredHostTags } : {}),
      skillsCount: (p.bundledSkills?.length ?? 0) + (p.optionalLibrarySkills?.length ?? 0),
      mcpCount: (p.bundledMcp?.length ?? 0) + (p.optionalLibraryMcp?.length ?? 0),
      nativeSubagentEligible: p.nativeSubagentEligible ?? true,
      isEntry: p.name === entryRole,
    }));
    const profiles = resolveSuiteRoleChoices(
      entryRole,
      bundled,
      r.requiresProfiles,
      r.orchestration.delegationRules,
      r.orchestration.acceptanceGates,
      knownProfiles,
    );
    byName.set(r.name, {
      name: r.name,
      source: "library",
      category: r.category ?? "delivery",
      description: r.description,
      ...(r.whenToUse ? { whenToUse: r.whenToUse } : {}),
      ...(r.starters?.length ? { starters: r.starters } : {}),
      mode: r.orchestration.mode,
      entryProfile: entryRole,
      worktreePolicy: r.orchestration.worktreePolicy,
      sharedSkillsCount: (r.sharedSkills?.length ?? 0) + (r.requiresSkills?.length ?? 0),
      gatesCount: r.orchestration.acceptanceGates?.length ?? 0,
      hasHeterogeneous: profiles.some((p) => (p.preferHeterogeneousFrom?.length ?? 0) > 0 || p.archetype === "critic"),
      hasHumanGate:
        Boolean(r.orchestration.acceptanceGates?.some((g) => g.humanApprovalRequired)) ||
        Boolean(r.orchestration.delegationRules?.some((rule) => rule.defaultGate === "human")),
      isCrossHost:
        r.orchestration.mode === "cross-host-hybrid" ||
        Boolean(r.orchestration.delegationRules?.some((rule) => rule.allowedScopes.includes("cross-host"))),
      profiles,
    });
  }

  if (byName.size === 0) {
    for (const s of FALLBACK_SUITES) byName.set(s.name, s);
  }

  const all = [...byName.values()];
  const custom = all.filter((s) => s.source === "library").sort((a, b) => a.name.localeCompare(b.name));
  const builtin = all.filter((s) => s.source !== "library");
  return [...custom, ...builtin];
}

export function resolveProfileChoices(opts: {
  activeSuite: SuiteChoice | null;
  catalog: readonly ProfilePackage[] | null | undefined;
  library: readonly LibraryEntry[];
}): GroupedProfileChoices {
  const suiteRoles: ProfileChoice[] = [];
  const taken = new Set<string>();

  if (opts.activeSuite) {
    const entryName = opts.activeSuite.entryProfile;
    const sorted = [...opts.activeSuite.profiles].sort((a, b) => {
      if (a.name === entryName && b.name !== entryName) return -1;
      if (b.name === entryName && a.name !== entryName) return 1;
      return 0;
    });
    for (const role of sorted) {
      if (taken.has(role.name)) continue;
      taken.add(role.name);
      suiteRoles.push({ ...role, source: "suite", isEntry: role.name === entryName });
    }
  }

  const customMap = new Map<string, ProfileChoice>();
  for (const pkg of opts.catalog ?? []) {
    if (pkg.source === "library" && !taken.has(pkg.name)) {
      customMap.set(pkg.name, profileChoiceFromPackage(pkg, "library"));
    }
  }
  for (const entry of opts.library) {
    if (entry.disabled || entry.resource.kind !== "profile") continue;
    const r = entry.resource;
    if (taken.has(r.name)) continue;
    customMap.set(r.name, {
      name: r.name,
      source: "library",
      description: r.description,
      access: r.access ?? "workspace",
      ...(r.archetype ? { archetype: r.archetype } : {}),
      ...(r.executor !== undefined ? { executor: r.executor } : {}),
      ...(r.model !== undefined ? { model: r.model } : {}),
      ...(r.effort !== undefined ? { effort: r.effort } : {}),
      ...(r.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: r.preferHeterogeneousFrom } : {}),
      ...(r.requiredHostTags?.length ? { requiredHostTags: r.requiredHostTags } : {}),
      skillsCount: (r.bundledSkills?.length ?? 0) + (r.optionalLibrarySkills?.length ?? 0),
      mcpCount: (r.bundledMcp?.length ?? 0) + (r.optionalLibraryMcp?.length ?? 0),
      nativeSubagentEligible: r.nativeSubagentEligible ?? true,
    });
  }
  for (const name of customMap.keys()) taken.add(name);

  const builtinMap = new Map<string, ProfileChoice>();
  for (const pkg of opts.catalog ?? []) {
    if (pkg.source === "builtin" && !taken.has(pkg.name)) {
      builtinMap.set(pkg.name, profileChoiceFromPackage(pkg, "builtin"));
    }
  }

  return {
    suiteRoles,
    customProfiles: [...customMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    builtinProfiles: [...builtinMap.values()],
  };
}

export function resolveDraftOrchState(opts: {
  selection: DraftOrchSelection;
  suites: readonly SuiteChoice[];
  profiles: GroupedProfileChoices;
}): ResolvedDraftOrchState {
  const { selection, suites, profiles } = opts;
  const activeSuite = selection.suite ? (suites.find((s) => s.name === selection.suite) ?? null) : null;
  const effectiveProfileName = selection.profile ?? activeSuite?.entryProfile ?? null;
  const profileInherited = selection.profile === null && activeSuite !== null;
  const allProfiles = [...profiles.suiteRoles, ...profiles.customProfiles, ...profiles.builtinProfiles];
  const effectiveProfile = effectiveProfileName
    ? (allProfiles.find((p) => p.name === effectiveProfileName) ?? null)
    : null;
  const isCustomized =
    selection.suite !== null || selection.profile !== null || selection.graphLaunchMode === "confirm";

  return {
    activeSuite,
    effectiveProfileName,
    effectiveProfile,
    profileInherited,
    isCustomized,
  };
}

/**
 * Projects a persisted Agent's `(suite, profile)` onto a clean UI selection where the active Suite's
 * default `entryProfile` collapses to `profile: null` (matching NewAgent draft semantics).
 */
export function normalizeAgentOrchSelection(
  suite: string | null | undefined,
  profile: string | null | undefined,
  suites: readonly SuiteChoice[],
  graphLaunchMode?: GraphLaunchMode | undefined,
): DraftOrchSelection {
  const nextSuite = suite ?? null;
  const rawProfile = profile ?? null;
  const modePatch = graphLaunchMode === "confirm" ? { graphLaunchMode: "confirm" as const } : {};
  if (!nextSuite) return { suite: null, profile: rawProfile, ...modePatch };
  const activeSuite = suites.find((s) => s.name === nextSuite) ?? null;
  const normalizedProfile = rawProfile && activeSuite && rawProfile === activeSuite.entryProfile ? null : rawProfile;
  return { suite: nextSuite, profile: normalizedProfile, ...modePatch };
}

export function formatOrchSelectionLabel(t: T, selection: DraftOrchSelection): string {
  const confirmSuffix = selection.graphLaunchMode === "confirm" ? ` · ${t("draft.orch.launchMode.confirmShort")}` : "";
  if (selection.suite) {
    const title = suiteShortTitle(t, selection.suite);
    return selection.profile ? `${title} · ${selection.profile}${confirmSuffix}` : `${title}${confirmSuffix}`;
  }
  if (selection.profile) return `${selection.profile}${confirmSuffix}`;
  if (selection.graphLaunchMode === "confirm") return t("draft.orch.launchMode.confirm");
  return t("draft.orch.singleMode");
}

export function suiteModeIcon(mode: OrchestrationMode): IconName {
  switch (mode) {
    case "worktree-fanout":
      return "branch";
    case "pipeline-dag":
      return "diagram";
    case "council":
      return "comment";
    case "hub-spoke":
      return "suites";
    case "cross-host-hybrid":
      return "server";
    case "single":
      return "agent";
  }
}

export function suiteModeLabel(t: T, mode: OrchestrationMode): string {
  const key = `library.suite.mode.${mode}` as MessageKey;
  const val = t(key);
  return val === key ? mode : val;
}

export function profileIcon(p: ProfileChoice): IconName {
  if (p.archetype) return archetypeIcon(p.archetype);
  if (p.access === "read-only") return "read";
  return "agent";
}

export function archetypeIcon(archetype: RoleArchetype | null | undefined): IconName {
  switch (archetype) {
    case "planner":
      return "diagram";
    case "scout":
      return "search";
    case "builder":
      return "code";
    case "critic":
      return "shield";
    case "chronicler":
      return "spec";
    default:
      return "agent";
  }
}

export function archetypeLabel(t: T, archetype: RoleArchetype): string {
  const key = `library.archetype.${archetype}` as MessageKey;
  const val = t(key);
  return val === key ? archetype : val;
}

export function suiteCategoryLabel(t: T, category: SuiteCategory | "all"): string {
  if (category === "all") return t("draft.orch.suite.catAll");
  const key = `library.suite.cat.${category}` as MessageKey;
  const val = t(key);
  return val === key ? category : val;
}

export function suiteCategoryShortLabel(t: T, category: SuiteCategory | "all"): string {
  if (category === "all") return t("draft.orch.suite.catAll");
  const key = `draft.orch.suite.cat.${category}` as MessageKey;
  const val = t(key);
  return val === key ? suiteCategoryLabel(t, category) : val;
}

const KNOWN_SUITE_SHORT_KEYS: Readonly<Record<string, MessageKey>> = {
  "goal-driven": "draft.orch.suite.short.goal-driven",
  "spec-driven": "draft.orch.suite.short.spec-driven",
  "parallel-fanout": "draft.orch.suite.short.parallel-fanout",
  pipeline: "draft.orch.suite.short.pipeline",
  council: "draft.orch.suite.short.council",
  bakeoff: "draft.orch.suite.short.bakeoff",
  "cross-host": "draft.orch.suite.short.cross-host",
};

export function suiteShortTitle(t: T, suiteName: string): string {
  const key = KNOWN_SUITE_SHORT_KEYS[suiteName];
  if (!key) return suiteName;
  const val = t(key);
  return val === key ? suiteName : val;
}

export function suiteEmblemIcon(suite: Pick<SuiteChoice, "name" | "mode" | "category">): IconName {
  switch (suite.name) {
    case "goal-driven":
      return "goal";
    case "spec-driven":
      return "spec";
    case "parallel-fanout":
      return "branch";
    case "pipeline":
      return "tree";
    case "council":
      return "shield";
    case "bakeoff":
      return "checks";
    case "cross-host":
      return "server";
    default:
      return suiteModeIcon(suite.mode);
  }
}

export function routingSourceLabel(t: T, source: RoutingSource): string {
  const key = `library.routingSource.${source}` as MessageKey;
  const val = t(key);
  return val === key ? source : val;
}

export function openLibrarySection(
  api: ShellApi | null,
  section: "suites" | "profiles" | "routing",
  focusSuite?: string,
) {
  if (!api) return;
  api.ui?.getState().set((s) => ({
    filter: {
      ...s.filter,
      "library:sec": section,
      ...(focusSuite ? { "library:focusSuite": focusSuite } : {}),
    },
  }));
  api.go?.("library");
}
