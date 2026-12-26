// Visual remote access configuration, env-lock precedence, Tailscale discovery,
// and LAN interface enumeration.
import { execFile as execFileCb } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { registerSecretRedactor } from "@ramulus/agents";
import {
  HostRoute,
  isLoopbackHostname,
  isPrivateOrLocalHostname,
  isTailscaleIpv4Hostname,
  type LanHostInfo,
  RAMULUS_URLS,
  type RelayMode,
  RelayProvisionInput,
  type RelayQuotaState,
  type RelayRuntimeState,
  type RelayRuntimeStatus,
  RemoteAccessConfig,
  RemoteAccessConfigUpdate,
  type RemoteAccessStatus,
  type TailscaleDiscovery,
  TailscaleServeEnableInput,
} from "@ramulus/core";
import {
  isRelayToken,
  RELAY_PROVISION_PATH,
  relayHttpOrigin,
  relayPublicKey,
  signRelayProvisionRequest,
} from "@ramulus/relay-transport";
import { z } from "zod";
import type { Db } from "../storage/db.ts";
import { loadOrCreateRelayKey } from "./relay-key.ts";

const execFileAsync = promisify(execFileCb);
const TAILSCALE_CACHE_TTL_MS = 15_000;

export const OFFICIAL_RELAY_URL = RAMULUS_URLS.cloudRelay;
export const OFFICIAL_PUSH_GATEWAY_URL = RAMULUS_URLS.pushGateway;

function officialRelayUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.RAMULUS_OFFICIAL_RELAY_URL?.trim() || OFFICIAL_RELAY_URL;
}

function isOfficialRelayAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.RAMULUS_OFFICIAL_RELAY_AVAILABLE === "0" || env.RAMULUS_OFFICIAL_RELAY_DISABLED === "1") {
    return false;
  }
  return true;
}

function officialPushGatewayUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.RAMULUS_OFFICIAL_PUSH_GATEWAY_URL?.trim() || OFFICIAL_PUSH_GATEWAY_URL;
}

export class RemoteAccessError extends Error {
  readonly code: string;
  readonly status: 400 | 401 | 403 | 409 | 429 | 503;
  constructor(code: string, message: string, status: 400 | 401 | 403 | 409 | 429 | 503 = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

interface StoredRemoteAccessConfig {
  // Without an explicit preference, the listen address and LAN origin supply the default.
  lanEnabled: boolean | null;
  // First-use setup never binds public interfaces, including after a network change.
  lanPrivateOnly: boolean;
  lanOrigin: string | null;
  tailscaleOrigin: string | null;
  relayMode: RelayMode;
  relayChoiceMade: boolean;
  allowNatTraversal: boolean;
  relayUrl: string | null;
  relayWebAppUrl: string | null;
  pushGatewayUrl: string | null;
  pushEnabled: boolean;
}

export interface StoredRelayTokens {
  registrationToken: string | null;
  accessToken: string | null;
}

type ExecCommandFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface DetectTailscaleOptions {
  exec?: ExecCommandFn;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  hostPort?: number;
}

const TailscaleServeConfig = z.object({
  TCP: z.record(z.string(), z.object({ HTTPS: z.boolean().optional() })).optional(),
  AllowFunnel: z.record(z.string(), z.boolean()).optional(),
  Web: z
    .record(
      z.string(),
      z.object({
        Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() })).optional(),
      }),
    )
    .optional(),
});

function collectUsedServePorts(raw: unknown): Set<number> {
  const used = new Set<number>();
  const serve = TailscaleServeConfig.extend({
    Foreground: z.record(z.string(), TailscaleServeConfig).optional(),
  }).safeParse(raw);
  if (!serve.success) return used;
  for (const config of [serve.data, ...Object.values(serve.data.Foreground ?? {})]) {
    for (const rawPort of Object.keys(config.TCP ?? {})) {
      const parsed = Number.parseInt(rawPort, 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) used.add(parsed);
    }
    for (const address of Object.keys(config.Web ?? {})) {
      const origin = URL.parse(`https://${address}`);
      if (!origin) continue;
      const parsed = Number.parseInt(origin.port || "443", 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) used.add(parsed);
    }
  }
  return used;
}

function chooseAvailableServePort(usedPorts: ReadonlySet<number>, preferredPort?: number): number {
  if (
    preferredPort !== undefined &&
    Number.isInteger(preferredPort) &&
    preferredPort >= 1 &&
    preferredPort <= 65535 &&
    !usedPorts.has(preferredPort)
  ) {
    return preferredPort;
  }
  for (let port = 8443; port <= 8599; port += 1) {
    if (!usedPorts.has(port)) return port;
  }
  return 8443;
}

function stripAnsiText(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape codes from CLI error output
  return raw.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim();
}

function findTailscaleOrigin(raw: unknown, dnsName: string, hostPort: number): string | null {
  const serve = TailscaleServeConfig.extend({
    Foreground: z.record(z.string(), TailscaleServeConfig).optional(),
  }).safeParse(raw);
  if (!serve.success) return null;
  for (const config of [serve.data, ...Object.values(serve.data.Foreground ?? {})]) {
    const origin = findServedHostOrigin(config, dnsName, hostPort);
    if (origin) return origin;
  }
  return null;
}

function findServedHostOrigin(
  serve: z.infer<typeof TailscaleServeConfig>,
  dnsName: string,
  hostPort: number,
): string | null {
  const origins: URL[] = [];
  for (const [address, config] of Object.entries(serve.Web ?? {})) {
    const origin = URL.parse(`https://${address}`);
    const proxy = URL.parse(config.Handlers?.["/"]?.Proxy ?? "");
    if (
      origin?.hostname !== dnsName ||
      origin.pathname !== "/" ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      !serve.TCP?.[origin.port || "443"]?.HTTPS ||
      serve.AllowFunnel?.[address] ||
      proxy?.protocol !== "http:" ||
      !isLoopbackHostname(proxy.hostname) ||
      Number(proxy.port || "80") !== hostPort ||
      proxy.pathname !== "/" ||
      proxy.search ||
      proxy.hash ||
      proxy.username ||
      proxy.password
    )
      continue;
    origins.push(origin);
  }
  origins.sort((a, b) => Number(a.port || "443") - Number(b.port || "443"));
  return origins[0]?.origin ?? null;
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

function ipSortPriority(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return 2;
  if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(ip)) return 4; // Tailscale CGNAT
  if (ip.startsWith("169.254.")) return 5; // Link-local
  return 3;
}

