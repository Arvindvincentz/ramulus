// Disk-only, zero-process native CLI usage scanner across Claude Code, Codex, Pi, OpenCode, Kilo, MiniMax Code,
// Factory Droid, CodeBuddy, GitHub Copilot CLI, Gemini CLI, Qwen Code, Antigravity, and Grok Build.
// Never spawns external CLIs, never mutates external directories, uses bounded streaming reads,
// and caches parsed per-file telemetry keyed by `(mtimeMs, size)` for fast repeat queries.
import { existsSync } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { UsageQuotaWindow } from "@ramulus/core";
import { parseAgyDirArgs } from "./internal/acp-discovery.ts";
import { nativeAcpDb } from "./internal/acp-session-db.ts";
import { MAX_LINE_BYTES, readJsonlHead, readJsonlTail, streamJsonlLines } from "./internal/bounded-jsonl.ts";
import { arr, type JsonObject, num, obj, parseLine, redact, str } from "./internal/json.ts";
import { stripAnsi } from "./software/progress.ts";

export type NativeUsageSourceId =
  | "claude"
  | "codex"
  | "pi"
  | "opencode"
  | "kilo"
  | "minimax-code"
  | "factory-droid"
  | "codebuddy"
  | "copilot"
  | "gemini"
  | "qwen"
  | "agy"
  | "grok";

export interface NativeUsageRootTarget {
  source: NativeUsageSourceId;
  rootPath: string;
  profileName?: string | null;
}

export interface NativeUsageRecord {
  source: NativeUsageSourceId;
  /** Canonical executor ID (matches Ramulus agent catalog IDs). */
  executor: string;
  /** Native session ID used for deduplication against Ramulus `agents.native_id`. */
  nativeId: string;
  cwd: string | null;
  title: string | null;
  model: string | null;
  timestamp: number;
  /** Normalized TOTAL input tokens (uncached + cacheRead + cacheWrite). */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** Exact provider/CLI-reported USD cost when explicitly present, else `null`. */
  reportedCostUsd: number | null;
}

export interface NativeRateLimitSnapshot {
  executor: string;
  windows: UsageQuotaWindow[];
  ordinaryUsageAllowed: boolean | null;
  spendControlReached: boolean | null;
  updatedAt: number;
}

export interface NativeUsageSourceScanInfo {
  source: NativeUsageSourceId;
  available: boolean;
  truncatedFiles: number;
}

export interface NativeUsageScanResult {
  records: NativeUsageRecord[];
  sources: NativeUsageSourceScanInfo[];
  rateLimits: NativeRateLimitSnapshot[];
}

export interface ReadOnlySqliteQueryRow {
  [key: string]: unknown;
}

export type ReadOnlySqliteRunner = (
  dbPath: string,
  sql: string,
  params?: readonly unknown[],
) => Iterable<ReadOnlySqliteQueryRow> | AsyncIterable<ReadOnlySqliteQueryRow>;

interface CachedFileEntry {
  mtimeMs: number;
  size: number;
  records: NativeUsageRecord[];
  truncated: boolean;
  rateLimit?: NativeRateLimitSnapshot | null;
  /** Row creation times preserve the database's range semantics even when completion times differ. */
  databaseRange?: { sinceMs: number; createdAt: number[] };
}

/** Reusable incremental file cache keyed by absolute file path + `(mtimeMs, size)`. */
export class NativeUsageScanCache {
  readonly #files = new Map<string, { entry: CachedFileEntry; weight: number }>();
  #weight = 0;

  get(filePath: string, mtimeMs: number, size: number): CachedFileEntry | null {
    const hit = this.#files.get(filePath);
    if (!hit) return null;
    if (hit.entry.mtimeMs !== mtimeMs || hit.entry.size !== size) return null;
    this.#files.delete(filePath);
    this.#files.set(filePath, hit);
    return hit.entry;
  }

  set(filePath: string, entry: CachedFileEntry): void {
    const prior = this.#files.get(filePath);
    if (prior) {
      this.#weight -= prior.weight;
      this.#files.delete(filePath);
    }
    const budget = 32 * 1024 * 1024;
    // Estimate object, array-slot and UTF-16 string costs without serializing a second copy.
    let weight = 256 + filePath.length * 2;
    for (const r of entry.records) {
      weight += 256 + 2 * (r.nativeId.length + (r.cwd?.length ?? 0) + (r.model?.length ?? 0) + (r.title?.length ?? 0));
      if (weight > budget) return;
    }
    this.#files.set(filePath, { entry, weight });
    this.#weight += weight;
    while (this.#files.size > 4_000 || this.#weight > budget) {
      const oldest = this.#files.entries().next();
      if (oldest.done) break;
      this.#weight -= oldest.value[1].weight;
      this.#files.delete(oldest.value[0]);
    }
  }

  clear(): void {
    this.#files.clear();
    this.#weight = 0;
  }
}

export interface ScanNativeUsageOptions {
  env?: NodeJS.ProcessEnv;
  /** Optional explicit roots (overrides default discovery; ideal for tests and isolated profiles). */
  roots?: readonly NativeUsageRootTarget[];
  /** Extra roots (e.g. isolated Ramulus `agent_profiles`) merged with default roots. */
  extraRoots?: readonly NativeUsageRootTarget[];
  /** Only scan files modified on or after `sinceMs` (with a 1-day safety margin). */
  sinceMs?: number;
  /** Reusable file-level `(mtimeMs, size)` cache. */
  cache?: NativeUsageScanCache;
  /** Optional read-only SQLite query callback (used for OpenCode `opencode.db`). */
  queryReadOnlySqlite?: ReadOnlySqliteRunner;
  /** Maximum files scanned per native source (newest mtime first). Defaults to 500. */
  maxFilesPerSource?: number;
  signal?: AbortSignal;
}

const IO_CONCURRENCY = 10;
const MAX_FULL_JSONL_BYTES = 16 * 1024 * 1024;
const CODEX_TAIL_BYTES = 2 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_FILES_PER_SOURCE = 1_200;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const CODEX_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu;

function homeDirOf(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

export function resolveDefaultNativeUsageRoots(env: NodeJS.ProcessEnv = process.env): NativeUsageRootTarget[] {
  const home = homeDirOf(env);
  const claudeBase = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  const codexBase = env.CODEX_HOME?.trim() || join(home, ".codex");
  const piBase = env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent");
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  const copilotBase = env.COPILOT_HOME?.trim() || join(home, ".copilot");
  const geminiHome = env.GEMINI_CLI_HOME?.trim();
  const geminiTmpRoot = (() => {
    if (!geminiHome) return join(home, ".gemini", "tmp");
    const nested = join(geminiHome, ".gemini", "tmp");
    if (existsSync(nested)) return nested;
    const direct = join(geminiHome, "tmp");
    return existsSync(direct) ? direct : nested;
  })();
  const qwenBase = env.QWEN_HOME?.trim() || join(home, ".qwen");
  const grokBase = env.GROK_HOME?.trim() || join(home, ".grok");
  const agyBrainRoot = join(parseAgyDirArgs(env).appDataPath, "brain");

  return [
    { source: "claude", rootPath: join(claudeBase, "projects") },
    { source: "codex", rootPath: join(codexBase, "sessions") },
    { source: "pi", rootPath: join(piBase, "sessions") },
    { source: "opencode", rootPath: join(xdgData, "opencode", "opencode.db") },
    { source: "kilo", rootPath: nativeAcpDb("kilo", env) },
    { source: "minimax-code", rootPath: nativeAcpDb("minimax-code", env) },
    { source: "factory-droid", rootPath: join(home, ".factory", "sessions") },
    { source: "codebuddy", rootPath: join(env.CODEBUDDY_CONFIG_DIR || join(home, ".codebuddy"), "projects") },
    { source: "copilot", rootPath: join(copilotBase, "session-state") },
    { source: "gemini", rootPath: geminiTmpRoot },
    { source: "qwen", rootPath: join(qwenBase, "projects") },
    { source: "agy", rootPath: agyBrainRoot },
    { source: "grok", rootPath: join(grokBase, "sessions") },
  ];
}

function cleanTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = redact(stripAnsi(raw).replace(PRIVATE_KEY_RE, "[REDACTED]")).replace(/\s+/gu, " ").trim();
  if (!cleaned) return null;
  return cleaned.length <= 120 ? cleaned : `${cleaned.slice(0, 119)}…`;
}

