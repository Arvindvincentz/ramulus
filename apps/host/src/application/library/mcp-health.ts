// Live MCP health probe & tool inventory cache backed by @ramulus/mcp-client + Vault + OAuth + Login Shell env.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { windowsEnv } from "@ramulus/agents";
import type { LibraryEntry, LibraryMcp, McpHealthReport } from "@ramulus/core";
import { type McpServerConfig, probeMcpServer } from "@ramulus/mcp-client";
import type { SecretVault } from "../../security/vault.ts";
import type { CommandStore } from "../ports.ts";
import type { McpOAuthService } from "./mcp-oauth.ts";

const execFileAsync = promisify(execFile);
let loginShellEnvCache: { at: number; env: Record<string, string> } | null = null;
let loginShellEnvFlight: Promise<Record<string, string>> | null = null;
const LOGIN_SHELL_TTL_MS = 5 * 60_000;

/** Reads user login shell env asynchronously (5m cache, single-flight) so GUI/launchd Hosts inherit PATH without blocking the event loop. */
export async function loadLoginShellEnv(baseEnv: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  if (process.platform === "win32" || process.env.VITEST || baseEnv.RAMULUS_SKIP_LOGIN_SHELL === "1") {
    return {};
  }
  const now = Date.now();
  if (loginShellEnvCache && now - loginShellEnvCache.at < LOGIN_SHELL_TTL_MS) {
    return loginShellEnvCache.env;
  }
  if (loginShellEnvFlight) return loginShellEnvFlight;
  const shell = baseEnv.SHELL?.trim() || "/bin/zsh";
  loginShellEnvFlight = (async () => {
    const parsed: Record<string, string> = {};
    try {
      const { stdout } = await execFileAsync(shell, ["-ilc", "env -0"], {
        timeout: 2_000,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
      });
      for (const pair of stdout.split("\0")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        parsed[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
    } catch {
      // non-fatal fallback
    }
    loginShellEnvCache = { at: Date.now(), env: parsed };
    return parsed;
  })().finally(() => {
    loginShellEnvFlight = null;
  });
  return loginShellEnvFlight;
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return process.platform === "win32" ? windowsEnv(env, key.toUpperCase()) : env[key];
}

/** Expands leading `~/` and `$HOME` / `${HOME}` / `%USERPROFILE%` in MCP stdio command/args. */
function expandMcpPathVars(value: string, env: NodeJS.ProcessEnv): string {
  const profile = envValue(env, "USERPROFILE")?.trim();
  const home = envValue(env, "HOME")?.trim() || profile || homedir();
  let out = value;
  if (out === "~") out = home;
  else if (out.startsWith("~/") || out.startsWith("~\\")) out = `${home}${out.slice(1)}`;
  out = out.replace(/\$\{HOME\}|\$HOME|%USERPROFILE%/g, (token) =>
    token === "%USERPROFILE%" ? profile || home : home,
  );
  return out;
}

export interface ResolvedMcpLaunch {
  config: McpServerConfig;
  baseEnv: NodeJS.ProcessEnv;
}

export async function resolveLibraryMcpConfig(
  entry: LibraryEntry,
  server: LibraryMcp,
  deps: { vault: SecretVault; oauth?: McpOAuthService; env: NodeJS.ProcessEnv },
): Promise<ResolvedMcpLaunch> {
  const shellEnv = deps.env === process.env ? await loadLoginShellEnv(deps.env) : {};
  const mergedEnv: NodeJS.ProcessEnv = { ...shellEnv, ...deps.env };

  if (server.transport === "stdio") {
    const effectiveCommand = expandMcpPathVars(server.localOverride?.command ?? server.command, mergedEnv);
    const effectiveArgs = server.localOverride?.args ?? server.args;
    const effectiveEnvList = server.localOverride?.env ?? server.env;
    const envMap: Record<string, string> = {};
    for (const item of effectiveEnvList) {
      let val: string | undefined;
      if (item.credentialId) {
        const rec = deps.vault.readSecrets(item.credentialId);
        const field = item.credentialField ?? "apiKey";
        val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
      } else {
        val = envValue(mergedEnv, item.variable);
      }
      if (!val) throw new Error(`Missing environment variable or Vault credential: ${item.variable}`);
      envMap[item.name] = val;
    }
    const resolvedArgs = effectiveArgs.map((arg) =>
      expandMcpPathVars(
        arg.replace(/vault:([A-Za-z0-9_-]+):([A-Za-z0-9_.-]+)/g, (_m, credId: string, field: string) => {
          const rec = deps.vault.readSecrets(credId);
          const val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
          if (!val) throw new Error(`Missing Vault credential argument reference: ${credId}`);
          return val;
        }),
        mergedEnv,
      ),
    );
    return {
      config: { transport: "stdio", command: effectiveCommand, args: resolvedArgs, env: envMap },
      baseEnv: mergedEnv,
    };
  }

  const activeAcct = server.activeHeaderAccountId
    ? server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId)
    : undefined;
  const effectiveHeaders = activeAcct && activeAcct.headers.length > 0 ? activeAcct.headers : (server.headers ?? []);
  const effectiveBearerEnv =
    activeAcct && activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv;
  const effectiveBearerCredId =
    activeAcct && activeAcct.bearerCredentialId !== undefined
      ? activeAcct.bearerCredentialId
      : server.bearerCredentialId;

  const headers: Record<string, string> = {};
  for (const h of effectiveHeaders) {
    if (h.credentialId) {
      const rec = deps.vault.readSecrets(h.credentialId);
      const field = h.credentialField ?? "apiKey";
      const val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
      if (!val) throw new Error(`Missing Vault credential header: ${h.name}`);
      headers[h.name] = val;
    } else {
      headers[h.name] = h.value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => {
        const val = envValue(mergedEnv, k);
        if (!val) throw new Error(`Missing environment variable: ${k}`);
        return val;
      });
    }
  }

  if (!headers.Authorization) {
    if (server.oauth && deps.oauth) {
      const token = await deps.oauth.getAccessToken(entry.id);
      if (token) headers.Authorization = `Bearer ${token}`;
    } else if (effectiveBearerCredId) {
      const rec = deps.vault.readSecrets(effectiveBearerCredId);
      const val = rec?.secrets.bearerToken ?? rec?.secrets.apiKey ?? Object.values(rec?.secrets ?? {})[0];
      if (!val) throw new Error("Missing Vault Bearer Token credential");
      headers.Authorization = `Bearer ${val}`;
    } else if (effectiveBearerEnv) {
      const val = envValue(mergedEnv, effectiveBearerEnv);
      if (!val) throw new Error(`Missing Bearer environment variable: ${effectiveBearerEnv}`);
      headers.Authorization = `Bearer ${val}`;
    }
  }

  return {
    config: { transport: server.transport, url: server.url, headers },
    baseEnv: mergedEnv,
  };
}

