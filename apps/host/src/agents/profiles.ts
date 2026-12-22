// Opt-in isolated multi-account Agent profiles:
// - Managed mode: <dataDir>/agent-profiles/<executor>/<profileId>/ (0o700), with optional non-secret base config clone.
// - External mode: mounts an existing user directory (deletion NEVER touches files on disk).
import { cp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { binaryOverrideVar, getAgentManifest, stripJsonProviderSecrets, stripYamlInlineApiKeys } from "@ramulus/agents";
import type { AgentProfile, AgentProfileCreateInput, AgentProfileUpdateInput, ProfileProbeResult } from "@ramulus/core";
import type { Executors } from "../application/agents/executors.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Repo } from "../storage/repo.ts";
import { CachedFetcher } from "../util/cached-fetcher.ts";
import { newId } from "../util/ids.ts";

export const PROFILE_OAUTH_VAULT_NAMESPACE = "profile_oauth";

export class ProfileError extends Error {
  readonly status: 400 | 404 | 409 | 422;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 422, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const agentProfilesRoot = (dataDir: string) => join(dataDir, "agent-profiles");

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Account operations use the same executable as readiness, without importing another account's credentials. */
export function accountCommandEnv(
  repo: Repo,
  executor: AgentProfile["executor"],
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const override = repo.executorBindings(executor).find((b) => b.scope.kind === "executor_default")?.customBinary;
  return override ? { ...env, [binaryOverrideVar(executor)]: override } : env;
}

export interface ProfileLaunchConfig {
  env: Record<string, string>;
  extraArgs: string[];
}

export function profileLaunchConfig(profile: AgentProfile, vault?: SecretVault | null): ProfileLaunchConfig {
  const manifest = getAgentManifest(profile.executor);
  const env: Record<string, string> = { ...profile.envOverrides };
  const extraArgs: string[] = [];
  if (profile.isolatedHome) {
    env.HOME = profile.directory;
    env.USERPROFILE = profile.directory;
    if (process.platform === "win32") {
      env.APPDATA = join(profile.directory, "AppData", "Roaming");
      env.LOCALAPPDATA = join(profile.directory, "AppData", "Local");
    }
    env.XDG_CONFIG_HOME = join(profile.directory, "config");
    env.XDG_DATA_HOME = join(profile.directory, "data");
    env.XDG_STATE_HOME = join(profile.directory, "state");
    env.XDG_CACHE_HOME = join(profile.directory, "cache");
  } else if (manifest?.profile.supported) {
    if (manifest.profile.envVar && !(manifest.profile.usesXdg && manifest.profile.envVar === "XDG_CONFIG_HOME")) {
      env[manifest.profile.envVar] = profile.directory;
    }
    if (profile.executor === "agy") {
      // A different Gemini directory alone still allows silent sign-in via the OS-wide account.
      // Use the CLI's per-directory store consistently for login, probes, quotas and turns.
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
      env.ANTIGRAVITY_APP_DATA_DIR = join(profile.directory, "antigravity-cli");
      env.GEMINI_API_KEY ??= "";
      env.GOOGLE_API_KEY ??= "";
      env.AGY_ADC_AUTH ??= "false";
    }
    if (profile.executor === "factory-droid") {
      env.USERPROFILE = profile.directory;
      env.FACTORY_API_KEY ??= "";
    }
    if (profile.executor === "kilo") {
      // Explicit environment paths take precedence over XDG. Do not carry the native account into a profile.
      env.KILO_CONFIG_DIR = join(profile.directory, "config", "kilo");
      env.KILO_DB ??= join(profile.directory, "data", "kilo", "kilo.db");
      for (const key of [
        "KILO_CONFIG",
        "KILO_CONFIG_CONTENT",
        "KILO_AUTH_CONTENT",
        "KILO_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENROUTER_API_KEY",
        "GEMINI_API_KEY",
        "DEEPSEEK_API_KEY",
      ])
        env[key] ??= "";
    }
    if (profile.executor === "minimax-code") {
      env.MCODE_PROVIDER_API_KEY ??= "";
      env.MINIMAX_API_KEY ??= "";
    }
    if (profile.executor === "omp") {
      env.PI_CODING_AGENT_DIR = profile.directory;
    }
    if (manifest.profile.usesXdg) {
      env.XDG_CONFIG_HOME = join(profile.directory, "config");
      env.XDG_DATA_HOME = join(profile.directory, "data");
      env.XDG_STATE_HOME = join(profile.directory, "state");
      env.XDG_CACHE_HOME = join(profile.directory, "cache");
    }
    if (manifest.profile.cliArgs) {
      extraArgs.push(...manifest.profile.cliArgs(profile.directory));
    }
  }
  if (profile.vaultSecretBacked && vault) {
    const setupToken = vault.readInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id);
    if (setupToken) {
      if (profile.executor === "claude") {
        env.CLAUDE_CODE_OAUTH_TOKEN = setupToken;
      }
    }
  }
  return { env, extraArgs };
}

export class ProfileService {
  readonly #root: string;
  readonly #repo: Repo;
  readonly #executors: Executors;
  readonly #vault: SecretVault | null;
  readonly #getBaseEnv: () => NodeJS.ProcessEnv;
  readonly #probes = new CachedFetcher<string, ProfileProbeResult>({ ttlMs: 0 });

  constructor(
    dataDir: string,
    repo: Repo,
    executors: Executors,
    baseEnv: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv) = process.env,
    vault?: SecretVault | null,
  ) {
    this.#root = agentProfilesRoot(dataDir);
    this.#repo = repo;
    this.#executors = executors;
    this.#vault = vault ?? null;
    this.#getBaseEnv = typeof baseEnv === "function" ? baseEnv : () => baseEnv;
  }

  rootDir(): string {
    return this.#root;
  }

  list(executor?: string): AgentProfile[] {
    return this.#repo.agentProfiles(executor);
  }

  get(id: string): AgentProfile | null {
    return this.#repo.agentProfile(id);
  }

  async create(input: AgentProfileCreateInput, opts: { emit?: boolean } = {}): Promise<AgentProfile> {
    const active = this.#executors.info(input.executor)?.manifest;
    const custom = active?.tier === "custom";
    const manifest = custom ? undefined : getAgentManifest(input.executor);
    if (!(custom ? active.supportsIsolatedProfiles : manifest?.profile.supported)) {
      throw new ProfileError(
        400,
        "profiles_unsupported",
        `${manifest?.name ?? input.executor} does not support isolated profile directories yet`,
      );
    }

    const id = newId("prof");
    const now = Date.now();
    let directory: string;
    let clonedFromDefault = false;

    if (input.mode === "external") {
      if (!isAbsolute(input.directory)) {
        throw new ProfileError(400, "invalid_path", "External profile directory must be an absolute path on the Host");
      }
      let canonical: string;
      try {
        canonical = await realpath(input.directory);
        if (!(await stat(canonical)).isDirectory()) {
          throw new Error("not a directory");
        }
      } catch {
        throw new ProfileError(
          400,
          "invalid_path",
          "Specified external profile directory does not exist or is not a folder",
        );
      }
      directory = canonical;
    } else {
      directory = join(this.#root, input.executor, id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (custom || manifest?.profile.usesXdg) {
        await Promise.all([
          mkdir(join(directory, "config"), { recursive: true, mode: 0o700 }),
          mkdir(join(directory, "data"), { recursive: true, mode: 0o700 }),
          mkdir(join(directory, "state"), { recursive: true, mode: 0o700 }),
          mkdir(join(directory, "cache"), { recursive: true, mode: 0o700 }),
        ]);
      }
      if (manifest && input.cloneBaseConfig !== false) {
        clonedFromDefault = await this.#cloneBaseConfig(manifest.id, directory);
      }
    }

    const profile: AgentProfile = {
      id,
      executor: input.executor,
      name: input.name,
      mode: input.mode,
      directory,
      clonedFromDefault,
      ...(custom ? { isolatedHome: true } : {}),
      envOverrides: input.envOverrides ?? {},
      lastAccountSummary: null,
      createdAt: now,
      updatedAt: now,
    };
    this.#repo.write(() => this.#repo.saveAgentProfile(profile, opts));
    return profile;
  }

  async #cloneBaseConfig(executor: AgentProfile["executor"], targetRoot: string): Promise<boolean> {
    const manifest = getAgentManifest(executor);
    if (!manifest) return false;
    const baseEnv = this.#getBaseEnv();
    const home = baseEnv.HOME || baseEnv.USERPROFILE || homedir();
    const excludeSet = new Set(manifest.profile.cloneExclude.map((x) => x.replaceAll("\\", "/").toLowerCase()));

    let sourceDir: string | null = null;
    for (const rel of manifest.profile.defaultHomeRelPaths) {
      const candidate = join(home, ...rel.split("/"));
      try {
        if ((await stat(candidate)).isDirectory()) {
          sourceDir = candidate;
          break;
        }
      } catch {
        // try next
      }
    }
    if (!sourceDir) return false;

    const destBase = manifest.profile.configSubpath
      ? join(targetRoot, ...manifest.profile.configSubpath.split("/"))
      : targetRoot;
    await mkdir(destBase, { recursive: true, mode: 0o700 });

    let copiedAny = false;
    for (const item of manifest.profile.cloneInclude) {
      const normalized = item.replaceAll("\\", "/").toLowerCase();
      if (excludeSet.has(normalized)) continue;
      const itemParts = item.split("/");
      const src = join(sourceDir, ...itemParts);
      const dst = join(destBase, ...itemParts);
      try {
        if (executor === "agy" && normalized === "settings.json") {
          // A cloned Gemini API key mode prevents a new Google account from signing in.
          const settings = JSON.parse(stripJsonProviderSecrets(await readFile(src, "utf8")));
          if (!settings || typeof settings !== "object" || Array.isArray(settings)) continue;
          delete settings.modelProvider;
          delete settings.apiKey;
          delete settings.token;
          await writeFile(dst, JSON.stringify(settings, null, 2), { mode: 0o600 });
          copiedAny = true;
          continue;
        }
        await stat(src);
        await cp(src, dst, {
          recursive: true,
          force: true,
          filter: (p) => {
            const rel = relative(sourceDir, p).replaceAll("\\", "/").toLowerCase();
            if (!rel) return true;
            const segments = rel.split("/");
            let prefix = "";
            for (const seg of segments) {
              if (excludeSet.has(seg)) return false;
              prefix = prefix ? `${prefix}/${seg}` : seg;
              if (excludeSet.has(prefix)) return false;
            }
            return true;
          },
        });
        if (normalized === "models.yml" || normalized === "models.yaml") {
          const raw = await readFile(dst, "utf8").catch(() => null);
          if (raw) await writeFile(dst, stripYamlInlineApiKeys(raw), "utf8");
        } else if (normalized === "models.json") {
          const raw = await readFile(dst, "utf8").catch(() => null);
          if (raw) await writeFile(dst, stripJsonProviderSecrets(raw), "utf8");
        }
        copiedAny = true;
      } catch {
        // optional config item absent — skip silently
      }
    }
    return copiedAny;
  }

  update(id: string, patch: AgentProfileUpdateInput): AgentProfile {
    const existing = this.#repo.agentProfile(id);
    if (!existing) throw new ProfileError(404, "not_found", "Isolated account profile not found");
    const next: AgentProfile = {
      ...existing,
      ...(patch.envOverrides && !isDeepStrictEqual(existing.envOverrides, patch.envOverrides)
        ? { configRevision: newId("cfg"), lastAccountSummary: null }
        : {}),
      name: patch.name ?? existing.name,
      envOverrides: patch.envOverrides ?? existing.envOverrides,
      updatedAt: Date.now(),
    };
    this.#repo.write(() => this.#repo.saveAgentProfile(next));
    this.#probes.invalidate(id);
    return next;
  }

  async remove(id: string, opts: { emit?: boolean } = {}): Promise<boolean> {
    const existing = this.#repo.agentProfile(id);
    if (!existing) return false;

    // Remove SQLite record & detach any bindings first
    this.#repo.write(() => {
      for (const binding of this.#repo.executorBindings()) {
        if (binding.target.kind === "isolated_profile" && binding.target.profileId === id) {
          this.#repo.deleteExecutorBinding(binding.id);
        }
      }
      this.#repo.deleteAgentProfile(id, opts);
    });
    this.#probes.invalidate(id);

    // Clear any Vault-backed profile setup token (e.g. Claude sk-ant-oat...) owned by this profile.
    if (existing.vaultSecretBacked && this.#vault) {
      try {
        this.#vault.setInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, id, null);
      } catch {
        // best-effort cleanup
      }
    }

    // Security & safety invariant: ONLY delete disk directory for `mode === "managed"` strictly inside #root.
    // External mounted directories are NEVER deleted or modified on disk!
    if (existing.mode === "managed") {
      try {
        const canonicalRoot = resolve(this.#root);
        const canonicalTarget = resolve(existing.directory);
        if (isWithin(canonicalRoot, canonicalTarget)) {
          await rm(canonicalTarget, { recursive: true, force: true });
        }
      } catch {
        // best-effort cleanup
      }
    }
    return true;
  }

  /** Discard reads started before the CLI finished and invalidate any previous identity. */
  async probeAfterSignIn(id: string): Promise<ProfileProbeResult> {
    this.#probes.invalidate(id);
    const profile = this.get(id);
    if (!profile) throw new ProfileError(404, "not_found", "Isolated account profile not found");
    this.#repo.write(() =>
      this.#repo.saveAgentProfile({
        ...profile,
        lastAccountSummary: null,
        updatedAt: Math.max(Date.now(), profile.updatedAt + 1),
      }),
    );
    return this.probe(id);
  }

  async probe(id: string, signal?: AbortSignal, opts: { emit?: boolean } = {}): Promise<ProfileProbeResult> {
    const profile = this.#repo.agentProfile(id);
    if (!profile) throw new ProfileError(404, "not_found", "Isolated account profile not found");
    const auth = this.#executors.adapter(profile.executor)?.auth;
    const probeProfile = auth?.probeProfile;
    if (!probeProfile) {
      return { state: "unknown", account: profile.lastAccountSummary };
    }
    return this.#probes.get(
      id,
      async (probeSignal) => {
        const launch = profileLaunchConfig(profile, this.#vault);
        const result = await probeProfile.call(
          auth,
          accountCommandEnv(this.#repo, profile.executor, { ...this.#getBaseEnv(), ...launch.env }),
          launch.extraArgs,
          probeSignal,
        );
        probeSignal.throwIfAborted();
        const account =
          result.account && result.state !== "unauthenticated" && result.state !== "unknown"
            ? { ...result.account, source: "isolated_profile" as const }
            : null;
        this.#repo.write(() => {
          const current = this.#repo.agentProfile(id);
          if (!current) throw new ProfileError(404, "not_found", "Isolated account profile not found");
          if (
            current.updatedAt !== profile.updatedAt ||
            JSON.stringify(current.envOverrides) !== JSON.stringify(profile.envOverrides)
          ) {
            throw new ProfileError(409, "profile_changed", "Isolated account profile changed during the probe");
          }
          this.#repo.saveAgentProfile(
            { ...current, lastAccountSummary: account, updatedAt: Math.max(Date.now(), current.updatedAt + 1) },
            opts,
          );
        });
        return { state: result.state, account };
      },
      signal,
    );
  }
}