function parseTs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n);
    }
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? null : Math.trunc(ms);
  }
  return null;
}

function nonNegInt(raw: unknown): number {
  const n = num(raw);
  if (n === null || !Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function posUsd(raw: unknown): number | null {
  const n = num(raw);
  if (n === null || !Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1_000_000) / 1_000_000;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

interface DiscoveredFile {
  filePath: string;
  name: string;
  mtimeMs: number;
  size: number;
}

async function collectFiles(
  rootDir: string,
  predicate: (name: string) => boolean,
  maxDepth: number,
  sinceMs: number,
  signal?: AbortSignal,
): Promise<{ exists: boolean; files: DiscoveredFile[] }> {
  if (!(await pathExists(rootDir))) return { exists: false, files: [] };
  const files: DiscoveredFile[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth < 0 || signal?.aborted) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (signal?.aborted) return;
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth - 1);
      } else if (entry.isFile() && predicate(entry.name)) {
        try {
          const info = await stat(full);
          if (info.size <= 0) continue;
          if (sinceMs > 0 && info.mtimeMs < sinceMs) continue;
          files.push({ filePath: full, name: entry.name, mtimeMs: Math.trunc(info.mtimeMs), size: info.size });
        } catch {
          // ignore disappearing or unreadable file
        }
      }
    }
  };

  await walk(rootDir, maxDepth);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { exists: true, files };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        const item = items[idx];
        if (item !== undefined) results[idx] = await worker(item);
      }
    }),
  );
  return results;
}

function isJsonlFile(name: string): boolean {
  return name.endsWith(".jsonl") && !name.startsWith(".") && !name.includes(".tmp");
}

function extractTextSnippet(content: unknown): string | null {
  if (typeof content === "string") return cleanTitle(content);
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (typeof part === "string" && part.trim()) return cleanTitle(part);
    const b = obj(part);
    const t = str(b.text);
    if (t.trim()) return cleanTitle(t);
  }
  return null;
}

// ── 1. Claude Code JSONL (~/.claude/projects/*/*.jsonl) ──

async function parseClaudeUsageFile(
  file: DiscoveredFile,
  signal?: AbortSignal,
  executor: "claude" | "codebuddy" = "claude",
): Promise<{ records: NativeUsageRecord[]; truncated: boolean }> {
  let sessionId = basename(file.filePath, ".jsonl");
  let cwd: string | null = null;
  let title: string | null = null;

  // Deduplicate streaming assistant updates by message.id (keep final/max token counts per message).
  const byMessageId = new Map<string, NativeUsageRecord>();
  const anonymous: NativeUsageRecord[] = [];

  const scan = await streamJsonlLines(
    file.filePath,
    { maxBytesToScan: MAX_FULL_JSONL_BYTES, maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) },
    (line) => {
      if (!line) return;
      if (
        !line.includes('"usage"') &&
        !(cwd === null && line.includes('"cwd"')) &&
        !(title === null && line.includes('"user"'))
      ) {
        return;
      }
      const entry = parseLine(line);
      if (!entry) return;

      const sid = str(entry.sessionId);
      if (sid) sessionId = sid;
      const entryCwd = str(entry.cwd);
      if (entryCwd && !cwd) cwd = entryCwd;

      const type = str(entry.type);
      if (type === "user" && !title && entry.isSidechain !== true) {
        const msg = obj(entry.message);
        const candidate = extractTextSnippet(msg.content);
        if (candidate && !candidate.startsWith("<")) title = candidate;
        return;
      }

      if (type !== "assistant") return;
      const msg = obj(entry.message);
      const usage = obj(msg.usage);
      if (Object.keys(usage).length === 0) return;

      const rawInput = nonNegInt(usage.input_tokens);
      const cacheRead = nonNegInt(usage.cache_read_input_tokens);
      const cacheWrite = nonNegInt(usage.cache_creation_input_tokens);
      const output = nonNegInt(usage.output_tokens);
      const reasoning = nonNegInt(obj(usage.output_tokens_details).thinking_tokens);
      const inputTokens = rawInput + cacheRead + cacheWrite;
      if (inputTokens === 0 && output === 0) return;

      const ts = parseTs(entry.timestamp) ?? file.mtimeMs;
      const model = str(msg.model) || null;
      const reportedCostUsd = posUsd(entry.costUSD ?? entry.cost_usd ?? entry.total_cost_usd);
      const rec: NativeUsageRecord = {
        source: executor,
        executor,
        nativeId: sessionId,
        cwd,
        title,
        model,
        timestamp: ts,
        inputTokens,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        reportedCostUsd,
      };

      const msgId = str(msg.id);
      if (msgId) {
        const prev = byMessageId.get(msgId);
        if (!prev || rec.outputTokens >= prev.outputTokens || rec.inputTokens >= prev.inputTokens) {
          byMessageId.set(msgId, {
            ...rec,
            reportedCostUsd: rec.reportedCostUsd ?? prev?.reportedCostUsd ?? null,
          });
        }
      } else {
        anonymous.push(rec);
      }
    },
  );

  const records = [...byMessageId.values(), ...anonymous].map((r) => ({
    ...r,
    nativeId: sessionId,
    cwd: r.cwd ?? cwd,
    title: r.title ?? title,
  }));
  return { records, truncated: scan.truncated };
}

// ── 2. Codex JSONL (~/.codex/sessions/YYYY/MM/DD/*.jsonl) ──

function parseCodexRateLimitObj(raw: unknown, ts: number): NativeRateLimitSnapshot | null {
  const rl = obj(raw);
  if (Object.keys(rl).length === 0) return null;
  const windows: UsageQuotaWindow[] = [];
  const push = (id: string, fallback: string, val: unknown) => {
    const w = obj(val);
    const used = num(w.used_percent ?? w.usedPercent);
    if (used === null) return;
    const mins = num(w.window_minutes ?? w.windowDurationMins);
    const label =
      mins === 300
        ? "5-hour window"
        : mins === 1440
          ? "24-hour window"
          : mins === 10080
            ? "7-day window"
            : mins === 43200
              ? "30-day window"
              : mins && mins >= 1440 && mins % 1440 === 0
                ? `${Math.round(mins / 1440)}-day window`
                : mins
                  ? `${Math.round(mins / 60)}-hour window`
                  : fallback;
    const resetsRaw = num(w.resets_at ?? w.resetsAt);
    const resetsAt =
      resetsRaw !== null && resetsRaw > 0
        ? resetsRaw < 1e12
          ? Math.trunc(resetsRaw * 1000)
          : Math.trunc(resetsRaw)
        : null;
    windows.push({
      id,
      label,
      group: null,
      usedPercent: Math.max(0, Math.min(100, used)),
      resetsAt,
      displayValue: null,
      textOnly: false,
    });
  };
  push("primary", "Primary window", rl.primary);
  push("secondary", "Weekly window", rl.secondary);
  if (windows.length === 0) return null;
  const credits = obj(rl.credits);
  const unlimited = credits.unlimited === true;
  const hasCredits = typeof credits.has_credits === "boolean" ? credits.has_credits : null;
  const anyFull = windows.some((w) => w.usedPercent >= 100);
  const ordinaryUsageAllowed = typeof rl.allowed === "boolean" ? rl.allowed : unlimited || !anyFull;
  const spendControlReached =
    typeof rl.spend_control_reached === "boolean" ? rl.spend_control_reached : hasCredits === false && anyFull;
  return {
    executor: "codex",
    windows,
    ordinaryUsageAllowed,
    spendControlReached,
    updatedAt: ts,
  };
}

