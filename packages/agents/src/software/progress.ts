// Real-time download and installation progress parsing and byte-level cache monitoring.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { npmRegistry } from "../distribution/npm.ts";

export interface SoftwareProgressUpdate {
  phase?: "resolving" | "downloading" | "installing" | "verifying" | "activating";
  stepLabel?: string;
  progress?: number | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  bytesPerSecond?: number | null;
}

export function stripAnsi(text: string): string {
  return stripVTControlCharacters(text);
}

const UNIT_MULTIPLIER: Record<string, number> = {
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  g: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

export function parseByteSize(value: string, unit: string): number | null {
  const num = Number.parseFloat(value);
  if (!Number.isFinite(num) || num < 0) return null;
  const key = unit.trim().toLowerCase();
  const mult = key ? UNIT_MULTIPLIER[key] : 1;
  if (!mult) return null;
  return Math.round(num * mult);
}

/** Smooth rolling transfer-speed estimator (bytes/sec) from monotonic byte totals. */
export class SpeedTracker {
  private lastBytes = 0;
  private lastAt = 0;
  private emaBps: number | null = null;

  sample(downloadedBytes: number, now = Date.now()): number | null {
    if (downloadedBytes <= 0) return null;
    if (this.lastAt === 0) {
      this.lastBytes = downloadedBytes;
      this.lastAt = now;
      return null;
    }
    const dtMs = now - this.lastAt;
    if (dtMs < 150) return this.emaBps !== null ? Math.round(this.emaBps) : null;
    const delta = downloadedBytes - this.lastBytes;
    this.lastBytes = downloadedBytes;
    this.lastAt = now;
    if (delta <= 0) {
      // Decay slowly if stalled so UI doesn't freeze at stale peak speed forever.
      if (this.emaBps !== null && dtMs >= 1_500) {
        this.emaBps *= 0.5;
        if (this.emaBps < 512) this.emaBps = 0;
      }
      return this.emaBps !== null ? Math.round(this.emaBps) : null;
    }
    const instant = (delta * 1000) / dtMs;
    this.emaBps = this.emaBps === null ? instant : this.emaBps * 0.65 + instant * 0.35;
    return Math.round(this.emaBps);
  }
}

const CURL_TABLE_LINE =
  /^\s*(\d{1,3})\s+([0-9.]+[kMG]?)\s+(\d{1,3})\s+([0-9.]+[kMG]?)\s+\d+\s+[0-9.]+[kMG]?\s+([0-9.]+[kMG]?)\s+[0-9.]+[kMG]?\s+\S+\s+\S+\s+\S+\s+([0-9.]+[kMG]?)\s*$/;
const CURL_HASH_BAR = /^#{1,120}\s+(\d{1,3}(?:\.\d+)?)%$/;
const BYTE_PAIR =
  /(\d+(?:\.\d+)?)\s*(GiB|GB|MiB|MB|KiB|KB|kB|B)?\s*(?:\/|\bof\b)\s*(\d+(?:\.\d+)?)\s*(GiB|GB|MiB|MB|KiB|KB|kB|B)\b/i;
const SPEED_TOKEN = /(\d+(?:\.\d+)?)\s*(GiB|GB|MiB|MB|KiB|KB|kB|B)\s*\/\s*s\b/i;
const PERCENT_TOKEN = /(?:^|[\s([:])(\d{1,3}(?:\.\d+)?)%(?:[\s)\],]|$)/;
const PNPM_PROGRESS = /Progress:\s*resolved\s+(\d+),\s*reused\s+(\d+),\s*downloaded\s+(\d+),\s*added\s+(\d+)/i;

function parseCurlToken(raw: string): number | null {
  if (!raw || raw === "0") return 0;
  const m = raw.match(/^(\d+(?:\.\d+)?)([kMG])?$/);
  if (!m?.[1]) return null;
  return parseByteSize(m[1], m[2] ?? "");
}

/**
 * Parses real download / install progress signals from a single terminal output segment
 * (after splitting on `\r` / `\n`). Returns null when the line carries no progress signal.
 */
export function parseCliProgressLine(rawLine: string): SoftwareProgressUpdate | null {
  const line = stripAnsi(rawLine).trim();
  if (!line) return null;

  // 1. Standard curl tabular progress meter
  const curlTable = line.match(CURL_TABLE_LINE);
  if (curlTable) {
    const pct = Math.max(0, Math.min(100, Number.parseInt(curlTable[1] ?? "0", 10)));
    const totalBytes = parseCurlToken(curlTable[2] ?? "");
    const downloadedBytes = parseCurlToken(curlTable[4] ?? "");
    const currSpeed = parseCurlToken(curlTable[6] ?? "");
    const avgSpeed = parseCurlToken(curlTable[5] ?? "");
    const bytesPerSecond = currSpeed && currSpeed > 0 ? currSpeed : avgSpeed;
    return {
      phase: "downloading",
      progress: pct,
      ...(downloadedBytes !== null ? { downloadedBytes } : {}),
      ...(totalBytes !== null && totalBytes > 0 ? { totalBytes } : {}),
      ...(bytesPerSecond !== null && bytesPerSecond > 0 ? { bytesPerSecond } : {}),
    };
  }

  // 2. curl `-#` hash bar (e.g. `######### 42.3%`)
  const curlHash = line.match(CURL_HASH_BAR);
  if (curlHash?.[1]) {
    const pct = Math.max(0, Math.min(100, Math.round(Number.parseFloat(curlHash[1]))));
    return { phase: "downloading", progress: pct };
  }

  // 3. pnpm progress line (`Progress: resolved 42, reused 10, downloaded 18, added 12`)
  const pnpm = line.match(PNPM_PROGRESS);
  if (pnpm) {
    const resolved = Number.parseInt(pnpm[1] ?? "0", 10);
    const reused = Number.parseInt(pnpm[2] ?? "0", 10);
    const downloaded = Number.parseInt(pnpm[3] ?? "0", 10);
    const added = Number.parseInt(pnpm[4] ?? "0", 10);
    const done = Math.min(resolved, reused + downloaded);
    const pct = resolved > 0 ? Math.min(92, Math.round(((done * 0.65 + added * 0.35) / resolved) * 100)) : null;
    return {
      phase: added > 0 && done >= resolved ? "installing" : "downloading",
      stepLabel: `Resolved ${resolved} packages · Downloaded ${downloaded} · Added ${added}`,
      progress: pct,
    };
  }

  // 4. Generic byte pairs (`12.4 MB / 48.2 MB`, `12.4/48.2 MiB`, `512 KB of 2.1 MB`) + speed + percent
  const pair = line.match(BYTE_PAIR);
  const speed = line.match(SPEED_TOKEN);
  const pctMatch = line.match(PERCENT_TOKEN);

  let downloadedBytes: number | null = null;
  let totalBytes: number | null = null;
  if (pair?.[1] && pair[3] && pair[4]) {
    const unitA = pair[2] || pair[4];
    downloadedBytes = parseByteSize(pair[1], unitA);
    totalBytes = parseByteSize(pair[3], pair[4]);
  }
  const bytesPerSecond = speed?.[1] && speed[2] ? parseByteSize(speed[1], speed[2]) : null;
  let progress: number | null = null;
  if (pctMatch?.[1]) {
    const parsedPct = Number.parseFloat(pctMatch[1]);
    if (Number.isFinite(parsedPct) && parsedPct >= 0 && parsedPct <= 100) {
      progress = Math.round(parsedPct);
    }
  } else if (downloadedBytes !== null && totalBytes !== null && totalBytes > 0) {
    progress = Math.max(0, Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)));
  }

  if (downloadedBytes !== null || totalBytes !== null || bytesPerSecond !== null || progress !== null) {
    const isInstalling = /\b(extracting|unpacking|installing|pouring|linking)\b/i.test(line);
    return {
      phase: isInstalling ? "installing" : "downloading",
      ...(progress !== null ? { progress } : {}),
      ...(downloadedBytes !== null ? { downloadedBytes } : {}),
      ...(totalBytes !== null && totalBytes > 0 ? { totalBytes } : {}),
      ...(bytesPerSecond !== null && bytesPerSecond > 0 ? { bytesPerSecond } : {}),
    };
  }

  // 5. Phase transitions from Homebrew / vendor updaters (no fake percent!)
  if (/^(?:==> )?(?:Downloading|Fetching)\b/i.test(line)) {
    return { phase: "downloading", stepLabel: line.replace(/^==>\s*/, "").slice(0, 96) };
  }
  if (/^(?:==> )?(?:Pouring|Extracting|Unpacking|Installing|Upgrading|Linking)\b/i.test(line)) {
    return { phase: "installing", stepLabel: line.replace(/^==>\s*/, "").slice(0, 96) };
  }

  return null;
}

