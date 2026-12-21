// Guidance-First Adoption Resolver assembling scenario-tailored L0 Environment Guidance,
// zero-install built-in Ramulus Skills (for `ramulus-env`), self-contained Profile & Suite packages,
// and Workspace Library entries into an immutable snapshot.
import { createHash } from "node:crypto";
import {
  type AdoptLibraryOptions,
  type AgentAdoptionSummary,
  adoptLibrary,
  type BuiltinSkillsPolicy,
  type CompanionTurnRole,
  type CompanionWorkspaceGrant,
  type ContentDigest,
  estimateTokens,
  type GraphLaunchMode,
  type GuidanceScenario,
  isBuiltinSkillEnabled,
  type LibraryAdoption,
  type LibraryEntry,
  type LibraryMcp,
  type LibrarySkill,
  type PermissionMode,
  type ProfilePackage,
  type RamulusEnvContext,
  type SkillPackage,
  type SuitePackage,
} from "@ramulus/core";
import { computeTreeDigest } from "./digest.ts";
import { defaultProfileCatalog, type ProfileCatalog } from "./registry.ts";

const NATIVE_SUBAGENT_EXECUTORS = new Set([
  "ramulus",
  "claude",
  "codex",
  "opencode",
  "gemini",
  "grok",
  "copilot",
  "omp",
  "agy",
]);
const MAX_DIGEST_CACHE_ENTRIES = 512;
const entryDigestCache = new Map<string, ContentDigest>();

function entryCachePrefix(entry: LibraryEntry): string {
  return `${entry.id}:${entry.revision}:${entry.createdAt}`;
}

function cachedDigest(
  key: string | null,
  existing: string | undefined,
  files: () => Record<string, string>,
): ContentDigest {
  if (existing) return existing as ContentDigest;
  if (key) {
    const hit = entryDigestCache.get(key);
    if (hit) {
      // Refresh LRU order.
      entryDigestCache.delete(key);
      entryDigestCache.set(key, hit);
      return hit;
    }
  }
  const digest = computeTreeDigest(files());
  if (key) {
    if (entryDigestCache.size >= MAX_DIGEST_CACHE_ENTRIES) {
      const oldest = entryDigestCache.keys().next();
      if (!oldest.done) entryDigestCache.delete(oldest.value);
    }
    entryDigestCache.set(key, digest);
  }
  return digest;
}

export interface ResolveAdoptionInput {
  workspaceId: string;
  executor: string;
  cliVersion: string;
  libraryEntries: readonly LibraryEntry[];
  /** True when the Agent runs in unified `read-only` permission mode (injects concise L0 read-only cue). */
  readOnly?: boolean | undefined;
  /** Optional guidance scenario tailoring L0 Environment Guidance (derived from companionRole/suite/profile if omitted). */
  guidanceScenario?: GuidanceScenario | undefined;
  /** Optional live workspace/repo/asset facts rendered into L0 Environment Guidance. */
  envContext?: RamulusEnvContext | null | undefined;
  /** Optional Companion turn role to keep role-specific builtin Companion skills disjoint (`main` vs `worker` vs `delegate`). */
  companionRole?: CompanionTurnRole | null | undefined;
  suiteName?: string | null;
  profileName?: string | null;
  /** Optional explicit extra instructions (e.g. Planning Boundary or Design context header). */
  extraInstructions?: string;
  /** Optional explicit extra skill packages (e.g. Design package). */
  extraSkills?: readonly SkillPackage[];
  /** Active instruction set ID (default: "default"). */
  activeInstructionSetId?: string;
  /** Optional historical revision lookup for pinnedRevision targets. */
  resolveRevision?: AdoptLibraryOptions["resolveRevision"];
  /** Optional Skill Router configuration from Host LibrarySettings. */
  skillRouter?: { enabled: boolean; generateSlashStubs?: boolean };
  /** Optional policy enabling/disabling general built-in Ramulus capability skills (default: all enabled). */
  builtinSkillsPolicy?: BuiltinSkillsPolicy | null | undefined;
  /** Spec implementation can use orchestration guidance while still requiring its domain skill. */
  requiresSpecSkill?: boolean;
  /** Compact resolved team roster summary injected into L0 when a Suite is active. */
  resolvedRosterSummary?: readonly L0RosterEntry[] | undefined;
  /** Orchestration launch mode (`"confirm"` stages DAGs for review before running). */
  graphLaunchMode?: GraphLaunchMode | undefined;
  now?: number;
  catalog?: ProfileCatalog;
}

export interface ResolvedAdoption {
  adoption: LibraryAdoption;
  summary: AgentAdoptionSummary;
  suite: SuitePackage | null;
  profile: ProfilePackage | null;
}

const COMPANION_ROLE_SKILLS = new Set([
  "ramulus-companion-main",
  "ramulus-companion-worker",
  "ramulus-companion-delegate",
]);
const COMPANION_SKILL_BY_ROLE: Record<CompanionTurnRole, string> = {
  main: "ramulus-companion-main",
  worker: "ramulus-companion-worker",
  delegate: "ramulus-companion-delegate",
};

function skillToLibrarySkill(pkg: SkillPackage): LibrarySkill {
  return {
    kind: "skill",
    name: pkg.name,
    description: pkg.description,
    text: pkg.entryMarkdown,
    ...(Object.keys(pkg.references).length ? { references: pkg.references } : {}),
    version: pkg.version,
    digest: pkg.digest,
    source: pkg.source,
  };
}