async function parseCodexUsageFile(
  file: DiscoveredFile,
  signal?: AbortSignal,
): Promise<{ records: NativeUsageRecord[]; truncated: boolean; rateLimit: NativeRateLimitSnapshot | null }> {
  const uuidMatch = CODEX_UUID_RE.exec(file.name);
  let sessionId = uuidMatch?.[1] ?? basename(file.filePath, ".jsonl");
  let cwd: string | null = null;
  let model: string | null = null;
  let title: string | null = null;
  let latestRateLimit: NativeRateLimitSnapshot | null = null;

  const inspectMeta = (entry: JsonObject): void => {
    const type = str(entry.type);
    const payload = obj(entry.payload);
    if (type === "session_meta") {
      const id = str(payload.id) || str(payload.session_id);
      if (id) sessionId = id;
      const c = str(payload.cwd);
      if (c) cwd = c;
    } else if (type === "turn_context") {
      const m = str(payload.model);
      if (m) model = m;
      const c = str(payload.cwd);
      if (c && !cwd) cwd = c;
    } else if (!title && type === "event_msg" && str(payload.type) === "user_message") {
      const txt = cleanTitle(str(payload.message) || str(payload.text));
      if (txt && !txt.startsWith("#")) title = txt;
    }
  };

  // Large Codex logs (> 16 MiB): fast O(1) head + tail scan using cumulative `total_token_usage`.
  if (file.size > MAX_FULL_JSONL_BYTES) {
    const [head, tail] = await Promise.all([
      readJsonlHead(file.filePath, HEAD_BYTES, { maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) }),
      readJsonlTail(file.filePath, CODEX_TAIL_BYTES, { maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) }),
    ]);
    for (const line of head.lines) {
      const entry = parseLine(line);
      if (entry) inspectMeta(entry);
    }
    let lastTotal: JsonObject | null = null;
    let lastTs = file.mtimeMs;
    for (const line of tail.lines) {
      const entry = parseLine(line);
      if (!entry) continue;
      inspectMeta(entry);
      if (str(entry.type) === "event_msg") {
        const payload = obj(entry.payload);
        if (str(payload.type) === "token_count") {
          const ts = parseTs(payload.timestamp) ?? parseTs(entry.timestamp) ?? file.mtimeMs;
          const rl = parseCodexRateLimitObj(payload.rate_limits, ts);
          if (rl) latestRateLimit = rl;
          const info = obj(payload.info);
          const total = obj(info.total_token_usage);
          if (Object.keys(total).length > 0) {
            lastTotal = total;
            lastTs = ts;
          }
        }
      }
    }
    if (!lastTotal) return { records: [], truncated: true, rateLimit: latestRateLimit };
    const inputTokens = nonNegInt(lastTotal.input_tokens);
    const outputTokens = nonNegInt(lastTotal.output_tokens);
    const cacheReadTokens = nonNegInt(lastTotal.cached_input_tokens);
    const cacheWriteTokens = nonNegInt(lastTotal.cache_write_input_tokens);
    const reasoningTokens = nonNegInt(lastTotal.reasoning_output_tokens);
    if (inputTokens === 0 && outputTokens === 0) {
      return { records: [], truncated: true, rateLimit: latestRateLimit };
    }
    return {
      records: [
        {
          source: "codex",
          executor: "codex",
          nativeId: sessionId,
          cwd,
          title,
          model,
          timestamp: lastTs,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
          reportedCostUsd: null,
        },
      ],
      truncated: true,
      rateLimit: latestRateLimit,
    };
  }

  // Standard files (<= 16 MiB): stream every `token_count` event and deduplicate by advancing `total_tokens`.
  const records: NativeUsageRecord[] = [];
  let prevTotal = {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
  let sawTotal = false;

  const scan = await streamJsonlLines(
    file.filePath,
    { maxBytesToScan: MAX_FULL_JSONL_BYTES, maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) },
    (line) => {
      if (!line) return;
      if (
        !line.includes('"token_count"') &&
        !line.includes('"session_meta"') &&
        !line.includes('"turn_context"') &&
        !(title === null && line.includes('"user_message"'))
      ) {
        return;
      }
      const entry = parseLine(line);
      if (!entry) return;
      inspectMeta(entry);

      if (str(entry.type) !== "event_msg") return;
      const payload = obj(entry.payload);
      if (str(payload.type) !== "token_count") return;
      const ts = parseTs(payload.timestamp) ?? parseTs(entry.timestamp) ?? file.mtimeMs;
      const rl = parseCodexRateLimitObj(payload.rate_limits, ts);
      if (rl) latestRateLimit = rl;

      const info = obj(payload.info);
      const total = obj(info.total_token_usage);
      const last = obj(info.last_token_usage);

      const curTotalTokens = nonNegInt(total.total_tokens);
      if (curTotalTokens > 0) {
        if (sawTotal && curTotalTokens <= prevTotal.totalTokens) return;
        const curInput = nonNegInt(total.input_tokens);
        const curOutput = nonNegInt(total.output_tokens);
        const curCacheRead = nonNegInt(total.cached_input_tokens);
        const curCacheWrite = nonNegInt(total.cache_write_input_tokens);
        const curReasoning = nonNegInt(total.reasoning_output_tokens);

        const dInput = sawTotal ? Math.max(0, curInput - prevTotal.inputTokens) : curInput;
        const dOutput = sawTotal ? Math.max(0, curOutput - prevTotal.outputTokens) : curOutput;
        const dCacheRead = sawTotal ? Math.max(0, curCacheRead - prevTotal.cacheReadTokens) : curCacheRead;
        const dCacheWrite = sawTotal ? Math.max(0, curCacheWrite - prevTotal.cacheWriteTokens) : curCacheWrite;
        const dReasoning = sawTotal ? Math.max(0, curReasoning - prevTotal.reasoningTokens) : curReasoning;

        prevTotal = {
          totalTokens: curTotalTokens,
          inputTokens: curInput,
          outputTokens: curOutput,
          cacheReadTokens: curCacheRead,
          cacheWriteTokens: curCacheWrite,
          reasoningTokens: curReasoning,
        };
        sawTotal = true;

        if (dInput === 0 && dOutput === 0) return;
        records.push({
          source: "codex",
          executor: "codex",
          nativeId: sessionId,
          cwd,
          title,
          model,
          timestamp: ts,
          inputTokens: dInput,
          outputTokens: dOutput,
          cacheReadTokens: Math.min(dInput, dCacheRead),
          cacheWriteTokens: Math.min(dInput, dCacheWrite),
          reasoningTokens: dReasoning,
          reportedCostUsd: null,
        });
        return;
      }

      if (Object.keys(last).length > 0) {
        const inputTokens = nonNegInt(last.input_tokens);
        const outputTokens = nonNegInt(last.output_tokens);
        if (inputTokens === 0 && outputTokens === 0) return;
        records.push({
          source: "codex",
          executor: "codex",
          nativeId: sessionId,
          cwd,
          title,
          model,
          timestamp: ts,
          inputTokens,
          outputTokens,
          cacheReadTokens: nonNegInt(last.cached_input_tokens),
          cacheWriteTokens: nonNegInt(last.cache_write_input_tokens),
          reasoningTokens: nonNegInt(last.reasoning_output_tokens),
          reportedCostUsd: null,
        });
      }
    },
  );

  return {
    records: records.map((r) => ({ ...r, nativeId: sessionId, cwd: r.cwd ?? cwd, title: r.title ?? title })),
    truncated: scan.truncated,
    rateLimit: latestRateLimit,
  };
}

