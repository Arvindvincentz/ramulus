// Host-owned Custom ACP Agent registry & official ACP Registry catalog/installer service.
// Persists CustomAcpAgent definitions in SQLite `host_kv`, caches the official ACP Registry on disk,
// installs verified binary/npx/uvx distributions, and keeps HostExtensions + Executors synchronized live.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ACP_REGISTRY_BUILTIN_MAP,
  AGENT_MANIFESTS,
  acpBinaryDigest,
  buildCustomAgentManifest,
  compareAgentVersions,
  createCustomAcpAdapter,
  fetchAcpRegistryCatalog,
  findAgentBinary,
  getAgentManifest,
  installAcpRegistryBinary,
  OFFICIAL_ACP_REGISTRY_URL,
  type ParsedAcpRegistry,
  preferredAcpChannel,
  registerSecretRedactor,
  resolveAcpBinaryTarget,
  slugifyCustomAcpId,
  supportedAcpChannels,
  testCustomAcpConnection,
  toManifestSummary,
} from "@ramulus/agents";
import {
  AcpRegistryAgent,
  type AcpRegistryCatalogResponse,
  type AcpRegistryInstallRequest,
  type AgentAdapter,
  type AgentManifestSummary,
  CustomAcpAgent,
  type CustomAcpAgentCreateInput,
  type CustomAcpAgentUpdateInput,
  type CustomAcpDistribution,
  type CustomAcpProbeResult,
  type CustomAcpTestRequest,
  type ExecutorId,
} from "@ramulus/core";
import { agentExtension } from "@ramulus/extensions";
import { z } from "zod";
import type { Executors } from "../application/agents/executors.ts";
import type { HostExtensions } from "../extensions/registry.ts";
import type { Repo } from "../storage/repo.ts";

const CUSTOM_AGENTS_KV_KEY = "custom_acp_agents";
// Previous Hosts used these Registry IDs as custom adapter IDs. Retain the original
// executable, parameters and session identity until the operator removes that definition.
const PROMOTED_IDS = new Set(["kilo", "factory-droid", "minimax-code"]);
const REGISTRY_CACHE_TTL_MS = 6 * 60 * 60_000;
const SECRET_ENV_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH)/i;

const RegistryCacheFile = z.object({
  version: z.string(),
  fetchedAt: z.number().int(),
  registryUrl: z.string().url(),
  agents: z.array(AcpRegistryAgent),
});