function isNonReachableVirtualIp(ip: string): boolean {
  // Exclude link-local (169.254.0.0/16), loopback (127.0.0.0/8), unspecified (0.0.0.0/8),
  // and RFC 2544 benchmark / proxy TUN fake-IP ranges (198.18.0.0/15, e.g. Clash/Mihomo/Surge).
  return (
    ip.startsWith("169.254.") ||
    ip.startsWith("127.") ||
    ip.startsWith("0.") ||
    ip.startsWith("198.18.") ||
    ip.startsWith("198.19.")
  );
}

/** Enumerates non-internal IPv4 addresses on this machine, prioritizing RFC1918 LAN addresses. */
export function listLanIps(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const priorities = new Map<string, number>();
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    // Automatic invitations only have room for three LAN addresses. Prefer
    // Wi-Fi/Ethernet over known guest-only bridges and tunnels, but keep
    // virtual networks usable when they are the only way to reach the Host.
    const virtual =
      /^(?:docker\d+|br-[a-f0-9]+|veth\w+|vmnet\d+|vboxnet\d+|utun\d+|tun\d+|tap\d+|vEthernet\b|VMware\b|VirtualBox\b)/i.test(
        name,
      );
    for (const entry of entries) {
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      if (entry.internal) continue;
      if (!entry.address || isNonReachableVirtualIp(entry.address)) continue;
      const rank = ipSortPriority(entry.address);
      const priority = rank < 3 && !virtual ? rank : rank + 3;
      priorities.set(entry.address, Math.min(priority, priorities.get(entry.address) ?? Infinity));
    }
  }
  return [...priorities]
    .sort(([a, rankA], [b, rankB]) => rankA - rankB || a.localeCompare(b))
    .map(([address]) => address);
}

/** Bounds each CLI call while discovering the Tailscale DNS name and local Serve routes. */
export async function detectTailscaleStatus(options: DetectTailscaleOptions = {}): Promise<TailscaleDiscovery> {
  const timeoutMs = Math.max(100, Math.min(5000, options.timeoutMs ?? 3000));
  const exec: ExecCommandFn =
    options.exec ??
    ((file, args, opts) =>
      execFileAsync(file, [...args], {
        timeout: opts.timeout,
        windowsHide: opts.windowsHide,
        ...(opts.env ? { env: opts.env } : {}),
        maxBuffer: 1024 * 1024,
      }));
  const fallback: TailscaleDiscovery = {
    installed: false,
    running: false,
    dnsName: null,
    suggestedOrigin: null,
    httpsServeActive: false,
  };

  let rawStdout: string;
  try {
    const res = await exec("tailscale", ["status", "--json"], {
      timeout: timeoutMs,
      windowsHide: true,
      ...(options.env ? { env: options.env } : {}),
    });
    rawStdout = res.stdout;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException & { code?: string | number })?.code;
    if (code === "ENOENT") return fallback;
    // Tailscale CLI exists, but daemon may be stopped or logged out.
    const stderr = typeof (err as { stderr?: unknown })?.stderr === "string" ? (err as { stderr: string }).stderr : "";
    const stdout = typeof (err as { stdout?: unknown })?.stdout === "string" ? (err as { stdout: string }).stdout : "";
    if (!stdout.trim()) {
      return {
        ...fallback,
        installed: !/not found|enoent/i.test(stderr),
      };
    }
    rawStdout = stdout;
  }

  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawStdout) as unknown;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return { ...fallback, installed: true };
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return { ...fallback, installed: true };
  }

  const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState : "";
  const selfObj =
    parsed.Self && typeof parsed.Self === "object" && !Array.isArray(parsed.Self)
      ? (parsed.Self as Record<string, unknown>)
      : null;
  const rawDns = typeof selfObj?.DNSName === "string" ? selfObj.DNSName.trim().replace(/\.+$/, "") : "";
  const dnsName = rawDns || null;
  const running = backendState === "Running" && selfObj?.Online !== false;
  let suggestedOrigin: string | null = null;
  let recommendedServePort: number | null = null;
  let recommendedServeCommand: string | null = null;
  if (running && dnsName && options.hostPort) {
    let serveJson: unknown = null;
    try {
      const serveRes = await exec("tailscale", ["serve", "status", "--json"], {
        timeout: timeoutMs,
        windowsHide: true,
        ...(options.env ? { env: options.env } : {}),
      });
      serveJson = JSON.parse(serveRes.stdout);
      suggestedOrigin = findTailscaleOrigin(serveJson, dnsName.toLowerCase(), options.hostPort);
    } catch {
      // Serve is optional and can be unavailable while Tailscale itself is running.
    }
    if (suggestedOrigin === null) {
      recommendedServePort = chooseAvailableServePort(collectUsedServePorts(serveJson));
      recommendedServeCommand = `tailscale serve --bg --https=${recommendedServePort} http://127.0.0.1:${options.hostPort}`;
    }
  }

  return {
    installed: true,
    running,
    dnsName,
    suggestedOrigin,
    httpsServeActive: suggestedOrigin !== null,
    ...(recommendedServePort !== null ? { recommendedServePort } : {}),
    ...(recommendedServeCommand !== null ? { recommendedServeCommand } : {}),
  };
}

function normalizeHttpOrigin(raw: string | null, fieldName: string, requireHttps: boolean): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new RemoteAccessError("invalid_origin", `${fieldName} is not a valid URL`);
  }
  if (requireHttps ? url.protocol !== "https:" : url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RemoteAccessError(
      "invalid_origin",
      requireHttps ? `${fieldName} must use https://` : `${fieldName} must use http:// or https://`,
    );
  }
  if (url.username || url.password) {
    throw new RemoteAccessError("invalid_origin", `${fieldName} must not contain embedded credentials`);
  }
  if (!requireHttps && url.protocol === "http:" && !isPrivateOrLocalHostname(url.hostname)) {
    throw new RemoteAccessError(
      "invalid_origin",
      `${fieldName} may only use http:// for private local network addresses; use https:// for public hosts`,
    );
  }
  return url.origin;
}

function normalizeRelayUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new RemoteAccessError("invalid_relay_url", "Invalid Relay URL format");
  }
  const protocolOk = url.protocol === "wss:" || (url.protocol === "ws:" && isLoopbackHostname(url.hostname));
  const cleanPath = url.pathname.replace(/\/+$/, "") || "/";
  if (
    !protocolOk ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (cleanPath !== "/" && cleanPath !== "/v1/relay")
  ) {
    throw new RemoteAccessError(
      "invalid_relay_url",
      "Relay URL must be a clean wss:// endpoint (or loopback ws://) with path / or /v1/relay",
    );
  }
  let out = trimmed;
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function normalizePushGatewayUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new RemoteAccessError("invalid_push_gateway_url", "Invalid push gateway URL format");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new RemoteAccessError("invalid_push_gateway_url", "Push gateway URL must use http:// or https://");
  }
  let out = trimmed;
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function relayTokensPath(dataDir: string): string {
  return join(dataDir, "relay-tokens.json");
}

