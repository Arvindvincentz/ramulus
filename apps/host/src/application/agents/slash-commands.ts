// Authoritative Host slash-command catalog: merges live session commands, workspace-probed
// native commands (all 21 external Agents + Custom ACP), adopted Library skills, and capability-gated Host/UI commands.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stripNativePaths } from "@ramulus/agents";
import {
  type Agent,
  adoptLibrary,
  type ExecutorId,
  type ExecutorInfo,
  type LibraryAdoption,
  nativeGoalCommand,
  type SlashCommand,
  type SlashCommandCatalog,
  SlashCommand as SlashCommandSchema,
  type SlashCommandsStreamEvent,
  selectLibraryAccount,
} from "@ramulus/core";
import { resolveSafeTempDir } from "@ramulus/host-service/shell-env";
import { z } from "zod";
import type { Repo } from "../../storage/repo.ts";
import type { AuthResolver } from "./auth-resolver.ts";
import type { Executors } from "./executors.ts";

const PROBE_TTL_MS = 5 * 60_000;
const STALE_MAX_AGE_MS = 24 * 60 * 60_000;
const PROBE_MAX_ENTRIES = 64;
const MAX_CONCURRENT_PROBES = 4;

const PersistedProbeEntry = z.object({
  cacheKey: z.string(),
  workspaceId: z.string(),
  executor: z.string(),
  commands: z.array(SlashCommandSchema),
  probedAt: z.number(),
});

const PersistedSlashCommandCache = z.object({
  version: z.literal(1),
  entries: z.array(PersistedProbeEntry),
});

interface LiveEntry {
  nativeId: string | null;
  workspaceId: string;
  executor: ExecutorId;
  authKey: string | null;
  adoptionDigest: string | null;
  commands: SlashCommand[];
  updatedAt: number;
}

interface ProbeCacheEntry {
  workspaceId: string;
  executor: ExecutorId;
  expiresAt: number;
  commands: SlashCommand[];
  probedAt: number;
  error: string | null;
}

interface InFlightProbe {
  controller: AbortController;
  waiters: number;
  promise: Promise<{ commands: SlashCommand[]; probedAt: number; error: string | null }>;
}

export interface SlashCommandCatalogOptions {
  repo: Repo;
  executors: Executors;
  authResolver: AuthResolver;
  /** Optional disk cache path for zero-cold-spawn SWR startup hydration (stores only command metadata, never secrets). */
  cachePath?: string;
  /** Optional callback to broadcast background SWR updates over SSE. */
  onBackgroundUpdate?: (event: SlashCommandsStreamEvent) => void;
  now?: () => number;
}