/**
 * Probes an HTTP(S) resource's exact byte size via `Range: bytes=0-0` (cancelling the body
 * immediately). Works reliably on registries like npmjs where `HEAD` omits `Content-Length`.
 */
export async function probeContentLength(url: string, signal: AbortSignal): Promise<number | null> {
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4_500)]);
    const response = await fetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      signal: deadline,
      redirect: "follow",
    });
    const contentRange = response.headers.get("content-range");
    const contentLength = response.headers.get("content-length");
    await response.body?.cancel().catch(() => undefined);
    if (contentRange) {
      const m = contentRange.match(/\/(\d+)\s*$/);
      if (m?.[1]) {
        const total = Number.parseInt(m[1], 10);
        if (Number.isFinite(total) && total > 0) return total;
      }
    }
    if (response.status === 200 && contentLength) {
      const total = Number.parseInt(contentLength, 10);
      if (Number.isFinite(total) && total > 0) return total;
    }
  } catch {
    // Best-effort total size lookup
  }
  return null;
}

function resolveNpmRegistryUrl(env: NodeJS.ProcessEnv): string {
  const candidate = env.npm_config_registry?.trim();
  if (candidate) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:") return parsed.origin + parsed.pathname.replace(/\/+$/, "");
    } catch {
      // fall back to official registry
    }
  }
  return npmRegistry;
}