export class CustomAgentError extends Error {
  readonly status: 400 | 404 | 409 | 502 | 503;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 502 | 503, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface CustomAgentsServiceOptions {
  dataDir: string;
  hostVersion: string;
  cliShimDir?: string;
  managedRoot?: string;
  repo: Repo;
  extensions: HostExtensions;
  executors: Executors;
  getEnv: () => NodeJS.ProcessEnv;
  onExecutorChanged?: (executor: ExecutorId) => void;
  registryUrl?: string;
  registryFetch?: typeof fetch;
  allowInsecureLocalRegistry?: boolean;
  now?: () => number;
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export class CustomAgentsService {
  readonly #dataDir: string;
  readonly #binariesRoot: string;
  readonly #cachePath: string;
  readonly #hostVersion: string;
  readonly #cliShimDir: string | undefined;
  readonly #managedRoot: string | undefined;
  readonly #repo: Repo;
  readonly #extensions: HostExtensions;
  readonly #executors: Executors;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #onExecutorChanged: ((executor: ExecutorId) => void) | undefined;
  readonly #registryUrl: string;
  readonly #registryFetch: typeof fetch | undefined;
  readonly #allowInsecureLocalRegistry: boolean;
  readonly #now: () => number;
  readonly #agents = new Map<string, CustomAcpAgent>();
  readonly #builtins = new Map<string, AgentAdapter>();
  readonly #secretRedactors = new Map<string, () => void>();
  #registryCache: { version: string; fetchedAt: number; agents: AcpRegistryAgent[] } | null = null;
  #registryInFlight: Promise<ParsedAcpRegistry> | null = null;

  constructor(options: CustomAgentsServiceOptions) {
    this.#dataDir = options.dataDir;
    this.#binariesRoot = join(options.dataDir, "custom-acp-binaries");
    this.#cachePath = join(options.dataDir, "acp-registry-cache.json");
    this.#hostVersion = options.hostVersion;
    this.#cliShimDir = options.cliShimDir;
    this.#managedRoot = options.managedRoot;
    this.#repo = options.repo;
    this.#extensions = options.extensions;
    this.#executors = options.executors;
    this.#getEnv = options.getEnv;
    this.#onExecutorChanged = options.onExecutorChanged;
    this.#registryUrl = options.registryUrl ?? OFFICIAL_ACP_REGISTRY_URL;
    this.#registryFetch = options.registryFetch;
    this.#allowInsecureLocalRegistry = options.allowInsecureLocalRegistry === true;
    this.#now = options.now ?? Date.now;
    this.#loadFromDb();
  }

  /** Synchronously registers all persisted, enabled custom ACP agents into HostExtensions & Executors during Host startup. */
  hydrateOnStart(): void {
    for (const def of this.#agents.values()) {
      if (PROMOTED_IDS.has(def.id)) {
        const original = this.#executors.adapter(def.id);
        if (original && !this.#builtins.has(def.id)) this.#builtins.set(def.id, original);
        if (!def.enabled) {
          this.#extensions.unregister(def.id);
          this.#executors.unregisterAdapter(def.id);
        }
      }
      if (!def.enabled) continue;
      try {
        this.#registerSecrets(def);
        const adapter = this.#createAdapter(def);
        this.#extensions.register(agentExtension(adapter, this.#hostVersion));
        this.#executors.registerAdapterSync(adapter);
      } catch (error) {
        console.warn(
          `[host:custom-agents] Skipping invalid/conflicting custom agent "${def.id}" on startup:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  list(): CustomAcpAgent[] {
    return [...this.#agents.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): CustomAcpAgent | null {
    return this.#agents.get(id) ?? null;
  }

  getManifestSummary(id: ExecutorId): AgentManifestSummary | undefined {
    const def = this.#agents.get(id);
    if (!def) return undefined;
    return toManifestSummary(buildCustomAgentManifest(def));
  }

  getCustomLogin(id: ExecutorId): { command: string; loginArgs: string[]; name: string } | null {
    const def = this.#agents.get(id);
    if (!def || !def.enabled) return null;
    return { command: def.command, loginArgs: def.loginArgs ? [...def.loginArgs] : [], name: def.name };
  }

  /** Undefined identifies a built-in. A custom adapter can itself declare no key variable. */
  getCustomApiKeyEnvVar(id: ExecutorId): string | null | undefined {
    const def = this.#agents.get(id);
    return def ? (def.apiKeyEnvVar ?? null) : undefined;
  }

  async create(input: CustomAcpAgentCreateInput, options: { probe?: boolean } = {}): Promise<CustomAcpAgent> {
    if (input.id === "ramulus" || getAgentManifest(input.id)) {
      throw new CustomAgentError(409, "builtin_conflict", `ID "${input.id}" is reserved by a built-in Agent`);
    }
    if (this.#agents.has(input.id)) {
      throw new CustomAgentError(409, "already_exists", `Custom ACP Agent "${input.id}" already exists`);
    }
    const now = this.#now();
    const record = CustomAcpAgent.parse({
      id: input.id,
      name: input.name,
      tagline: input.tagline ?? "",
      command: input.command,
      args: input.args ?? [],
      env: input.env ?? {},
      icon: input.icon ?? null,
      homepage: input.homepage ?? null,
      docsUrl: input.docsUrl ?? null,
      loginArgs: input.loginArgs ?? null,
      apiKeyEnvVar: input.apiKeyEnvVar ?? null,
      authTopology: input.authTopology ?? "multi-provider",
      modelCatalog: input.modelCatalog ?? true,
      isolateHome: input.isolateHome ?? false,
      ...(input.permissions ? { permissions: input.permissions } : {}),
      registryId: null,
      registryVersion: null,
      distribution: { kind: "local" },
      tags: input.tags ?? ["ACP", "Custom"],
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    });

    this.#agents.set(record.id, record);
    this.#saveToDb();
    this.#registerSecrets(record);

    if (record.enabled) {
      const adapter = this.#createAdapter(record);
      this.#extensions.register(agentExtension(adapter, this.#hostVersion));
      await this.#executors.registerAdapter(adapter, { probe: options.probe !== false });
    }
    return record;
  }

  async update(
    id: string,
    patch: CustomAcpAgentUpdateInput,
    options: { probe?: boolean } = {},
  ): Promise<CustomAcpAgent> {
    const existing = this.#agents.get(id);
    if (!existing) {
      throw new CustomAgentError(404, "not_found", `Custom ACP Agent "${id}" not found`);
    }
    const next = CustomAcpAgent.parse({
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.tagline !== undefined ? { tagline: patch.tagline } : {}),
      ...(patch.command !== undefined ? { command: patch.command } : {}),
      ...(patch.args !== undefined ? { args: patch.args } : {}),
      ...(patch.env !== undefined ? { env: patch.env } : {}),
      ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
      ...(patch.homepage !== undefined ? { homepage: patch.homepage } : {}),
      ...(patch.docsUrl !== undefined ? { docsUrl: patch.docsUrl } : {}),
      ...(patch.loginArgs !== undefined ? { loginArgs: patch.loginArgs } : {}),
      ...(patch.apiKeyEnvVar !== undefined ? { apiKeyEnvVar: patch.apiKeyEnvVar } : {}),
      ...(patch.authTopology !== undefined ? { authTopology: patch.authTopology } : {}),
      ...(patch.modelCatalog !== undefined ? { modelCatalog: patch.modelCatalog } : {}),
      ...(patch.isolateHome !== undefined ? { isolateHome: patch.isolateHome } : {}),
      ...(patch.permissions !== undefined ? { permissions: patch.permissions } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: this.#now(),
    });

    this.#agents.set(id, next);
    this.#saveToDb();
    this.#registerSecrets(next);
    this.#onExecutorChanged?.(id);

    if (next.enabled) {
      const adapter = this.#createAdapter(next);
      this.#extensions.register(agentExtension(adapter, this.#hostVersion));
      await this.#executors.registerAdapter(adapter, { probe: options.probe !== false });
    } else {
      this.#extensions.unregister(id);
      this.#executors.unregisterAdapter(id);
    }
    return next;
  }

  async remove(id: string): Promise<boolean> {
    const existing = this.#agents.get(id);
    if (!existing) return false;

    this.#agents.delete(id);
    this.#secretRedactors.get(id)?.();
    this.#secretRedactors.delete(id);
    this.#saveToDb();
    this.#onExecutorChanged?.(id);
    const original = this.#builtins.get(id);
    if (original) {
      this.#builtins.delete(id);
      this.#extensions.register(agentExtension(original, this.#hostVersion));
      await this.#executors.registerAdapter(original, { probe: false });
      void this.#executors.refreshOne(id, { recover: true }).catch(() => {});
    } else {
      this.#extensions.unregister(id);
      this.#executors.unregisterAdapter(id);
    }

    if (existing.distribution.kind === "binary") {
      const targetRoot = resolve(this.#binariesRoot, id);
      const canonicalRoot = resolve(this.#binariesRoot);
      if (isWithin(canonicalRoot, targetRoot)) {
        await rm(targetRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
    return true;
  }

  async test(req: CustomAcpTestRequest, signal?: AbortSignal): Promise<CustomAcpProbeResult> {
    return testCustomAcpConnection(req, {
      env: this.#getEnv(),
      ...(signal ? { signal } : {}),
      timeoutMs: 10_000,
    });
  }

  async registryCatalog(
    options: { refresh?: boolean; query?: string; signal?: AbortSignal } = {},
  ): Promise<AcpRegistryCatalogResponse> {
    const now = this.#now();
    if (!this.#registryCache) {
      await this.#loadRegistryDiskCache();
    }

    let source: AcpRegistryCatalogResponse["source"] = "cache";
    let warning: string | null = null;
    const isFresh = Boolean(this.#registryCache && now - this.#registryCache.fetchedAt < REGISTRY_CACHE_TTL_MS);

    if (options.refresh || !isFresh) {
      try {
        const fetched = await this.#fetchRegistryLive(options.signal);
        this.#registryCache = {
          version: fetched.version,
          fetchedAt: this.#now(),
          agents: fetched.agents,
        };
        source = "live";
        await this.#saveRegistryDiskCache();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (this.#registryCache) {
          source = "stale_cache";
          warning = `Could not refresh live ACP Registry (${msg}); showing cached catalog.`;
        } else {
          throw new CustomAgentError(502, "registry_unavailable", `Failed to fetch official ACP Registry: ${msg}`);
        }
      }
    }

    const cache = this.#registryCache;
    if (!cache) {
      throw new CustomAgentError(502, "registry_unavailable", "Official ACP Registry cache is unavailable.");
    }
    const env = this.#getEnv();
    const [hasNpx, hasUvx] = await Promise.all([
      findAgentBinary("npx", "npx", env)
        .then(Boolean)
        .catch(() => false),
      findAgentBinary("uvx", "uvx", env)
        .then(Boolean)
        .catch(() => false),
    ]);

    const q = (options.query ?? "").trim().toLowerCase();
    const customByRegistryId = new Map<string, CustomAcpAgent>();
    for (const custom of this.#agents.values()) {
      if (custom.registryId) customByRegistryId.set(custom.registryId, custom);
    }

    const agents: AcpRegistryAgent[] = [];
    for (const raw of cache.agents) {
      if (q && !`${raw.id} ${raw.name} ${raw.description} ${raw.authors.join(" ")}`.toLowerCase().includes(q)) {
        continue;
      }
      const mapped = ACP_REGISTRY_BUILTIN_MAP[raw.id] ?? null;
      const builtinExecutorId = mapped && !this.#agents.has(mapped) ? mapped : null;
      const installed = customByRegistryId.get(raw.id) ?? null;
      const installedVersion = installed?.registryVersion ?? null;
      const versionOrder =
        installed && installedVersion && raw.version ? compareAgentVersions(raw.version, installedVersion) : null;
      const updateAvailable = Boolean(
        installed &&
          installedVersion &&
          raw.version &&
          installedVersion !== raw.version &&
          (versionOrder === null || versionOrder > 0),
      );
      const supportedChannels = supportedAcpChannels(raw.distribution);
      const binary = resolveAcpBinaryTarget(raw.distribution);
      const preferredChannel = preferredAcpChannel(raw.distribution, { hasNpx, hasUvx });
      agents.push({
        ...raw,
        builtinExecutorId,
        installedCustomId: installed?.id ?? null,
        installedVersion,
        updateAvailable,
        supportedChannels,
        ...(binary ? { binaryDigestAvailable: Boolean(acpBinaryDigest(binary.target)) } : {}),
        preferredChannel,
      });
    }

    return {
      version: cache.version,
      fetchedAt: cache.fetchedAt,
      source,
      registryUrl: this.#registryUrl,
      agents,
      warning,
    };
  }

  async installFromRegistry(
    req: AcpRegistryInstallRequest,
    signal?: AbortSignal,
  ): Promise<{ agent: CustomAcpAgent; updated: boolean }> {
    const catalog = await this.registryCatalog({ ...(signal ? { signal } : {}) });
    const entry = catalog.agents.find((a) => a.id === req.registryId);
    if (!entry) {
      throw new CustomAgentError(404, "registry_agent_not_found", `ACP Registry agent "${req.registryId}" not found`);
    }

    const existing = [...this.#agents.values()].find((a) => a.registryId === entry.id) ?? null;
    if (existing && !req.overwrite && !req.customId) {
      // Allow seamless update when overwrite is requested or version differs; otherwise upgrade in place cleanly.
    }

    const env = this.#getEnv();
    const [hasNpx, hasUvx] = await Promise.all([
      findAgentBinary("npx", "npx", env)
        .then(Boolean)
        .catch(() => false),
      findAgentBinary("uvx", "uvx", env)
        .then(Boolean)
        .catch(() => false),
    ]);

    const channel = req.channel ?? preferredAcpChannel(entry.distribution, { hasNpx, hasUvx });
    if ((channel === "binary" || !channel) && entry.binaryDigestAvailable === false) {
      throw new CustomAgentError(
        400,
        "missing_binary_digest",
        "The registry archive has no valid SHA-256 digest. Use an available package or a trusted local command.",
      );
    }
    if (!channel) {
      throw new CustomAgentError(
        400,
        "unsupported_platform",
        `"${entry.name}" has no supported distribution for ${process.platform}/${process.arch}`,
      );
    }

    const takenIds = new Set<string>(["ramulus", ...this.#agents.keys()]);
    // Reserve all built-in manifest IDs so custom installs never collide with built-in executors.
    for (const manifest of AGENT_MANIFESTS) takenIds.add(manifest.id);
    for (const id of Object.values(ACP_REGISTRY_BUILTIN_MAP)) takenIds.add(id);
    if (existing) takenIds.delete(existing.id);

    const targetId = req.customId ?? existing?.id ?? slugifyCustomAcpId(entry.id, takenIds);
    if (
      targetId === "ramulus" ||
      (getAgentManifest(targetId) && !(PROMOTED_IDS.has(targetId) && existing?.id === targetId))
    ) {
      throw new CustomAgentError(409, "builtin_conflict", `ID "${targetId}" is reserved by a built-in Agent`);
    }
    if (!existing && this.#agents.has(targetId) && !req.overwrite) {
      throw new CustomAgentError(409, "already_exists", `Custom ACP Agent "${targetId}" already exists`);
    }

    let command: string;
    let args: string[];
    let distEnv: Record<string, string> = {};
    let distribution: CustomAcpDistribution;

    if (channel === "binary") {
      const resolved = resolveAcpBinaryTarget(entry.distribution);
      if (!resolved) {
        throw new CustomAgentError(
          400,
          "unsupported_platform",
          `"${entry.name}" does not publish a binary archive for ${process.platform}/${process.arch}`,
        );
      }
      const installDir = join(this.#binariesRoot, targetId, entry.version.replaceAll(/[^a-zA-Z0-9._-]/g, "_"));
      const installed = await installAcpRegistryBinary({
        target: resolved.target,
        installDir,
        env,
        ...(signal ? { signal } : {}),
        ...(this.#registryFetch ? { fetchImpl: this.#registryFetch } : {}),
        ...(this.#allowInsecureLocalRegistry ? { allowInsecureLocal: true } : {}),
      });
      command = installed.executablePath;
      args = [...resolved.target.args];
      distEnv = { ...resolved.target.env };
      distribution = {
        kind: "binary",
        platform: resolved.platformKey,
        archive: resolved.target.archive,
        sha256: resolved.target.sha256 ?? installed.sha256,
        cmd: resolved.target.cmd,
        installedDir: installed.installedDir,
      };
    } else if (channel === "npx") {
      const npx = entry.distribution.npx;
      if (!npx) {
        throw new CustomAgentError(400, "channel_unavailable", `"${entry.name}" does not support npx distribution`);
      }
      if (!hasNpx) {
        throw new CustomAgentError(
          400,
          "toolchain_missing",
          `Node.js / npx is required to run "${entry.name}" via npx. Install Node.js first or choose another distribution.`,
        );
      }
      command = "npx";
      args = ["-y", npx.package, ...npx.args];
      distEnv = { ...npx.env };
      distribution = { kind: "npx", package: npx.package, args: [...npx.args] };
    } else {
      const uvx = entry.distribution.uvx;
      if (!uvx) {
        throw new CustomAgentError(400, "channel_unavailable", `"${entry.name}" does not support uvx distribution`);
      }
      if (!hasUvx) {
        throw new CustomAgentError(
          400,
          "toolchain_missing",
          `Astral uv / uvx is required to run "${entry.name}" via uvx. Install uv first or choose another distribution.`,
        );
      }
      command = "uvx";
      args = [uvx.package, ...uvx.args];
      distEnv = { ...uvx.env };
      distribution = { kind: "uvx", package: uvx.package, args: [...uvx.args] };
    }

    const now = this.#now();
    const record = CustomAcpAgent.parse({
      id: targetId,
      name: req.name?.trim() || existing?.name || entry.name,
      tagline: entry.description || existing?.tagline || `Installed from ACP Registry (${entry.id})`,
      command,
      args,
      env: { ...distEnv, ...(existing?.env ?? {}), ...(req.env ?? {}) },
      icon: entry.id || entry.icon || existing?.icon || null,
      homepage: entry.website ?? entry.repository ?? existing?.homepage ?? null,
      docsUrl: entry.repository ?? entry.website ?? existing?.docsUrl ?? null,
      loginArgs: existing?.loginArgs ?? null,
      apiKeyEnvVar: existing?.apiKeyEnvVar ?? null,
      authTopology: existing?.authTopology ?? "multi-provider",
      modelCatalog: existing?.modelCatalog ?? true,
      isolateHome: existing?.isolateHome ?? false,
      ...(existing?.permissions ? { permissions: existing.permissions } : {}),
      registryId: entry.id,
      registryVersion: entry.version,
      distribution,
      tags: ["ACP", "ACP Registry", ...(entry.license ? [entry.license] : [])].slice(0, 8),
      enabled: true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const updated = Boolean(existing || this.#agents.has(targetId));
    this.#agents.set(record.id, record);
    this.#saveToDb();
    this.#registerSecrets(record);
    this.#onExecutorChanged?.(record.id);

    const adapter = this.#createAdapter(record);
    this.#extensions.register(agentExtension(adapter, this.#hostVersion));
    // Register & publish immediately; trigger probe asynchronously for fast UI responsiveness on npx/uvx cold start.
    await this.#executors.registerAdapter(adapter, { probe: false, publish: true });
    void this.#executors.refreshOne(record.id, { recover: true }).catch(() => {});

    // Clean up older version directories under <binariesRoot>/<targetId> after a successful upgrade.
    const canonicalRoot = await realpath(this.#binariesRoot).catch(() => resolve(this.#binariesRoot));
    const agentBinRoot = await realpath(join(this.#binariesRoot, record.id)).catch(() =>
      resolve(canonicalRoot, record.id),
    );
    if (isWithin(canonicalRoot, agentBinRoot)) {
      if (distribution.kind === "binary") {
        const activeDir = await realpath(distribution.installedDir).catch(() => resolve(distribution.installedDir));
        if (isWithin(agentBinRoot, activeDir)) {
          const entries = await readdir(agentBinRoot).catch(() => [] as string[]);
          await Promise.all(
            entries.map(async (name) => {
              const candidate = resolve(agentBinRoot, name);
              if (candidate === activeDir || !isWithin(agentBinRoot, candidate)) return;
              await rm(candidate, { recursive: true, force: true }).catch(() => {});
            }),
          );
        }
      } else if (existing?.distribution.kind === "binary") {
        await rm(agentBinRoot, { recursive: true, force: true }).catch(() => {});
      }
    }

    return { agent: record, updated };
  }

  #createAdapter(def: CustomAcpAgent) {
    return createCustomAcpAdapter(def, {
      env: this.#getEnv(),
      ...(this.#managedRoot ? { managedRoot: this.#managedRoot } : {}),
      ...(this.#cliShimDir ? { cliShimDir: this.#cliShimDir } : {}),
    });
  }

  #registerSecrets(def: CustomAcpAgent): void {
    this.#secretRedactors.get(def.id)?.();
    this.#secretRedactors.delete(def.id);
    const secrets: string[] = [];
    for (const [key, val] of Object.entries(def.env)) {
      if (SECRET_ENV_KEY_RE.test(key) && val.trim().length >= 8) {
        secrets.push(val);
      }
    }
    if (secrets.length > 0) {
      this.#secretRedactors.set(
        def.id,
        registerSecretRedactor(() => secrets),
      );
    }
  }

  #loadFromDb(): void {
    const raw = this.#repo.getKv<unknown>(CUSTOM_AGENTS_KV_KEY);
    if (!raw) return;
    try {
      const parsed = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        const res = CustomAcpAgent.safeParse(item);
        if (!res.success) continue;
        if (res.data.id === "ramulus" || (getAgentManifest(res.data.id) && !PROMOTED_IDS.has(res.data.id))) continue;
        this.#agents.set(res.data.id, res.data);
      }
    } catch {
      // Ignore malformed KV entry rather than crashing Host startup
    }
  }

  #saveToDb(): void {
    const payload = JSON.stringify([...this.#agents.values()]);
    this.#repo.setKv(CUSTOM_AGENTS_KV_KEY, payload);
  }

  async #fetchRegistryLive(signal?: AbortSignal): Promise<ParsedAcpRegistry> {
    if (!this.#registryInFlight) {
      this.#registryInFlight = fetchAcpRegistryCatalog({
        url: this.#registryUrl,
        ...(signal ? { signal } : {}),
        ...(this.#registryFetch ? { fetchImpl: this.#registryFetch } : {}),
        ...(this.#allowInsecureLocalRegistry ? { allowInsecureLocal: true } : {}),
      }).finally(() => {
        this.#registryInFlight = null;
      });
    }
    return this.#registryInFlight;
  }

  async #loadRegistryDiskCache(): Promise<void> {
    try {
      const raw = await readFile(this.#cachePath, "utf8");
      const parsed = RegistryCacheFile.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.registryUrl === this.#registryUrl) {
        this.#registryCache = {
          version: parsed.data.version,
          fetchedAt: parsed.data.fetchedAt,
          agents: parsed.data.agents,
        };
      }
    } catch {
      // Missing or invalid cache is harmless
    }
  }

  async #saveRegistryDiskCache(): Promise<void> {
    if (!this.#registryCache) return;
    const tmp = `${this.#cachePath}.${randomUUID().slice(0, 8)}.tmp`;
    const payload = JSON.stringify({
      version: this.#registryCache.version,
      fetchedAt: this.#registryCache.fetchedAt,
      registryUrl: this.#registryUrl,
      agents: this.#registryCache.agents,
    });
    try {
      await mkdir(dirname(this.#cachePath), { recursive: true, mode: 0o700 });
      await writeFile(tmp, payload, { mode: 0o600 });
      await rename(tmp, this.#cachePath);
    } catch {
      // Best-effort disk cache
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }
}