// ── 3. Pi JSONL (~/.pi/agent/sessions/*/*.jsonl) ──

async function parsePiUsageFile(
  file: DiscoveredFile,
  signal?: AbortSignal,
): Promise<{ records: NativeUsageRecord[]; truncated: boolean }> {
  let sessionId = basename(file.filePath, ".jsonl");
  let cwd: string | null = null;
  let title: string | null = null;
  let currentModel: string | null = null;
  const records: NativeUsageRecord[] = [];

  const scan = await streamJsonlLines(
    file.filePath,
    { maxBytesToScan: MAX_FULL_JSONL_BYTES, maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) },
    (line) => {
      if (!line) return;
      if (
        !line.includes('"usage"') &&
        !line.includes('"session"') &&
        !line.includes('"model_change"') &&
        !(title === null && line.includes('"user"'))
      ) {
        return;
      }
      const entry = parseLine(line);
      if (!entry) return;
      const type = str(entry.type);

      if (type === "session") {
        const id = str(entry.id);
        if (id) sessionId = id;
        const c = str(entry.cwd);
        if (c) cwd = c;
        return;
      }
      if (type === "session_info") {
        const name = cleanTitle(str(entry.name) || str(entry.title));
        if (name) title = name;
        return;
      }
      if (type === "model_change") {
        const provider = str(entry.provider);
        const modelId = str(entry.modelId);
        if (modelId) currentModel = provider ? `${provider}/${modelId}` : modelId;
        return;
      }
      if (type !== "message") return;
      const msg = obj(entry.message);
      const role = str(msg.role);
      if (role === "user" && !title) {
        title = extractTextSnippet(msg.content);
        return;
      }
      if (role !== "assistant") return;

      const provider = str(msg.provider);
      const modelId = str(msg.model);
      if (modelId) {
        currentModel = provider && !modelId.includes("/") ? `${provider}/${modelId}` : modelId;
      }
      const usage = obj(msg.usage);
      if (Object.keys(usage).length === 0) return;

      const rawInput = nonNegInt(usage.input);
      const cacheRead = nonNegInt(usage.cacheRead);
      const cacheWrite = nonNegInt(usage.cacheWrite);
      const output = nonNegInt(usage.output);
      const reasoning = nonNegInt(usage.reasoning);
      const inputTokens = rawInput + cacheRead + cacheWrite;
      if (inputTokens === 0 && output === 0) return;

      const costObj = obj(usage.cost);
      const reportedCostUsd = posUsd(costObj.total);
      const ts = parseTs(msg.timestamp) ?? parseTs(entry.timestamp) ?? file.mtimeMs;

      records.push({
        source: "pi",
        executor: "pi",
        nativeId: sessionId,
        cwd,
        title,
        model: currentModel,
        timestamp: ts,
        inputTokens,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        reportedCostUsd,
      });
    },
  );

  return {
    records: records.map((r) => ({ ...r, nativeId: sessionId, cwd: r.cwd ?? cwd, title: r.title ?? title })),
    truncated: scan.truncated,
  };
}

// ── 4. GitHub Copilot CLI (~/.copilot/session-state/*/events.jsonl) ──

async function parseCopilotUsageFile(
  file: DiscoveredFile,
  signal?: AbortSignal,
): Promise<{ records: NativeUsageRecord[]; truncated: boolean }> {
  let sessionId = basename(join(file.filePath, ".."));
  let cwd: string | null = null;
  let title: string | null = null;
  let currentModel: string | null = null;
  const records: NativeUsageRecord[] = [];

  const scan = await streamJsonlLines(
    file.filePath,
    { maxBytesToScan: MAX_FULL_JSONL_BYTES, maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) },
    (line) => {
      if (!line) return;
      if (
        !line.includes('"session.usage_record"') &&
        !line.includes('"session.start"') &&
        !line.includes('"session.model_change"') &&
        !(title === null && line.includes('"user.message"'))
      ) {
        return;
      }
      const entry = parseLine(line);
      if (!entry) return;
      const type = str(entry.type);
      const data = obj(entry.data);

      if (type === "session.start") {
        const sid = str(data.sessionId);
        if (sid) sessionId = sid;
        const ctx = obj(data.context);
        const c = str(ctx.cwd) || str(data.cwd);
        if (c) cwd = c;
        return;
      }
      if (type === "session.model_change") {
        const m = str(data.model) || str(data.newModel);
        if (m) currentModel = m;
        return;
      }
      if (type === "user.message" && !title) {
        title = cleanTitle(str(data.content) || str(data.transformedContent));
        return;
      }
      if (type !== "session.usage_record") return;

      const u = Object.keys(obj(data.usage)).length > 0 ? obj(data.usage) : data;
      const rawInput = nonNegInt(u.inputTokens);
      const output = nonNegInt(u.outputTokens);
      const cacheRead = nonNegInt(u.cacheReadTokens);
      const cacheWrite = nonNegInt(u.cacheWriteTokens);
      const reasoning = nonNegInt(u.reasoningTokens);
      const inputTokens = cacheRead + cacheWrite > rawInput ? rawInput + cacheRead + cacheWrite : rawInput;
      if (inputTokens === 0 && output === 0) return;

      const model = str(u.model) || str(u.modelDisplayName) || currentModel;
      const reportedCostUsd = posUsd(u.cost);
      const ts = parseTs(entry.timestamp) ?? file.mtimeMs;

      records.push({
        source: "copilot",
        executor: "copilot",
        nativeId: sessionId,
        cwd,
        title,
        model,
        timestamp: ts,
        inputTokens,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        reportedCostUsd,
      });
    },
  );

  return {
    records: records.map((r) => ({ ...r, nativeId: sessionId, cwd: r.cwd ?? cwd, title: r.title ?? title })),
    truncated: scan.truncated,
  };
}

/** A Droid settings file is a cumulative session snapshot. Never sum its transcript deltas too. */
async function parseDroidUsageFile(
  file: DiscoveredFile,
  signal?: AbortSignal,
): Promise<{ records: NativeUsageRecord[]; truncated: boolean }> {
  if (file.size > MAX_JSON_FILE_BYTES) return { records: [], truncated: true };
  const doc = obj(JSON.parse(await readFile(file.filePath, "utf8")));
  const totals = obj(doc.tokenUsage);
  const cacheReadTokens = nonNegInt(totals.cacheReadTokens);
  const cacheWriteTokens = nonNegInt(totals.cacheCreationTokens);
  const inputTokens = nonNegInt(totals.inputTokens) + cacheReadTokens + cacheWriteTokens;
  const outputTokens = nonNegInt(totals.outputTokens);
  const nativeId = basename(file.filePath, ".settings.json");
  if (!nativeId || (!inputTokens && !outputTokens)) return { records: [], truncated: false };
  const transcript = join(dirname(file.filePath), `${nativeId}.jsonl`);
  const head = await readJsonlHead(transcript, HEAD_BYTES, signal ? { signal } : {}).catch(() => null);
  const start = head?.lines.map(parseLine).find((r) => r?.type === "session_start");
  return {
    records: [
      {
        source: "factory-droid",
        executor: "factory-droid",
        nativeId,
        cwd: str(start?.cwd) || null,
        title: cleanTitle(str(start?.title)) || null,
        model: str(doc.model) || str(doc.modelId) || null,
        timestamp: parseTs(doc.providerLockTimestamp) ?? file.mtimeMs,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens: nonNegInt(totals.thinkingTokens),
        reportedCostUsd: null,
      },
    ],
    truncated: false,
  };
}