function headerAccountSummary(entry: LibraryEntry): Pick<McpHealthReport, "headerAccounts"> {
  if (entry.resource.kind !== "mcp") return {};
  const srv = entry.resource.server;
  if (srv.transport === "stdio" || !srv.headerAccounts?.length) return {};
  return {
    headerAccounts: srv.headerAccounts.map(({ id, label }) => ({
      id,
      label,
      active: srv.activeHeaderAccountId === id,
    })),
  };
}

interface CachedHealth {
  key: string;
  report: McpHealthReport;
}

export class McpHealthService {
  readonly #repo: CommandStore;
  readonly #vault: SecretVault;
  readonly #oauth: McpOAuthService;
  readonly #httpFetch: typeof fetch | undefined;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #cache = new Map<string, CachedHealth>();
  readonly #inFlight = new Map<string, { key: string; promise: Promise<McpHealthReport> }>();

  constructor(options: {
    repo: CommandStore;
    vault: SecretVault;
    oauth: McpOAuthService;
    httpFetch?: typeof fetch;
    env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
    now?: () => number;
  }) {
    this.#repo = options.repo;
    this.#vault = options.vault;
    this.#oauth = options.oauth;
    this.#httpFetch = options.httpFetch;
    const envOpt = options.env;
    this.#getEnv = typeof envOpt === "function" ? envOpt : () => envOpt ?? process.env;
    this.#now = options.now ?? (() => Date.now());
  }

  private cacheKey(entry: LibraryEntry): string {
    const oauthAccounts = this.#oauth.listAccounts(entry.id);
    const oauthSig = oauthAccounts.map((a) => `${a.id}:${a.active}:${a.expired}`).join(",");
    if (entry.resource.kind !== "mcp") return `${entry.revision}:${oauthSig}`;
    const srv = entry.resource.server;
    const connSig =
      srv.transport === "stdio"
        ? JSON.stringify({
            t: srv.transport,
            c: srv.command,
            a: srv.args,
            e: srv.env,
            lo: srv.localOverride,
            s: srv.startupTimeoutSec,
          })
        : JSON.stringify({
            t: srv.transport,
            u: srv.url,
            b: srv.bearerTokenEnv,
            bc: srv.bearerCredentialId,
            h: srv.headers,
            ha: srv.headerAccounts,
            aha: srv.activeHeaderAccountId,
            o: srv.oauth,
            s: srv.startupTimeoutSec,
          });
    return `${connSig}:${oauthSig}`;
  }

