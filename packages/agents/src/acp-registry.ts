// Official Agent Client Protocol (ACP) Registry client & secure binary archive installer.
// Catalog source: https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AcpRegistryAgent,
  type AcpRegistryBinaryTarget,
  type AcpRegistryChannel,
  type AcpRegistryDistribution,
  type ExecutorId,
} from "@ramulus/core";
import { runCommand } from "./internal/process.ts";

export const OFFICIAL_ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 250 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REGISTRY_TIMEOUT_MS = 12_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

/**
 * Official ACP Registry slug → Ramulus built-in first-class ExecutorId mapping.
 * Lets the UI link directly to the built-in integration instead of duplicating it as a custom agent.
 */
export const ACP_REGISTRY_BUILTIN_MAP: Readonly<Record<string, ExecutorId>> = {
  "codex-acp": "codex",
  "claude-acp": "claude",
  "antigravity-acp": "agy",
  "pi-acp": "pi",
  opencode: "opencode",
  "opencode-v2": "opencode",
  gemini: "gemini",
  "grok-build": "grok",
  "github-copilot-cli": "copilot",
  kiro: "kiro",
  "kimi-code": "kimi",
  kimi: "kimi",
  "codebuddy-code": "codebuddy",
  hermes: "hermes",
  "hermes-agent": "hermes",
  omp: "omp",
  "oh-my-pi": "omp",
  "deepseek-harness": "deepseek-harness",
  dsh: "deepseek-harness",
  cline: "cline",
  goose: "goose",
  devin: "devin",
  qoder: "qoder",
};

/** Maps Node `process.platform` + `process.arch` to ordered ACP Registry binary platform keys. */
export function resolveAcpPlatformKeys(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const normArch = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  if (platform === "darwin") {
    return [`darwin-${normArch}`];
  }
  if (platform === "linux") {
    return [`linux-${normArch}`, `linux-${normArch}-musl`];
  }
  if (platform === "win32") {
    return [`windows-${normArch}`];
  }
  return [`${platform}-${normArch}`];
}

export function resolveAcpBinaryTarget(
  dist: AcpRegistryDistribution,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { platformKey: string; target: AcpRegistryBinaryTarget } | null {
  if (!dist.binary) return null;
  for (const key of resolveAcpPlatformKeys(platform, arch)) {
    const target = dist.binary[key];
    if (target) return { platformKey: key, target };
  }
  return null;
}

export function supportedAcpChannels(
  dist: AcpRegistryDistribution,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): AcpRegistryChannel[] {
  const channels: AcpRegistryChannel[] = [];
  if (resolveAcpBinaryTarget(dist, platform, arch)) channels.push("binary");
  if (dist.npx) channels.push("npx");
  if (dist.uvx) channels.push("uvx");
  return channels;
}

export function preferredAcpChannel(
  dist: AcpRegistryDistribution,
  options: { hasNpx?: boolean; hasUvx?: boolean; platform?: NodeJS.Platform; arch?: string } = {},
): AcpRegistryChannel | null {
  const channels = supportedAcpChannels(dist, options.platform, options.arch);
  if (channels.length === 0) return null;
  if (channels.includes("binary")) return "binary";
  if (channels.includes("npx") && options.hasNpx !== false) return "npx";
  if (channels.includes("uvx") && options.hasUvx !== false) return "uvx";
  return channels[0] ?? null;
}

function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) start++;
  while (end > start && value.charCodeAt(end - 1) === 45) end--;
  return value.slice(start, end);
}