function readStoredRelayTokens(dataDir: string): StoredRelayTokens {
  const file = relayTokensPath(dataDir);
  if (!existsSync(file)) return { registrationToken: null, accessToken: null };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const registrationToken =
      typeof parsed.registrationToken === "string" && parsed.registrationToken.trim()
        ? parsed.registrationToken.trim()
        : null;
    const accessToken =
      typeof parsed.accessToken === "string" && parsed.accessToken.trim() ? parsed.accessToken.trim() : null;
    return { registrationToken, accessToken };
  } catch {
    return { registrationToken: null, accessToken: null };
  }
}

function writeStoredRelayTokens(dataDir: string, tokens: StoredRelayTokens): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = relayTokensPath(dataDir);
  const stage = mkdtempSync(join(dataDir, ".relay-tokens-"));
  try {
    const staged = join(stage, "relay-tokens.json");
    writeFileSync(staged, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
    try {
      chmodSync(staged, 0o600);
    } catch {
      // ignore chmod failures on platforms without POSIX modes
    }
    renameSync(staged, file);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export interface RemoteAccessRuntimeHooks {
  onLanEnabledChanged?: ((enabled: boolean) => Promise<void> | void) | undefined;
  onRelayConfigChanged?: (() => Promise<void> | void) | undefined;
  onRelayPowerWake?: (() => Promise<void> | void) | undefined;
}

export interface RemoteAccessServiceOptions {
  db: Db;
  dataDir: string;
  hostId: string;
  hostName: string;
  hostVersion: string;
  listenHost: string;
  port: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  detectTailscale?: () => Promise<TailscaleDiscovery>;
  execTailscale?: ExecCommandFn;
  listLanIps?: () => string[];
  provisionFetch?: typeof fetch;
  isProRelayEntitled?: () => boolean;
  onRoutesChanged?: (routes: readonly HostRoute[]) => void;
  onNatTraversalChanged?: (enabled: boolean) => void;
  onPeerNetworkChange?: () => void;
  onLanEnabledChanged?: (enabled: boolean) => Promise<void> | void;
  onRelayConfigChanged?: () => Promise<void> | void;
}

export class RemoteAccessService {
  private readonly db: Db;
  private readonly dataDir: string;
  private readonly hostId: string;
  private readonly listenHost: string;
  private boundPort: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly detectTailscaleFn: () => Promise<TailscaleDiscovery>;
  private readonly execTailscaleFn: ExecCommandFn;
  private readonly listLanIpsFn: () => string[];
  private readonly provisionFetchFn: typeof fetch;
  private readonly isProRelayEntitledFn: (() => boolean) | undefined;
  private readonly onPeerNetworkChange: RemoteAccessServiceOptions["onPeerNetworkChange"];
  private readonly onNatTraversalChanged: RemoteAccessServiceOptions["onNatTraversalChanged"];
  private readonly onRoutesChanged: ((routes: readonly HostRoute[]) => void) | undefined;
  private onLanEnabledChanged: ((enabled: boolean) => Promise<void> | void) | undefined;
  private onRelayConfigChanged: (() => Promise<void> | void) | undefined;
  private onRelayPowerWake: (() => Promise<void> | void) | undefined;
  private lanListenerActive: boolean;
  private boundLanIps: readonly string[] | undefined;
  private natTraversal = new AbortController();
  private readonly pathWatchers = new Set<() => void>();
  private nextPathHintAt = 0;
  private relayStatus: {
    state: RelayRuntimeState;
    connected: boolean;
    error: string | null;
    hostPublicKey: string | null;
    webAppUrl: string | null;
    edgeRegion: string | null;
    edgeRttMs: number | null;
    tier: string | null;
    quotaState: RelayQuotaState | null;
    quotaResetAt: number | null;
  } = {
    state: "off",
    connected: false,
    error: null,
    hostPublicKey: null,
    webAppUrl: null,
    edgeRegion: null,
    edgeRttMs: null,
    tier: null,
    quotaState: null,
    quotaResetAt: null,
  };
  private tokens: StoredRelayTokens;
  private cachedSecretValues: string[] | null = null;
  private unregisterRedactor: (() => void) | null = null;
  private tailscaleCache: { value: TailscaleDiscovery; updatedAt: number } | null = null;
  private tailscaleInFlight: { gen: number; promise: Promise<TailscaleDiscovery> } | null = null;
  private tailscaleGen = 0;

  constructor(options: RemoteAccessServiceOptions) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.hostId = options.hostId;
    this.listenHost = options.listenHost;
    this.boundPort = options.port;
    this.lanListenerActive = !isLoopbackBindHost(options.listenHost);
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.detectTailscaleFn =
      options.detectTailscale ?? (() => detectTailscaleStatus({ env: this.env, hostPort: this.boundPort }));
    this.execTailscaleFn =
      options.execTailscale ??
      ((file, args, opts) =>
        execFileAsync(file, [...args], {
          timeout: opts.timeout,
          windowsHide: opts.windowsHide,
          ...(opts.env ? { env: opts.env } : {}),
          maxBuffer: 1024 * 1024,
        }));
    this.listLanIpsFn = options.listLanIps ?? (() => listLanIps());
    this.provisionFetchFn = options.provisionFetch ?? globalThis.fetch.bind(globalThis);
    this.isProRelayEntitledFn = options.isProRelayEntitled;
    this.onRoutesChanged = options.onRoutesChanged;
    this.onNatTraversalChanged = options.onNatTraversalChanged;
    this.onPeerNetworkChange = options.onPeerNetworkChange;
    this.onLanEnabledChanged = options.onLanEnabledChanged;
    this.onRelayConfigChanged = options.onRelayConfigChanged;
    this.tokens = readStoredRelayTokens(this.dataDir);
    if (!this.readStored().allowNatTraversal) this.natTraversal.abort();
    this.unregisterRedactor = registerSecretRedactor(() => this.allSecretValues());
  }

  setRuntimeHooks(hooks: RemoteAccessRuntimeHooks): void {
    this.onLanEnabledChanged = hooks.onLanEnabledChanged;
    this.onRelayConfigChanged = hooks.onRelayConfigChanged;
    this.onRelayPowerWake = hooks.onRelayPowerWake;
  }

  /** A disabled generation stays aborted even if the operator immediately re-enables traversal. */
  get natTraversalSignal(): AbortSignal {
    return this.natTraversal.signal;
  }

  watchPathHints(listener: () => void) {
    this.pathWatchers.add(listener);
    return () => {
      this.pathWatchers.delete(listener);
    };
  }

  hasPathHintSubscribers() {
    return !this.natTraversal.signal.aborted && this.pathWatchers.size > 0;
  }

  /** Re-syncs secondary LAN listeners, pokes outbound Relay WS for fast dead-socket recovery, and publishes fresh routes after OS power-wake or network switch. */
  refreshRuntimeOnPowerWake(): void {
    if (this.getConfig().lanEnabled && isLoopbackBindHost(this.listenHost)) {
      void Promise.resolve(this.onLanEnabledChanged?.(true)).catch(() => {});
    }
    void Promise.resolve(this.onRelayPowerWake?.()).catch(() => {});
    this.onPeerNetworkChange?.();
    // No durable event or per-client timer. A peer on a working fallback
    // may be waiting minutes before it tries Direct again.
    const now = this.now();
    if (this.hasPathHintSubscribers() && now >= this.nextPathHintAt) {
      this.nextPathHintAt = now + 5000;
      for (const notify of this.pathWatchers) notify();
    }
    this.onRoutesChanged?.(this.effectiveDirectRoutes());
  }

  /** Re-signals Relay runtime after Cloud entitlements change so Pro tier elevation takes effect live. */
  refreshRelayForEntitlements(): void {
    if (this.getConfig().relayMode === "official") {
      void Promise.resolve(this.onRelayConfigChanged?.()).catch(() => {});
    }
  }

  setLanActive(active: boolean, boundIps?: readonly string[]): void {
    const next = Boolean(active) || !isLoopbackBindHost(this.listenHost);
    if (this.lanListenerActive === next && this.boundLanIps?.join(",") === boundIps?.join(",")) return;
    this.boundLanIps = boundIps?.slice();
    this.lanListenerActive = next;
    this.onRoutesChanged?.(this.effectiveDirectRoutes());
  }

  setRelayStatus(
    next: Partial<{
      state: RelayRuntimeState;
      connected: boolean;
      error: string | null;
      hostPublicKey: string | null;
      webAppUrl: string | null;
      edgeRegion: string | null;
      edgeRttMs: number | null;
      tier: string | null;
      quotaState: RelayQuotaState | null;
      quotaResetAt: number | null;
    }>,
  ): void {
    this.relayStatus = {
      ...this.relayStatus,
      ...next,
    };
  }

  getRelayStatus(): RelayRuntimeStatus {
    const cfg = this.getConfig();
    const stored = this.readStored();
    const locked = this.envLocked();
    const discovered = this.relayStatus.webAppUrl || stored.relayWebAppUrl || null;
    const webAppUrl =
      this.env.RAMULUS_RELAY_WEB_APP_URL?.trim() ||
      (this.env.RAMULUS_DISTRIBUTION === "nightly" && discovered === RAMULUS_URLS.webInvite
        ? RAMULUS_URLS.webInviteNightly
        : discovered);
    if (cfg.relayMode === "off" && !locked.relay) {
      return {
        state: "off",
        connected: false,
        error: null,
        hostId: this.hostId,
        hostPublicKey: null,
        webAppUrl: null,
        edgeRegion: null,
        edgeRttMs: null,
        tier: null,
        quotaState: null,
        quotaResetAt: null,
      };
    }
    const runtime = this.getRelayRuntimeConfig();
    if (!runtime) {
      return {
        state: locked.relay ? "error" : "unconfigured",
        connected: false,
        error: locked.relay
          ? (this.relayStatus.error ?? "Relay environment variables are incomplete or invalid")
          : null,
        hostId: this.hostId,
        hostPublicKey: this.relayStatus.hostPublicKey,
        webAppUrl,
        edgeRegion: null,
        edgeRttMs: null,
        tier: null,
        quotaState: null,
        quotaResetAt: null,
      };
    }
    const effectiveState: RelayRuntimeState =
      this.relayStatus.state === "off" || this.relayStatus.state === "unconfigured"
        ? "connecting"
        : this.relayStatus.state;
    return {
      state: effectiveState,
      connected: this.relayStatus.connected,
      error: this.relayStatus.error,
      hostId: this.hostId,
      hostPublicKey: this.relayStatus.hostPublicKey,
      webAppUrl,
      edgeRegion: this.relayStatus.edgeRegion,
      edgeRttMs: this.relayStatus.edgeRttMs,
      tier: this.relayStatus.tier,
      quotaState: this.relayStatus.quotaState,
      quotaResetAt: this.relayStatus.quotaResetAt,
    };
  }

  /** True when the Host is connected via a free-tier Relay (e.g. official Cloudflare Free Tier) requiring bandwidth/frame guardrails. */
  isFreeRelayTier(): boolean {
    if (this.isProRelayEntitledFn?.()) return false;
    if (this.relayStatus.tier) return this.relayStatus.tier === "free";
    return this.getConfig().relayMode === "official";
  }

  private allSecretValues(): string[] {
    if (this.cachedSecretValues) return this.cachedSecretValues;
    this.cachedSecretValues = [
      this.tokens.registrationToken,
      this.tokens.accessToken,
      this.env.RAMULUS_RELAY_REGISTRATION_TOKEN?.trim() || null,
      this.env.RAMULUS_RELAY_ACCESS_TOKEN?.trim() || null,
    ].filter((s): s is string => Boolean(s && s.length >= 6));
    return this.cachedSecretValues;
  }

  private defaultStored(): StoredRemoteAccessConfig {
    return {
      lanEnabled: null,
      lanPrivateOnly: false,
      lanOrigin: null,
      tailscaleOrigin: null,
      relayMode: "off",
      relayChoiceMade: false,
      allowNatTraversal: true,
      relayUrl: null,
      relayWebAppUrl: null,
      pushGatewayUrl: null,
      pushEnabled: false,
    };
  }

  private readStored(): StoredRemoteAccessConfig {
    const row = this.db.stmt<[], { data: string }>("SELECT data FROM remote_access_config WHERE slot = 1").get();
    if (!row) return this.defaultStored();
    try {
      const parsed = JSON.parse(row.data) as Partial<StoredRemoteAccessConfig>;
      const defaults = this.defaultStored();
      const relayMode: RelayMode =
        parsed.relayMode === "official" || parsed.relayMode === "self_hosted" || parsed.relayMode === "off"
          ? parsed.relayMode
          : defaults.relayMode;
      return {
        lanEnabled: typeof parsed.lanEnabled === "boolean" ? parsed.lanEnabled : defaults.lanEnabled,
        lanPrivateOnly: parsed.lanPrivateOnly === true,
        lanOrigin: typeof parsed.lanOrigin === "string" ? parsed.lanOrigin : null,
        tailscaleOrigin: typeof parsed.tailscaleOrigin === "string" ? parsed.tailscaleOrigin : null,
        relayMode,
        // Older records cannot distinguish an explicit opt-out from the old default.
        relayChoiceMade: parsed.relayChoiceMade !== false,
        allowNatTraversal: parsed.allowNatTraversal === undefined || parsed.allowNatTraversal === true,
        relayUrl: typeof parsed.relayUrl === "string" ? parsed.relayUrl : null,
        relayWebAppUrl: typeof parsed.relayWebAppUrl === "string" ? parsed.relayWebAppUrl : null,
        pushGatewayUrl: typeof parsed.pushGatewayUrl === "string" ? parsed.pushGatewayUrl : null,
        pushEnabled: typeof parsed.pushEnabled === "boolean" ? parsed.pushEnabled : defaults.pushEnabled,
      };
    } catch {
      return { ...this.defaultStored(), relayChoiceMade: true };
    }
  }

  private writeStored(next: StoredRemoteAccessConfig): void {
    this.db
      .stmt<[number, string]>(
        "INSERT INTO remote_access_config (slot, updated_at, data) VALUES (1, ?, ?) ON CONFLICT(slot) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
      )
      .run(this.now(), JSON.stringify(next));
  }

  envLocked(): RemoteAccessStatus["envLocked"] {
    return {
      lanOrigin: Boolean(this.env.RAMULUS_LAN_ORIGIN?.trim()),
      tailscaleOrigin: Boolean(this.env.RAMULUS_TAILSCALE_ORIGIN?.trim()),
      relay: Boolean(
        this.env.RAMULUS_RELAY_URL?.trim() ||
          this.env.RAMULUS_RELAY_ADDITIONAL_URLS?.trim() ||
          this.env.RAMULUS_RELAY_REGISTRATION_TOKEN?.trim() ||
          this.env.RAMULUS_RELAY_ACCESS_TOKEN?.trim(),
      ),
    };
  }

  getRelayRuntimeConfig(): { relayUrl: string; registrationToken: string; accessToken: string } | null {
    const locked = this.envLocked();
    if (locked.relay) {
      const rawUrl = this.env.RAMULUS_RELAY_URL?.trim() || null;
      const registrationToken = this.env.RAMULUS_RELAY_REGISTRATION_TOKEN?.trim() || null;
      const accessToken = this.env.RAMULUS_RELAY_ACCESS_TOKEN?.trim() || null;
      if (
        !rawUrl ||
        !registrationToken ||
        !accessToken ||
        registrationToken === accessToken ||
        !isRelayToken(registrationToken) ||
        !isRelayToken(accessToken)
      ) {
        return null;
      }
      try {
        const relayUrl = normalizeRelayUrl(rawUrl);
        if (!relayUrl) return null;
        return { relayUrl, registrationToken, accessToken };
      } catch {
        return null;
      }
    }
    const stored = this.readStored();
    if (stored.relayMode === "off") return null;
    const rawUrl = stored.relayMode === "official" ? (stored.relayUrl ?? officialRelayUrl(this.env)) : stored.relayUrl;
    const { registrationToken, accessToken } = this.tokens;
    if (
      !rawUrl ||
      !registrationToken ||
      !accessToken ||
      registrationToken === accessToken ||
      !isRelayToken(registrationToken) ||
      !isRelayToken(accessToken)
    ) {
      return null;
    }
    try {
      const relayUrl = normalizeRelayUrl(rawUrl);
      if (!relayUrl) return null;
      return { relayUrl, registrationToken, accessToken };
    } catch {
      return null;
    }
  }

  getConfig(): RemoteAccessConfig {
    const stored = this.readStored();
    const locked = this.envLocked();

    const envLan = this.env.RAMULUS_LAN_ORIGIN?.trim() || null;
    const envTailscale = this.env.RAMULUS_TAILSCALE_ORIGIN?.trim() || null;
    const envRelayUrl = this.env.RAMULUS_RELAY_URL?.trim() || null;
    const envPushGateway = this.env.RAMULUS_PUSH_GATEWAY_URL?.trim() || null;

    const lanOrigin = locked.lanOrigin ? envLan : stored.lanOrigin;
    const tailscaleOrigin = locked.tailscaleOrigin ? envTailscale : stored.tailscaleOrigin;

    let relayMode: RelayMode = stored.relayMode;
    let relayUrl: string | null = stored.relayUrl;
    if (locked.relay) {
      relayUrl = envRelayUrl;
      relayMode = envRelayUrl ? (envRelayUrl === officialRelayUrl(this.env) ? "official" : "self_hosted") : "off";
    } else if (relayMode === "official") {
      relayUrl = stored.relayUrl ?? officialRelayUrl(this.env);
    } else if (relayMode === "off") {
      relayUrl = stored.relayUrl;
    }

    const relayRuntime = this.getRelayRuntimeConfig();
    const pushGatewayUrl =
      envPushGateway ?? stored.pushGatewayUrl ?? (stored.pushEnabled ? officialPushGatewayUrl(this.env) : null);

    const candidate = {
      lanEnabled: stored.lanEnabled ?? (!isLoopbackBindHost(this.listenHost) || Boolean(lanOrigin)),
      lanOrigin,
      tailscaleOrigin,
      relayMode,
      relayUrl,
      relayConfigured: Boolean(relayRuntime),
      allowNatTraversal: stored.allowNatTraversal,
      pushGatewayUrl,
      pushEnabled: stored.pushEnabled,
    };
    const parsed = RemoteAccessConfig.safeParse(candidate);
    if (parsed.success) return parsed.data;

    // Sanitize individual malformed URL/mode fields instead of aborting Host startup or reads.
    console.warn(
      `[host:remote-access] Invalid persisted/env RemoteAccessConfig (${parsed.error.issues[0]?.path.join(".") || "root"}: ${parsed.error.issues[0]?.message ?? "invalid"}); sanitizing`,
    );
    const fallback = RemoteAccessConfig.safeParse({
      lanEnabled: stored.lanEnabled ?? !isLoopbackBindHost(this.listenHost),
      lanOrigin: null,
      tailscaleOrigin: null,
      relayMode: "off",
      relayUrl: null,
      relayConfigured: false,
      pushGatewayUrl: null,
      pushEnabled: false,
    });
    if (fallback.success) return fallback.data;
    return {
      lanEnabled: false,
      lanOrigin: null,
      tailscaleOrigin: null,
      relayMode: "off",
      relayUrl: null,
      relayConfigured: false,
      pushGatewayUrl: null,
      pushEnabled: false,
    };
  }

  isPushEnabled(): boolean {
    return this.getConfig().pushEnabled;
  }

  effectivePushGatewayUrl(): string | null {
    const cfg = this.getConfig();
    if (!cfg.pushEnabled) return null;
    return cfg.pushGatewayUrl ?? officialPushGatewayUrl(this.env);
  }

  effectiveDirectRoutes(): HostRoute[] {
    const cfg = this.getConfig();
    const lanRoutes: HostRoute[] = [];
    const tailscaleRoutes: HostRoute[] = [];
    const seen = new Set<string>();
    const pushUnique = (bucket: HostRoute[], route: HostRoute) => {
      const key = `${route.kind}\0${route.origin}`;
      if (seen.has(key)) return;
      seen.add(key);
      bucket.push(route);
    };
    if (cfg.lanOrigin) {
      const parsed = HostRoute.safeParse({ kind: "lan", origin: cfg.lanOrigin });
      if (parsed.success) pushUnique(lanRoutes, parsed.data);
    }
    if (cfg.tailscaleOrigin) {
      const parsed = HostRoute.safeParse({ kind: "tailscale", origin: cfg.tailscaleOrigin });
      if (parsed.success) pushUnique(tailscaleRoutes, parsed.data);
    }
    if (this.lanListenerActive && cfg.lanEnabled && this.boundPort > 0) {
      const ips = this.boundLanIps ?? this.lanListenerIps();
      let addedAutoLan = 0;
      let addedAutoTs = 0;
      for (const ip of ips) {
        const origin = `http://${ip}:${this.boundPort}`;
        if (isTailscaleIpv4Hostname(ip)) {
          if (addedAutoTs >= 2) continue;
          const parsed = HostRoute.safeParse({ kind: "tailscale", origin });
          if (parsed.success) {
            pushUnique(tailscaleRoutes, parsed.data);
            addedAutoTs += 1;
          }
        } else if (!cfg.lanOrigin) {
          if (addedAutoLan >= 3) continue;
          const parsed = HostRoute.safeParse({ kind: "lan", origin });
          if (parsed.success) {
            pushUnique(lanRoutes, parsed.data);
            addedAutoLan += 1;
          }
        }
      }
    }
    return [...lanRoutes, ...tailscaleRoutes].slice(0, 6);
  }

  setBoundPort(port: number): void {
    if (!Number.isInteger(port) || port < 0 || port > 65535) return;
    if (this.boundPort !== port) {
      this.tailscaleCache = null;
      this.tailscaleInFlight = null;
      this.tailscaleGen += 1;
    }
    this.boundPort = port;
    this.onRoutesChanged?.(this.effectiveDirectRoutes());
  }

  lanListenerIps(): string[] {
    const ips = this.listLanIpsFn();
    return this.readStored().lanPrivateOnly ? ips.filter(isPrivateOrLocalHostname) : ips;
  }

  private lanInfo(): LanHostInfo {
    const lanIps = this.boundLanIps?.slice() ?? this.lanListenerIps();
    const port = this.boundPort;
    const suggestedHttpUrls = port > 0 ? lanIps.map((ip) => `http://${ip}:${port}`) : [];
    return {
      listenHost: this.listenHost,
      port,
      lanIps,
      suggestedHttpUrls,
      lanActive: this.lanListenerActive,
    };
  }

  private async readTailscale(fresh = false): Promise<TailscaleDiscovery> {
    const fallback: TailscaleDiscovery = {
      installed: false,
      running: false,
      dnsName: null,
      suggestedOrigin: null,
      httpsServeActive: false,
    };
    const now = this.now();
    if (!fresh && this.tailscaleCache && now - this.tailscaleCache.updatedAt < TAILSCALE_CACHE_TTL_MS) {
      return this.tailscaleCache.value;
    }
    if (!fresh && this.tailscaleInFlight) {
      return this.tailscaleInFlight.promise;
    }
    const gen = ++this.tailscaleGen;
    const promise = Promise.resolve()
      .then(() => this.detectTailscaleFn())
      .then((value) => {
        if (gen >= this.tailscaleGen) {
          this.tailscaleCache = { value, updatedAt: this.now() };
        }
        return value;
      })
      .catch(() => fallback)
      .finally(() => {
        if (this.tailscaleInFlight?.gen === gen) {
          this.tailscaleInFlight = null;
        }
      });
    this.tailscaleInFlight = { gen, promise };
    return promise;
  }

  async getStatus(options?: { fresh?: boolean }): Promise<RemoteAccessStatus> {
    const tailscale = await this.readTailscale(options?.fresh === true);
    const stored = this.readStored();
    return {
      config: this.getConfig(),
      envLocked: this.envLocked(),
      tailscale,
      lan: this.lanInfo(),
      relay: this.getRelayStatus(),
      officialRelayAvailable: isOfficialRelayAvailable(this.env),
      relaySetupPending: this.relaySetupPending(stored),
      lanSetupPending: this.lanSetupPending(stored),
    };
  }

  private lanSetupPending(stored: StoredRemoteAccessConfig): boolean {
    const locked = this.envLocked();
    return (
      isLoopbackBindHost(this.listenHost) &&
      stored.lanEnabled === null &&
      !stored.lanOrigin &&
      !stored.tailscaleOrigin &&
      !locked.lanOrigin &&
      !locked.tailscaleOrigin &&
      this.relayUnconfigured(stored)
    );
  }

  private assertLanSetupPending(stored: StoredRemoteAccessConfig): void {
    if (!this.lanSetupPending(stored)) {
      throw new RemoteAccessError("lan_setup_changed", "Network settings changed. Review the current routes.", 409);
    }
  }

  private relaySetupPending(stored = this.readStored()): boolean {
    return isOfficialRelayAvailable(this.env) && this.relayUnconfigured(stored);
  }

  private relayUnconfigured(stored: StoredRemoteAccessConfig): boolean {
    return (
      !stored.relayChoiceMade &&
      stored.relayMode === "off" &&
      !stored.relayUrl &&
      !this.tokens.accessToken &&
      !this.tokens.registrationToken &&
      !this.envLocked().relay
    );
  }

  private assertPendingSetup(input: RelayProvisionInput, stored = this.readStored()): void {
    if (input.setupLan !== undefined) {
      if (!input.onlyIfPending)
        throw new RemoteAccessError("invalid_lan_setup", "LAN setup requires first-use enrollment.");
      this.assertLanSetupPending(stored);
    }
    if (
      input.onlyIfPending &&
      (input.relayMode !== "official" || input.relayUrl || input.enrollmentKey || !this.relaySetupPending(stored))
    ) {
      throw new RemoteAccessError(
        "relay_setup_changed",
        "Relay settings changed. Reopen pairing to review the current routes.",
        409,
      );
    }
  }

  async provisionRelay(rawInput: RelayProvisionInput): Promise<RemoteAccessStatus> {
    const locked = this.envLocked();
    if (locked.relay) {
      throw new RemoteAccessError(
        "env_locked",
        "Relay configuration is locked by environment variables on this Host",
        409,
      );
    }
    const parsed = RelayProvisionInput.parse(rawInput);
    this.assertPendingSetup(parsed);
    const targetRawUrl =
      parsed.relayMode === "official"
        ? parsed.relayUrl?.trim() || officialRelayUrl(this.env)
        : parsed.relayUrl?.trim() || null;
    const relayUrl = normalizeRelayUrl(targetRawUrl);
    if (!relayUrl) {
      throw new RemoteAccessError("invalid_relay_url", "Enter a valid Relay endpoint URL before provisioning");
    }

    let provisionUrl: URL;
    try {
      provisionUrl = new URL(RELAY_PROVISION_PATH, relayHttpOrigin(relayUrl));
    } catch {
      throw new RemoteAccessError("invalid_relay_url", "Invalid Relay endpoint URL");
    }

    const privateKey = await loadOrCreateRelayKey(this.dataDir);
    const expectedPublicKey = relayPublicKey(privateKey);
    const signed = await signRelayProvisionRequest(privateKey, this.hostId, this.now());
    const enrollmentKey = parsed.enrollmentKey?.trim() || "";
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (enrollmentKey) {
      headers.authorization = `Bearer ${enrollmentKey}`;
    }

    this.assertPendingSetup(parsed);
    let response: Response;
    try {
      response = await this.provisionFetchFn(provisionUrl, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(signed),
        signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RemoteAccessError(
        "relay_unreachable",
        /timeout|aborted/i.test(msg)
          ? "Relay provisioning request timed out"
          : `Could not reach Relay server for auto-provisioning (${msg})`,
        503,
      );
    }

    const payload = (await response.json().catch(() => null)) as {
      registrationToken?: unknown;
      accessToken?: unknown;
      hostPublicKey?: unknown;
      webAppUrl?: unknown;
      error?: { code?: unknown; message?: unknown };
    } | null;

    if (!response.ok) {
      const errCode = typeof payload?.error?.code === "string" ? payload.error.code : "";
      const errMsg = typeof payload?.error?.message === "string" ? payload.error.message : "";
      if (response.status === 401) {
        throw new RemoteAccessError(
          errCode === "invalid_enrollment_key" ? "invalid_enrollment_key" : "enrollment_key_required",
          errMsg || "This Relay requires a valid enrollment key",
          401,
        );
      }
      if (response.status === 404 || response.status === 405) {
        throw new RemoteAccessError(
          "relay_provision_unsupported",
          "This Relay server does not support auto-provisioning; use manual tokens or set RAMULUS_RELAY_MASTER_SECRET on the Relay",
          400,
        );
      }
      if (response.status === 429) {
        throw new RemoteAccessError(
          "rate_limited",
          errMsg || "Relay provisioning rate limit reached; retry shortly",
          429,
        );
      }
      throw new RemoteAccessError(
        errCode || "relay_provision_failed",
        errMsg || `Relay server returned HTTP ${response.status}`,
        response.status === 403 ? 403 : 503,
      );
    }

    const registrationToken = typeof payload?.registrationToken === "string" ? payload.registrationToken.trim() : "";
    const accessToken = typeof payload?.accessToken === "string" ? payload.accessToken.trim() : "";
    const returnedKey = typeof payload?.hostPublicKey === "string" ? payload.hostPublicKey.trim() : "";
    if (
      !isRelayToken(registrationToken) ||
      !isRelayToken(accessToken) ||
      registrationToken === accessToken ||
      (returnedKey && returnedKey !== expectedPublicKey)
    ) {
      throw new RemoteAccessError("invalid_provision_response", "Relay returned invalid provisioning credentials", 503);
    }

    const rawWebAppUrl = typeof payload?.webAppUrl === "string" ? payload.webAppUrl.trim() : "";
    let relayWebAppUrl: string | null = null;
    if (rawWebAppUrl) {
      try {
        const parsedWeb = new URL(rawWebAppUrl);
        if (parsedWeb.protocol === "https:" || parsedWeb.protocol === "http:") {
          relayWebAppUrl = parsedWeb.toString();
        }
      } catch {
        relayWebAppUrl = null;
      }
    }

    // Registration awaits the network. A later opt-out or manual setup wins.
    const current = this.readStored();
    this.assertPendingSetup(parsed, current);
    const nextTokens: StoredRelayTokens = { registrationToken, accessToken };
    writeStoredRelayTokens(this.dataDir, nextTokens);
    this.tokens = nextTokens;
    this.cachedSecretValues = null;

    const next: StoredRemoteAccessConfig = {
      ...current,
      ...(parsed.setupLan !== undefined ? { lanEnabled: parsed.setupLan, lanPrivateOnly: parsed.setupLan } : {}),
      relayMode: parsed.relayMode,
      relayChoiceMade: true,
      relayUrl,
      relayWebAppUrl,
    };
    this.writeStored(next);
    this.setRelayStatus({
      state: "connecting",
      connected: false,
      error: null,
      hostPublicKey: expectedPublicKey,
      webAppUrl: relayWebAppUrl,
      edgeRegion: null,
      edgeRttMs: null,
      tier: parsed.relayMode === "official" ? "free" : "self_hosted",
      quotaState: "ok",
      quotaResetAt: null,
    });
    if (parsed.setupLan) await this.onLanEnabledChanged?.(true);
    if (this.onRelayConfigChanged) {
      await this.onRelayConfigChanged();
    }
    return this.getStatus();
  }

  async enableTailscaleServe(rawInput?: TailscaleServeEnableInput): Promise<RemoteAccessStatus> {
    const locked = this.envLocked();
    if (locked.tailscaleOrigin) {
      throw new RemoteAccessError(
        "env_locked",
        "Tailscale origin is locked by environment variables on this Host",
        409,
      );
    }
    if (this.boundPort <= 0) {
      throw new RemoteAccessError("host_port_unavailable", "Host HTTP port is not ready yet", 503);
    }
    const parsed = TailscaleServeEnableInput.parse(rawInput ?? {});
    const ts = await this.readTailscale(true);
    if (!ts.installed) {
      throw new RemoteAccessError("tailscale_not_installed", "Tailscale CLI is not installed on this Host", 400);
    }
    if (!ts.running || !ts.dnsName) {
      throw new RemoteAccessError("tailscale_not_running", "Tailscale is not running or signed in on this Host", 400);
    }

    let origin: string;
    if (ts.httpsServeActive && ts.suggestedOrigin && parsed.port === undefined) {
      origin = ts.suggestedOrigin;
    } else {
      const targetPort = parsed.port ?? ts.recommendedServePort ?? 8443;
      try {
        await this.execTailscaleFn(
          "tailscale",
          ["serve", "--bg", `--https=${targetPort}`, `http://127.0.0.1:${this.boundPort}`],
          {
            timeout: 15_000,
            windowsHide: true,
            env: this.env,
          },
        );
      } catch (err) {
        const stderr =
          typeof (err as { stderr?: unknown })?.stderr === "string"
            ? stripAnsiText((err as { stderr: string }).stderr)
            : "";
        const stdout =
          typeof (err as { stdout?: unknown })?.stdout === "string"
            ? stripAnsiText((err as { stdout: string }).stdout)
            : "";
        const raw = stderr || stdout || (err instanceof Error ? err.message : String(err));
        const concise = raw.replace(/\s+/g, " ").trim().slice(0, 280);
        throw new RemoteAccessError("tailscale_serve_failed", concise || "Failed to enable Tailscale HTTPS Serve", 503);
      }
      this.tailscaleCache = null;
      const refreshed = await this.readTailscale(true);
      origin =
        refreshed.suggestedOrigin ??
        (targetPort === 443 ? `https://${ts.dnsName}` : `https://${ts.dnsName}:${targetPort}`);
    }

    const normalized = normalizeHttpOrigin(origin, "Tailscale origin", true);
    const current = this.readStored();
    this.writeStored({ ...current, tailscaleOrigin: normalized });
    this.tailscaleCache = null;
    this.onRoutesChanged?.(this.effectiveDirectRoutes());
    return this.getStatus({ fresh: true });
  }

  async update(rawInput: RemoteAccessConfigUpdate): Promise<RemoteAccessStatus> {
    const patch = RemoteAccessConfigUpdate.parse(rawInput);
    const current = this.readStored();
    const locked = this.envLocked();
    if (patch.setupLan !== undefined) {
      if (patch.lanEnabled !== undefined || patch.lanOrigin !== undefined) {
        throw new RemoteAccessError("invalid_lan_setup", "Choose either first-use or manual LAN settings.");
      }
      this.assertLanSetupPending(current);
    }
    const updatesLan =
      patch.setupLan !== undefined ||
      patch.lanEnabled !== undefined ||
      (patch.lanOrigin !== undefined && !locked.lanOrigin);
    const wasLanEnabled = updatesLan ? this.getConfig().lanEnabled : undefined;

    const next: StoredRemoteAccessConfig = { ...current };
    let relayChanged = false;

    if (patch.setupLan !== undefined) {
      next.lanEnabled = patch.setupLan;
      next.lanPrivateOnly = patch.setupLan;
    } else if (patch.lanEnabled !== undefined) {
      next.lanEnabled = patch.lanEnabled;
    }
    if (patch.allowNatTraversal !== undefined) next.allowNatTraversal = patch.allowNatTraversal;
    if (patch.lanOrigin !== undefined && !locked.lanOrigin) {
      next.lanOrigin = normalizeHttpOrigin(patch.lanOrigin, "LAN origin", false);
    }
    if (patch.tailscaleOrigin !== undefined && !locked.tailscaleOrigin) {
      next.tailscaleOrigin = normalizeHttpOrigin(patch.tailscaleOrigin, "Tailscale origin", true);
    }
    if (!locked.relay) {
      if (patch.relayMode !== undefined) {
        next.relayMode = patch.relayMode;
        relayChanged = true;
        if (patch.relayMode === "official" && patch.relayUrl === undefined && !next.relayUrl) {
          next.relayUrl = officialRelayUrl(this.env);
        } else if (
          (patch.relayMode === "self_hosted" || patch.relayMode === "off") &&
          patch.relayUrl === undefined &&
          next.relayUrl === officialRelayUrl(this.env)
        ) {
          next.relayUrl = null;
        }
      }
      if (patch.relayUrl !== undefined) {
        const normalizedUrl = normalizeRelayUrl(patch.relayUrl);
        if (normalizedUrl !== current.relayUrl) {
          next.relayWebAppUrl = null;
          this.setRelayStatus({ webAppUrl: null });
        }
        next.relayUrl = normalizedUrl;
        relayChanged = true;
      }
      let tokensChanged = false;
      const nextTokens: StoredRelayTokens = { ...this.tokens };
      if (patch.relayRegistrationToken !== undefined) {
        const val = patch.relayRegistrationToken?.trim() || null;
        if (val && !isRelayToken(val)) {
          throw new RemoteAccessError(
            "invalid_relay_tokens",
            "Relay registration token must be 32–128 URL-safe characters (A–Z, a–z, 0–9, _, -)",
          );
        }
        nextTokens.registrationToken = val;
        tokensChanged = true;
      }
      if (patch.relayAccessToken !== undefined) {
        const val = patch.relayAccessToken?.trim() || null;
        if (val && !isRelayToken(val)) {
          throw new RemoteAccessError(
            "invalid_relay_tokens",
            "Relay access token must be 32–128 URL-safe characters (A–Z, a–z, 0–9, _, -)",
          );
        }
        nextTokens.accessToken = val;
        tokensChanged = true;
      }
      if (tokensChanged) {
        if (
          nextTokens.registrationToken &&
          nextTokens.accessToken &&
          nextTokens.registrationToken === nextTokens.accessToken
        ) {
          throw new RemoteAccessError(
            "invalid_relay_tokens",
            "Relay registration token and access token must be distinct",
          );
        }
        writeStoredRelayTokens(this.dataDir, nextTokens);
        this.tokens = nextTokens;
        relayChanged = true;
      }
    }
    if (relayChanged || patch.declineRelaySetup) next.relayChoiceMade = true;
    if (patch.pushGatewayUrl !== undefined) {
      next.pushGatewayUrl = normalizePushGatewayUrl(patch.pushGatewayUrl);
    }
    if (patch.pushEnabled !== undefined) {
      next.pushEnabled = patch.pushEnabled;
    }

    this.writeStored(next);
    const traversalWasAllowed = !this.natTraversal.signal.aborted;
    if (next.allowNatTraversal !== traversalWasAllowed) {
      if (next.allowNatTraversal) this.natTraversal = new AbortController();
      else this.natTraversal.abort();
      this.onNatTraversalChanged?.(next.allowNatTraversal);
    }
    if (wasLanEnabled !== undefined) {
      const lanEnabled = this.getConfig().lanEnabled;
      if (lanEnabled !== wasLanEnabled || (patch.lanEnabled !== undefined && lanEnabled !== this.lanListenerActive)) {
        await this.onLanEnabledChanged?.(lanEnabled);
      }
    }
    this.onRoutesChanged?.(this.effectiveDirectRoutes());
    if (relayChanged && this.onRelayConfigChanged) {
      await this.onRelayConfigChanged();
    }
    if (patch.tailscaleOrigin !== undefined) {
      this.tailscaleCache = null;
    }
    return this.getStatus(patch.tailscaleOrigin !== undefined ? { fresh: true } : undefined);
  }

  close(): void {
    this.natTraversal.abort();
    this.tailscaleCache = null;
    this.tailscaleInFlight = null;
    this.unregisterRedactor?.();
    this.unregisterRedactor = null;
  }
}