export function librarySkillToPackage(entry: LibraryEntry): SkillPackage | null {
  if (entry.resource.kind !== "skill") return null;
  const r = entry.resource;
  const prefix = entryCachePrefix(entry);
  return {
    kind: "skill",
    name: r.name,
    source: r.source ?? "library",
    version: r.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:skill:${r.name}`, r.digest, () => ({
      "SKILL.md": r.text,
      ...(r.references ?? {}),
    })),
    description: r.description.slice(0, 256),
    domain: r.domain ?? "custom",
    entryMarkdown: r.text,
    references: r.references ?? {},
    readOnly: false,
  };
}

export function libraryProfileToPackage(entry: LibraryEntry): ProfilePackage | null {
  if (entry.resource.kind !== "profile") return null;
  const r = entry.resource;
  const prefix = entryCachePrefix(entry);
  const bundledSkills: SkillPackage[] = (r.bundledSkills ?? []).map((s, idx) => ({
    kind: "skill",
    name: s.name,
    source: "bundled",
    version: s.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:profile:skill:${idx}:${s.name}`, s.digest, () => ({
      "SKILL.md": s.text,
      ...(s.references ?? {}),
    })),
    description: s.description.slice(0, 256),
    domain: s.domain ?? "custom",
    entryMarkdown: s.text,
    references: s.references ?? {},
    readOnly: false,
  }));
  return {
    kind: "profile",
    name: r.name,
    source: "library",
    version: r.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:profile:${r.name}`, r.digest, () => ({
      "PROFILE.md": r.text,
      ...(r.references ?? {}),
    })),
    description: r.description,
    category: r.category ?? "delivery",
    ...(r.whenToUse ? { whenToUse: r.whenToUse } : {}),
    ...(r.starters?.length ? { starters: r.starters } : {}),
    entryMarkdown: r.text,
    references: r.references ?? {},
    bundledSkills,
    bundledMcp: r.bundledMcp ?? [],
    optionalLibrarySkills: r.optionalLibrarySkills ?? [],
    optionalLibraryMcp: r.optionalLibraryMcp ?? [],
    access: r.access ?? "workspace",
    ...(r.archetype ? { archetype: r.archetype } : {}),
    ...(r.executor !== undefined ? { executor: r.executor } : {}),
    ...(r.model !== undefined ? { model: r.model } : {}),
    ...(r.effort !== undefined ? { effort: r.effort } : {}),
    ...(r.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: r.preferHeterogeneousFrom } : {}),
    ...(r.requiredHostTags?.length ? { requiredHostTags: r.requiredHostTags } : {}),
    nativeSubagentEligible: r.nativeSubagentEligible ?? true,
    readOnly: false,
  };
}

export function librarySuiteToPackage(entry: LibraryEntry): SuitePackage | null {
  if (entry.resource.kind !== "suite") return null;
  const r = entry.resource;
  const prefix = entryCachePrefix(entry);
  const profiles: ProfilePackage[] = r.profiles.map((p, pIdx) => ({
    kind: "profile",
    name: p.name,
    source: "suite",
    version: p.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:suite:profile:${pIdx}:${p.name}`, p.digest, () => ({
      "PROFILE.md": p.text,
      ...(p.references ?? {}),
    })),
    description: p.description,
    category: p.category ?? "delivery",
    ...(p.whenToUse ? { whenToUse: p.whenToUse } : {}),
    ...(p.starters?.length ? { starters: p.starters } : {}),
    entryMarkdown: p.text,
    references: p.references ?? {},
    bundledSkills: (p.bundledSkills ?? []).map((s, sIdx) => ({
      kind: "skill",
      name: s.name,
      source: "bundled",
      version: s.version ?? `rev-${entry.revision}`,
      digest: cachedDigest(`${prefix}:suite:profile:${pIdx}:skill:${sIdx}:${s.name}`, s.digest, () => ({
        "SKILL.md": s.text,
        ...(s.references ?? {}),
      })),
      description: s.description.slice(0, 256),
      domain: s.domain ?? "custom",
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
    ...(p.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
    ...(p.requiredHostTags?.length ? { requiredHostTags: p.requiredHostTags } : {}),
    nativeSubagentEligible: p.nativeSubagentEligible ?? true,
    readOnly: false,
  }));
  const sharedSkills: SkillPackage[] = (r.sharedSkills ?? []).map((s, idx) => ({
    kind: "skill",
    name: s.name,
    source: "bundled",
    version: s.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:suite:skill:${idx}:${s.name}`, s.digest, () => ({
      "SKILL.md": s.text,
      ...(s.references ?? {}),
    })),
    description: s.description,
    domain: s.domain ?? "custom",
    entryMarkdown: s.text,
    references: s.references ?? {},
    readOnly: false,
  }));
  return {
    kind: "suite",
    name: r.name,
    source: "library",
    version: r.version ?? `rev-${entry.revision}`,
    digest: cachedDigest(`${prefix}:suite:${r.name}`, r.digest, () => ({
      "SUITE.md": r.text,
      ...(r.references ?? {}),
    })),
    description: r.description,
    category: r.category ?? "delivery",
    ...(r.whenToUse ? { whenToUse: r.whenToUse } : {}),
    ...(r.starters?.length ? { starters: r.starters } : {}),
    entryMarkdown: r.text,
    orchestration: r.orchestration,
    profiles,
    ...(r.requiresProfiles?.length ? { requiresProfiles: r.requiresProfiles } : {}),
    ...(r.requiresSkills?.length ? { requiresSkills: r.requiresSkills } : {}),
    sharedSkills,
    references: r.references ?? {},
    templates: r.templates ?? {},
    readOnly: false,
  };
}

export interface L0RosterEntry {
  role: string;
  archetype?: string | null | undefined;
  executor: string;
}

export interface L0BootstrapOptions {
  scenario: GuidanceScenario;
  envContext?: RamulusEnvContext | null | undefined;
  skills?: readonly { name: string; description: string; source?: string | undefined }[] | undefined;
  isReadOnly?: boolean | undefined;
  suiteName?: string | null | undefined;
  profileName?: string | null | undefined;
  companionRole?: CompanionTurnRole | null | undefined;
  graphLaunchMode?: GraphLaunchMode | undefined;
  usesSpecSkill?: boolean | undefined;
  resolvedRosterSummary?: readonly L0RosterEntry[] | undefined;
}

function clipLabel(value: string | null | undefined, max = 48): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function formatEnvContextLine(
  ctx: RamulusEnvContext | null | undefined,
  opts: { allowBrowserReady?: boolean; allowComputerReady?: boolean; allowComputerLiveReady?: boolean } = {},
): string | null {
  if (!ctx) return null;
  const parts: string[] = [];
  const host = clipLabel(ctx.hostName);
  if (host) parts.push(`Host ${host}`);
  const project = clipLabel(ctx.projectName);
  const projectWsCount = ctx.projectWorkspaceCount ?? 0;
  if (project && projectWsCount > 1) {
    parts.push(`Project ${project} (${projectWsCount} workspaces)`);
  } else if (project) {
    parts.push(`Project ${project}`);
  }
  const workspace = clipLabel(ctx.workspaceName);
  if (workspace) parts.push(`Workspace ${workspace}`);

  const branch = clipLabel(ctx.gitBranch);
  const baseRef = clipLabel(ctx.baseRef);
  const siblings = ctx.siblingWorktreeCount ?? 0;
  if (ctx.isGit || branch || ctx.isWorktree || siblings > 0) {
    const gitNotes: string[] = [];
    if (ctx.isWorktree) {
      gitNotes.push(baseRef && baseRef !== branch ? `worktree <- ${baseRef}` : "worktree");
    }
    if (siblings > 0) gitNotes.push(`+${siblings} sibling ${siblings === 1 ? "worktree" : "worktrees"}`);
    const gitHead = branch ? `Git ${branch}` : "Git";
    parts.push(gitNotes.length ? `${gitHead} (${gitNotes.join(", ")})` : gitHead);
  }

  const assets: string[] = [];
  if (ctx.activeSpecCount && ctx.activeSpecCount > 0) {
    assets.push(`${ctx.activeSpecCount} active ${ctx.activeSpecCount === 1 ? "spec" : "specs"}`);
  }
  if (ctx.planCount && ctx.planCount > 0) {
    assets.push(`${ctx.planCount} ${ctx.planCount === 1 ? "plan" : "plans"}`);
  }
  if (ctx.peerHostCount && ctx.peerHostCount > 0) {
    assets.push(`${ctx.peerHostCount} peer ${ctx.peerHostCount === 1 ? "host" : "hosts"}`);
  }
  if (ctx.activeTerminalCount && ctx.activeTerminalCount > 0) {
    assets.push(`${ctx.activeTerminalCount} ${ctx.activeTerminalCount === 1 ? "terminal" : "terminals"}`);
  }
  if (ctx.activeBrowserCount && ctx.activeBrowserCount > 0) {
    assets.push(`${ctx.activeBrowserCount} ${ctx.activeBrowserCount === 1 ? "browser" : "browsers"}`);
  }
  if (ctx.activeComputerCount && ctx.activeComputerCount > 0) {
    assets.push(`${ctx.activeComputerCount} computer ${ctx.activeComputerCount === 1 ? "session" : "sessions"}`);
  }
  if (assets.length > 0) {
    parts.push(assets.join(", "));
  }

  const ready: string[] = [];
  if (ctx.browserReady && opts.allowBrowserReady !== false) ready.push("browser");
  if (ctx.computerReady && opts.allowComputerReady !== false) ready.push("computer");
  if (ctx.computerLiveReady && opts.allowComputerLiveReady !== false) ready.push("computer-live");
  if (ready.length > 0) {
    parts.push(`Ready: ${ready.join(", ")}`);
  }

  if (ctx.boundBrowserSession?.id) {
    const label = clipLabel(ctx.boundBrowserSession.url || ctx.boundBrowserSession.title, 42);
    parts.push(
      label ? `Bound browser ${ctx.boundBrowserSession.id} (${label})` : `Bound browser ${ctx.boundBrowserSession.id}`,
    );
  }
  if (ctx.boundComputerSession?.id) {
    const label = clipLabel(ctx.boundComputerSession.targetLabel, 36);
    const liveTag = ctx.boundComputerSession.mode === "live" ? " [live]" : "";
    parts.push(
      label
        ? `Bound computer ${ctx.boundComputerSession.id}${liveTag} (${label})`
        : `Bound computer ${ctx.boundComputerSession.id}${liveTag}`,
    );
  }

  return parts.length > 0 ? `- Env: ${parts.join(" · ")}.` : null;
}

function scenarioGuidanceLine(
  scenario: GuidanceScenario,
  companionRole?: CompanionTurnRole | null,
  usesSpecSkill?: boolean,
  envContext?: RamulusEnvContext | null,
  capabilities: { hasAnyGeneralBuiltin: boolean; hasBuiltin: (name: string) => boolean } = {
    hasAnyGeneralBuiltin: true,
    hasBuiltin: () => true,
  },
): string | null {
  switch (scenario) {
    case "default":
      if (!capabilities.hasAnyGeneralBuiltin) {
        return "- Use native tools first for routine edits, search, and single-tree git.";
      }
      return (
        '- Use native tools first for edits, search and single-tree git. See `"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"` or `load_skill`.' +
        (capabilities.hasBuiltin("ramulus-worktree") ? " Prefer `ramulus worktree create` or `worktree transfer`." : "")
      );
    case "spec":
      if (!capabilities.hasBuiltin("ramulus-spec")) {
        return "- Spec session: honor any active Planning Boundary (`allowCodeWrite=false`) before editing code.";
      }
      return '- Spec session: prioritize `ramulus-spec` via `ramulus-env` (`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"` or `load_skill`); honor any active Planning Boundary (`allowCodeWrite=false`) before editing code.';
    case "orchestration": {
      const hasSpec = Boolean(usesSpecSkill && capabilities.hasBuiltin("ramulus-spec"));
      const hasOrch = capabilities.hasBuiltin("ramulus-orchestration");
      const hasWorktree = capabilities.hasBuiltin("ramulus-worktree");
      if (usesSpecSkill) {
        if (hasSpec && hasOrch && hasWorktree) {
          return '- Spec-driven orchestration: coordinate via `ramulus-spec`, `ramulus-orchestration`, and `ramulus-worktree` in `ramulus-env` (`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"` or `load_skill`); honor Planning Boundary before approval, use sibling worktrees for parallel writes, and update verified tasks via `ramulus spec task check`.';
        }
        const active = [
          ...(hasSpec ? ["`ramulus-spec`"] : []),
          ...(hasOrch ? ["`ramulus-orchestration`"] : []),
          ...(hasWorktree ? ["`ramulus-worktree`"] : []),
        ];
        return active.length > 0
          ? `- Spec-driven orchestration: coordinate via ${active.join(", ")} in \`ramulus-env\` (\`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"\` or \`load_skill\`); honor Planning Boundary before approval.`
          : "- Spec-driven orchestration: honor Planning Boundary before approval.";
      }
      if (hasOrch && hasWorktree) {
        return '- Orchestration session: coordinate via `ramulus-orchestration` and `ramulus-worktree` in `ramulus-env` (`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"` or `load_skill`); use sibling worktrees for parallel writes and submit findings via `ramulus agent report`.';
      }
      const active = [...(hasOrch ? ["`ramulus-orchestration`"] : []), ...(hasWorktree ? ["`ramulus-worktree`"] : [])];
      return active.length > 0
        ? `- Orchestration session: coordinate via ${active.join(", ")} in \`ramulus-env\` (\`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"\` or \`load_skill\`).`
        : null;
    }
    case "browser": {
      if (!capabilities.hasBuiltin("ramulus-browser")) return null;
      const bound = envContext?.boundBrowserSession?.id;
      const hasComputer = capabilities.hasBuiltin("ramulus-computer");
      const session = bound ? `Use the bound session \`${bound}\`` : "Use a task-scoped session";
      const dialogs = hasComputer ? " For native dialogs, inspect the exact window with `ramulus-computer`." : "";
      return `- Browser Co-Pilot: ${session} with \`ramulus-browser\` (snapshot/batch/console/network). Keep sign-in and CAPTCHA in human handoff.${dialogs}`;
    }
    case "computer": {
      if (!capabilities.hasBuiltin("ramulus-computer")) return null;
      const bound = envContext?.boundComputerSession?.id;
      const hasBrowser = capabilities.hasBuiltin("ramulus-browser");
      const target = bound ? `Stay on the bound session \`${bound}\`` : "Choose an existing window from `targets`";
      const web = hasBrowser ? " Prefer `ramulus-browser` for web pages." : "";
      return `- Computer Co-Pilot: ${target} with \`ramulus-computer\`. Inspect first, use background input, and request human handoff for sign-in. Never substitute the primary display.${web}`;
    }
    case "computer_live": {
      if (!capabilities.hasBuiltin("ramulus-computer-live") || !envContext?.computerLiveReady) return null;
      const bound = envContext?.boundComputerSession?.id;
      const hasComputer = capabilities.hasBuiltin("ramulus-computer");
      const target = bound ? `Stay on live session \`${bound}\`` : "Use the active live session";
      const handoff = hasComputer ? " Hand off long/unattended tasks to `ramulus-computer`." : "";
      return `- Computer Live: ${target} with \`ramulus-computer-live\`. Move from partial speech and fresh frames when intent is clear, ask only for ambiguity or risk, and respect session permissions (\`guide\` only annotates, \`act\` allows requested actions). Yield immediately on \`physical_preempt\`/\`stale_frame_nack\`.${handoff}`;
    }
    case "companion": {
      const companionSkill = companionRole ? COMPANION_SKILL_BY_ROLE[companionRole] : "ramulus-companion-*";
      if (companionRole === "main" && capabilities.hasBuiltin(companionSkill)) {
        return [
          "- **Companion Main** — aim for 3–5 seconds in the user’s language. Skip setup and probes. Keep reasoning and logs private. Plain text is for Host recovery only.",
          '- **Known answer** — run `"$RAMULUS_CLI_BIN" companion publish --intent answer --text "…"` now. **One lookup** — read first. Publish only the result.',
          '- **Beyond one quick check** — first run `"$RAMULUS_CLI_BIN" companion publish --intent progress --text "…"` as a standalone call. Name the next step before reading files or drafting Worker briefs.',
          '- Recover missing context via `"$RAMULUS_CLI_BIN" companion chat history --limit 8 --json`. Latest instructions override history. Ask if scope is unclear. Check operand order and signs for every subtotal.',
          '- **Dispatch slow work asynchronously now** via `"$RAMULUS_CLI_BIN" companion worker start --title "…" --brief "…" --json`. Never use native subagents for checks. Parallelize within grants and capacity. Specify exact inputs, scope, method and first evidence within 30 seconds.',
          "- **Handoff** — check accepted `workerId` receipts privately, then confirm via `--intent answer`. If blocked, publish the reason and next step immediately. End this turn. Never poll, take over or stop other work.",
          "- **Brief updates and handoffs** — one short sentence without jargon, rules or file lists.",
          "- **Within 60 seconds** deliver a verified finding or blocker beyond the handoff. On wake, verify and publish each result immediately even if others are blocked. Combine related updates. Finish with a complete, self-contained answer.",
          "- Ask via `--intent question` with optional `--choice`. Use `--text-file -` for multiline Markdown. Reserve `companion turn silence --reason <why>` for empty background wakes. Keep maintenance silent.",
          `- If needed, run \`cat "$RAMULUS_SKILLS_DIR/ramulus-env/.skills/${companionSkill}/SKILL.md"\` or \`load_skill\`.`,
        ].join("\n");
      }
      if (companionRole === "worker") {
        return [
          '- **Worker** — first run `"$RAMULUS_CLI_BIN" companion turn context --json`. Do the assigned work yourself within grants. Never delegate or reply to users.',
          '- Read only assigned inputs. Report unclear scope as blocked. Never guess. Use scratch. Report privately via `"$RAMULUS_CLI_BIN" companion worker report --status <done|failed> --summary "…"`.',
          "- Within 30 seconds send verified evidence or a blocker. Use `--status partial` only if still working, then finish. Never report plans.",
          '- Skip setup and help. If needed, read `"$RAMULUS_SKILLS_DIR/ramulus-env/.skills/ramulus-companion-worker/SKILL.md"` or `load_skill`.',
        ].join("\n");
      }
      const roleGuide = `- Follow \`${companionSkill}\` via \`ramulus-env\` (\`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"\` or \`load_skill\`). Respect the active Companion role and grants.`;
      if (companionRole === "delegate") {
        return [
          roleGuide,
          '- Get the brief via `"$RAMULUS_CLI_BIN" companion turn context --json`. Report evidence and gaps privately via `"$RAMULUS_CLI_BIN" companion delegate report --status <completed|failed|needs_input> --summary "…"` (add `--needs-input` for a question). Only Main replies to users.',
        ].join("\n");
      }
      return roleGuide;
    }
  }
}

/** The main Companion must carry the chat delivery protocol alongside the shared guidance. */
export function buildL0Bootstrap(options: L0BootstrapOptions): string {
  const tokenBudget = options.scenario === "companion" && options.companionRole === "main" ? 700 : 350;
  const enabledBuiltinSet =
    options.skills !== undefined
      ? new Set(options.skills.filter((s) => s.source === "builtin").map((s) => s.name))
      : null;
  const hasBuiltin = (name: string) => (enabledBuiltinSet ? enabledBuiltinSet.has(name) : true);
  const hasAnyGeneralBuiltin = enabledBuiltinSet
    ? [...enabledBuiltinSet].some((name) => !COMPANION_ROLE_SKILLS.has(name))
    : true;
  const hasAnyBuiltin = enabledBuiltinSet ? enabledBuiltinSet.size > 0 : true;

  const heading = "## Ramulus Environment";
  const envLine = formatEnvContextLine(options.envContext, {
    allowBrowserReady: hasBuiltin("ramulus-browser"),
    allowComputerReady: hasBuiltin("ramulus-computer"),
    allowComputerLiveReady: hasBuiltin("ramulus-computer-live"),
  });
  const guidance = scenarioGuidanceLine(
    options.scenario,
    options.companionRole,
    options.usesSpecSkill,
    options.envContext,
    { hasAnyGeneralBuiltin, hasBuiltin },
  );
  // A Studio ID is a Host resource; searching the filesystem can pick unrelated footage.
  const studioHint =
    enabledBuiltinSet?.has("ramulus-video-studio") &&
    options.scenario !== "spec" &&
    options.scenario !== "companion" &&
    options.scenario !== "orchestration"
      ? '- Video edits only → `"$RAMULUS_SKILLS_DIR/ramulus-env/.skills/ramulus-video-studio/SKILL.md"`. For Studio vs-* use `"$RAMULUS_CLI_BIN" computer studio` get first. No raw FFmpeg, uploads or capture.'
      : null;
  const sessionHint =
    options.scenario === "default" && !options.isReadOnly && enabledBuiltinSet?.has("ramulus-orchestration")
      ? "- Asked to compact or start fresh? Run `agent compact` or `agent handoff` now."
      : null;
  const scenarioLine = [guidance, sessionHint, studioHint].filter(Boolean).join("\n");
  const readOnlyLine = options.isReadOnly
    ? "- Read-only role: inspect, analyze, and report without mutating repository files or Host state."
    : null;
  const profileLine = !options.suiteName && options.profileName ? `- Active role: \`${options.profileName}\`.` : null;
  const rosterLine =
    options.suiteName && options.resolvedRosterSummary?.length
      ? `- Team (${options.suiteName}): ${options.resolvedRosterSummary
          .map((r) => (r.archetype ? `${r.role}[${r.archetype}]=${r.executor}` : `${r.role}=${r.executor}`))
          .join(", ")}`
      : null;
  const fullDelegationLine = options.suiteName
    ? '- When delegating, pass `--profile <role>` on `"$RAMULUS_CLI_BIN" agent delegate` (or `"profile": "<role>"` per node in `assignment apply` JSON) and omit `--executor`/`--model`/`--effort` so Host applies Capability Routing and user defaults.'
    : null;
  const conciseDelegationLine = options.suiteName
    ? '- Delegate with `--profile <role>` (`"profile"` per node in `assignment apply` JSON) and omit `--executor`/`--model`/`--effort` for Capability Routing.'
    : null;
  const hasGenui = hasBuiltin("ramulus-genui");
  const isOrchestrationCoordinator =
    options.scenario === "orchestration" && (options.profileName === "coordinator" || !options.profileName);
  const isOrchestrationWorker = options.scenario === "orchestration" && !isOrchestrationCoordinator;
  const isConfirmGraph = options.graphLaunchMode === "confirm";
  const orchFastPathLine =
    isConfirmGraph && hasBuiltin("ramulus-orchestration") && !isOrchestrationWorker
      ? '- **Confirm-graph mode:** Stage the full task DAG via `"$RAMULUS_CLI_BIN" assignment apply --input dag.json --confirm-graph --json` (omit `--wait`), summarize the proposed graph briefly, and end your turn — execution begins after the user reviews and confirms.'
      : isOrchestrationCoordinator && hasBuiltin("ramulus-orchestration")
        ? "- For authorized work use `agent delegate` for one task or `assignment apply --input dag.json` for a graph. With `--wait --json`, check inline `latestReport` and pending decisions before querying again."
        : isOrchestrationWorker && hasBuiltin("ramulus-orchestration")
          ? "- Report once via a final `ramulus-report` JSON block or `agent report`. Include evidence and any outstanding decisions."
          : null;
  const conciseOrchFastPathLine =
    isConfirmGraph && hasBuiltin("ramulus-orchestration") && !isOrchestrationWorker
      ? "- **Confirm-graph mode:** Stage the task DAG via `assignment apply --input dag.json --confirm-graph --json` (omit `--wait`), summarize briefly, and end your turn so the user can edit & confirm before running."
      : isOrchestrationCoordinator && hasBuiltin("ramulus-orchestration")
        ? "- Use `--wait --json` when supported. Check inline reports and pending decisions."
        : isOrchestrationWorker && hasBuiltin("ramulus-orchestration")
          ? "- Report once via a final `ramulus-report` JSON block or `agent report`. Include evidence and any outstanding decisions."
          : null;
  const genuiDelivery =
    options.scenario === "companion" && options.companionRole == null
      ? "in `ramulus companion publish --intent answer --text` (or `genui publish` then send the ref)"
      : "(or `create_genui`/`genui publish`)";
  const fullGenuiLine = !hasGenui
    ? null
    : options.scenario === "companion" && options.companionRole === "main"
      ? "- **Visual replies (GenUI)** — send fenced `genui` in `ramulus companion publish --intent answer --text` for charts, flows, comparisons, audits and diagnostics. Shots for style, replay for UI motion. Use `.rm-card`, `data-rm-ic`, abs paths in `data-rm-img`/`data-src`/`data-rm-video`. Send `genui publish` refs on a bare line, no fence. Skip brief prose."
      : isOrchestrationWorker
        ? "- **Visual replies (GenUI):** Use one `genui` surface when visual evidence is useful, including charts, comparisons, flows, UI showcases, diagnostics, root-cause analysis, audits, acceptance summaries, risk or performance findings, and multi-state reports. Refs: no fence. Skip brief reports."
        : isOrchestrationCoordinator
          ? "- **Visual replies (GenUI):** Use fenced `genui` blocks (`ramulus-genui`) for user-facing charts, comparisons, media showcases, diagnostics, audits, acceptance summaries, risk or performance findings, and multi-state reports. Refs: no fence."
          : '- **Visual replies (GenUI, live)** Fenced `genui title="..." kind=<k> [libs=...]` ' +
            genuiDelivery +
            ". Prefer `genui` over ASCII art for charts, flows, >=3 options, diagnostics, audits, risk/performance, and multi-state findings. Add replay for UI motion/complex flows and shots (`data-rm-showcase`) for style changes. Use `.rm-card`, `data-rm-ic` and abs paths in `data-rm-img`/`data-src`/`data-rm-video`. Refs: bare line, no fence. Skip brief prose.";
  const conciseGenuiLine = !hasGenui
    ? null
    : isOrchestrationWorker
      ? "- **Visual replies (GenUI):** Use one `genui` surface for visual evidence such as charts, comparisons, flows, diagnostics, audits, acceptance, risk/performance, or multi-state findings. Refs: no fence. Skip brief reports."
      : isOrchestrationCoordinator
        ? "- **Visual replies (GenUI):** Use `genui` (`ramulus-genui`) for visual summaries, diagnostics, audits, acceptance, risk/performance, or multi-state findings. Refs: no fence."
        : "- **Visual replies (GenUI):** For charts, flows, timelines, 3+ options, UI changes, complex interactions, multi-finding diagnosis, root-cause, audits, acceptance, risk/performance, or multi-state findings, emit one `genui` surface. Refs: no fence.";
  const minimalGenuiLine = hasGenui
    ? "- **Visual replies (GenUI):** Use a fenced `genui` surface for diagnostics, comparisons, flows, UI changes, or multi-state findings. Refs: no fence."
    : null;
  const emitAutomationRouting =
    options.scenario !== "browser" &&
    options.scenario !== "computer" &&
    options.scenario !== "computer_live" &&
    (options.scenario !== "companion" || options.companionRole === "main" || options.companionRole == null);
  const browserReady = Boolean(
    emitAutomationRouting && hasBuiltin("ramulus-browser") && options.envContext?.browserReady,
  );
  const computerReady = Boolean(
    emitAutomationRouting &&
      hasBuiltin("ramulus-computer") &&
      options.scenario !== "companion" &&
      options.envContext?.computerReady,
  );
  const computerLiveReady = Boolean(
    emitAutomationRouting &&
      hasBuiltin("ramulus-computer-live") &&
      options.scenario !== "companion" &&
      options.envContext?.computerLiveReady,
  );
  const fullAutomationLine =
    browserReady && computerReady && computerLiveReady
      ? '- **Browser & Computer (live):** Web/DOM → `"$RAMULUS_CLI_BIN" browser` (`ramulus-browser`); background GUI/recording defaults to `"$RAMULUS_CLI_BIN" computer` (`ramulus-computer`, existing window); live co-presence/guide → `ramulus-computer-live` only when the user explicitly requests live collaboration.'
      : browserReady && computerReady
        ? '- **Browser & Computer (live):** Web/dev-server/DOM/console/network → `"$RAMULUS_CLI_BIN" browser` (`ramulus-browser`); native GUI/OS dialogs/screen recording → `"$RAMULUS_CLI_BIN" computer` (`ramulus-computer`, existing window, background first). Prefer these over external browser/GUI tools.'
        : browserReady && computerLiveReady
          ? '- **Browser & Computer Live:** Web/DOM → `"$RAMULUS_CLI_BIN" browser` (`ramulus-browser`); live co-presence/guide → `ramulus-computer-live` only when the user explicitly requests live collaboration.'
          : computerReady && computerLiveReady
            ? '- **Computer (live):** Background GUI/recording defaults to `"$RAMULUS_CLI_BIN" computer` (`ramulus-computer`, existing window); live co-presence/guide → `ramulus-computer-live` only when the user explicitly requests live collaboration.'
            : browserReady
              ? '- **Browser (live):** Web/dev-server/DOM/console/network → `"$RAMULUS_CLI_BIN" browser` (`ramulus-browser`) over external browser tools.'
              : computerReady
                ? '- **Computer (live):** Native GUI/OS dialogs/screen recording → `"$RAMULUS_CLI_BIN" computer` (`ramulus-computer`, existing window, background first) over external GUI tools.'
                : computerLiveReady
                  ? '- **Computer Live:** Live co-presence/guide → `"$RAMULUS_CLI_BIN" computer` (`ramulus-computer-live`) only when the user explicitly requests live collaboration.'
                  : null;
  const conciseAutomationLine =
    browserReady && computerReady && computerLiveReady
      ? "- **Browser & Computer:** Web → `ramulus browser`; background GUI/recording → `ramulus computer` (`ramulus-computer`, default); live co-presence/guide → `ramulus-computer-live` only if explicitly requested."
      : browserReady && computerReady
        ? "- **Browser & Computer:** Web/DOM → `ramulus browser` (`ramulus-browser`); native GUI or recording → `ramulus computer` (`ramulus-computer`, existing window, background first)."
        : browserReady && computerLiveReady
          ? "- **Browser & Computer Live:** Web → `ramulus browser`; live co-presence/guide → `ramulus-computer-live` only if explicitly requested."
          : computerReady && computerLiveReady
            ? "- **Computer:** Background GUI/recording → `ramulus computer` (`ramulus-computer`, default); live co-presence/guide → `ramulus-computer-live` only if explicitly requested."
            : browserReady
              ? "- **Browser:** Web/DOM/console → `ramulus browser` (`ramulus-browser`)."
              : computerReady
                ? "- **Computer:** Native GUI or recording → `ramulus computer` (`ramulus-computer`, existing window, background first)."
                : computerLiveReady
                  ? "- **Computer Live:** Live co-presence/guide → `ramulus-computer-live` only if explicitly requested."
                  : null;
  const customSkills = (options.skills ?? []).filter((s) => s.source !== "builtin");
  const customSkillsLine = customSkills.length
    ? `- Additional skills: ${customSkills.map((s) => `\`${s.name}\``).join(", ")}`
    : null;
  const refsLine = hasBuiltin("ramulus-core") ? "- Refs: `[Title](ramulus://<kind>/<id>)` (`ramulus-core`)." : null;
  const cliLine =
    options.scenario === "companion" && options.companionRole === "main" && hasBuiltin("ramulus-companion-main")
      ? "- Skip help for known flags. On exit 6, check `companion publish receipt --id <opId>` before retrying."
      : hasAnyBuiltin
        ? '- CLI `"$RAMULUS_CLI_BIN"` · `<command> --help` · summaries `--json --output-version 2`. Exit 6: check `receipt get <command-id> --json` before retrying.'
        : null;

  const assemble = (...lines: Array<string | null | undefined>) => {
    const body = lines.filter(Boolean);
    return body.length > 0 ? [heading, ...body].join("\n") : "";
  };

  const preferredGenui = studioHint && options.scenario === "default" ? conciseGenuiLine : fullGenuiLine;
  const full = assemble(
    envLine,
    scenarioLine,
    orchFastPathLine,
    fullAutomationLine,
    preferredGenui,
    refsLine,
    readOnlyLine,
    profileLine,
    rosterLine,
    fullDelegationLine,
    customSkillsLine,
    cliLine,
  );
  if (estimateTokens(full) <= tokenBudget) return full;

  const withoutCustom = assemble(
    envLine,
    scenarioLine,
    orchFastPathLine,
    fullAutomationLine,
    fullGenuiLine,
    refsLine,
    readOnlyLine,
    profileLine,
    rosterLine,
    fullDelegationLine,
    cliLine,
  );
  if (estimateTokens(withoutCustom) <= tokenBudget) return withoutCustom;

  const withoutRefs = assemble(
    envLine,
    scenarioLine,
    orchFastPathLine,
    fullAutomationLine,
    fullGenuiLine,
    readOnlyLine,
    profileLine,
    rosterLine,
    fullDelegationLine,
    cliLine,
  );
  if (estimateTokens(withoutRefs) <= tokenBudget) return withoutRefs;

  const withConciseFastPath = assemble(
    envLine,
    scenarioLine,
    conciseOrchFastPathLine,
    conciseAutomationLine,
    conciseGenuiLine,
    readOnlyLine,
    profileLine,
    rosterLine,
    fullDelegationLine,
    cliLine,
  );
  if (estimateTokens(withConciseFastPath) <= tokenBudget) return withConciseFastPath;

  const withConcise = assemble(
    envLine,
    scenarioLine,
    conciseOrchFastPathLine,
    conciseAutomationLine,
    conciseGenuiLine,
    refsLine,
    readOnlyLine,
    profileLine,
    rosterLine,
    conciseDelegationLine,
    cliLine,
  );
  if (estimateTokens(withConcise) <= tokenBudget) return withConcise;

  const withoutRoster = assemble(
    envLine,
    scenarioLine,
    conciseOrchFastPathLine,
    conciseAutomationLine,
    conciseGenuiLine,
    readOnlyLine,
    profileLine,
    conciseDelegationLine,
    cliLine,
  );
  if (estimateTokens(withoutRoster) <= tokenBudget) return withoutRoster;

  const withoutEnv = assemble(
    scenarioLine,
    conciseOrchFastPathLine,
    conciseAutomationLine,
    conciseGenuiLine,
    readOnlyLine,
    conciseDelegationLine,
    cliLine,
  );
  if (estimateTokens(withoutEnv) <= tokenBudget) return withoutEnv;

  const compactGenui = assemble(scenarioLine, conciseGenuiLine, readOnlyLine, cliLine);
  if (estimateTokens(compactGenui) <= tokenBudget) return compactGenui;

  const minimalGenui = assemble(minimalGenuiLine);
  if (minimalGenuiLine && estimateTokens(minimalGenui) <= tokenBudget) return minimalGenui;

  const withoutGenui = assemble(scenarioLine, conciseAutomationLine, readOnlyLine, conciseDelegationLine, cliLine);
  if (estimateTokens(withoutGenui) <= tokenBudget) return withoutGenui;

  return assemble(scenarioLine, readOnlyLine, cliLine);
}

export function resolveAgentAdoption(input: ResolveAdoptionInput): ResolvedAdoption {
  const catalog = input.catalog ?? defaultProfileCatalog;
  const now = input.now ?? Date.now();
  const base = adoptLibrary(input.libraryEntries, input.workspaceId, input.executor, {
    ...(input.activeInstructionSetId ? { activeInstructionSetId: input.activeInstructionSetId } : {}),
    ...(input.resolveRevision ? { resolveRevision: input.resolveRevision } : {}),
  });
  const activeEntries = input.libraryEntries.filter((e) => !e.disabled);

  // Map library skill resource objects back to their LibraryEntry for stable revision-keyed digest caching.
  const skillEntryByResource = new Map<LibrarySkill, LibraryEntry>();
  for (const entry of input.libraryEntries) {
    if (entry.resource.kind === "skill") {
      skillEntryByResource.set(entry.resource, entry);
    }
  }
  const passDigests = new Map<LibrarySkill, ContentDigest>();
  const digestForSkill = (s: LibrarySkill): ContentDigest => {
    if (s.digest) return s.digest as ContentDigest;
    const passHit = passDigests.get(s);
    if (passHit) return passHit;
    const owner = skillEntryByResource.get(s);
    const cacheKey = owner ? `${entryCachePrefix(owner)}:skill:${s.name}` : null;
    const digest = cachedDigest(cacheKey, s.digest, () => ({ "SKILL.md": s.text, ...(s.references ?? {}) }));
    passDigests.set(s, digest);
    return digest;
  };

  // Resolve optional Suite (Workspace Library first, then Builtin).
  let suite: SuitePackage | null = null;
  if (input.suiteName) {
    const libSuiteEntry = activeEntries.find((e) => e.resource.kind === "suite" && e.resource.name === input.suiteName);
    suite = (libSuiteEntry ? librarySuiteToPackage(libSuiteEntry) : null) ?? catalog.getSuite(input.suiteName);
  }

  // Resolve optional Profile (Suite bundled -> Workspace Library -> Builtin).
  const effectiveProfileName = input.profileName ?? suite?.orchestration.entryProfile ?? null;
  let profile: ProfilePackage | null = null;
  if (effectiveProfileName) {
    profile = suite?.profiles.find((p) => p.name === effectiveProfileName) ?? null;
    if (!profile) {
      const libProfEntry = activeEntries.find(
        (e) => e.resource.kind === "profile" && e.resource.name === effectiveProfileName,
      );
      profile =
        (libProfEntry ? libraryProfileToPackage(libProfEntry) : null) ?? catalog.getProfile(effectiveProfileName);
    }
  }

  const activeCompanionRole: CompanionTurnRole | null = input.companionRole ?? null;
  const scenario: GuidanceScenario =
    input.guidanceScenario ?? (activeCompanionRole ? "companion" : suite || profile ? "orchestration" : "default");
  const isReadOnly = !activeCompanionRole && Boolean(input.readOnly);

  const skills: LibrarySkill[] = [];
  const seenSkills = new Set<string>();
  const addSkill = (s: LibrarySkill) => {
    if (seenSkills.has(s.name)) return;
    seenSkills.add(s.name);
    skills.push(s);
  };

  // 1. User workspace library skills first (explicit workspace override precedence).
  for (const s of base.skills) {
    addSkill({
      ...s,
      source: s.source ?? "library",
      digest: digestForSkill(s),
      version: s.version ?? "library",
    });
  }
  // 2. Profile self-contained bundled skills, optional Library skills, & Suite shared skills.
  for (const s of profile?.bundledSkills ?? []) addSkill(skillToLibrarySkill(s));
  for (const slug of profile?.optionalLibrarySkills ?? []) {
    const entry = activeEntries.find((e) => e.resource.kind === "skill" && e.resource.name === slug);
    if (entry && entry.resource.kind === "skill") {
      addSkill({
        ...entry.resource,
        source: entry.resource.source ?? "library",
        digest: digestForSkill(entry.resource),
        version: entry.resource.version ?? `rev-${entry.revision}`,
      });
    }
  }
  for (const s of suite?.sharedSkills ?? []) addSkill(skillToLibrarySkill(s));
  for (const slug of suite?.requiresSkills ?? []) {
    const entry = activeEntries.find((e) => e.resource.kind === "skill" && e.resource.name === slug);
    if (entry && entry.resource.kind === "skill") {
      addSkill({
        ...entry.resource,
        source: entry.resource.source ?? "library",
        digest: digestForSkill(entry.resource),
        version: entry.resource.version ?? `rev-${entry.revision}`,
      });
    }
  }
  // 3. Explicit domain skills.
  for (const s of input.extraSkills ?? []) addSkill(skillToLibrarySkill(s));
  // 4. Built-in Ramulus system skills (filtered by global/session `builtinSkillsPolicy`).
  // Companion-turn-internal `ramulus-companion-*` skills are excluded from non-Companion sessions and kept disjoint by Companion role.
  const requiredBuiltin =
    scenario === "browser"
      ? "ramulus-browser"
      : scenario === "computer"
        ? "ramulus-computer"
        : scenario === "computer_live"
          ? input.envContext?.computerLiveReady === true
            ? "ramulus-computer-live"
            : null
          : scenario === "spec" || input.requiresSpecSkill
            ? "ramulus-spec"
            : null;
  for (const builtin of catalog.listSkills()) {
    if (COMPANION_ROLE_SKILLS.has(builtin.name)) {
      if (!activeCompanionRole || COMPANION_SKILL_BY_ROLE[activeCompanionRole] !== builtin.name) {
        continue;
      }
    } else if (builtin.name === "ramulus-computer-live" && input.envContext?.computerLiveReady === false) {
      continue;
    } else if (builtin.name !== requiredBuiltin && !isBuiltinSkillEnabled(builtin.name, input.builtinSkillsPolicy)) {
      continue;
    }
    addSkill(skillToLibrarySkill(builtin));
  }

  // Merge MCP servers (Workspace Library + Profile bundledMcp + Profile optionalLibraryMcp).
  const servers: { name: string; server: LibraryMcp }[] = [...base.servers];
  const seenMcp = new Set(servers.map((s) => s.name));
  for (const m of profile?.bundledMcp ?? []) {
    const qualified = `ramulus-${m.name}`;
    if (!seenMcp.has(qualified)) {
      seenMcp.add(qualified);
      servers.push({ name: qualified, server: m.server });
    }
  }
  for (const slug of profile?.optionalLibraryMcp ?? []) {
    const entry = activeEntries.find((e) => e.resource.kind === "mcp" && e.resource.name === slug);
    if (entry && entry.resource.kind === "mcp") {
      const qualified = `ramulus-${entry.resource.name}`;
      if (!seenMcp.has(qualified)) {
        seenMcp.add(qualified);
        servers.push({ name: qualified, server: entry.resource.server });
      }
    }
  }

  const usesSpecSkill = Boolean(suite?.requiresSkills?.includes("ramulus-spec"));
  const l0Bootstrap = buildL0Bootstrap({
    scenario,
    envContext: input.envContext,
    skills,
    isReadOnly,
    suiteName: suite?.name ?? null,
    profileName: profile?.name ?? null,
    companionRole: activeCompanionRole,
    usesSpecSkill,
    resolvedRosterSummary: input.resolvedRosterSummary,
    ...(input.graphLaunchMode ? { graphLaunchMode: input.graphLaunchMode } : {}),
  });
  const instructionBlocks: string[] = [];
  if (l0Bootstrap.trim()) instructionBlocks.push(l0Bootstrap);
  if (base.instructions.trim()) instructionBlocks.push(base.instructions.trim());
  if (suite) {
    instructionBlocks.push(
      `## Active Suite: ${suite.name} (${suite.orchestration.mode})\n\n${suite.entryMarkdown.trim()}`,
    );
  }
  if (profile) {
    instructionBlocks.push(`## Active Role Profile: ${profile.name}\n\n${profile.entryMarkdown.trim()}`);
  }
  const extraInstructions = input.extraInstructions?.trim();
  if (extraInstructions) instructionBlocks.push(extraInstructions);
  const instructions = instructionBlocks.filter(Boolean).join("\n\n");

  // Project Suite sibling eligible roles (both suite-bundled and referenced standalone/Library Profiles)
  // as native subagents for executors with native subagent support.
  const subagents = [...(base.subagents ?? [])];
  if (suite && profile && NATIVE_SUBAGENT_EXECUTORS.has(input.executor)) {
    const allowedTargets = new Set<string>();
    for (const rule of suite.orchestration.delegationRules) {
      if (rule.fromProfile === profile.name) {
        for (const t of rule.toProfiles) allowedTargets.add(t);
      }
    }
    const candidateSlugs = new Set<string>(suite.profiles.map((p) => p.name));
    for (const req of suite.requiresProfiles ?? []) candidateSlugs.add(req);
    for (const t of allowedTargets) candidateSlugs.add(t);

    const resolveRoleProfile = (slug: string): ProfilePackage | null => {
      const fromSuite = suite.profiles.find((p) => p.name === slug);
      if (fromSuite) return fromSuite;
      const libEntry = activeEntries.find((e) => e.resource.kind === "profile" && e.resource.name === slug);
      if (libEntry) return libraryProfileToPackage(libEntry);
      return catalog.getProfile(slug, suite.name);
    };

    const seenSub = new Set(subagents.map((s) => s.name));
    for (const slug of candidateSlugs) {
      if (slug === profile.name) continue;
      if (allowedTargets.size > 0 && !allowedTargets.has(slug)) continue;
      if (seenSub.has(slug)) continue;
      const candidate = resolveRoleProfile(slug);
      if (!candidate || !candidate.nativeSubagentEligible) continue;
      seenSub.add(candidate.name);
      subagents.push({
        name: candidate.name,
        description: candidate.description,
        text: candidate.entryMarkdown,
        ...(candidate.model !== undefined ? { model: candidate.model } : {}),
        ...(candidate.effort !== undefined ? { effort: candidate.effort } : {}),
        ...(candidate.bundledSkills.length || candidate.optionalLibrarySkills.length
          ? {
              skills: [...candidate.bundledSkills.map((s) => s.name), ...candidate.optionalLibrarySkills],
            }
          : {}),
        ...(candidate.bundledMcp.length || candidate.optionalLibraryMcp.length
          ? {
              mcpServers: [
                ...candidate.bundledMcp.map((m) => `ramulus-${m.name}`),
                ...candidate.optionalLibraryMcp.map((m) => `ramulus-${m}`),
              ],
            }
          : {}),
      });
    }
  }

  const adoption: LibraryAdoption = {
    instructions,
    skills,
    servers,
    hooks: base.hooks,
    ...(base.accountAdditions && !activeCompanionRole ? { accountAdditions: base.accountAdditions } : {}),
    ...(subagents.length ? { subagents } : {}),
    ...(input.skillRouter?.enabled
      ? {
          skillRouter: {
            enabled: true,
            generateSlashStubs: input.skillRouter.generateSlashStubs ?? true,
          },
        }
      : {}),
    l0Bootstrap,
    ...(extraInstructions ? { extraInstructions } : {}),
    profile: profile
      ? {
          name: profile.name,
          version: profile.version,
          digest: profile.digest,
          text: profile.entryMarkdown,
          ...(profile.model !== undefined ? { model: profile.model } : {}),
          ...(profile.effort !== undefined ? { effort: profile.effort } : {}),
          ...(Object.keys(profile.references).length ? { references: profile.references } : {}),
        }
      : null,
    suite: suite
      ? {
          name: suite.name,
          version: suite.version,
          digest: suite.digest,
          orchestration: suite.orchestration,
        }
      : null,
    adoptedAt: now,
    cliVersion: input.cliVersion,
    guidanceScenario: scenario,
  };

  const summary: AgentAdoptionSummary = {
    adoptedAt: now,
    cliVersion: input.cliVersion,
    guidanceScenario: scenario,
    systemRouter: skills.some((s) => s.source === "builtin"),
    suite: suite
      ? { name: suite.name, version: suite.version, digest: suite.digest, mode: suite.orchestration.mode }
      : null,
    profile: profile ? { name: profile.name, version: profile.version, digest: profile.digest } : null,
    skills: skills.map((s) => ({
      name: s.name,
      source: s.source ?? "library",
      version: s.version ?? "1.0.0",
      digest: digestForSkill(s),
      referenceCount: Object.keys(s.references ?? {}).length,
    })),
    instructionBytes: Buffer.byteLength(instructions, "utf8"),
    l0Tokens: estimateTokens(l0Bootstrap),
    mcpNames: servers.map((s) => s.name),
    hookNames: base.hooks.map((h) => h.hook.name),
  };

  return { adoption, summary, suite, profile };
}

export interface CompanionRuntimeRevisionInput {
  agentsManagedBlock?: string | null | undefined;
  soulMarkdown?: string | null | undefined;
  instructions?: string | null | undefined;
  skills?: readonly { name: string; digest: string }[] | undefined;
  grant?:
    | {
        readOnly?: boolean | undefined;
        permissionMode?: PermissionMode | null | undefined;
        workspaceGrants?: readonly Pick<CompanionWorkspaceGrant, "scopeKind" | "scopeId" | "access">[] | undefined;
      }
    | null
    | undefined;
}

/**
 * Computes a deterministic SHA-256 `runtimeRevision` over Companion managed instructions,
 * SOUL.md, adopted Library instructions, materialized Skills, and effective workspace access.
 * Intentionally excludes MEMORY.md / memory/*.md so memory edits never reset warm sessions.
 */
export function computeCompanionRuntimeRevision(input: CompanionRuntimeRevisionInput): ContentDigest {
  const hash = createHash("sha256");
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\r\n/g, "\n");
  const sortedSkills = [...(input.skills ?? [])]
    .map((s) => ({ name: s.name, digest: s.digest }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const sortedWorkspaceGrants = [...(input.grant?.workspaceGrants ?? [])]
    .map((g) => ({ scopeKind: g.scopeKind, scopeId: g.scopeId, access: g.access }))
    .sort((a, b) => `${a.scopeKind}:${a.scopeId}`.localeCompare(`${b.scopeKind}:${b.scopeId}`));

  const canonical = JSON.stringify({
    v: 4,
    agentsManagedBlock: norm(input.agentsManagedBlock),
    soulMarkdown: norm(input.soulMarkdown),
    instructions: norm(input.instructions),
    skills: sortedSkills,
    grant: {
      readOnly: Boolean(input.grant?.readOnly),
      permissionMode: input.grant?.permissionMode ?? null,
      workspaceGrants: sortedWorkspaceGrants,
    },
  });
  hash.update(canonical, "utf8");
  return `sha256:${hash.digest("hex")}`;
}

/** Computes a deterministic SHA-256 `memoryRevision` strictly over MEMORY.md and memory/*.md. */
export function computeCompanionMemoryRevision(input: {
  memoryMarkdown?: string | null | undefined;
  topicFiles?: Readonly<Record<string, string>> | undefined;
}): ContentDigest {
  const hash = createHash("sha256");
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\r\n/g, "\n");
  const topics = Object.entries(input.topicFiles ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, norm(v)]);
  hash.update(JSON.stringify({ v: 1, memoryMarkdown: norm(input.memoryMarkdown), topics }), "utf8");
  return `sha256:${hash.digest("hex")}`;
}