function buildCapabilityCommands(execInfo: ExecutorInfo | null): SlashCommand[] {
  if (!execInfo) return [];
  const caps = execInfo.capabilities;
  const out: SlashCommand[] = [];

  if (caps.compact) {
    out.push({
      id: "host:compact",
      name: "compact",
      description: "Compact the current conversation context and keep a core summary",
      argumentHint: "<optional: focus to preserve>",
      source: "ramulus_action",
      execution: "host_action",
      scope: "session",
      hostAction: "compact",
      behavior: "arm_command",
      requiresConversation: true,
      availableWhileRunning: true,
    });
  }

  if (caps.goals) out.push(nativeGoalCommand("Manage the native session goal", "<objective> | pause | resume | clear"));
  if (caps.review) {
    out.push({
      id: "host:review",
      name: "review",
      description: "Start a native code review (reviews uncommitted changes by default)",
      argumentHint: "[base <branch> | commit <sha> | <instructions>]",
      source: "ramulus_action",
      execution: "host_action",
      scope: "session",
      hostAction: "review",
      behavior: "arm_command",
      requiresConversation: true,
      availableWhileRunning: false,
    });
  }

  out.push({
    id: "host:fork",
    name: "fork",
    description: caps.fork ? "Fork a new conversation from here" : "Copy current context and fork a new conversation",
    argumentHint: "[new title]",
    source: "ramulus_action",
    execution: "host_action",
    scope: "session",
    hostAction: "fork",
    behavior: "arm_command",
    requiresConversation: true,
    availableWhileRunning: true,
  });

  if (caps.resume) {
    out.push({
      id: "host:clear",
      name: "clear",
      aliases: ["reset", "new"],
      description: "Reset the native session context and continue in a fresh session",
      source: "ramulus_action",
      execution: "host_action",
      scope: "session",
      hostAction: "reset_session",
      behavior: "arm_command",
      requiresConversation: true,
      availableWhileRunning: false,
      confirmRequired: true,
    });
  }

  out.push({
    id: "host:rename",
    name: "rename",
    aliases: ["name"],
    description: "Rename the current conversation title",
    argumentHint: "<new title>",
    source: "ramulus_action",
    execution: "host_action",
    scope: "session",
    hostAction: "rename",
    behavior: "arm_command",
    requiresConversation: true,
    availableWhileRunning: true,
  });

  out.push({
    id: "host:genui",
    name: "genui",
    aliases: ["visual", "chart"],
    description: "Reply with an interactive Ramulus GenUI visual surface",
    argumentHint: "[topic, chart, diagram, or comparison]",
    source: "ramulus_action",
    execution: "prompt",
    scope: "session",
    behavior: "arm_command",
    requiresConversation: false,
    availableWhileRunning: true,
  });

  if (caps.modelCatalog && execInfo.readiness.models.length > 0) {
    out.push({
      id: "ui:model",
      name: "model",
      aliases: ["switch"],
      description: "Switch the model for the current conversation",
      argumentHint: "[model name]",
      source: "ui_control",
      execution: "ui_control",
      scope: "control",
      uiControl: "model",
      behavior: "arm_command",
      availableWhileRunning: true,
    });
  }

  const hasEffort = Boolean(caps.modelEffortOptions || execInfo.readiness.models.some((m) => m.efforts.length > 1));
  if (hasEffort) {
    out.push({
      id: "ui:effort",
      name: "effort",
      description: "Adjust reasoning effort level",
      argumentHint: "[level]",
      source: "ui_control",
      execution: "ui_control",
      scope: "control",
      uiControl: "effort",
      behavior: "arm_command",
      availableWhileRunning: true,
    });
  }

  if (caps.fastTier) {
    out.push({
      id: "ui:fast",
      name: "fast",
      description: "Toggle Fast mode",
      argumentHint: "[on | off]",
      source: "ui_control",
      execution: "ui_control",
      scope: "control",
      uiControl: "fast",
      behavior: "arm_command",
      availableWhileRunning: true,
    });
  }

  if (caps.permissionModes.length > 0) {
    out.push({
      id: "ui:permissions",
      name: "permissions",
      aliases: ["perm"],
      description: "Switch permission mode",
      argumentHint: `[${caps.permissionModes.join(" | ")}]`,
      source: "ui_control",
      execution: "ui_control",
      scope: "control",
      uiControl: "permissions",
      behavior: "arm_command",
      availableWhileRunning: true,
    });
  }

  out.push({
    id: "ui:context",
    name: "context",
    aliases: ["ctx"],
    description: "Open the split-pane detailed context breakdown for this Agent",
    source: "ui_control",
    execution: "ui_control",
    scope: "control",
    uiControl: "context",
    behavior: "arm_command",
    requiresConversation: true,
    availableWhileRunning: true,
  });

  return out;
}

function buildLibrarySkillCommands(executor: ExecutorId, adoption: LibraryAdoption | null): SlashCommand[] {
  if (!adoption?.skills.length) return [];
  const structured = executor === "codex" || executor === "ramulus" || executor === "pi";
  return adoption.skills
    .filter((skill) => skill.source !== "builtin")
    .map((skill) => ({
      id: `library:skill:${skill.name}`,
      name: skill.name,
      ...(executor === "pi" ? { invokeText: `/skill:${skill.name}` } : {}),
      description: skill.description || "",
      source: "library_skill",
      execution: structured ? "structured_skill" : "prompt",
      scope: "library",
      behavior: "insert_chip",
      availableWhileRunning: true,
    }));
}