function isMatchingPlatformDep(depName: string, depSpec: string): boolean {
  const platform = process.platform;
  const arch = process.arch;
  const combined = `${depName} ${depSpec}`.toLowerCase();
  const platformMatch =
    platform === "darwin"
      ? combined.includes("darwin")
      : platform === "win32"
        ? combined.includes("win32") || combined.includes("windows")
        : combined.includes("linux") && !combined.includes("musl");
  if (!platformMatch) return false;
  if (arch === "arm64") return combined.includes("arm64") || combined.includes("aarch64");
  if (arch === "x64")
    return (combined.includes("x64") || combined.includes("x86_64")) && !combined.includes("baseline");
  return false;
}

async function fetchNpmTarballUrl(
  registryBase: string,
  pkgName: string,
  version: string,
  signal: AbortSignal,
): Promise<{ tarball: string | null; optionalDeps: Record<string, string>; hasDependencies: boolean }> {
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4_500)]);
    const response = await fetch(`${registryBase}/${encodeURIComponent(pkgName)}/${encodeURIComponent(version)}`, {
      signal: deadline,
      headers: { Accept: "application/vnd.npm.install-v1+json, application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { tarball: null, optionalDeps: {}, hasDependencies: false };
    }
    const meta = (await response.json()) as {
      dist?: { tarball?: unknown };
      dependencies?: Record<string, unknown>;
      optionalDependencies?: Record<string, unknown>;
    };
    const tarball = typeof meta.dist?.tarball === "string" ? meta.dist.tarball : null;
    const hasDependencies = Boolean(
      meta.dependencies && typeof meta.dependencies === "object" && Object.keys(meta.dependencies).length > 0,
    );
    const optionalDeps: Record<string, string> = {};
    if (meta.optionalDependencies && typeof meta.optionalDependencies === "object") {
      for (const [k, v] of Object.entries(meta.optionalDependencies)) {
        if (typeof v === "string") optionalDeps[k] = v;
      }
    }
    return { tarball, optionalDeps, hasDependencies };
  } catch {
    return { tarball: null, optionalDeps: {}, hasDependencies: false };
  }
}

/**
 * Estimates the exact compressed download byte size for a zero-dependency npm package and its
 * platform-specific optional binary dependency (e.g. `@openai/codex`, `@anthropic-ai/claude-code`).
 * Returns `null` for packages with transitive `dependencies` so the UI never displays a misleading
 * underestimated total that grows mid-download.
 */