export interface ResolveCompanionAdoptionInput extends Omit<ResolveAdoptionInput, "companionRole" | "readOnly"> {
  companionRole: CompanionTurnRole;
  readOnly?: boolean | undefined;
  agentsManagedBlock?: string | null | undefined;
  soulMarkdown?: string | null | undefined;
  memoryMarkdown?: string | null | undefined;
  permissionMode?: PermissionMode | null | undefined;
  workspaceGrants?: readonly Pick<CompanionWorkspaceGrant, "scopeKind" | "scopeId" | "access">[] | undefined;
}

export interface ResolvedCompanionAdoption extends ResolvedAdoption {
  companionRole: CompanionTurnRole;
  runtimeRevision: ContentDigest;
  memoryRevision: ContentDigest;
  attachedGrant: {
    readOnly: boolean;
    permissionMode: PermissionMode | null;
    workspaceGrants: readonly Pick<CompanionWorkspaceGrant, "scopeKind" | "scopeId" | "access">[];
  };
}

/** Resolves role-scoped Companion skill/library adoption and computes split runtimeRevision + memoryRevision. */
export function resolveCompanionAdoption(input: ResolveCompanionAdoptionInput): ResolvedCompanionAdoption {
  const resolved = resolveAgentAdoption({
    ...input,
    companionRole: input.companionRole,
    guidanceScenario: input.guidanceScenario ?? "companion",
  });
  const attachedGrant = {
    readOnly: Boolean(input.readOnly || input.permissionMode === "read-only"),
    permissionMode: input.permissionMode ?? null,
    workspaceGrants: input.workspaceGrants ?? [],
  };
  const runtimeRevision = computeCompanionRuntimeRevision({
    agentsManagedBlock: input.agentsManagedBlock,
    soulMarkdown: input.soulMarkdown,
    instructions: resolved.adoption.instructions,
    skills: resolved.summary.skills.map((s) => ({ name: s.name, digest: s.digest })),
    grant: attachedGrant,
  });
  const memoryRevision = computeCompanionMemoryRevision({
    memoryMarkdown: input.memoryMarkdown,
  });
  return {
    ...resolved,
    companionRole: input.companionRole,
    runtimeRevision,
    memoryRevision,
    attachedGrant,
  };
}