// Gemini JSONL uses snapshots, message IDs and incremental replacement/rewind records.
// Keep only the usage fields and the first short user text for previews, never the complete tool payloads.
async function readGeminiUsageStream(file: DiscoveredFile, signal?: AbortSignal) {
  const meta: JsonObject = {};
  const records = new Map<string, JsonObject>();
  let anonymous = 0;
  const accept = (entry: unknown) => {
    const m = obj(entry);
    const id = str(m.id) || `anonymous-${anonymous++}`;
    const prior = records.get(id);
    const type = str(m.type) || str(m.role) || str(prior?.type);
    if (!type) return;
    records.set(id, {
      type,
      timestamp: m.timestamp ?? prior?.timestamp,
      model: m.model ?? prior?.model,
      tokens: m.tokens ?? m.usageMetadata ?? prior?.tokens,
      ...(type === "user" ? { content: extractTextSnippet(m.content) ?? prior?.content } : {}),
    });
  };
  const scan = await streamJsonlLines(
    file.filePath,
    { maxBytesToScan: MAX_FULL_JSONL_BYTES, maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) },
    (line) => {
      const row = parseLine(line);
      if (!row) return;
      if (typeof row.$rewindTo === "string") {
        if (!records.has(row.$rewindTo)) records.clear();
        let drop = false;
        for (const k of records.keys()) {
          if (k === row.$rewindTo) drop = true;
          if (drop) records.delete(k);
        }
        return;
      }
      if (row.$patch) {
        const patch = obj(row.$patch);
        if (patch.id) accept(patch);
        for (const update of arr(patch.updates)) accept(update);
        for (const id of arr(patch.removeIds)) records.delete(str(id));
        return;
      }
      const event = obj(row.$set ?? row);
      for (const k of ["sessionId", "cwd", "projectRoot", "directories", "lastUpdated"])
        if (event[k] !== undefined) meta[k] = event[k];
      if (Array.isArray(event.messages)) {
        records.clear();
        for (const message of event.messages) accept(message);
      } else if (event.id && event.type) accept(event);
    },
  );
  return { parsed: { ...meta, messages: [...records.values()] }, truncated: scan.truncated };
}

// ── 5. Gemini CLI (~/.gemini/tmp/*/chats/session-*.json[l]) ──

async function parseGeminiUsageFile(
  file: DiscoveredFile,
  signal?: AbortSignal,
): Promise<{ records: NativeUsageRecord[]; truncated: boolean }> {
  if (file.size > MAX_JSON_FILE_BYTES) return { records: [], truncated: true };
  let parsed: JsonObject;
  if (file.name.endsWith(".jsonl")) {
    const stream = await readGeminiUsageStream(file, signal);
    if (stream.truncated) return { records: [], truncated: true };
    parsed = stream.parsed;
  } else
    try {
      const raw = await readFile(file.filePath, "utf8");
      const json = JSON.parse(raw) as unknown;
      if (!json || typeof json !== "object" || Array.isArray(json)) return { records: [], truncated: false };
      parsed = json as JsonObject;
    } catch {
      return { records: [], truncated: false };
    }
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  if (messages.length === 0) return { records: [], truncated: false };

  const sessionId = str(parsed.sessionId) || basename(file.filePath).replace(/\.jsonl?$/, "");
  const cwd = str(parsed.cwd) || str(parsed.projectRoot) || str(arr(parsed.directories)[0]) || null;
  let title: string | null = null;
  const records: NativeUsageRecord[] = [];

  for (const rawMsg of messages) {
    const m = obj(rawMsg);
    if (!title && (str(m.type) === "user" || str(m.role) === "user")) {
      title = extractTextSnippet(m.content);
    }
    const tokens = obj(m.tokens ?? m.usageMetadata);
    if (Object.keys(tokens).length === 0) continue;

    const inputTokens = nonNegInt(tokens.input ?? tokens.promptTokenCount);
    const outputTokens = nonNegInt(tokens.output ?? tokens.candidatesTokenCount);
    const cacheReadTokens = nonNegInt(tokens.cached ?? tokens.cachedContentTokenCount);
    const reasoningTokens = nonNegInt(tokens.thoughts ?? tokens.thoughtsTokenCount);
    if (inputTokens === 0 && outputTokens === 0) continue;

    const ts = parseTs(m.timestamp) ?? parseTs(parsed.lastUpdated) ?? file.mtimeMs;
    records.push({
      source: "gemini",
      executor: "gemini",
      nativeId: sessionId,
      cwd,
      title,
      model: str(m.model) || str(parsed.model) || null,
      timestamp: ts,
      inputTokens,
      outputTokens,
      cacheReadTokens: Math.min(inputTokens, cacheReadTokens),
      cacheWriteTokens: 0,
      reasoningTokens,
      reportedCostUsd: null,
    });
  }

  return {
    records: records.map((r) => ({ ...r, title: r.title ?? title })),
    truncated: false,
  };
}

// ── 6. Qwen Code (~/.qwen/projects/*/*.jsonl) ──

async function parseQwenUsageFile(
  file: DiscoveredFile,
  signal?: AbortSignal,
): Promise<{ records: NativeUsageRecord[]; truncated: boolean }> {
  let sessionId = basename(file.filePath, ".jsonl");
  let cwd: string | null = null;
  let title: string | null = null;
  const records: NativeUsageRecord[] = [];

  const scan = await streamJsonlLines(
    file.filePath,
    { maxBytesToScan: MAX_FULL_JSONL_BYTES, maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) },
    (line) => {
      if (!line) return;
      if (
        !line.includes('"usageMetadata"') &&
        !(cwd === null && line.includes('"cwd"')) &&
        !(title === null && line.includes('"user"'))
      ) {
        return;
      }
      const entry = parseLine(line);
      if (!entry) return;
      const sid = str(entry.sessionId);
      if (sid) sessionId = sid;
      const c = str(entry.cwd);
      if (c && !cwd) cwd = c;

      const type = str(entry.type);
      if (type === "user" && !title) {
        const msg = obj(entry.message);
        title = extractTextSnippet(msg.parts ?? msg.content);
        return;
      }
      if (type !== "assistant") return;

      const u = obj(entry.usageMetadata);
      if (Object.keys(u).length === 0) return;
      const inputTokens = nonNegInt(u.promptTokenCount);
      const outputTokens = nonNegInt(u.candidatesTokenCount);
      const cacheReadTokens = nonNegInt(u.cachedContentTokenCount);
      const reasoningTokens = nonNegInt(u.thoughtsTokenCount);
      if (inputTokens === 0 && outputTokens === 0) return;

      const ts = parseTs(entry.timestamp) ?? file.mtimeMs;
      records.push({
        source: "qwen",
        executor: "qwen-code",
        nativeId: sessionId,
        cwd,
        title,
        model: str(entry.model) || null,
        timestamp: ts,
        inputTokens,
        outputTokens,
        cacheReadTokens: Math.min(inputTokens, cacheReadTokens),
        cacheWriteTokens: 0,
        reasoningTokens,
        reportedCostUsd: null,
      });
    },
  );

  return {
    records: records.map((r) => ({ ...r, nativeId: sessionId, cwd: r.cwd ?? cwd, title: r.title ?? title })),
    truncated: scan.truncated,
  };
}