/** Converts an arbitrary name or registry ID into a valid `CustomAcpAgentId` without colliding with `taken`. */
export function slugifyCustomAcpId(raw: string, taken: ReadonlySet<string>): string {
  let base = trimHyphens(
    raw
      .trim()
      .toLowerCase()
      .replaceAll(/[^a-z0-9-]+/g, "-")
      .replaceAll(/-+/g, "-"),
  );
  if (!base || !/^[a-z]/.test(base)) base = `acp-${base || "agent"}`;
  if (base.length < 2) base = `${base}-acp`;
  base = trimHyphens(base.slice(0, 44));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 39)}-${randomUUID().slice(0, 8)}`;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (/^(?:fc|fd|fe80):/i.test(host)) return true;
  return false;
}

function assertSafeRemoteUrl(rawUrl: string, allowInsecureLocal = false): URL {
  const url = new URL(rawUrl);
  if (allowInsecureLocal && (url.hostname === "127.0.0.1" || url.hostname === "localhost")) {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`Unsupported URL protocol: ${url.protocol}`);
    }
    return url;
  }
  if (url.protocol !== "https:") {
    throw new Error(`Remote ACP Registry downloads require HTTPS (got ${url.protocol})`);
  }
  if (isPrivateOrLocalHost(url.hostname)) {
    throw new Error(`Blocked private/local remote host: ${url.hostname}`);
  }
  return url;
}

async function fetchSafeWithRedirects(
  rawUrl: string,
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    allowInsecureLocal?: boolean;
  },
): Promise<{ response: Response; finalUrl: string }> {
  const fetchFn = options.fetchImpl ?? fetch;
  let currentUrl = assertSafeRemoteUrl(rawUrl, options.allowInsecureLocal).toString();
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const combined = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetchFn(currentUrl, {
      redirect: "manual",
      signal: combined,
      headers: {
        "User-Agent": "Ramulus-Host/1.0 (+https://ramulus.dev)",
        Accept: "application/json, application/octet-stream, */*",
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`Redirect response ${response.status} missing Location header`);
      if (redirects === MAX_REDIRECTS) throw new Error("Too many redirects while fetching ACP Registry resource");
      const next = new URL(location, currentUrl);
      currentUrl = assertSafeRemoteUrl(next.toString(), options.allowInsecureLocal).toString();
      continue;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${new URL(currentUrl).hostname}`);
    }
    return { response, finalUrl: currentUrl };
  }
  throw new Error("Redirect limit exceeded");
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