export async function resolveNpmPackageDownloadBytes(
  packageName: string,
  version: string | undefined,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<number | null> {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
  let base = resolveNpmRegistryUrl(env);
  let main = await fetchNpmTarballUrl(base, packageName, version || "latest", budget);
  if (!main.tarball && base !== npmRegistry) {
    base = npmRegistry;
    main = await fetchNpmTarballUrl(base, packageName, version || "latest", budget);
  }
  if (main.hasDependencies) return null;
  const urls: string[] = [];
  if (main.tarball) urls.push(main.tarball);

  const companionLookups: Promise<string | null>[] = [];
  for (const [depName, depSpec] of Object.entries(main.optionalDeps)) {
    if (!isMatchingPlatformDep(depName, depSpec)) continue;
    // Handle `npm:@scope/pkg@version` aliases (like Codex) and regular version specs
    const aliasMatch = depSpec.match(/^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/);
    const targetName = aliasMatch?.[1] ?? depName;
    const targetVersion = (aliasMatch?.[2] ?? depSpec).replace(/^[~^=]+/, "");
    companionLookups.push(fetchNpmTarballUrl(base, targetName, targetVersion, budget).then((res) => res.tarball));
  }
  const companions = await Promise.all(companionLookups);
  for (const tb of companions) {
    if (tb && !urls.includes(tb)) urls.push(tb);
  }
  if (urls.length === 0) return null;

  const sizes = await Promise.all(urls.map((url) => probeContentLength(url, budget)));
  let total = 0;
  for (const size of sizes) {
    if (typeof size === "number" && size > 0) total += size;
  }
  return total > 0 ? total : null;
}

async function sumDirectoryBytes(dir: string): Promise<number> {
  let total = 0;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        total += await sumDirectoryBytes(full);
      } else if (entry.isFile()) {
        try {
          total += (await stat(full)).size;
        } catch {
          // temp file renamed or removed mid-scan
        }
      }
    }
  } catch {
    // directory not created yet
  }
  return total;
}

/**
 * Monitors an isolated per-operation npm (`_cacache/tmp` + `_cacache/content-v2`) or Bun cache directory
 * to emit honest live downloaded bytes, speed, and percentage.
 * Never inflates `totalBytes` when observed bytes exceed an underestimate: if observed bytes surpass
 * `estimatedTotalBytes * 1.08`, drops `totalBytes` and `progress` to `null` (indeterminate with live MB + speed).
 */
export function createNpmCacheByteMonitor(
  cacheDir: string,
  estimatedTotalBytes: number | null,
  onUpdate: (update: SoftwareProgressUpdate) => void,
  kind: "npm" | "bun" = "npm",
): { stop: () => void } {
  const tracker = new SpeedTracker();
  let peakBytes = 0;
  let stopped = false;
  let scanning = false;
  let totalReliable = estimatedTotalBytes !== null && estimatedTotalBytes > 0;

  const poll = async () => {
    if (stopped || scanning) return;
    scanning = true;
    try {
      const observed =
        kind === "bun"
          ? await sumDirectoryBytes(cacheDir)
          : await Promise.all([
              sumDirectoryBytes(join(cacheDir, "_cacache", "tmp")),
              sumDirectoryBytes(join(cacheDir, "_cacache", "content-v2")),
            ]).then(([tmpBytes, contentBytes]) => tmpBytes + contentBytes);
      if (stopped) return;
      // Atomic rename from tmp -> content-v2 can momentarily drop tmpBytes before contentBytes updates;
      // keep monotonic peak so reported downloaded MB never jumps backwards.
      if (observed > peakBytes) peakBytes = observed;
      if (peakBytes <= 0) return;

      const bytesPerSecond = tracker.sample(peakBytes);
      if (totalReliable && estimatedTotalBytes !== null && peakBytes > estimatedTotalBytes * 1.08) {
        totalReliable = false;
      }
      const effectiveTotal = totalReliable ? estimatedTotalBytes : null;
      const reportedDownloaded = effectiveTotal !== null ? Math.min(peakBytes, effectiveTotal) : peakBytes;
      const progress =
        effectiveTotal !== null
          ? Math.max(1, Math.min(95, Math.round((reportedDownloaded / effectiveTotal) * 100)))
          : null;

      onUpdate({
        phase: "downloading",
        downloadedBytes: reportedDownloaded,
        totalBytes: effectiveTotal,
        bytesPerSecond,
        progress,
      });
    } finally {
      scanning = false;
    }
  };

  const timer = setInterval(() => {
    void poll();
  }, 200);
  timer.unref?.();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