// ── 7. OpenCode (~/.local/share/opencode/opencode.db) ──

async function parseUsageDb(
  source: "opencode" | "kilo" | "minimax-code",
  dbPath: string,
  sinceMs: number,
  cache: NativeUsageScanCache | undefined,
  queryReadOnlySqlite: ReadOnlySqliteRunner | undefined,
): Promise<{ available: boolean; records: NativeUsageRecord[] }> {
  if (!queryReadOnlySqlite) return { available: false, records: [] };
  let info: import("node:fs").Stats;
  try {
    info = await stat(dbPath);
    if (!info.isFile() || info.size <= 0) return { available: false, records: [] };
  } catch {
    return { available: false, records: [] };
  }

  // Also fold WAL mtime if present so live OpenCode writes bust the cache cleanly.
  let effectiveMtime = Math.trunc(info.mtimeMs);
  let effectiveSize = info.size;
  try {
    const wal = await stat(`${dbPath}-wal`);
    effectiveMtime = Math.max(effectiveMtime, Math.trunc(wal.mtimeMs));
    effectiveSize += wal.size;
  } catch {
    // no WAL file
  }

  const cacheKey = `${source}:${dbPath}`;
  const cached = cache?.get(cacheKey, effectiveMtime, effectiveSize);
  if (cached?.databaseRange && cached.databaseRange.sinceMs <= sinceMs) {
    const first = cached.databaseRange.createdAt.findIndex((time) => time >= sinceMs);
    return { available: true, records: first < 0 ? [] : first === 0 ? cached.records : cached.records.slice(first) };
  }

  try {
    // Kilo clones message IDs on fork but keeps the original generation times. A message
    // older than its containing session was inherited and must not be billed a second time.
    const generatedHere = source === "kilo" ? "AND (s.time_created IS NULL OR m.time_created >= s.time_created)" : "";
    const rows = queryReadOnlySqlite(
      dbPath,
      source === "minimax-code"
        ? `SELECT u.session_id, u.ts AS time_created, s.workspace_dir AS directory, s.title,
         json_object('role','assistant','modelID',u.model,'cost',u.cost_usd,
          'tokens',json_object('input',u.input_tokens,'output',u.output_tokens,'reasoning',u.reasoning_tokens,
            'cache',json_object('read',u.cache_read_tokens,'write',u.cache_write_tokens))) AS data
       FROM local_runtime_token_usage u
       LEFT JOIN local_runtime_sessions s ON s.session_id=u.session_id
       WHERE u.ts >= ? ORDER BY u.ts ASC, u.id ASC`
        : `SELECT m.session_id, m.time_created,
              json_object('role', 'assistant', 'providerID', json_extract(m.data, '$.providerID'),
                          'modelID', json_extract(m.data, '$.modelID'), 'tokens', json_extract(m.data, '$.tokens'),
                          'time', json_extract(m.data, '$.time'), 'cost', json_extract(m.data, '$.cost')) AS data,
              s.directory, s.title
       FROM message m
       LEFT JOIN session s ON s.id = m.session_id
       WHERE m.time_created >= ? ${generatedHere} AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END = 'assistant'
       ORDER BY m.time_created ASC`,
      [sinceMs],
    );
    const records: NativeUsageRecord[] = [];
    const createdAt: number[] = [];
    for await (const row of rows) {
      const rawData = typeof row.data === "string" ? row.data : null;
      if (!rawData?.includes('"tokens"')) continue;
      const parsed = parseLine(rawData);
      if (!parsed || str(parsed.role) !== "assistant") continue;
      const tokens = obj(parsed.tokens);
      const cacheObj = obj(tokens.cache);
      const rawInput = nonNegInt(tokens.input);
      const cacheRead = nonNegInt(cacheObj.read);
      const cacheWrite = nonNegInt(cacheObj.write);
      const output = nonNegInt(tokens.output);
      const reasoning = nonNegInt(tokens.reasoning);
      const inputTokens = rawInput + cacheRead + cacheWrite;
      if (inputTokens === 0 && output === 0) continue;

      const providerId = str(parsed.providerID);
      const modelId = str(parsed.modelID);
      const model = modelId ? (providerId && !modelId.includes("/") ? `${providerId}/${modelId}` : modelId) : null;
      const timeObj = obj(parsed.time);
      const ts = parseTs(timeObj.completed) ?? parseTs(timeObj.created) ?? parseTs(row.time_created) ?? effectiveMtime;
      const reportedCostUsd = posUsd(parsed.cost);
      const nativeId = str(row.session_id) || source;
      const cwd = typeof row.directory === "string" && row.directory.trim() ? row.directory.trim() : null;
      const title = typeof row.title === "string" ? cleanTitle(row.title) : null;

      createdAt.push(Number(row.time_created));
      records.push({
        source,
        executor: source,
        nativeId,
        cwd,
        title,
        model,
        timestamp: ts,
        inputTokens,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        reportedCostUsd,
      });
    }
    cache?.set(cacheKey, {
      mtimeMs: effectiveMtime,
      size: effectiveSize,
      records,
      truncated: false,
      databaseRange: { sinceMs, createdAt },
    });
    return { available: true, records };
  } catch {
    return { available: true, records: [] };
  }
}

// ── 8. Antigravity (`agy`) (~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl) ──

interface AgySessionMeta {
  title: string | null;
  cwd: string | null;
}

interface DiscoveredAgyTranscript extends DiscoveredFile {
  nativeId: string;
  brainRoot: string;
}

function parseAgyWorkspaceUri(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  let firstUri: string | null = null;
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        const hit = parsed.find((v): v is string => typeof v === "string" && v.trim().length > 0);
        if (hit) firstUri = hit.trim();
      }
    } catch {
      return null;
    }
  } else {
    firstUri = trimmed;
  }
  if (!firstUri) return null;
  if (firstUri.startsWith("file://")) {
    try {
      return fileURLToPath(firstUri);
    } catch {
      return null;
    }
  }
  return firstUri;
}

function extractAgyUserRequestSnippet(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(raw);
  return cleanTitle(match?.[1] ?? raw);
}

async function loadAgySummaryMeta(
  brainRoot: string,
  queryReadOnlySqlite: ReadOnlySqliteRunner | undefined,
): Promise<Map<string, AgySessionMeta>> {
  const map = new Map<string, AgySessionMeta>();
  if (!queryReadOnlySqlite) return map;
  const dbPath = join(dirname(brainRoot), "conversation_summaries.db");
  try {
    const info = await stat(dbPath);
    if (!info.isFile() || info.size <= 0) return map;
  } catch {
    return map;
  }
  try {
    const rows = queryReadOnlySqlite(
      dbPath,
      "SELECT conversation_id, title, workspace_uris FROM conversation_summaries",
    );
    for await (const row of rows) {
      const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
      if (!id) continue;
      const title = typeof row.title === "string" ? cleanTitle(row.title) : null;
      const cwd = parseAgyWorkspaceUri(row.workspace_uris);
      if (title || cwd) map.set(id, { title, cwd });
    }
  } catch {
    // Ignore locked/incompatible DB; transcript files still provide full token usage & fallback titles.
  }
  return map;
}

