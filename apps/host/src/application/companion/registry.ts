// Multi-Companion registry: first-run Default Companion bootstrap, CRUD, Default Companion transfer/succession,
// safe delete (allowing 0 Companions across restarts), open custom directory bind/unbind with collision guards,
// workspace_unavailable protection, workspace grants, library bindings, and CompanionNotificationRule persistence.
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  getCompanionAccessory,
  getCompanionColorway,
  getCompanionSpecies,
  sanitizeCompanionSlug,
  validateCompanionDirectoryCandidate,
} from "@ramulus/companion";
import {
  type CommandOf,
  type CompanionInstanceConfig,
  type CompanionNotificationRule,
  type CompanionSummary,
  createDefaultCompanionInstanceConfig,
  DEFAULT_COMPANION_PERMISSION_MODE,
  type HostCompanionDefaults,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { CompanionDefaultsService } from "./defaults.ts";
import { type CompanionWorkspaceSyncService, companionStateDir } from "./workspace-sync.ts";

function canonicalizeConstraintPath(raw: string): string {
  const abs = resolve(raw);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Resolves a candidate directory path through existing ancestor symlinks without requiring
 * the leaf directory to exist yet when `initializeIfMissing` is true.
 */
function canonicalizeTargetDirectory(rawPath: string, initializeIfMissing: boolean): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new CommandError("invalid_path", "Directory path cannot be empty");
  }
  const abs = resolve(trimmed);
  if (existsSync(abs)) {
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      throw new CommandError("workspace_unavailable", `Directory path is inaccessible: ${abs}`);
    }
    if (!statSync(real).isDirectory()) {
      throw new CommandError("invalid_path", `Target path is not a directory: ${abs}`);
    }
    return real;
  }
  if (!initializeIfMissing) {
    throw new CommandError("workspace_unavailable", `Target directory does not exist: ${abs}`);
  }
  const missingSegments: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    const base = cursor.slice(parent === "/" ? 1 : parent.length + 1);
    if (base) missingSegments.unshift(base);
    cursor = parent;
  }
  let baseReal = cursor;
  try {
    baseReal = realpathSync(cursor);
    if (!statSync(baseReal).isDirectory()) {
      throw new CommandError("invalid_path", `Parent path is not a directory: ${cursor}`);
    }
  } catch (err) {
    if (err instanceof CommandError) throw err;
    throw new CommandError("workspace_unavailable", `Parent directory is unavailable: ${cursor}`);
  }
  return missingSegments.length > 0 ? join(baseReal, ...missingSegments) : baseReal;
}

const COMPANION_BOOTSTRAPPED_KV_KEY = "companion.bootstrapped";

export interface CompanionLifecycleCallbacks {
  onCompanionSessionInvalidate?: (companionId: string, reason: string) => void;
  onCompanionTeardown?: (companionId: string) => void;
}

export class CompanionRegistryService {
  private readonly repo: CommandStore;
  private readonly defaults: CompanionDefaultsService;
  private readonly sync: CompanionWorkspaceSyncService;
  private readonly hostId: string;
  private readonly dataEpoch: string;
  private readonly dataDir: string;
  private readonly companionsDir: string;
  private readonly now: () => number;
  private callbacks: CompanionLifecycleCallbacks = {};