function mergeAliases(
  base: readonly string[] | undefined,
  extra: readonly string[] | undefined,
  ownName: string,
): string[] | undefined {
  const set = new Set<string>();
  for (const a of base ?? []) if (a && a !== ownName) set.add(a);
  for (const a of extra ?? []) if (a && a !== ownName) set.add(a);
  return set.size > 0 ? [...set] : undefined;
}

export function mergeSlashCommands(params: {
  executor: ExecutorId;
  execInfo: ExecutorInfo | null;
  nativeCommands: readonly SlashCommand[];
  adoption: LibraryAdoption | null;
}): SlashCommand[] {
  const { executor, execInfo, nativeCommands, adoption } = params;
  const hostAndUi = buildCapabilityCommands(execInfo);
  const librarySkills = buildLibrarySkillCommands(executor, adoption);
  const builtins = new Map(
    adoption?.skills.filter((s) => s.source === "builtin").map((s) => [s.name.toLowerCase(), s.description]),
  );

  // Lookup by canonical name or alias for capability-owned commands (host_action + ui_control).
  const controlledByTrigger = new Map<string, SlashCommand>();
  for (const cmd of hostAndUi) {
    controlledByTrigger.set(cmd.name.toLowerCase(), cmd);
    for (const alias of cmd.aliases ?? []) {
      controlledByTrigger.set(alias.toLowerCase(), cmd);
    }
  }

  const libraryByName = new Map<string, SlashCommand>();
  for (const sk of librarySkills) {
    libraryByName.set(sk.name.toLowerCase(), sk);
  }

  const nativeNonSkills: SlashCommand[] = [];
  const nativeSkills: SlashCommand[] = [];
  const seenNativeNames = new Set<string>();

  for (const raw of nativeCommands) {
    const key = raw.name.toLowerCase();
    // Native discovery is for the model. Keep system guides out of the picker,
    // while retaining a user's same-name native Skill with its own description.
    if (raw.source === "agent_skill") {
      const description = builtins.get(key);
      if (key === "ramulus-env" || (description !== undefined && (!raw.nativePath || raw.description === description)))
        continue;
    }
    // If a Host action or linked UI control owns this command name (or alias like OMP `/switch` -> `/model`),
    // merge aliases cleanly instead of showing a conflicting duplicate.
    const trigger = raw.invokeText?.replace(/^\//, "").toLowerCase() ?? key;
    const controlled = controlledByTrigger.get(trigger);
    if (controlled) {
      // Never import skill aliases into a privileged Host action.
      if (raw.source === "agent_skill" || raw.source === "agent_prompt") continue;
      const mergedAliases = mergeAliases(
        controlled.aliases,
        [...(raw.aliases ?? []), ...(key !== controlled.name.toLowerCase() ? [raw.name] : [])],
        controlled.name,
      );
      if (mergedAliases) controlled.aliases = mergedAliases;
      continue;
    }

    // If an adopted Library skill was staged into the Agent and came back in native discovery,
    // keep the Library entry while preserving adapter-specific wire tokens (e.g. Pi `/skill:<slug>`).
    const libSkill = libraryByName.get(key);
    if (libSkill && raw.source === "agent_skill") {
      if (raw.invokeText && !libSkill.invokeText) libSkill.invokeText = raw.invokeText;
      if (raw.displayName && !libSkill.displayName) libSkill.displayName = raw.displayName;
      continue;
    }

    if (seenNativeNames.has(trigger)) continue;
    seenNativeNames.add(trigger);

    if (raw.source === "agent_skill") nativeSkills.push(raw);
    else nativeNonSkills.push(raw);
  }

  // Order: Host/UI controls → Native commands/extensions/prompts → Adopted Library skills → Agent-discovered native skills.
  return stripNativePaths([...hostAndUi, ...nativeNonSkills, ...librarySkills, ...nativeSkills]);
}

function adoptionDigest(adoption: LibraryAdoption | null): string {
  if (!adoption?.skills.length) return "none";
  return createHash("sha1")
    .update(adoption.skills.map((s) => `${s.name}:${s.digest ?? s.version ?? ""}`).join("|"))
    .digest("base64url")
    .slice(0, 12);
}

export class SlashCommandCatalogService {
  readonly #repo: Repo;
  readonly #executors: Executors;
  readonly #authResolver: AuthResolver;
  readonly #cachePath: string | null;
  readonly #onBackgroundUpdate: ((event: SlashCommandsStreamEvent) => void) | null;
  readonly #now: () => number;
  readonly #liveByAgent = new Map<string, LiveEntry>();
  readonly #probeCache = new Map<string, ProbeCacheEntry>();
  readonly #inFlight = new Map<string, InFlightProbe>();
  #activeProbes = 0;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  #saveChain: Promise<void> = Promise.resolve();

  constructor(options: SlashCommandCatalogOptions) {
    this.#repo = options.repo;
    this.#executors = options.executors;
    this.#authResolver = options.authResolver;
    this.#cachePath = options.cachePath ?? null;
    this.#onBackgroundUpdate = options.onBackgroundUpdate ?? null;
    this.#now = options.now ?? Date.now;
    this.#loadDiskCache();
  }

  #computeAuthKey(
    workspaceId: string,
    executor: ExecutorId,
    authBindingOverride: Agent["authBindingOverride"] | null | undefined,
    adoption: LibraryAdoption,
    poolLease?: Agent["poolLease"],
  ) {
    const auth = this.#authResolver.resolveForTarget(
      { workspaceId, executor, authBindingOverride: authBindingOverride ?? null, poolLease: poolLease ?? null },
      adoption,
    );
    const authKey = createHash("sha256")
      .update(
        JSON.stringify({
          bin: auth.binaryOverride,
          args: auth.extraArgs,
          // Profiles can share env names and differ in every value. Persist only the digest.
          target: authBindingOverride ?? null,
          account: auth.resolvedTargetKey,
          env: Object.keys(auth.env)
            .sort()
            .map((key) => [key, auth.env[key]]),
        }),
      )
      .digest("base64url")
      .slice(0, 32);
    return { auth, authKey };
  }

  #loadDiskCache(): void {
    if (!this.#cachePath) return;
    try {
      const parsed = PersistedSlashCommandCache.safeParse(JSON.parse(readFileSync(this.#cachePath, "utf8")));
      if (!parsed.success) return;
      const now = this.#now();
      for (const entry of parsed.data.entries) {
        if (now - entry.probedAt > STALE_MAX_AGE_MS || entry.probedAt > now + 60_000) continue;
        this.#putCache(entry.cacheKey, {
          workspaceId: entry.workspaceId,
          executor: entry.executor as ExecutorId,
          // Hydrate disk entries with their remaining fresh TTL (still eligible for instant SWR if older than PROBE_TTL_MS).
          expiresAt: entry.probedAt + PROBE_TTL_MS,
          commands: entry.commands,
          probedAt: entry.probedAt,
          error: null,
        });
      }
    } catch {
      /* Missing or unreadable cache is ignored cleanly. */
    }
  }

  #scheduleSaveDiskCache(): void {
    if (!this.#cachePath) return;
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.#saveDiskCache();
    }, 250);
    this.#saveTimer.unref?.();
  }

  #saveDiskCache(): void {
    if (!this.#cachePath) return;
    const cachePath = this.#cachePath;
    const entries = [...this.#probeCache.entries()]
      .filter(([, entry]) => !entry.error && entry.commands.length > 0)
      .slice(-PROBE_MAX_ENTRIES)
      .map(([cacheKey, entry]) => ({
        cacheKey,
        workspaceId: entry.workspaceId,
        executor: entry.executor,
        commands: entry.commands,
        probedAt: entry.probedAt,
      }));
    const payload = JSON.stringify({ version: 1, entries });
    const run = async () => {
      const tmp = `${cachePath}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(cachePath), { recursive: true, mode: 0o700 });
        await writeFile(tmp, payload, { mode: 0o600 });
        await rename(tmp, cachePath);
      } catch {
        /* Best-effort cache persistence. */
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    };
    this.#saveChain = this.#saveChain.then(run, run).catch(() => {});
  }

  invalidateExecutor(executor?: string): void {
    if (!executor) {
      this.#probeCache.clear();
      return;
    }
    for (const [key, entry] of this.#probeCache) {
      if (entry.executor === executor) this.#probeCache.delete(key);
    }
  }

  invalidateWorkspace(workspaceId?: string): void {
    if (!workspaceId) {
      this.#probeCache.clear();
      return;
    }
    for (const [key, entry] of this.#probeCache) {
      if (entry.workspaceId === workspaceId) this.#probeCache.delete(key);
    }
  }

  forgetAgent(agentId: string): void {
    this.#liveByAgent.delete(agentId);
  }

  /** Record live commands pushed by an active AgentSession and return the path-stripped SSE frame. */
  recordLive(agent: Agent, rawCommands: SlashCommand[]): SlashCommandsStreamEvent {
    const now = this.#now();
    const execInfo = this.#executors.info(agent.executor);
    const settings = this.#repo.librarySettings();
    const snapshot =
      this.#repo.libraryAdoption(agent.id) ??
      adoptLibrary(this.#repo.library(), agent.workspaceId, agent.executor, {
        activeInstructionSetId: settings.activeInstructionSetId,
        resolveRevision: (entryId, rev) => this.#repo.libraryEntryRevision(entryId, rev),
      });
    const { auth, authKey } = this.#computeAuthKey(
      agent.workspaceId,
      agent.executor,
      agent.authBindingOverride,
      snapshot,
      agent.poolLease,
    );
    const adoption = selectLibraryAccount(snapshot, auth.resolvedProfileId);
    const digest = adoptionDigest(adoption);
    if (this.#liveByAgent.has(agent.id)) {
      this.#liveByAgent.delete(agent.id);
    } else if (this.#liveByAgent.size >= 256) {
      const oldest = this.#liveByAgent.keys().next().value;
      if (oldest !== undefined) this.#liveByAgent.delete(oldest);
    }
    this.#liveByAgent.set(agent.id, {
      nativeId: agent.nativeRef?.nativeId ?? null,
      workspaceId: agent.workspaceId,
      executor: agent.executor,
      authKey,
      adoptionDigest: digest,
      commands: rawCommands,
      updatedAt: now,
    });
    // Session extensions, permissions and available commands can differ even for
    // identical launch settings. Only a workspace probe may populate the shared disk cache.
    const merged = mergeSlashCommands({
      executor: agent.executor,
      execInfo,
      nativeCommands: rawCommands,
      adoption,
    });
    return {
      type: "agent.commands.updated",
      workspaceId: agent.workspaceId,
      executor: agent.executor,
      agentId: agent.id,
      commands: merged,
      origin: "live_session",
      probedAt: now,
    };
  }

  async resolve(params: {
    workspaceId: string;
    executor: ExecutorId;
    agentId?: string | null;
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<SlashCommandCatalog> {
    const { workspaceId, executor, agentId = null, refresh = false, signal } = params;
    const ws = this.#repo.workspace(workspaceId);
    const execInfo = this.#executors.info(executor);
    const agent = agentId ? this.#repo.agent(agentId) : null;
    const settings = this.#repo.librarySettings();
    const snapshot =
      (agent ? this.#repo.libraryAdoption(agent.id) : null) ??
      adoptLibrary(this.#repo.library(), workspaceId, executor, {
        activeInstructionSetId: settings.activeInstructionSetId,
        resolveRevision: (entryId, rev) => this.#repo.libraryEntryRevision(entryId, rev),
      });
    const now = this.#now();

    const { auth, authKey } = this.#computeAuthKey(
      workspaceId,
      executor,
      agent?.authBindingOverride,
      snapshot,
      agent?.poolLease,
    );
    const adoption = selectLibraryAccount(snapshot, auth.resolvedProfileId);
    const digest = adoptionDigest(adoption);
    const exactCatalog = (): SlashCommandCatalog | null => {
      const live = agentId && this.#liveByAgent.get(agentId);
      if (
        !live ||
        live.executor !== executor ||
        live.workspaceId !== workspaceId ||
        live.nativeId !== (agent?.nativeRef?.nativeId ?? null) ||
        live.authKey !== authKey ||
        live.adoptionDigest !== digest
      )
        return null;
      return {
        workspaceId,
        executor,
        agentId,
        commands: mergeSlashCommands({ executor, execInfo, nativeCommands: live.commands, adoption }),
        origin: "live_session",
        probedAt: live.updatedAt,
      };
    };
    const initialLive = exactCatalog();
    if (initialLive && !refresh) return initialLive;

    // 2. Built-in or non-ready or adapter without listCommands: return deterministic static catalog.
    const adapter = this.#executors.adapter(executor);
    const status = execInfo?.readiness.status;
    if (!ws || ws.unavailable || !adapter?.listCommands || executor === "ramulus") {
      return {
        workspaceId,
        executor,
        agentId,
        commands: mergeSlashCommands({ executor, execInfo, nativeCommands: [], adoption }),
        origin: "static",
        probedAt: now,
      };
    }
    if (status !== "ready" && status !== "partial") {
      return {
        workspaceId,
        executor,
        agentId,
        commands: mergeSlashCommands({ executor, execInfo, nativeCommands: [], adoption }),
        origin: "static",
        probedAt: now,
        probeError: execInfo?.readiness.message ?? null,
      };
    }

    // 3. Cached workspace+executor probe (fresh hit OR instant stale-while-revalidate + background refresh).
    const cacheKey = JSON.stringify([workspaceId, executor, authKey, digest]);
    const startProbe = (): InFlightProbe | null => {
      const existing = this.#inFlight.get(cacheKey);
      if (existing && !existing.controller.signal.aborted) return existing;
      if (this.#activeProbes >= MAX_CONCURRENT_PROBES) return null;
      this.#activeProbes++;
      const controller = new AbortController();
      const promise = (async () => {
        let stagingDir: string | null = null;
        try {
          let libraryLaunch: (LibraryAdoption & { directory: string }) | undefined;
          if (adoption.skills.length > 0) {
            stagingDir = await mkdtemp(join(resolveSafeTempDir(), "ramulus-cmd-stage-"));
            libraryLaunch = { ...adoption, directory: stagingDir };
          }
          controller.signal.throwIfAborted();
          const listFn = adapter.listCommands;
          if (!listFn) return { commands: [], probedAt: this.#now(), error: null };
          const commands = await listFn(ws.path, {
            ...(Object.keys(auth.env).length > 0 ? { env: auth.env } : {}),
            ...(auth.extraArgs.length > 0 ? { extraArgs: auth.extraArgs } : {}),
            ...(auth.binaryOverride ? { binaryOverride: auth.binaryOverride } : {}),
            ...(libraryLaunch ? { library: libraryLaunch } : {}),
            signal: controller.signal,
          });
          // Some CLIs complete after their last caller goes away. A new probe may already own this key.
          controller.signal.throwIfAborted();
          const probedAt = this.#now();
          this.#putCache(cacheKey, {
            workspaceId,
            executor,
            expiresAt: probedAt + PROBE_TTL_MS,
            commands,
            probedAt,
            error: null,
          });
          this.#scheduleSaveDiskCache();
          return { commands, probedAt, error: null };
        } catch (err) {
          const probedAt = this.#now();
          const aborted = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
          const msg = err instanceof Error ? err.message : String(err);
          // Never poison the cache for 15s when a caller simply cancelled/switched tabs.
          if (!aborted) {
            this.#putCache(cacheKey, {
              workspaceId,
              executor,
              expiresAt: probedAt + 15_000,
              commands: [],
              probedAt,
              error: msg,
            });
          }
          return { commands: [], probedAt, error: msg };
        } finally {
          this.#activeProbes--;
          if (this.#inFlight.get(cacheKey)?.controller === controller) this.#inFlight.delete(cacheKey);
          if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        }
      })();
      const entry: InFlightProbe = { controller, waiters: 0, promise };
      this.#inFlight.set(cacheKey, entry);
      return entry;
    };

    if (!refresh) {
      const cached = this.#probeCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return {
          workspaceId,
          executor,
          agentId,
          commands: mergeSlashCommands({ executor, execInfo, nativeCommands: cached.commands, adoption }),
          origin: "workspace_probe",
          probedAt: cached.probedAt,
          ...(cached.error ? { probeError: cached.error } : {}),
        };
      }
      // Stale-while-revalidate: serve warm cached commands (<24h, error-free) immediately and refresh asynchronously.
      if (cached && !cached.error && now - cached.probedAt <= STALE_MAX_AGE_MS) {
        const bg = startProbe();
        if (bg) {
          bg.waiters++;
          void bg.promise
            .then((fresh) => {
              if (fresh.error || !this.#onBackgroundUpdate) return;
              if (exactCatalog()) return;
              if (
                JSON.stringify(stripNativePaths(cached.commands)) !== JSON.stringify(stripNativePaths(fresh.commands))
              ) {
                this.#onBackgroundUpdate({
                  type: "agent.commands.updated",
                  workspaceId,
                  executor,
                  agentId,
                  commands: mergeSlashCommands({ executor, execInfo, nativeCommands: fresh.commands, adoption }),
                  origin: "workspace_probe",
                  probedAt: fresh.probedAt,
                });
              }
            })
            .catch(() => {})
            .finally(() => {
              bg.waiters = Math.max(0, bg.waiters - 1);
            });
        }
        return {
          workspaceId,
          executor,
          agentId,
          commands: mergeSlashCommands({ executor, execInfo, nativeCommands: cached.commands, adoption }),
          origin: "workspace_probe",
          probedAt: cached.probedAt,
        };
      }
    }

    const inFlight = startProbe();
    if (!inFlight) {
      return {
        workspaceId,
        executor,
        agentId,
        commands: mergeSlashCommands({ executor, execInfo, nativeCommands: [], adoption }),
        origin: "static",
        probedAt: now,
        probeError: "Native command probe is busy; will retry automatically",
      };
    }

    // Track this caller independently so aborting Caller A never kills Caller B's shared CLI probe.
    inFlight.waiters++;
    let decremented = false;
    const releaseWaiter = () => {
      if (decremented) return;
      decremented = true;
      inFlight.waiters = Math.max(0, inFlight.waiters - 1);
      if (inFlight.waiters === 0) {
        inFlight.controller.abort();
      }
    };

    const result = await new Promise<{ commands: SlashCommand[]; probedAt: number; error: string | null }>(
      (resolveWait, rejectWait) => {
        const onCallerAbort = () => {
          releaseWaiter();
          rejectWait(new DOMException("Aborted", "AbortError"));
        };
        if (signal?.aborted) {
          onCallerAbort();
          return;
        }
        signal?.addEventListener("abort", onCallerAbort, { once: true });
        inFlight.promise.then(
          (val) => {
            signal?.removeEventListener("abort", onCallerAbort);
            releaseWaiter();
            resolveWait(val);
          },
          (err) => {
            signal?.removeEventListener("abort", onCallerAbort);
            releaseWaiter();
            rejectWait(err);
          },
        );
      },
    );
    // A session may have connected while its workspace probe was still running.
    const currentLive = exactCatalog();
    if (currentLive && (!initialLive || currentLive.probedAt !== initialLive.probedAt)) return currentLive;
    return {
      workspaceId,
      executor,
      agentId,
      commands: mergeSlashCommands({ executor, execInfo, nativeCommands: result.commands, adoption }),
      origin: "workspace_probe",
      probedAt: result.probedAt,
      ...(result.error ? { probeError: result.error } : {}),
    };
  }

  #putCache(key: string, entry: ProbeCacheEntry): void {
    this.#probeCache.delete(key);
    if (this.#probeCache.size >= PROBE_MAX_ENTRIES) {
      const oldest = this.#probeCache.keys().next();
      if (!oldest.done) this.#probeCache.delete(oldest.value);
    }
    this.#probeCache.set(key, entry);
  }
}