async function collectAgyTranscripts(
  brainRoot: string,
  sinceMs: number,
  signal?: AbortSignal,
): Promise<{ exists: boolean; files: DiscoveredAgyTranscript[] }> {
  if (!(await pathExists(brainRoot))) return { exists: false, files: [] };
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(brainRoot, { withFileTypes: true });
  } catch {
    return { exists: true, files: [] };
  }
  const dirNames = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  const found = await mapWithConcurrency(dirNames, IO_CONCURRENCY, async (nativeId) => {
    if (signal?.aborted) return null;
    const filePath = join(brainRoot, nativeId, ".system_generated", "logs", "transcript.jsonl");
    try {
      const info = await stat(filePath);
      if (!info.isFile() || info.size <= 0) return null;
      if (sinceMs > 0 && info.mtimeMs < sinceMs) return null;
      return {
        filePath,
        name: "transcript.jsonl",
        mtimeMs: Math.trunc(info.mtimeMs),
        size: info.size,
        nativeId,
        brainRoot,
      } satisfies DiscoveredAgyTranscript;
    } catch {
      return null;
    }
  });
  const files = found.filter((f): f is DiscoveredAgyTranscript => f !== null);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { exists: true, files };
}

async function parseAgyUsageFile(
  file: DiscoveredAgyTranscript,
  signal?: AbortSignal,
): Promise<{ records: NativeUsageRecord[]; truncated: boolean }> {
  let title: string | null = null;
  const records: NativeUsageRecord[] = [];

  const scan = await streamJsonlLines(
    file.filePath,
    { maxBytesToScan: MAX_FULL_JSONL_BYTES, maxLineBytes: MAX_LINE_BYTES, ...(signal ? { signal } : {}) },
    (line) => {
      if (!line) return;
      const hasTokens =
        line.includes('"input_tokens"') || line.includes('"output_tokens"') || line.includes('"cache_read_tokens"');
      if (!hasTokens && !(title === null && line.includes('"USER_EXPLICIT"'))) {
        return;
      }
      const entry = parseLine(line);
      if (!entry) return;

      if (
        !title &&
        str(entry.source).toUpperCase() === "USER_EXPLICIT" &&
        str(entry.type).toUpperCase() === "USER_INPUT"
      ) {
        title = extractAgyUserRequestSnippet(entry.content);
        if (!hasTokens) return;
      }
      if (!hasTokens) return;

      // Antigravity transcript `input_tokens` is uncached input; normalize to total input (`uncached + cacheRead + cacheWrite`).
      const rawInput = nonNegInt(entry.input_tokens);
      const cacheRead = nonNegInt(entry.cache_read_tokens);
      const cacheWrite = nonNegInt(entry.cache_write_tokens);
      const output = nonNegInt(entry.output_tokens);
      const reasoning = nonNegInt(entry.thought_tokens ?? entry.reasoning_tokens);
      const inputTokens = rawInput + cacheRead + cacheWrite;
      if (inputTokens === 0 && output === 0) return;

      const ts = parseTs(entry.created_at) ?? file.mtimeMs;
      const model = str(entry.model) || null;
      records.push({
        source: "agy",
        executor: "agy",
        nativeId: file.nativeId,
        cwd: null,
        title,
        model,
        timestamp: ts,
        inputTokens,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        reportedCostUsd: null,
      });
    },
  );

  return {
    records: records.map((r) => ({ ...r, title: r.title ?? title })),
    truncated: scan.truncated,
  };
}

// ── 9. Grok Build (`~/.grok/sessions/<encoded-cwd>/<session-id>/usage.json`) ──

async function parseGrokUsageFile(file: DiscoveredFile): Promise<{ records: NativeUsageRecord[]; truncated: boolean }> {
  if (file.size > MAX_JSON_FILE_BYTES) {
    return { records: [], truncated: true };
  }
  const sessionDir = dirname(file.filePath);
  const raw = await readFile(file.filePath, "utf8").catch(() => null);
  if (!raw) return { records: [], truncated: false };
  let parsed: JsonObject;
  try {
    parsed = obj(JSON.parse(raw));
  } catch {
    return { records: [], truncated: false };
  }

  let cwd: string | null = null;
  let title: string | null = null;
  let summaryModel: string | null = null;
  try {
    const sumRaw = await readFile(join(sessionDir, "summary.json"), "utf8");
    const sum = obj(JSON.parse(sumRaw));
    cwd = str(obj(sum.info).cwd).trim() || null;
    title = cleanTitle(str(sum.generated_title) || str(sum.session_summary) || str(sum.last_turn_summary)) ?? null;
    summaryModel = str(sum.current_model_id).trim() || null;
  } catch {
    // summary.json is optional; fall back to decoded parent folder name
  }
  if (!cwd) {
    const encodedParent = basename(dirname(sessionDir));
    try {
      const decoded = decodeURIComponent(encodedParent);
      if (decoded.startsWith("/") || /^[A-Za-z]:[\\/]/.test(decoded)) cwd = decoded;
    } catch {
      // ignore invalid encoding
    }
  }

  const nativeId = str(parsed.sessionId).trim() || basename(sessionDir);
  const fallbackTs = parseTs(parsed.updatedAt) ?? Math.trunc(file.mtimeMs);
  const records: NativeUsageRecord[] = [];

  const pushBucket = (model: string | null, bucket: JsonObject, timestamp: number): void => {
    const inputTokens = nonNegInt(bucket.inputTokens ?? bucket.input_tokens);
    const outputTokens = nonNegInt(bucket.outputTokens ?? bucket.output_tokens);
    const cacheReadTokens = nonNegInt(bucket.cachedReadTokens ?? bucket.cacheReadTokens ?? bucket.cached_read_tokens);
    const cacheWriteTokens = nonNegInt(
      bucket.cacheCreationTokens ?? bucket.cacheWriteTokens ?? bucket.cache_creation_tokens,
    );
    const reasoningTokens = nonNegInt(bucket.reasoningTokens ?? bucket.reasoning_tokens);
    if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) return;
    const totalInput = Math.max(inputTokens, cacheReadTokens + cacheWriteTokens);
    records.push({
      source: "grok",
      executor: "grok",
      nativeId,
      cwd,
      title,
      model: model || summaryModel,
      timestamp,
      inputTokens: totalInput,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      reportedCostUsd: posUsd(bucket.costUsd ?? bucket.cost_usd),
    });
  };

  const turns = Array.isArray(parsed.turns) ? parsed.turns : [];
  for (const rawTurn of turns) {
    const turn = obj(rawTurn);
    const turnTs = parseTs(turn.endedAt ?? turn.ended_at ?? turn.timestamp) ?? fallbackTs;
    const primaryModel = str(turn.primaryModelId ?? turn.primary_model_id).trim() || summaryModel;
    const modelUsage = obj(turn.modelUsage ?? turn.model_usage);
    const modelEntries = Object.entries(modelUsage);
    if (modelEntries.length > 0) {
      for (const [modelId, rawStats] of modelEntries) {
        pushBucket(modelId.trim() || primaryModel, obj(rawStats), turnTs);
      }
    } else {
      pushBucket(primaryModel, turn, turnTs);
    }
  }

  if (records.length === 0) {
    const sess = obj(parsed.session);
    const primaryModel = str(sess.primaryModelId ?? sess.primary_model_id).trim() || summaryModel;
    const modelUsage = obj(sess.modelUsage ?? sess.model_usage);
    const modelEntries = Object.entries(modelUsage);
    if (modelEntries.length > 0) {
      for (const [modelId, rawStats] of modelEntries) {
        pushBucket(modelId.trim() || primaryModel, obj(rawStats), fallbackTs);
      }
    } else {
      pushBucket(primaryModel, sess, fallbackTs);
    }
  }

  return { records, truncated: false };
}

// ── Unified scan entry point ──

const ALL_NATIVE_SOURCES: readonly NativeUsageSourceId[] = [
  "claude",
  "codex",
  "pi",
  "opencode",
  "kilo",
  "minimax-code",
  "factory-droid",
  "codebuddy",
  "copilot",
  "gemini",
  "qwen",
  "agy",
  "grok",
];