  constructor(options: {
    repo: CommandStore;
    defaults: CompanionDefaultsService;
    sync: CompanionWorkspaceSyncService;
    hostId: string;
    dataEpoch: string;
    dataDir: string;
    companionsDir: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.defaults = options.defaults;
    this.sync = options.sync;
    this.hostId = options.hostId;
    this.dataEpoch = options.dataEpoch;
    this.dataDir = options.dataDir;
    this.companionsDir = options.companionsDir;
    this.now = options.now ?? Date.now;
  }

  attachLifecycleCallbacks(callbacks: CompanionLifecycleCallbacks): void {
    this.callbacks = callbacks;
  }

  private validateDirectoryCandidate(canonicalPath: string, excludeCompanionId?: string): void {
    const otherCompanionPaths = this.repo
      .companions()
      .filter((p) => p.companionId !== excludeCompanionId)
      .map((p) => canonicalizeConstraintPath(p.workspacePath));
    const workspacePaths = this.repo.workspaces().map((w) => canonicalizeConstraintPath(w.path));
    const dataDir = canonicalizeConstraintPath(this.dataDir);
    const homeDir = canonicalizeConstraintPath(homedir());
    const caseInsensitive = process.platform === "darwin" || process.platform === "win32";

    const res = validateCompanionDirectoryCandidate(canonicalPath, {
      otherCompanionPaths,
      workspacePaths,
      dataDir,
      homeDir,
      caseInsensitive,
    });
    if (!res.ok) {
      throw new CommandError(res.code, res.reason);
    }
  }

  private nextAvailableSlug(baseInput: string): string {
    const base = sanitizeCompanionSlug(baseInput, "companion");
    if (!this.repo.companionBySlug(base)) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base.slice(0, Math.max(1, 64 - String(i).length - 1))}-${i}`;
      if (!this.repo.companionBySlug(candidate)) return candidate;
    }
    return `${base.slice(0, 48)}-${newId("s").slice(2, 10)}`;
  }

  private pickNextPrimaryCompanion(excludeCompanionId?: string): CompanionInstanceConfig | null {
    const candidates = this.repo
      .companions()
      .filter((p) => p.companionId !== excludeCompanionId && p.status !== "archived");
    return candidates.find((p) => p.pinned) ?? candidates[0] ?? null;
  }

  /**
   * Auto-bootstraps HostCompanionDefaults and the initial Default Companion (`slug: "ramulus"`)
   * once on a brand-new Host. Once bootstrapped (or after all Companions are deleted),
   * restarts preserve a 0-Companion state instead of recreating Companions.
   */
  bootstrapPrimaryCompanion(): CompanionInstanceConfig | null {
    const existingCompanions = this.repo.companions();
    const ts = this.now();

    if (existingCompanions.length > 0) {
      const existingPrimary = this.repo.primaryCompanion();
      this.repo.write(() => {
        this.defaults.ensureInitialized();
        this.repo.setKv?.(COMPANION_BOOTSTRAPPED_KV_KEY, true, ts);
      });
      if (existingPrimary && existingPrimary.status !== "archived") {
        return existingPrimary;
      }

      const nextPrimary = this.pickNextPrimaryCompanion();
      this.repo.write(() => {
        if (existingPrimary && existingPrimary.status === "archived") {
          this.repo.saveCompanion({ ...existingPrimary, isPrimary: false, updatedAt: ts }, { emit: false });
        }
        if (nextPrimary) {
          this.repo.saveCompanion({ ...nextPrimary, isPrimary: true, updatedAt: ts }, { emit: false });
        }
      });
      return nextPrimary ? { ...nextPrimary, isPrimary: true, updatedAt: ts } : null;
    }

    const alreadyBootstrapped =
      Boolean(this.repo.getKv?.(COMPANION_BOOTSTRAPPED_KV_KEY)) || this.repo.companionDefaults() !== null;
    if (alreadyBootstrapped) {
      if (!this.repo.getKv?.(COMPANION_BOOTSTRAPPED_KV_KEY)) {
        this.repo.write(() => {
          this.repo.setKv?.(COMPANION_BOOTSTRAPPED_KV_KEY, true, ts);
        });
      }
      return null;
    }

    // Only the first bootstrap chooses the new mode. Reconstructing missing settings must preserve Ask.
    const defaults = this.repo.write(() => this.defaults.ensureInitialized(DEFAULT_COMPANION_PERMISSION_MODE));
    const managedDir = resolve(this.companionsDir, "ramulus");
    let canonicalDir = managedDir;
    let status: CompanionInstanceConfig["status"] = "active";
    let unavailableReason: string | null = null;
    try {
      mkdirSync(managedDir, { recursive: true });
      canonicalDir = realpathSync(managedDir);
    } catch (err) {
      status = "workspace_unavailable";
      unavailableReason = `Default Companion directory unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }

    let companion = createDefaultCompanionInstanceConfig({
      companionId: newId("companion"),
      hostId: this.hostId,
      dataEpoch: this.dataEpoch,
      workspacePath: canonicalDir,
      slug: "ramulus",
      isPrimary: true,
      pinned: true,
      configured: false,
      isCustomDirectory: false,
      now: ts,
    });
    companion = {
      ...companion,
      status,
      workspaceUnavailableReason: unavailableReason,
    };

    if (status === "active") {
      try {
        const synced = this.sync.syncWorkspace(companion, defaults);
        companion = {
          ...companion,
          runtimeRevision: synced.runtimeRevision,
          memoryRevision: synced.memoryRevision,
        };
      } catch (err) {
        companion = {
          ...companion,
          status: "workspace_unavailable",
          workspaceUnavailableReason: err instanceof Error ? err.message : String(err),
        };
      }
    }