function normalizeRawRegistryAgent(raw: unknown): AcpRegistryAgent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const normalized = {
    id: r.id,
    name: r.name,
    version: r.version,
    description: typeof r.description === "string" ? r.description : "",
    ...(typeof r.repository === "string" && /^https?:\/\//.test(r.repository) ? { repository: r.repository } : {}),
    ...(typeof r.website === "string" && /^https?:\/\//.test(r.website) ? { website: r.website } : {}),
    authors: Array.isArray(r.authors) ? r.authors.filter((a): a is string => typeof a === "string") : [],
    ...(typeof r.license === "string" ? { license: r.license } : {}),
    ...(typeof r.license_url === "string" && /^https?:\/\//.test(r.license_url)
      ? { licenseUrl: r.license_url }
      : typeof r.licenseUrl === "string" && /^https?:\/\//.test(r.licenseUrl)
        ? { licenseUrl: r.licenseUrl }
        : {}),
    ...(typeof r.icon === "string" && /^https:\/\//.test(r.icon) ? { icon: r.icon } : {}),
    distribution: r.distribution,
  };
  const parsed = AcpRegistryAgent.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}

export interface ParsedAcpRegistry {
  version: string;
  agents: AcpRegistryAgent[];
}

/** Fetches and validates the official ACP Registry JSON catalog with HTTPS + bounded size guards. */
export async function fetchAcpRegistryCatalog(
  options: {
    url?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    allowInsecureLocal?: boolean;
  } = {},
): Promise<ParsedAcpRegistry> {
  const url = options.url ?? OFFICIAL_ACP_REGISTRY_URL;
  const { response } = await fetchSafeWithRedirects(url, {
    timeoutMs: options.timeoutMs ?? REGISTRY_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.allowInsecureLocal ? { allowInsecureLocal: true } : {}),
  });
  const text = await readBoundedText(response, MAX_REGISTRY_BYTES);
  const raw = JSON.parse(text) as { version?: unknown; agents?: unknown };
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.agents)) {
    throw new Error("Invalid ACP Registry payload: missing agents array");
  }
  const agents: AcpRegistryAgent[] = [];
  const seen = new Set<string>();
  for (const item of raw.agents) {
    const parsed = normalizeRawRegistryAgent(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    agents.push(parsed);
  }
  return {
    version: typeof raw.version === "string" ? raw.version : "1.0.0",
    agents,
  };
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function assertSafeArchiveEntry(entry: string): void {
  const clean = entry.replaceAll("\\", "/").trim();
  if (!clean) return;
  if (clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) {
    throw new Error(`Unsafe absolute archive path rejected: ${clean}`);
  }
  const parts = clean.split("/");
  if (parts.some((p) => p === "..")) {
    throw new Error(`Unsafe archive traversal path rejected: ${clean}`);
  }
}

async function verifyExtractedTreeSafe(rootDir: string): Promise<void> {
  const canonicalRoot = await realpath(rootDir);
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const resolved = await realpath(full);
      if (resolved !== canonicalRoot && !isWithin(canonicalRoot, resolved)) {
        throw new Error(`Archive entry escapes installation directory: ${entry.name}`);
      }
      if (entry.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(canonicalRoot);
}

/**
 * Downloads, SHA-256 verifies, and safely extracts an official ACP Registry binary archive
 * into `installDir`, returning the verified executable path.
 */
export async function installAcpRegistryBinary(options: {
  target: AcpRegistryBinaryTarget;
  installDir: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  allowInsecureLocal?: boolean;
}): Promise<{ executablePath: string; installedDir: string; sha256: string }> {
  const { target, installDir } = options;
  const archiveUrl = assertSafeRemoteUrl(target.archive, options.allowInsecureLocal);
  const lowerPath = archiveUrl.pathname.toLowerCase();
  const isZip = lowerPath.endsWith(".zip");
  const isTarGz = lowerPath.endsWith(".tar.gz") || lowerPath.endsWith(".tgz");
  const isTar = lowerPath.endsWith(".tar");
  const isTarXz = lowerPath.endsWith(".tar.xz");
  if (!isZip && !isTarGz && !isTar && !isTarXz) {
    throw new Error(`Unsupported binary archive format: ${archiveUrl.pathname}`);
  }

  const stageDir = `${installDir}.stage-${randomUUID().slice(0, 8)}`;
  const archiveExt = isZip ? ".zip" : isTarXz ? ".tar.xz" : isTar ? ".tar" : ".tar.gz";
  const archivePath = join(stageDir, `archive${archiveExt}`);
  const extractDir = join(stageDir, "extracted");

  await mkdir(extractDir, { recursive: true, mode: 0o700 });

  try {
    const { response } = await fetchSafeWithRedirects(target.archive, {
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.allowInsecureLocal ? { allowInsecureLocal: true } : {}),
    });

    const hash = createHash("sha256");
    let totalBytes = 0;
    const out = createWriteStream(archivePath, { mode: 0o600 });

    try {
      if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > MAX_ARCHIVE_BYTES) {
          throw new Error(`Archive exceeded ${MAX_ARCHIVE_BYTES} byte limit`);
        }
        hash.update(buf);
        out.write(buf);
      } else {
        const reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_ARCHIVE_BYTES) {
              throw new Error(`Archive exceeded ${MAX_ARCHIVE_BYTES} byte limit`);
            }
            hash.update(value);
            if (!out.write(value)) {
              await new Promise<void>((res, rej) => {
                out.once("drain", res);
                out.once("error", rej);
              });
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      await new Promise<void>((res, rej) => {
        out.end(() => res());
        out.once("error", rej);
      });
    } catch (err) {
      out.destroy();
      throw err;
    }

    const digest = hash.digest("hex").toLowerCase();
    if (target.sha256) {
      const expected = target.sha256.trim().toLowerCase();
      if (digest !== expected) {
        throw new Error(
          `SHA-256 digest mismatch for archive (expected ${expected.slice(0, 12)}…, got ${digest.slice(0, 12)}…)`,
        );
      }
    }

    const env = options.env ?? process.env;
    if (isZip) {
      if (process.platform === "win32") {
        const listRes = await runCommand("tar", ["-tf", archivePath], {
          env,
          timeoutMs: 30_000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!listRes.ok) {
          throw new Error(
            `Failed to inspect zip archive entries: ${listRes.stderr || listRes.stdout || listRes.failure || "unknown error"}`,
          );
        }
        for (const line of listRes.stdout.split(/\r?\n/)) {
          if (line.trim()) assertSafeArchiveEntry(line);
        }
        const res = await runCommand("tar", ["-xf", archivePath, "-C", extractDir], {
          env,
          timeoutMs: 60_000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!res.ok) throw new Error(`Failed to extract zip archive: ${res.stderr || res.stdout}`);
      } else {
        const listRes = await runCommand("unzip", ["-Z1", archivePath], {
          env,
          timeoutMs: 30_000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!listRes.ok) {
          throw new Error(
            `Failed to inspect zip archive entries: ${listRes.stderr || listRes.stdout || listRes.failure || "unknown error"}`,
          );
        }
        for (const line of listRes.stdout.split(/\r?\n/)) {
          if (line.trim()) assertSafeArchiveEntry(line);
        }
        const exRes = await runCommand("unzip", ["-q", "-o", archivePath, "-d", extractDir], {
          env,
          timeoutMs: 60_000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!exRes.ok) throw new Error(`Failed to extract zip archive: ${exRes.stderr || exRes.stdout}`);
      }
    } else {
      const listFlag = isTarGz ? "-tzf" : isTarXz ? "-tJf" : "-tf";
      const listRes = await runCommand("tar", [listFlag, archivePath], {
        env,
        timeoutMs: 30_000,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!listRes.ok) throw new Error(`Failed to inspect archive entries: ${listRes.stderr || listRes.stdout}`);
      for (const line of listRes.stdout.split(/\r?\n/)) {
        if (line.trim()) assertSafeArchiveEntry(line);
      }
      const extractFlag = isTarGz ? "-xzf" : isTarXz ? "-xJf" : "-xf";
      const exRes = await runCommand("tar", [extractFlag, archivePath, "-C", extractDir], {
        env,
        timeoutMs: 60_000,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!exRes.ok) throw new Error(`Failed to extract tar archive: ${exRes.stderr || exRes.stdout}`);
    }

    await verifyExtractedTreeSafe(extractDir);

    // Replace target installDir cleanly
    await rm(installDir, { recursive: true, force: true });
    await mkdir(resolve(installDir, ".."), { recursive: true, mode: 0o700 });
    const { rename } = await import("node:fs/promises");
    await rename(extractDir, installDir);

    const canonicalInstall = await realpath(installDir);
    const cmdRel = target.cmd.replace(/^\.\//, "");
    const candidatePath = resolve(canonicalInstall, cmdRel);
    if (!isWithin(canonicalInstall, candidatePath)) {
      throw new Error(`Archive command path escapes installation directory: ${target.cmd}`);
    }
    const info = await stat(candidatePath).catch(() => null);
    if (!info?.isFile()) {
      throw new Error(`Expected binary not found inside extracted archive: ${target.cmd}`);
    }
    const canonicalExe = await realpath(candidatePath);
    if (!isWithin(canonicalInstall, canonicalExe)) {
      throw new Error(`Archive binary symlink escapes installation directory: ${target.cmd}`);
    }
    if (process.platform !== "win32") {
      await chmod(canonicalExe, 0o755);
    }

    return { executablePath: canonicalExe, installedDir: canonicalInstall, sha256: digest };
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}