/**
 * Scans all configured local native Agent session stores read-only and returns normalized usage
 * records, per-source availability/truncation info, and any observed native rate-limit snapshots.
 */
export async function scanNativeUsage(options: ScanNativeUsageOptions = {}): Promise<NativeUsageScanResult> {
  const env = options.env ?? process.env;
  const maxFiles = Math.max(10, Math.trunc(options.maxFilesPerSource ?? DEFAULT_MAX_FILES_PER_SOURCE));
  // Keep a 24h margin when filtering by file mtime so clock/tz boundaries never drop recent sessions.
  const mtimeCutoff = options.sinceMs && options.sinceMs > 0 ? Math.max(0, options.sinceMs - 86_400_000) : 0;

  const targets: NativeUsageRootTarget[] = options.roots
    ? [...options.roots]
    : [...resolveDefaultNativeUsageRoots(env), ...(options.extraRoots ?? [])];

  const bySource = new Map<NativeUsageSourceId, NativeUsageRootTarget[]>();
  for (const src of ALL_NATIVE_SOURCES) bySource.set(src, []);
  for (const t of targets) {
    const list = bySource.get(t.source);
    if (list && !list.some((x) => x.rootPath === t.rootPath)) list.push(t);
  }

  const allRecords: NativeUsageRecord[] = [];
  const sourceInfos: NativeUsageSourceScanInfo[] = [];
  let latestCodexRateLimit: NativeRateLimitSnapshot | null = null;

  const scanFileSource = async (
    source: Exclude<NativeUsageSourceId, "opencode" | "kilo" | "minimax-code" | "agy">,
    predicate: (name: string) => boolean,
    maxDepth: number,
    parser: (
      file: DiscoveredFile,
    ) => Promise<{ records: NativeUsageRecord[]; truncated: boolean; rateLimit?: NativeRateLimitSnapshot | null }>,
  ): Promise<void> => {
    const roots = bySource.get(source) ?? [];
    let available = false;
    const discovered: DiscoveredFile[] = [];
    for (const root of roots) {
      const res = await collectFiles(root.rootPath, predicate, maxDepth, mtimeCutoff, options.signal);
      if (res.exists) available = true;
      discovered.push(...res.files);
    }
    discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const bounded = discovered.slice(0, maxFiles);
    let truncatedFiles = discovered.length > bounded.length ? discovered.length - bounded.length : 0;

    const parsedList = await mapWithConcurrency(bounded, IO_CONCURRENCY, async (file) => {
      if (options.signal?.aborted) return null;
      const hit = options.cache?.get(file.filePath, file.mtimeMs, file.size);
      if (hit) return hit;
      try {
        const res = await parser(file);
        const entry: CachedFileEntry = {
          mtimeMs: file.mtimeMs,
          size: file.size,
          records: res.records,
          truncated: res.truncated,
          rateLimit: res.rateLimit ?? null,
        };
        options.cache?.set(file.filePath, entry);
        return entry;
      } catch {
        return null;
      }
    });

    for (const entry of parsedList) {
      if (!entry) continue;
      if (entry.truncated) truncatedFiles += 1;
      allRecords.push(...entry.records);
      if (entry.rateLimit && (!latestCodexRateLimit || entry.rateLimit.updatedAt > latestCodexRateLimit.updatedAt)) {
        latestCodexRateLimit = entry.rateLimit;
      }
    }
    sourceInfos.push({ source, available, truncatedFiles });
  };

  await Promise.all([
    scanFileSource("claude", isJsonlFile, 3, (f) => parseClaudeUsageFile(f, options.signal)),
    scanFileSource("codebuddy", isJsonlFile, 3, (f) => parseClaudeUsageFile(f, options.signal, "codebuddy")),
    scanFileSource(
      "factory-droid",
      (n) => n.endsWith(".settings.json"),
      3,
      (f) => parseDroidUsageFile(f, options.signal),
    ),
    scanFileSource("codex", isJsonlFile, 4, (f) => parseCodexUsageFile(f, options.signal)),
    scanFileSource("pi", isJsonlFile, 3, (f) => parsePiUsageFile(f, options.signal)),
    scanFileSource(
      "copilot",
      (n) => n === "events.jsonl" || isJsonlFile(n),
      3,
      (f) => parseCopilotUsageFile(f, options.signal),
    ),
    scanFileSource(
      "gemini",
      (n) => /\.jsonl?$/.test(n) && n.includes("session"),
      4,
      (f) => parseGeminiUsageFile(f, options.signal),
    ),
    scanFileSource("qwen", isJsonlFile, 3, (f) => parseQwenUsageFile(f, options.signal)),
    scanFileSource(
      "grok",
      (n) => n === "usage.json",
      3,
      (f) => parseGrokUsageFile(f),
    ),
    ...(["opencode", "kilo", "minimax-code"] as const).map(async (source) => {
      const roots = bySource.get(source) ?? [];
      let available = false;
      for (const root of roots) {
        const res = await parseUsageDb(source, root.rootPath, mtimeCutoff, options.cache, options.queryReadOnlySqlite);
        if (res.available) available = true;
        for (const record of res.records) allRecords.push(record);
      }
      sourceInfos.push({ source, available, truncatedFiles: 0 });
    }),
    (async () => {
      const roots = bySource.get("agy") ?? [];
      let available = false;
      const discovered: DiscoveredAgyTranscript[] = [];
      const metaByRoot = new Map<string, Map<string, AgySessionMeta>>();
      for (const root of roots) {
        const res = await collectAgyTranscripts(root.rootPath, mtimeCutoff, options.signal);
        if (res.exists) available = true;
        if (res.files.length > 0) {
          discovered.push(...res.files);
          metaByRoot.set(root.rootPath, await loadAgySummaryMeta(root.rootPath, options.queryReadOnlySqlite));
        }
      }
      discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const bounded = discovered.slice(0, maxFiles);
      let truncatedFiles = discovered.length > bounded.length ? discovered.length - bounded.length : 0;

      const parsedList = await mapWithConcurrency(bounded, IO_CONCURRENCY, async (file) => {
        if (options.signal?.aborted) return null;
        let entry = options.cache?.get(file.filePath, file.mtimeMs, file.size) ?? null;
        if (!entry) {
          try {
            const res = await parseAgyUsageFile(file, options.signal);
            entry = {
              mtimeMs: file.mtimeMs,
              size: file.size,
              records: res.records,
              truncated: res.truncated,
              rateLimit: null,
            };
            options.cache?.set(file.filePath, entry);
          } catch {
            return null;
          }
        }
        return { file, entry };
      });

      for (const item of parsedList) {
        if (!item) continue;
        if (item.entry.truncated) truncatedFiles += 1;
        const meta = metaByRoot.get(item.file.brainRoot)?.get(item.file.nativeId);
        for (const rec of item.entry.records) {
          allRecords.push(
            meta
              ? {
                  ...rec,
                  title: meta.title ?? rec.title,
                  cwd: meta.cwd ?? rec.cwd,
                }
              : rec,
          );
        }
      }
      sourceInfos.push({ source: "agy", available, truncatedFiles });
    })(),
  ]);

  // Preserve canonical source order
  const orderedSources = ALL_NATIVE_SOURCES.map(
    (id) => sourceInfos.find((s) => s.source === id) ?? { source: id, available: false, truncatedFiles: 0 },
  );

  return {
    records: allRecords,
    sources: orderedSources,
    rateLimits: latestCodexRateLimit ? [latestCodexRateLimit] : [],
  };
}