    this.repo.write(() => {
      this.repo.saveCompanion(companion, { emit: false });
      this.repo.setKv?.(COMPANION_BOOTSTRAPPED_KV_KEY, true, ts);
    });
    try {
      this.sync.writeManifest(companion);
    } catch {
      // Best-effort manifest write on boot
    }
    return companion;
  }

  getDefaults(): HostCompanionDefaults {
    return this.defaults.get();
  }

  listSummaries(): CompanionSummary[] {
    return this.repo.companionSummaries();
  }

  getCompanion(companionId: string): CompanionInstanceConfig | null {
    return this.repo.companion(companionId);
  }

  requireCompanion(companionId: string): CompanionInstanceConfig {
    const companion = this.repo.companion(companionId);
    if (!companion) throw new CommandError("not_found", `Companion not found: ${companionId}`);
    return companion;
  }

  /**
   * Probes whether `<companionDir>` is currently accessible on disk, updating `workspace_unavailable`
   * status if a custom external drive / directory disappeared or came back online.
   */
  checkAvailability(companionId: string, opts: { throwIfUnavailable?: boolean } = {}): CompanionInstanceConfig {
    const companion = this.requireCompanion(companionId);
    if (companion.status === "archived") {
      if (opts.throwIfUnavailable) throw new CommandError("archived", "Companion is archived");
      return companion;
    }

    let available = false;
    let reason: string | null = null;
    try {
      if (existsSync(companion.workspacePath) && statSync(companion.workspacePath).isDirectory()) {
        available = true;
      } else {
        reason = "Companion directory is missing or unmounted";
      }
    } catch (err) {
      reason = err instanceof Error ? err.message : "Companion directory is unavailable";
    }

    if (!available) {
      if (companion.status !== "workspace_unavailable" || companion.workspaceUnavailableReason !== reason) {
        const updated: CompanionInstanceConfig = {
          ...companion,
          status: "workspace_unavailable",
          workspaceUnavailableReason: reason,
          nativeSessionState: "dormant",
          updatedAt: this.now(),
        };
        this.repo.write(() => this.repo.saveCompanion(updated));
        this.callbacks.onCompanionSessionInvalidate?.(companion.companionId, "workspace_unavailable");
        if (opts.throwIfUnavailable) {
          throw new CommandError("workspace_unavailable", reason ?? "Companion workspace is unavailable");
        }
        return updated;
      }
      if (opts.throwIfUnavailable) {
        throw new CommandError(
          "workspace_unavailable",
          companion.workspaceUnavailableReason ?? "Companion workspace is unavailable",
        );
      }
      return companion;
    }

    if (companion.status === "workspace_unavailable") {
      const restored: CompanionInstanceConfig = {
        ...companion,
        status: "active",
        workspaceUnavailableReason: null,
        updatedAt: this.now(),
      };
      this.repo.write(() => this.repo.saveCompanion(restored));
      return restored;
    }

    return companion;
  }

  createCompanion(cmd: CommandOf<"companion.create">): { companionId: string; slug: string; workspacePath: string } {
    const defaults = this.defaults.get();
    const activeCount = this.repo.companions().filter((p) => p.status !== "archived").length;
    if (activeCount >= defaults.maxHostCompanionSlots) {
      throw new CommandError(
        "slot_limit",
        `Host Companion slot limit reached (${defaults.maxHostCompanionSlots}); archive or delete an unused Companion first`,
      );
    }

    let slug: string;
    if (cmd.slug) {
      if (this.repo.companionBySlug(cmd.slug)) {
        throw new CommandError("conflict", `Companion slug "${cmd.slug}" is already in use`);
      }
      slug = cmd.slug;
    } else {
      slug = this.nextAvailableSlug(cmd.name);
    }

    const customWorkspacePath = cmd.workspacePath?.trim();
    const isCustomDirectory = Boolean(customWorkspacePath);
    const rawTargetDir = customWorkspacePath || resolve(this.companionsDir, slug);
    const canonicalPath = canonicalizeTargetDirectory(rawTargetDir, true);
    this.validateDirectoryCandidate(canonicalPath);

    const ts = this.now();
    const companionId = newId("companion");
    const hasActivePrimary = this.repo.companions().some((p) => p.isPrimary && p.status !== "archived");
    const shouldBePrimary = cmd.isPrimary === true || !hasActivePrimary;
    const base = createDefaultCompanionInstanceConfig({
      companionId,
      hostId: this.hostId,
      dataEpoch: this.dataEpoch,
      workspacePath: canonicalPath,
      slug,
      isPrimary: shouldBePrimary,
      pinned: cmd.pinned ?? false,
      configured: true,
      isCustomDirectory,
      now: ts,
    });

    const species = getCompanionSpecies(cmd.appearance?.speciesId ?? base.appearance.speciesId);
    const colorway = getCompanionColorway(species.id, cmd.appearance?.colorwayId ?? species.defaultColorwayId);
    const accessory = getCompanionAccessory(cmd.appearance?.accessoryId ?? base.appearance.accessoryId);

    let next: CompanionInstanceConfig = {
      ...base,
      appearance: {
        speciesId: species.id,
        colorwayId: colorway.id,
        accessoryId: accessory.id,
        ...(cmd.appearance?.accessoryIds !== undefined ? { accessoryIds: cmd.appearance.accessoryIds } : {}),
        customCoatColor: cmd.appearance?.customCoatColor ?? null,
        ...(cmd.appearance?.customAccentColor !== undefined
          ? { customAccentColor: cmd.appearance.customAccentColor }
          : {}),
        ...(cmd.appearance?.customEyeColor !== undefined ? { customEyeColor: cmd.appearance.customEyeColor } : {}),
        ...(cmd.appearance?.frameStyle !== undefined ? { frameStyle: cmd.appearance.frameStyle } : {}),
        ...(cmd.appearance?.eyeStyle !== undefined ? { eyeStyle: cmd.appearance.eyeStyle } : {}),
        ...(cmd.appearance?.motionStyle !== undefined ? { motionStyle: cmd.appearance.motionStyle } : {}),
        ...(cmd.appearance?.customAvatar !== undefined ? { customAvatar: cmd.appearance.customAvatar } : {}),
        customImage: cmd.appearance?.customImage ?? null,
        customImageKind: cmd.appearance?.customImageKind ?? null,
        ...(cmd.appearance?.backdropPreset !== undefined ? { backdropPreset: cmd.appearance.backdropPreset } : {}),
      },
      persona: {
        name: cmd.name.trim(),
        tone: cmd.persona?.tone ?? base.persona.tone,
        greeting: cmd.persona?.greeting ?? base.persona.greeting,
        rules: cmd.persona?.rules ? [...cmd.persona.rules] : base.persona.rules,
      },
      mainExec: cmd.mainExec
        ? {
            mode: cmd.mainExec.mode ?? base.mainExec.mode,
            executor: cmd.mainExec.executor !== undefined ? cmd.mainExec.executor : base.mainExec.executor,
            model: cmd.mainExec.model !== undefined ? cmd.mainExec.model : base.mainExec.model,
            effort: cmd.mainExec.effort !== undefined ? cmd.mainExec.effort : base.mainExec.effort,
            ...(cmd.mainExec.serviceTier !== undefined
              ? { serviceTier: cmd.mainExec.serviceTier }
              : base.mainExec.serviceTier !== undefined
                ? { serviceTier: base.mainExec.serviceTier }
                : {}),
            ...(cmd.mainExec.fast !== undefined ? { fast: cmd.mainExec.fast } : {}),
          }
        : base.mainExec,
      workerExec: cmd.workerExec
        ? {
            mode: cmd.workerExec.mode ?? base.workerExec.mode,
            executor: cmd.workerExec.executor !== undefined ? cmd.workerExec.executor : base.workerExec.executor,
            model: cmd.workerExec.model !== undefined ? cmd.workerExec.model : base.workerExec.model,
            effort: cmd.workerExec.effort !== undefined ? cmd.workerExec.effort : base.workerExec.effort,
            ...(cmd.workerExec.serviceTier !== undefined
              ? { serviceTier: cmd.workerExec.serviceTier }
              : base.workerExec.serviceTier !== undefined
                ? { serviceTier: base.workerExec.serviceTier }
                : {}),
            ...(cmd.workerExec.fast !== undefined ? { fast: cmd.workerExec.fast } : {}),
          }
        : base.workerExec,
      permissionMode: cmd.permissionMode ?? null,
      quiet: cmd.quiet ?? false,
      paceOverride: cmd.paceOverride ?? null,
      quietHoursOverride: cmd.quietHoursOverride ?? "inherit",
      workspaceGrants: cmd.workspaceGrants ? [...cmd.workspaceGrants] : [],
      libraryBindings: cmd.libraryBindings ? [...cmd.libraryBindings] : [],
      computerScope: cmd.computerScope ?? base.computerScope,
    };

    const synced = this.sync.syncWorkspace(next, defaults, { initializeIfMissing: true });
    next = { ...next, runtimeRevision: synced.runtimeRevision, memoryRevision: synced.memoryRevision };

    this.repo.write(() => {
      if (next.isPrimary) {
        for (const existing of this.repo.companions()) {
          if (existing.isPrimary) {
            this.repo.saveCompanion({ ...existing, isPrimary: false, updatedAt: ts });
          }
        }
      }
      this.repo.saveCompanion(next);
      this.repo.setKv?.(COMPANION_BOOTSTRAPPED_KV_KEY, true, ts);
    });
    this.sync.writeManifest(next);
    return { companionId: next.companionId, slug: next.slug, workspacePath: next.workspacePath };
  }

  configureCompanion(cmd: CommandOf<"companion.configure">): {
    companionId: string;
    runtimeRevision: string | null;
    memoryRevision: string | null;
  } {
    const current = this.requireCompanion(cmd.companionId);
    const patch = cmd.patch;
    const defaults = this.defaults.get();

    const nextSpecies = getCompanionSpecies(patch.appearance?.speciesId ?? current.appearance.speciesId);
    const nextColorway = getCompanionColorway(
      nextSpecies.id,
      patch.appearance?.colorwayId ?? current.appearance.colorwayId,
    );
    const nextAccessory = getCompanionAccessory(patch.appearance?.accessoryId ?? current.appearance.accessoryId);

    const nextAppearance = {
      speciesId: nextSpecies.id,
      colorwayId: nextColorway.id,
      accessoryId: nextAccessory.id,
      ...(patch.appearance?.accessoryIds !== undefined
        ? { accessoryIds: patch.appearance.accessoryIds }
        : current.appearance.accessoryIds !== undefined
          ? { accessoryIds: current.appearance.accessoryIds }
          : {}),
      customCoatColor:
        patch.appearance?.customCoatColor !== undefined
          ? patch.appearance.customCoatColor
          : current.appearance.customCoatColor,
      ...(patch.appearance?.customAccentColor !== undefined
        ? { customAccentColor: patch.appearance.customAccentColor }
        : current.appearance.customAccentColor !== undefined
          ? { customAccentColor: current.appearance.customAccentColor }
          : {}),
      ...(patch.appearance?.customEyeColor !== undefined
        ? { customEyeColor: patch.appearance.customEyeColor }
        : current.appearance.customEyeColor !== undefined
          ? { customEyeColor: current.appearance.customEyeColor }
          : {}),
      ...((patch.appearance?.frameStyle ?? current.appearance.frameStyle)
        ? { frameStyle: patch.appearance?.frameStyle ?? current.appearance.frameStyle }
        : {}),
      ...(patch.appearance?.eyeStyle !== undefined
        ? { eyeStyle: patch.appearance.eyeStyle }
        : current.appearance.eyeStyle !== undefined
          ? { eyeStyle: current.appearance.eyeStyle }
          : {}),
      ...(patch.appearance?.motionStyle !== undefined
        ? { motionStyle: patch.appearance.motionStyle }
        : current.appearance.motionStyle !== undefined
          ? { motionStyle: current.appearance.motionStyle }
          : {}),
      ...(patch.appearance?.customAvatar !== undefined
        ? { customAvatar: patch.appearance.customAvatar }
        : current.appearance.customAvatar !== undefined
          ? { customAvatar: current.appearance.customAvatar }
          : {}),
      customImage:
        patch.appearance?.customImage !== undefined ? patch.appearance.customImage : current.appearance.customImage,
      customImageKind:
        patch.appearance?.customImageKind !== undefined
          ? patch.appearance.customImageKind
          : current.appearance.customImageKind,
      ...(patch.appearance?.backdropPreset !== undefined
        ? { backdropPreset: patch.appearance.backdropPreset }
        : current.appearance.backdropPreset !== undefined
          ? { backdropPreset: current.appearance.backdropPreset }
          : {}),
    };

    const nextPersona = {
      name: patch.persona?.name ?? current.persona.name,
      tone: patch.persona?.tone ?? current.persona.tone,
      greeting: patch.persona?.greeting ?? current.persona.greeting,
      rules: patch.persona?.rules ? [...patch.persona.rules] : current.persona.rules,
    };

    let next: CompanionInstanceConfig = {
      ...current,
      configured: patch.configured ?? true,
      pinned: patch.pinned !== undefined ? patch.pinned : (current.pinned ?? false),
      appearance: nextAppearance,
      persona: nextPersona,
      mainExec: patch.mainExec
        ? {
            mode: patch.mainExec.mode ?? current.mainExec.mode,
            executor: patch.mainExec.executor !== undefined ? patch.mainExec.executor : current.mainExec.executor,
            model: patch.mainExec.model !== undefined ? patch.mainExec.model : current.mainExec.model,
            effort: patch.mainExec.effort !== undefined ? patch.mainExec.effort : current.mainExec.effort,
            ...(patch.mainExec.serviceTier !== undefined
              ? { serviceTier: patch.mainExec.serviceTier }
              : current.mainExec.serviceTier !== undefined
                ? { serviceTier: current.mainExec.serviceTier }
                : {}),
            ...(patch.mainExec.fast !== undefined
              ? { fast: patch.mainExec.fast }
              : current.mainExec.fast !== undefined
                ? { fast: current.mainExec.fast }
                : {}),
          }
        : current.mainExec,
      workerExec: patch.workerExec
        ? {
            mode: patch.workerExec.mode ?? current.workerExec.mode,
            executor: patch.workerExec.executor !== undefined ? patch.workerExec.executor : current.workerExec.executor,
            model: patch.workerExec.model !== undefined ? patch.workerExec.model : current.workerExec.model,
            effort: patch.workerExec.effort !== undefined ? patch.workerExec.effort : current.workerExec.effort,
            ...(patch.workerExec.serviceTier !== undefined
              ? { serviceTier: patch.workerExec.serviceTier }
              : current.workerExec.serviceTier !== undefined
                ? { serviceTier: current.workerExec.serviceTier }
                : {}),
            ...(patch.workerExec.fast !== undefined
              ? { fast: patch.workerExec.fast }
              : current.workerExec.fast !== undefined
                ? { fast: current.workerExec.fast }
                : {}),
          }
        : current.workerExec,
      permissionMode: patch.permissionMode !== undefined ? patch.permissionMode : current.permissionMode,
      quiet: patch.quiet !== undefined ? patch.quiet : current.quiet,
      paceOverride: patch.paceOverride !== undefined ? patch.paceOverride : current.paceOverride,
      quietHoursOverride: patch.quietHoursOverride ?? current.quietHoursOverride,
      libraryBindings: patch.libraryBindings !== undefined ? [...patch.libraryBindings] : current.libraryBindings,
      computerScope: patch.computerScope !== undefined ? patch.computerScope : current.computerScope,
      ...(patch.voiceOverride
        ? {
            voiceOverride: {
              voiceId:
                patch.voiceOverride.voiceId !== undefined
                  ? patch.voiceOverride.voiceId
                  : (current.voiceOverride?.voiceId ?? null),
              autoRead: patch.voiceOverride.autoRead ?? current.voiceOverride?.autoRead ?? "inherit",
            },
          }
        : current.voiceOverride
          ? { voiceOverride: current.voiceOverride }
          : {}),
      updatedAt: this.now(),
    };

    if (existsSync(next.workspacePath)) {
      const synced = this.sync.syncWorkspace(next, defaults, {
        updateSoulFromPersona: Boolean(patch.persona),
      });
      next = {
        ...next,
        runtimeRevision: synced.runtimeRevision,
        memoryRevision: synced.memoryRevision,
        ...(next.status === "workspace_unavailable"
          ? { status: "active" as const, workspaceUnavailableReason: null }
          : {}),
      };
    }

    this.repo.write(() => this.repo.saveCompanion(next));
    this.sync.writeManifest(next);
    return {
      companionId: next.companionId,
      runtimeRevision: next.runtimeRevision,
      memoryRevision: next.memoryRevision,
    };
  }

  setPrimaryCompanion(companionId: string): { primaryCompanionId: string } {
    const target = this.requireCompanion(companionId);
    if (target.status === "archived") {
      throw new CommandError("invalid_state", "Cannot set an archived Companion as Primary");
    }
    if (target.isPrimary) return { primaryCompanionId: target.companionId };

    const ts = this.now();
    this.repo.write(() => {
      for (const existing of this.repo.companions()) {
        if (existing.companionId !== target.companionId && existing.isPrimary) {
          this.repo.saveCompanion({ ...existing, isPrimary: false, updatedAt: ts });
        }
      }
      this.repo.saveCompanion({ ...target, isPrimary: true, updatedAt: ts });
    });
    return { primaryCompanionId: target.companionId };
  }

  markRead(
    companionId: string,
    lastReadSeq: number,
  ): { companionId: string; lastReadSeq: number; unreadCount: number } {
    const companion = this.requireCompanion(companionId);
    const latestSeq = this.repo.companionMessages(companionId, { limit: 1 }).messages.at(-1)?.seq ?? 0;
    const requested = Math.max(0, Math.trunc(lastReadSeq));
    const bounded = requested === 0 ? latestSeq : Math.min(latestSeq, requested);
    const nextSeq = Math.max(companion.lastReadSeq ?? 0, bounded);
    if (nextSeq === (companion.lastReadSeq ?? 0)) {
      const summary = this.repo.companionSummary(companionId);
      return { companionId, lastReadSeq: nextSeq, unreadCount: summary?.unreadCount ?? 0 };
    }
    const updated: CompanionInstanceConfig = {
      ...companion,
      lastReadSeq: nextSeq,
      updatedAt: companion.updatedAt,
    };
    this.repo.write(() => this.repo.saveCompanion(updated));
    const summary = this.repo.companionSummary(companionId);
    return { companionId, lastReadSeq: nextSeq, unreadCount: summary?.unreadCount ?? 0 };
  }

  resetSession(companionId: string, reason?: string): { companionId: string; reset: boolean } {
    const companion = this.requireCompanion(companionId);
    this.callbacks.onCompanionSessionInvalidate?.(companionId, reason ?? "user_reset");
    const updated: CompanionInstanceConfig = {
      ...companion,
      nativeRef: null,
      nativeSessionConfigHash: null,
      nativeSessionState: "dormant",
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveCompanion(updated));
    return { companionId, reset: true };
  }

  pauseCompanion(companionId: string): { companionId: string; status: string } {
    const companion = this.requireCompanion(companionId);
    if (companion.status === "archived") {
      throw new CommandError("invalid_state", "Cannot pause an archived Companion");
    }
    this.callbacks.onCompanionSessionInvalidate?.(companionId, "paused");
    const next: CompanionInstanceConfig = {
      ...companion,
      status: "paused",
      nativeSessionState: "dormant",
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveCompanion(next));
    return { companionId, status: next.status };
  }

  resumeCompanion(companionId: string): { companionId: string; status: string } {
    const companion = this.requireCompanion(companionId);
    if (companion.status === "archived") {
      throw new CommandError("invalid_state", "Unarchive the Companion before resuming");
    }
    if (!existsSync(companion.workspacePath) || !statSync(companion.workspacePath).isDirectory()) {
      const unavailable: CompanionInstanceConfig = {
        ...companion,
        status: "workspace_unavailable",
        workspaceUnavailableReason: "Companion directory is missing or unmounted",
        updatedAt: this.now(),
      };
      this.repo.write(() => this.repo.saveCompanion(unavailable));
      throw new CommandError("workspace_unavailable", "Companion directory is unavailable");
    }
    const next: CompanionInstanceConfig = {
      ...companion,
      status: "active",
      workspaceUnavailableReason: null,
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveCompanion(next));
    return { companionId, status: next.status };
  }

  archiveCompanion(
    companionId: string,
    archived: boolean,
  ): { companionId: string; status: string; nextPrimaryCompanionId: string | null } {
    const companion = this.requireCompanion(companionId);
    if (archived) {
      this.callbacks.onCompanionTeardown?.(companionId);
    }
    const ts = this.now();
    const nextStatus: CompanionInstanceConfig["status"] = archived
      ? "archived"
      : existsSync(companion.workspacePath)
        ? "active"
        : "workspace_unavailable";

    let nextPrimaryCompanionId: string | null = null;
    this.repo.write(() => {
      const hasOtherActivePrimary = this.repo
        .companions()
        .some((p) => p.companionId !== companionId && p.isPrimary && p.status !== "archived");
      const next: CompanionInstanceConfig = {
        ...companion,
        status: nextStatus,
        isPrimary: archived ? false : companion.isPrimary || !hasOtherActivePrimary,
        nativeSessionState: archived ? "dormant" : companion.nativeSessionState,
        ...(archived ? { nativeRef: null, nativeSessionConfigHash: null } : {}),
        updatedAt: ts,
      };
      this.repo.saveCompanion(next);
      if (archived && companion.isPrimary) {
        const successor = this.pickNextPrimaryCompanion(companionId);
        if (successor) {
          this.repo.saveCompanion({ ...successor, isPrimary: true, updatedAt: ts });
          nextPrimaryCompanionId = successor.companionId;
        }
      } else if (!archived && next.isPrimary) {
        nextPrimaryCompanionId = next.companionId;
      }
    });
    return { companionId, status: nextStatus, nextPrimaryCompanionId };
  }

  deleteCompanion(
    companionId: string,
    deleteFiles: boolean,
    authorityId: string | null,
  ): { deletedCompanionId: string; deletedFiles: boolean; nextPrimaryCompanionId: string | null } {
    const companion = this.requireCompanion(companionId);
    if (deleteFiles && authorityId !== null) {
      throw new CommandError("forbidden", "Deleting Companion workspace files requires the local operator");
    }

    // 1. Tear down live sessions / workers / tokens
    this.callbacks.onCompanionTeardown?.(companionId);

    // 2-3. Cancel active delegations, delete SQLite rows (cascades child Companion tables + schedules/work_runs),
    // and auto-transfer Default Companion status to the next active Companion if any remains.
    const ts = this.now();
    let nextPrimaryCompanionId: string | null = null;
    this.repo.write(() => {
      for (const del of this.repo.companionDelegations(companionId)) {
        if (!["completed", "failed", "cancelled"].includes(del.status)) {
          this.repo.saveCompanionDelegation({
            ...del,
            status: "cancelled",
            cancelRequested: true,
            version: del.version + 1,
            updatedAt: ts,
            endedAt: ts,
          });
        }
      }
      this.repo.deleteCompanionDelegationsForCompanion(companionId);
      this.repo.deleteCompanion(companionId);
      this.repo.setKv?.(COMPANION_BOOTSTRAPPED_KV_KEY, true, ts);
      if (companion.isPrimary) {
        const successor = this.pickNextPrimaryCompanion(companionId);
        if (successor) {
          this.repo.saveCompanion({ ...successor, isPrimary: true, updatedAt: ts });
          nextPrimaryCompanionId = successor.companionId;
        }
      }
    });

    // 4. Remove Host private state (<dataDir>/state/companions/<companionId>/)
    this.sync.clearCompanionRuntimeCaches(companionId);
    const stateRoot = companionStateDir(this.dataDir, companionId);
    if (existsSync(stateRoot)) {
      rmSync(stateRoot, { recursive: true, force: true });
    }

    // 5. Delete <companionDir> ONLY when managed (!isCustomDirectory) and explicitly requested by local operator
    const shouldDeleteDir = !companion.isCustomDirectory && deleteFiles && authorityId === null;
    if (shouldDeleteDir && existsSync(companion.workspacePath)) {
      const managedRoot = canonicalizeConstraintPath(this.companionsDir);
      const targetReal = canonicalizeConstraintPath(companion.workspacePath);
      if (targetReal.startsWith(`${managedRoot}${sep}`) && targetReal !== managedRoot) {
        rmSync(targetReal, { recursive: true, force: true });
      }
    }

    return { deletedCompanionId: companionId, deletedFiles: shouldDeleteDir, nextPrimaryCompanionId };
  }

  bindDirectory(cmd: CommandOf<"companion.bindDirectory">): {
    companionId: string;
    workspacePath: string;
    runtimeRevision: string | null;
    memoryRevision: string | null;
  } {
    const companion = this.requireCompanion(cmd.companionId);
    const canonicalPath = canonicalizeTargetDirectory(cmd.path, cmd.initializeIfMissing);
    this.validateDirectoryCandidate(canonicalPath, companion.companionId);

    this.callbacks.onCompanionSessionInvalidate?.(companion.companionId, "directory_rebound");
    const defaults = this.defaults.get();

    let next: CompanionInstanceConfig = {
      ...companion,
      workspacePath: canonicalPath,
      isCustomDirectory: true,
      status: companion.status === "workspace_unavailable" ? "active" : companion.status,
      workspaceUnavailableReason: null,
      nativeSessionState: "dormant",
      nativeRef: null,
      nativeSessionConfigHash: null,
      updatedAt: this.now(),
    };

    const synced = this.sync.syncWorkspace(next, defaults, { initializeIfMissing: cmd.initializeIfMissing });
    next = { ...next, runtimeRevision: synced.runtimeRevision, memoryRevision: synced.memoryRevision };

    this.repo.write(() => this.repo.saveCompanion(next));
    this.sync.writeManifest(next);
    return {
      companionId: next.companionId,
      workspacePath: next.workspacePath,
      runtimeRevision: next.runtimeRevision,
      memoryRevision: next.memoryRevision,
    };
  }

  unbindDirectory(companionId: string): {
    companionId: string;
    workspacePath: string;
    runtimeRevision: string | null;
    memoryRevision: string | null;
  } {
    const companion = this.requireCompanion(companionId);
    this.callbacks.onCompanionSessionInvalidate?.(companion.companionId, "directory_unbound");

    const defaultManagedPath = resolve(this.companionsDir, companion.slug);
    const canonicalManaged = canonicalizeTargetDirectory(defaultManagedPath, true);
    this.validateDirectoryCandidate(canonicalManaged, companion.companionId);

    const defaults = this.defaults.get();
    let next: CompanionInstanceConfig = {
      ...companion,
      workspacePath: canonicalManaged,
      isCustomDirectory: false,
      status: companion.status === "workspace_unavailable" ? "active" : companion.status,
      workspaceUnavailableReason: null,
      nativeSessionState: "dormant",
      nativeRef: null,
      nativeSessionConfigHash: null,
      updatedAt: this.now(),
    };

    // Non-destructive: old custom directory is left completely untouched on disk;
    // managed directory is initialized cleanly.
    const synced = this.sync.syncWorkspace(next, defaults, { initializeIfMissing: true });
    next = { ...next, runtimeRevision: synced.runtimeRevision, memoryRevision: synced.memoryRevision };

    this.repo.write(() => this.repo.saveCompanion(next));
    this.sync.writeManifest(next);
    return {
      companionId: next.companionId,
      workspacePath: next.workspacePath,
      runtimeRevision: next.runtimeRevision,
      memoryRevision: next.memoryRevision,
    };
  }

  grantWorkspace(cmd: CommandOf<"companion.grant.workspace">, grantedBy: string): { companionId: string } {
    const companion = this.requireCompanion(cmd.companionId);
    if (cmd.scopeKind === "project") {
      if (!this.repo.project(cmd.scopeId)) {
        throw new CommandError("not_found", `Project not found: ${cmd.scopeId}`);
      }
    } else {
      if (!this.repo.workspace(cmd.scopeId)) {
        throw new CommandError("not_found", `Workspace not found: ${cmd.scopeId}`);
      }
    }

    const filtered = companion.workspaceGrants.filter(
      (g) => !(g.scopeKind === cmd.scopeKind && g.scopeId === cmd.scopeId),
    );
    const nextGrants =
      cmd.access === null
        ? filtered
        : [
            ...filtered,
            {
              scopeKind: cmd.scopeKind,
              scopeId: cmd.scopeId,
              access: cmd.access,
              grantedAt: this.now(),
              grantedBy,
            },
          ];

    const next: CompanionInstanceConfig = {
      ...companion,
      workspaceGrants: nextGrants,
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveCompanion(next));
    return { companionId: companion.companionId };
  }

  updateNotificationRule(cmd: CommandOf<"companion.notify.rule.update">): CompanionNotificationRule {
    if (cmd.companionId !== null) {
      this.requireCompanion(cmd.companionId);
    }
    const existing = this.repo.companionNotificationRuleForCompanion(cmd.companionId);
    const next: CompanionNotificationRule = {
      ruleId: existing?.ruleId ?? newId("cnr"),
      companionId: cmd.companionId,
      mode: cmd.mode,
      desktopLocal: cmd.desktopLocal ?? existing?.desktopLocal ?? true,
      mobileRedactedPush: cmd.mobileRedactedPush ?? existing?.mobileRedactedPush ?? true,
      outboundWebhookUrl:
        cmd.outboundWebhookUrl !== undefined ? cmd.outboundWebhookUrl : (existing?.outboundWebhookUrl ?? null),
      outboundWebhookCredentialId:
        cmd.outboundWebhookCredentialId !== undefined
          ? cmd.outboundWebhookCredentialId
          : (existing?.outboundWebhookCredentialId ?? null),
      outboundWebhookVerified:
        cmd.outboundWebhookUrl !== undefined && cmd.outboundWebhookUrl !== existing?.outboundWebhookUrl
          ? false
          : (existing?.outboundWebhookVerified ?? false),
    };
    this.repo.write(() => this.repo.saveCompanionNotificationRule(next));
    return next;
  }

  listNotificationRules(companionId: string): CompanionNotificationRule[] {
    this.requireCompanion(companionId);
    const hostRule = this.repo.companionNotificationRuleForCompanion(null);
    const companionRule = this.repo.companionNotificationRuleForCompanion(companionId);
    return [hostRule, companionRule].filter((r): r is CompanionNotificationRule => r !== null);
  }

  /** Enables a Library entry either across all Companions on this Host (`host_shared`) or for one Companion (`companion_scoped`). */
  bindLibraryEntry(entryId: string, companionId: string | null, target: "host_shared" | "companion_scoped"): void {
    const upsert = (
      bindings: readonly { entryId: string; mode: "enable" | "disable"; pinnedRevision: number | null }[],
    ) => [...bindings.filter((b) => b.entryId !== entryId), { entryId, mode: "enable" as const, pinnedRevision: null }];
    if (target === "host_shared") {
      const defaults = this.defaults.get();
      this.defaults.update({
        libraryBindings: upsert(defaults.libraryBindings),
      });
      for (const p of this.repo.companions()) {
        if (p.status !== "archived" && existsSync(p.workspacePath)) {
          this.sync.syncWorkspace(p, this.defaults.get());
        }
      }
      return;
    }
    const companion = companionId ? this.getCompanion(companionId) : null;
    if (companion) {
      this.configureCompanion({
        type: "companion.configure",
        commandId: newId("cmd"),
        companionId: companion.companionId,
        patch: {
          libraryBindings: upsert(companion.libraryBindings),
        },
      });
    }
  }
}