  getAllHealth(): McpHealthReport[] {
    const entries = this.#repo.library().filter((e) => e.resource.kind === "mcp");
    return entries.map((entry) => {
      const key = this.cacheKey(entry);
      const cached = this.#cache.get(entry.id);
      const oauthAccounts = this.#oauth.listAccounts(entry.id);
      const extra = headerAccountSummary(entry);
      if (cached && cached.key === key) {
        return { ...cached.report, oauthAccounts, ...extra };
      }
      return {
        entryId: entry.id,
        name: entry.resource.name,
        status: this.#inFlight.get(entry.id)?.key === key ? "checking" : "unchecked",
        step: null,
        latencyMs: null,
        checkedAt: null,
        tools: [],
        error: null,
        oauthAccounts,
        ...extra,
      };
    });
  }

  invalidate(entryId?: string): void {
    if (entryId) this.#cache.delete(entryId);
    else this.#cache.clear();
  }

  async checkOne(entryId: string, signal?: AbortSignal): Promise<McpHealthReport> {
    const entry = this.#repo.libraryEntry(entryId);
    if (!entry || entry.resource.kind !== "mcp") {
      throw new Error(`MCP entry not found: ${entryId}`);
    }
    const key = this.cacheKey(entry);
    const existing = this.#inFlight.get(entryId);
    if (existing?.key === key) return existing.promise;

    const promise = (async (): Promise<McpHealthReport> => {
      const oauthAccounts = this.#oauth.listAccounts(entry.id);
      const srv = entry.resource as Extract<LibraryEntry["resource"], { kind: "mcp" }>;
      try {
        const resolved = await resolveLibraryMcpConfig(entry, srv.server, {
          vault: this.#vault,
          oauth: this.#oauth,
          env: this.#getEnv(),
        });
        const timeoutMs = srv.server.startupTimeoutSec
          ? srv.server.startupTimeoutSec * 1000
          : srv.server.transport === "stdio"
            ? 30_000
            : 60_000;
        const probe = await probeMcpServer(srv.name, resolved.config, {
          baseEnv: resolved.baseEnv,
          httpFetch: this.#httpFetch,
          timeoutMs,
          signal,
        });
        const report: McpHealthReport = {
          entryId: entry.id,
          name: srv.name,
          status: probe.status,
          step: probe.step,
          latencyMs: probe.latencyMs,
          checkedAt: this.#now(),
          serverTitle: probe.serverInfo?.title ?? probe.serverInfo?.name ?? null,
          serverDescription: probe.serverInfo?.description ?? probe.serverInfo?.instructions?.split("\n")[0] ?? null,
          tools: probe.tools.map((t) => ({
            name: t.name,
            description: t.description.split(/\n\s*\n/)[0]?.slice(0, 300) ?? "",
            inputSchema: t.inputSchema,
          })),
          error: probe.error,
          oauthAccounts,
          ...headerAccountSummary(entry),
        };
        // Don't cache transient timeouts so the next check retries fresh.
        const latest = this.#repo.libraryEntry(entryId);
        if (
          probe.status !== "timeout" &&
          latest &&
          this.cacheKey(latest) === key &&
          this.#inFlight.get(entryId)?.key === key
        ) {
          this.#cache.set(entry.id, { key, report });
        }
        return report;
      } catch (err) {
        const report: McpHealthReport = {
          entryId: entry.id,
          name: srv.name,
          status: "error",
          step: "connect",
          latencyMs: 0,
          checkedAt: this.#now(),
          tools: [],
          error: err instanceof Error ? err.message : String(err),
          oauthAccounts,
        };
        return report;
      }
    })();

    this.#inFlight.set(entryId, { key, promise });
    try {
      return await promise;
    } finally {
      if (this.#inFlight.get(entryId)?.promise === promise) this.#inFlight.delete(entryId);
    }
  }

  async checkMany(entryIds?: readonly string[], signal?: AbortSignal): Promise<McpHealthReport[]> {
    const entries = this.#repo.library().filter((e) => e.resource.kind === "mcp" && !e.disabled && !e.offHere);
    const requested = entryIds ? new Set(entryIds) : undefined;
    const targets = requested
      ? entries.filter((e) => requested.has(e.id))
      : entries.filter((e) => e.targets.some((t) => (t.mode ?? "enable") !== "disable"));
    return Promise.all(targets.map((e) => this.checkOne(e.id, signal)));
  }
}
