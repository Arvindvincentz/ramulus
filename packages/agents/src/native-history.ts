// Disk-only, zero-process native session discovery, incremental indexing, and bounded history
// pagination for Tier 1A executors (Claude Code, Codex, Pi, Grok Build).
// Never spawns external Agent CLIs, never mutates external directories, and never buffers
// unbounded JSONL files into memory.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  isExternalBootstrapEnvelope,
  type NativeHistoryToolSummary,
  type NativeHistoryTurn,
  type RuntimeModel,
  type ScannedNativeSession,
  sanitizeNativeTitle,
  stripInjectedPromptEnvelopes,
  type ToolKind,
} from "@ramulus/core";
import {
  MAX_LINE_BYTES,
  readBoundedJsonlTurns,
  readJsonlHead,
  readJsonlTail,
  streamJsonlLines,
} from "./internal/bounded-jsonl.ts";
import { classifyCodexCommand, normalizeCodexCommandText } from "./internal/codex-commands.ts";
import { arr, type JsonObject, num, obj, parseLine, redact, str } from "./internal/json.ts";
import { stripAnsi } from "./software/progress.ts";

export type NativeDiskExecutor = "claude" | "codex" | "pi" | "grok";

export interface NativeDiskScanTarget {
  executor: NativeDiskExecutor;
  rootDir: string;
  profileName?: string | null;
}

export interface NativeSessionExtractDoc {
  turnIndex: number;
  field: "user" | "assistant" | "tool" | "error" | "reasoning";
  contextLabel: string | null;
  title: string;
  meta: string;
  content: string;
  aux: string;
  timestamp: number | null;
}

export interface NativeSessionIncrementalResult {
  session: ScannedNativeSession;
  nextOffset: number;
  truncatedIndex: boolean;
  parseStatus: "ok" | "partial" | "error";
  docs: NativeSessionExtractDoc[];
}

export interface NativeHistoryPageResult {
  turns: NativeHistoryTurn[];
  totalTurns: number;
  hasMore: boolean;
  oldestTurnIndex: number | null;
  truncatedLargeFile: boolean;
  sourceBytes: number | null;
  /** Explicit native session title when present in the transcript or session index. */
  title?: string | null;
}

export interface DiscoverDiskNativeSessionsOptions {
  limitPerExecutor?: number;
  signal?: AbortSignal;
}

export interface ExtractDiskNativeSessionInput {
  executor: NativeDiskExecutor;
  nativeId: string;
  filePath: string;
  startOffset?: number;
  maxIndexBytes?: number;
  existingSession?: ScannedNativeSession;
  signal?: AbortSignal;
}

export interface ReadDiskNativeHistoryPageInput {
  executor: NativeDiskExecutor;
  nativeId: string;
  filePath?: string | null;
  cwd?: string | null;
  beforeTurn?: number;
  limit?: number;
  env?: NodeJS.ProcessEnv;
}

/** Hard ceiling for extracted searchable text per session (256 KiB). */
export const MAX_INDEX_TEXT_PER_SESSION = 256 * 1024;

/** Default maximum raw JSONL bytes scanned per incremental indexing pass (8 MiB). */
export const DEFAULT_INCREMENTAL_SCAN_BYTES = 8 * 1024 * 1024;

/** Maximum file size scanned in full during read-only preview before switching to bounded head+tail (8 MiB). */
export const LARGE_HISTORY_FULL_SCAN_MAX_BYTES = 8 * 1024 * 1024;

const DISCOVERY_HEAD_BYTES = 32 * 1024;
const DISCOVERY_EXPANDED_HEAD_BYTES = 128 * 1024;
const CODEX_INDEX_MAX_BYTES = 16 * 1024 * 1024;
const LARGE_PREVIEW_HEAD_BYTES = 64 * 1024;
const LARGE_PREVIEW_TAIL_BYTES = 2 * 1024 * 1024;
const IO_CONCURRENCY = 16;
const MAX_MODIFIED_FILES = 16;

const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const EXTRA_SECRET_TOKENS_RE = /\b(gh[sur]_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,})\b/gu;
const DATA_URI_RE = /data:[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/gu;
const CODEX_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu;
const APPLY_PATCH_FILE_RE = /^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+)$/gmu;
const EXIT_CODE_FAIL_RE = /\b(?:Process exited with code|Exit code:?)\s*([1-9]\d*)\b/iu;

function homeDirOf(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.HOME?.trim() || env.USERPROFILE?.trim();
  return fromEnv || homedir();
}

export function resolveClaudeProjectsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.CLAUDE_CONFIG_DIR?.trim() || join(homeDirOf(env), ".claude");
  return join(base, "projects");
}

export function resolveCodexRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME?.trim() || join(homeDirOf(env), ".codex");
}

export function resolvePiSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.PI_CODING_AGENT_DIR?.trim() || join(homeDirOf(env), ".pi", "agent");
  return join(base, "sessions");
}

export function resolveGrokSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.GROK_HOME?.trim() || join(homeDirOf(env), ".grok");
  return join(base, "sessions");
}

/** Resolve default disk scan roots for Claude Code, Codex, Pi, and Grok Build from environment variables. */
export function resolveDefaultNativeRoots(env: NodeJS.ProcessEnv = process.env): NativeDiskScanTarget[] {
  return [
    { executor: "claude", rootDir: resolveClaudeProjectsRoot(env), profileName: null },
    { executor: "codex", rootDir: resolveCodexRoot(env), profileName: null },
    { executor: "pi", rootDir: resolvePiSessionsRoot(env), profileName: null },
    { executor: "grok", rootDir: resolveGrokSessionsRoot(env), profileName: null },
  ];
}

function sanitizeText(raw: string): string {
  if (!raw) return "";
  return redact(stripAnsi(raw).replace(DATA_URI_RE, "[DATA_URI_OMITTED]"))
    .replace(PRIVATE_KEY_BLOCK_RE, "[REDACTED PRIVATE KEY]")
    .replace(EXTRA_SECRET_TOKENS_RE, "[REDACTED]");
}

function capText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function capHeadTail(value: string, headChars = 8192, tailChars = 4096): string {
  if (value.length <= headChars + tailChars + 32) return value;
  return `${value.slice(0, headChars)}\n…[truncated]…\n${value.slice(value.length - tailChars)}`;
}

function cleanSingleLine(value: string, maxChars: number): string {
  const normalized = sanitizeText(value).replace(/\s+/gu, " ").trim();
  if (!normalized) return "";
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, maxChars - 1)}…`;
}

function parseTimestamp(raw: unknown): number | null {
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

function isIgnoredJsonlName(name: string): boolean {
  if (!name.endsWith(".jsonl")) return true;
  if (name.startsWith(".")) return true;
  if (name.includes(".tmp")) return true;
  return false;
}

interface DiscoveredFile {
  filePath: string;
  name: string;
  mtimeMs: number;
  birthtimeMs: number;
  size: number;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        const item = items[index];
        if (item !== undefined) results[index] = await worker(item);
      }
    }),
  );
  return results;
}

async function collectJsonlFiles(
  rootDir: string,
  opts: { minDepth: number; maxDepth: number; signal?: AbortSignal },
): Promise<DiscoveredFile[]> {
  const out: DiscoveredFile[] = [];
  const visitedDirs = new Set<string>();

  async function walk(dir: string, depth: number): Promise<void> {
    if (opts.signal?.aborted) return;
    if (depth > opts.maxDepth) return;
    const real = await realpath(dir).catch(() => null);
    if (!real || visitedDirs.has(real)) return;
    visitedDirs.add(real);

    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (opts.signal?.aborted) return;
      if (entry.name.startsWith(".") || entry.name.includes(".tmp")) continue;
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        if (depth < opts.maxDepth) await walk(fullPath, depth + 1);
        continue;
      }

      if (entry.isSymbolicLink()) {
        const info = await stat(fullPath).catch(() => null);
        if (!info) continue;
        if (info.isDirectory()) {
          if (depth < opts.maxDepth) await walk(fullPath, depth + 1);
        } else if (info.isFile() && depth >= opts.minDepth && !isIgnoredJsonlName(entry.name)) {
          out.push({
            filePath: fullPath,
            name: entry.name,
            mtimeMs: info.mtimeMs,
            birthtimeMs: info.birthtimeMs,
            size: info.size,
          });
        }
        continue;
      }

      if (entry.isFile() && depth >= opts.minDepth && !isIgnoredJsonlName(entry.name)) {
        const info = await stat(fullPath).catch(() => null);
        if (!info?.isFile()) continue;
        out.push({
          filePath: fullPath,
          name: entry.name,
          mtimeMs: info.mtimeMs,
          birthtimeMs: info.birthtimeMs,
          size: info.size,
        });
      }
    }
  }

  await walk(rootDir, 0);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

/** Normalize a filesystem path for reliable cwd equality checks (handles macOS symlinks & trailing slashes). */
export async function normalizeCwdKey(cwd: string): Promise<string> {
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  const resolved = await realpath(trimmed).catch(() => resolve(trimmed));
  const stripped = resolved.length > 1 ? resolved.replace(/[\\/]+$/u, "") : resolved;
  return process.platform === "darwin" || process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/gu, "-");
}

function extractCodexIdFromName(filePath: string): string {
  const name = basename(filePath);
  const match = CODEX_UUID_RE.exec(name);
  if (match?.[1]) return match[1];
  return basename(name, ".jsonl");
}

function extractPiIdFromName(filePath: string): string {
  const stem = basename(filePath, ".jsonl");
  const idx = stem.lastIndexOf("_");
  return idx >= 0 && idx < stem.length - 1 ? stem.slice(idx + 1) : stem;
}

// ---------------------------------------------------------------------------
// Format-specific message & tool extractors
// ---------------------------------------------------------------------------

function inferToolKind(name: string): ToolKind {
  const lower = name.toLowerCase();
  if (
    lower.startsWith("mcp__") ||
    lower.startsWith("mcp_") ||
    lower.startsWith("mcp.") ||
    lower.startsWith("mcp:") ||
    lower === "read_mcp_resource" ||
    lower.startsWith("list_mcp_resource")
  ) {
    return "mcp";
  }
  if (
    lower === "read" ||
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "cat" ||
    lower === "notebookread" ||
    lower === "view_image"
  ) {
    return "read";
  }
  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "notebookedit" ||
    lower === "edit_file" ||
    lower === "apply_patch" ||
    lower === "patch"
  ) {
    return "edit";
  }
  if (lower === "write" || lower === "write_file" || lower === "create_file") return "write";
  if (
    lower === "bash" ||
    lower === "shell" ||
    lower === "shell_command" ||
    lower === "exec_command" ||
    lower === "local_shell" ||
    lower === "container.exec" ||
    lower === "codemode" ||
    lower === "run_code" ||
    lower === "powershell" ||
    lower === "bashoutput" ||
    lower === "killshell" ||
    lower === "monitor" ||
    lower === "taskoutput" ||
    lower === "taskstop" ||
    lower === "repl" ||
    lower === "write_stdin"
  ) {
    return "execute";
  }
  if (
    lower === "grep" ||
    lower === "glob" ||
    lower === "search" ||
    lower === "find" ||
    lower === "find_files" ||
    lower === "list_dir" ||
    lower === "ls" ||
    lower === "tool_search" ||
    lower === "toolsearch" ||
    lower === "websearch" ||
    lower === "web_search"
  ) {
    return "search";
  }
  if (lower === "webfetch" || lower === "fetch" || lower === "fetch_content") return "fetch";
  if (
    lower === "task" ||
    lower === "agent" ||
    lower === "subagent" ||
    lower === "delegate" ||
    lower === "spawn_agent" ||
    lower === "spawn_subagent" ||
    lower === "invoke_subagent"
  ) {
    return "agent";
  }
  return "other";
}

function extractEditDiffSummary(input: JsonObject): string | null {
  const edits = arr(input.edits);
  if (edits.length > 0) {
    const chunks: string[] = [];
    for (const rawEdit of edits) {
      const e = obj(rawEdit);
      const oldStr = str(e.old_string) || str(e.oldText) || str(e.old_text);
      const newStr = str(e.new_string) || str(e.newText) || str(e.new_text);
      if (oldStr || newStr) {
        chunks.push([oldStr ? `- ${oldStr}` : "", newStr ? `+ ${newStr}` : ""].filter(Boolean).join("\n"));
      }
    }
    if (chunks.length > 0) return capText(chunks.join("\n---\n"), 4096);
  }
  const patch = str(input.patch) || str(input.diff);
  if (patch) return capText(patch, 4096);
  const oldStr = str(input.old_string) || str(input.oldText) || str(input.old_text);
  const newStr =
    str(input.new_string) || str(input.newText) || str(input.new_text) || str(input.new_source) || str(input.content);
  if (oldStr || newStr) {
    return capText([oldStr ? `- ${oldStr}` : "", newStr ? `+ ${newStr}` : ""].filter(Boolean).join("\n"), 4096);
  }
  return null;
}

function isCodexSubagentSource(source: unknown): boolean {
  if (!source) return false;
  if (typeof source === "string") {
    const lower = source.trim().toLowerCase();
    return lower === "subagent" || lower === "sub_agent" || lower === "thread_spawn" || lower.startsWith("subagent:");
  }
  if (typeof source === "object" && !Array.isArray(source)) {
    const rec = obj(source);
    if ("subagent" in rec || "subAgent" in rec || "sub_agent" in rec || "thread_spawn" in rec || "threadSpawn" in rec) {
      return true;
    }
    const t = str(rec.type).trim().toLowerCase();
    if (t === "subagent" || t === "sub_agent" || t === "thread_spawn") return true;
  }
  return false;
}

function extractAcpToolContent(content: unknown): { text: string; files: string[]; diffSummary: string | null } {
  const textParts: string[] = [];
  const files: string[] = [];
  const diffParts: string[] = [];

  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.trim()) textParts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const block = obj(value);
    const blockType = str(block.type);
    if (blockType === "diff") {
      const p = str(block.path).trim();
      if (p) files.push(p);
      const patch = str(block.patch) || str(block.diff);
      if (patch) {
        diffParts.push(patch);
      } else {
        const oldStr = str(block.oldText) || str(block.old_text) || str(block.old_string);
        const newStr = str(block.newText) || str(block.new_text) || str(block.new_string);
        if (oldStr || newStr) {
          diffParts.push([oldStr ? `- ${oldStr}` : "", newStr ? `+ ${newStr}` : ""].filter(Boolean).join("\n"));
        }
      }
      return;
    }
    if (blockType === "content") {
      if (block.content !== undefined) visit(block.content);
      else if (str(block.text)) textParts.push(str(block.text));
      return;
    }
    if (!blockType || blockType === "text") {
      const t = str(block.text);
      if (t) textParts.push(t);
    }
  };

  visit(content);
  return {
    text: textParts.join("\n").trim(),
    files: [...new Set(files)],
    diffSummary: diffParts.length > 0 ? capText(diffParts.join("\n---\n"), 4096) : null,
  };
}

function reconstructPiActiveEntries(rawEntries: readonly JsonObject[]): JsonObject[] {
  if (rawEntries.length === 0) return [];

  const headerEntries: JsonObject[] = [];
  const treeEntries: JsonObject[] = [];
  const byId = new Map<string, JsonObject>();

  for (const entry of rawEntries) {
    if (str(entry.type) === "session") {
      headerEntries.push(entry);
      continue;
    }
    treeEntries.push(entry);
    const id = str(entry.id);
    if (id) byId.set(id, entry);
  }

  let hasParentLink = false;
  for (const entry of treeEntries) {
    const parentId = str(entry.parentId);
    if (parentId && byId.has(parentId)) {
      hasParentLink = true;
      break;
    }
  }

  let activeChain: JsonObject[];
  if (!hasParentLink) {
    activeChain = treeEntries;
  } else {
    let leaf: JsonObject | null = null;
    for (let i = treeEntries.length - 1; i >= 0; i -= 1) {
      const candidate = treeEntries[i];
      if (!candidate) continue;
      if (str(candidate.id) || str(candidate.parentId)) {
        leaf = candidate;
        break;
      }
    }
    if (!leaf) {
      activeChain = treeEntries;
    } else {
      const reversed: JsonObject[] = [];
      const visited = new Set<string>();
      let cursor: JsonObject | undefined = leaf;
      while (cursor) {
        const cid = str(cursor.id);
        if (cid) {
          if (visited.has(cid)) break;
          visited.add(cid);
        }
        reversed.push(cursor);
        const parentId = str(cursor.parentId);
        if (!parentId) break;
        cursor = byId.get(parentId);
      }
      reversed.reverse();
      activeChain = reversed;

      const inChain = new Set(activeChain);
      for (const entry of treeEntries) {
        if (str(entry.type) === "session_info" && !str(entry.id) && !str(entry.parentId) && !inChain.has(entry)) {
          activeChain.push(entry);
        }
      }
    }
  }

  const deletedIds = new Set<string>();
  const replacedEntries = new Map<string, JsonObject>();
  const applyContextOp = (op: JsonObject): void => {
    for (const idKey of ["deletedIds", "removedIds", "removeIds", "hiddenIds", "excludedIds"] as const) {
      for (const rawId of arr(op[idKey])) {
        const id = str(rawId);
        if (id) deletedIds.add(id);
      }
    }
    const targetId = str(op.targetId) || str(op.entryId) || str(op.targetEntryId);
    const action = (str(op.action) || str(op.op) || str(op.operation) || str(op.kind)).toLowerCase();
    if (!targetId) return;
    if (action === "delete" || action === "remove" || action === "drop" || action === "hide" || op.deleted === true) {
      deletedIds.add(targetId);
    } else if (
      action === "replace" ||
      action === "edit" ||
      action === "update" ||
      op.message !== undefined ||
      op.content !== undefined ||
      typeof op.text === "string"
    ) {
      const orig = byId.get(targetId);
      if (!orig) return;
      if (op.message && typeof op.message === "object") {
        replacedEntries.set(targetId, { ...orig, message: op.message });
      } else if (op.content !== undefined) {
        replacedEntries.set(targetId, { ...orig, message: { ...obj(orig.message), content: op.content } });
      } else if (typeof op.text === "string") {
        replacedEntries.set(targetId, {
          ...orig,
          message: { ...obj(orig.message), content: [{ type: "text", text: op.text }] },
        });
      }
    }
  };

  for (const entry of activeChain) {
    if (str(entry.type) !== "context_edit") continue;
    applyContextOp(entry);
    for (const rawOp of arr(entry.edits ?? entry.operations)) {
      applyContextOp(obj(rawOp));
    }
  }

  const filtered: JsonObject[] = [...headerEntries];
  for (const entry of activeChain) {
    if (str(entry.type) === "context_edit") continue;
    const id = str(entry.id);
    if (id && deletedIds.has(id)) continue;
    filtered.push((id && replacedEntries.get(id)) || entry);
  }
  return filtered;
}

function extractPathsFromObject(input: JsonObject): string[] {
  const files: string[] = [];
  const push = (val: unknown) => {
    if (typeof val === "string" && val.trim()) files.push(val.trim());
  };
  push(input.file_path);
  push(input.filePath);
  push(input.path);
  push(input.notebook_path);
  push(input.target_file);
  for (const p of arr(input.paths)) push(p);
  return [...new Set(files)];
}

function extractApplyPatchFiles(patchText: string): string[] {
  const files: string[] = [];
  APPLY_PATCH_FILE_RE.lastIndex = 0;
  let match = APPLY_PATCH_FILE_RE.exec(patchText);
  while (match !== null) {
    const p = match[1]?.trim();
    if (p) files.push(p);
    match = APPLY_PATCH_FILE_RE.exec(patchText);
  }
  return [...new Set(files)];
}

function extractPlainTextBlocks(content: unknown, allowedTypes: ReadonlySet<string>): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item);
      continue;
    }
    const block = obj(item);
    const blockType = str(block.type);
    if (!blockType || allowedTypes.has(blockType)) {
      const t = str(block.text);
      if (t) parts.push(t);
    }
  }
  return parts.join("\n");
}

function isCodexBootstrapText(text: string): boolean {
  return isExternalBootstrapEnvelope(text);
}

function extractCodexUserMessageText(content: unknown): string {
  if (typeof content === "string") {
    return isCodexBootstrapText(content) ? "" : content;
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (!isCodexBootstrapText(item)) parts.push(item);
      continue;
    }
    const block = obj(item);
    const blockType = str(block.type);
    if (blockType === "input_text" || blockType === "text" || !blockType) {
      const t = str(block.text);
      if (t && !isCodexBootstrapText(t)) parts.push(t);
    }
  }
  return parts.join("\n").trim();
}

function extractCodexReasoningText(payload: JsonObject): string {
  const parts: string[] = [];
  for (const item of arr(payload.summary)) {
    if (typeof item === "string" && item.trim()) {
      parts.push(item.trim());
      continue;
    }
    const b = obj(item);
    const t = str(b.text) || str(b.summary_text);
    if (t.trim()) parts.push(t.trim());
  }
  if (parts.length === 0) {
    const fallback = extractPlainTextBlocks(payload.content, new Set(["reasoning_text", "text", "summary_text"]));
    if (fallback.trim()) parts.push(fallback.trim());
    else if (str(payload.text).trim()) parts.push(str(payload.text).trim());
  }
  return parts.join("\n");
}

function formatToolTitle(name: string, kind: ToolKind, input: JsonObject, files: string[]): string {
  if (kind === "execute") {
    const rawCmd = input.command ?? input.cmd;
    const cmd = Array.isArray(rawCmd) ? rawCmd.map(String).join(" ") : str(rawCmd);
    if (cmd.trim()) return cleanSingleLine(cmd, 180);
  }
  if (files.length > 0) {
    return `${name} ${files[0]}`;
  }
  if (kind === "search") {
    const pat = str(input.pattern) || str(input.query);
    if (pat.trim()) return `${name} ${cleanSingleLine(pat, 120)}`;
  }
  if (kind === "fetch") {
    const target = str(input.url) || str(input.query);
    if (target.trim()) return `${name} ${cleanSingleLine(target, 120)}`;
  }
  return name;
}

// ---------------------------------------------------------------------------
// Stateful transcript collector shared by incremental indexing & pagination
// ---------------------------------------------------------------------------

interface MutableTool {
  callId: string;
  toolKind: ToolKind;
  title: string;
  status: "completed" | "failed" | "unknown";
  files: string[];
  diffSummary: string | null;
  outputPreview: string | null;
  timestamp: number | null;
}

interface MutableError {
  message: string;
  code: string | null;
  contextLabel: string | null;
  timestamp: number | null;
}

interface MutableTurn {
  runtimeModel?: RuntimeModel;
  turnIndex: number;
  isContinuation: boolean;
  userText: string;
  assistantParts: string[];
  reasoningParts: string[];
  tools: MutableTool[];
  toolById: Map<string, MutableTool>;
  errors: MutableError[];
  model: string | null;
  status: NativeHistoryTurn["status"];
  timestamp: number | null;
}

class NativeTranscriptCollector {
  private pendingCodexModel: RuntimeModel | null = null;
  readonly executor: NativeDiskExecutor;
  nativeId: string;
  cwd: string | null;
  branch: string | null;
  model: string | null;
  explicitTitle: string | null = null;
  private claudeCustomTitle: string | null = null;
  private claudeAiTitle: string | null = null;
  private claudeSummary: string | null = null;
  private claudeAgentName: string | null = null;
  firstUserPrompt: string | null;
  lastPromptFallback: string | null = null;
  createdAt: number | null;
  hasDiff: boolean;
  hasTool: boolean;
  hasError: boolean;
  readonly modifiedFiles: Set<string>;
  readonly turns: MutableTurn[] = [];

  private nextTurnNumber: number;
  private currentTurn: MutableTurn | null = null;
  private lastCodexUserSource: "response_item" | "event_msg" | null = null;
  private lastCodexAssistantSource: "response_item" | "event_msg" | null = null;
  private lastGrokPromptIndex: number | null = null;
  private grokTurnHasOutput = false;
  private piBufferedEntries: JsonObject[] = [];
  private piFinalized = false;
  validJsonLines = 0;
  malformedLines = 0;

  constructor(
    executor: NativeDiskExecutor,
    nativeId: string,
    seed?: {
      cwd?: string | null;
      branch?: string | null;
      model?: string | null;
      firstUserPrompt?: string | null;
      createdAt?: number | null;
      baseTurnCount?: number;
      modifiedFiles?: readonly string[];
      hasDiff?: boolean;
      hasTool?: boolean;
      hasError?: boolean;
    },
  ) {
    this.executor = executor;
    this.nativeId = nativeId;
    this.cwd = seed?.cwd ?? null;
    this.branch = seed?.branch ?? null;
    this.model = seed?.model ?? null;
    this.firstUserPrompt = seed?.firstUserPrompt ?? null;
    this.createdAt = seed?.createdAt ?? null;
    this.nextTurnNumber = Math.max(0, Math.trunc(seed?.baseTurnCount ?? 0));
    this.modifiedFiles = new Set(seed?.modifiedFiles ?? []);
    this.hasDiff = seed?.hasDiff ?? false;
    this.hasTool = seed?.hasTool ?? false;
    this.hasError = seed?.hasError ?? false;
  }

  finalize(): void {
    if (this.executor !== "pi" || this.piFinalized || this.piBufferedEntries.length === 0) return;
    this.piFinalized = true;
    const activeEntries = reconstructPiActiveEntries(this.piBufferedEntries);
    this.piBufferedEntries = [];
    for (const entry of activeEntries) {
      this.applyPiEntry(entry, false);
    }
  }

  get totalTurnCount(): number {
    this.finalize();
    return this.nextTurnNumber;
  }

  resolvedExplicitTitle(): string | null {
    this.finalize();
    if (this.executor === "claude") {
      return (
        this.claudeCustomTitle ?? this.claudeAiTitle ?? this.claudeSummary ?? this.claudeAgentName ?? this.explicitTitle
      );
    }
    return this.explicitTitle;
  }

  private recordTimestamp(ts: number | null): void {
    if (ts !== null && (this.createdAt === null || ts < this.createdAt)) {
      this.createdAt = ts;
    }
  }

  private addModifiedFiles(files: readonly string[]): void {
    for (const file of files) {
      if (this.modifiedFiles.size >= MAX_MODIFIED_FILES) break;
      const cleaned = file.trim();
      if (cleaned) this.modifiedFiles.add(cleaned);
    }
  }

  private startTurn(userText: string, timestamp: number | null): MutableTurn {
    const trimmed = userText.trim();
    if (!this.firstUserPrompt && trimmed) this.firstUserPrompt = trimmed;
    this.nextTurnNumber += 1;
    const observed = this.pendingCodexModel;
    this.pendingCodexModel = null;
    const turn: MutableTurn = {
      turnIndex: this.nextTurnNumber,
      isContinuation: false,
      ...(observed ? { runtimeModel: observed } : {}),
      userText: trimmed,
      assistantParts: [],
      reasoningParts: [],
      tools: [],
      toolById: new Map(),
      errors: [],
      model: this.model,
      status: "completed",
      timestamp,
    };
    this.turns.push(turn);
    this.currentTurn = turn;
    return turn;
  }

  private ensureTurn(timestamp: number | null): MutableTurn {
    if (this.currentTurn) return this.currentTurn;
    const turn: MutableTurn = {
      turnIndex: Math.max(1, this.nextTurnNumber),
      isContinuation: true,
      userText: "",
      assistantParts: [],
      reasoningParts: [],
      tools: [],
      toolById: new Map(),
      errors: [],
      model: this.model,
      status: "completed",
      timestamp,
    };
    this.turns.push(turn);
    this.currentTurn = turn;
    return turn;
  }

  private addTool(
    turn: MutableTurn,
    tool: {
      callId: string;
      toolKind: ToolKind;
      title: string;
      files: string[];
      diffSummary?: string | null;
      status?: "completed" | "failed" | "unknown";
      outputPreview?: string | null;
      timestamp: number | null;
    },
  ): MutableTool {
    this.hasTool = true;
    if (tool.toolKind === "edit" || tool.toolKind === "write") {
      this.hasDiff = true;
      this.addModifiedFiles(tool.files);
    }
    const record: MutableTool = {
      callId: tool.callId,
      toolKind: tool.toolKind,
      title: tool.title,
      status: tool.status ?? "completed",
      files: tool.files,
      diffSummary: tool.diffSummary ?? null,
      outputPreview: tool.outputPreview ?? null,
      timestamp: tool.timestamp,
    };
    turn.tools.push(record);
    if (tool.callId) turn.toolById.set(tool.callId, record);
    return record;
  }

  private findToolById(callId: string): MutableTool | undefined {
    if (!callId) return undefined;
    const inCurrent = this.currentTurn?.toolById.get(callId);
    if (inCurrent) return inCurrent;
    for (let i = this.turns.length - 1; i >= 0; i -= 1) {
      const found = this.turns[i]?.toolById.get(callId);
      if (found) return found;
    }
    return undefined;
  }

  ingestLine(line: string, metadataOnly = false): void {
    const entry = parseLine(line);
    if (!entry) {
      this.malformedLines += 1;
      return;
    }
    this.validJsonLines += 1;
    switch (this.executor) {
      case "claude":
        this.ingestClaude(entry, metadataOnly);
        break;
      case "codex":
        this.ingestCodex(entry, metadataOnly);
        break;
      case "pi":
        this.ingestPi(entry, metadataOnly);
        break;
      case "grok":
        this.ingestGrok(entry, metadataOnly);
        break;
    }
  }

  private ingestClaude(entry: JsonObject, metadataOnly: boolean): void {
    if (entry.isSidechain === true) return;

    const sid = str(entry.sessionId);
    if (sid && !this.nativeId) this.nativeId = sid;
    const cwd = str(entry.cwd);
    if (cwd && !this.cwd) this.cwd = cwd;
    const branch = str(entry.gitBranch);
    if (branch) this.branch = branch;

    const ts = parseTimestamp(entry.timestamp);
    this.recordTimestamp(ts);

    const type = str(entry.type);
    if (type === "custom-title") {
      const val = sanitizeNativeTitle(str(entry.customTitle));
      if (val) this.claudeCustomTitle = val;
      return;
    }
    if (type === "ai-title") {
      const val = sanitizeNativeTitle(str(entry.aiTitle));
      if (val) this.claudeAiTitle = val;
      return;
    }
    if (type === "summary") {
      const val = sanitizeNativeTitle(str(entry.summary));
      if (val) this.claudeSummary = val;
      return;
    }
    if (type === "agent-name") {
      const val = sanitizeNativeTitle(str(entry.agentName));
      if (val) this.claudeAgentName = val;
      return;
    }
    if (type === "last-prompt") {
      const lp = str(entry.lastPrompt).trim();
      if (lp) this.lastPromptFallback = lp;
      return;
    }

    if (metadataOnly) {
      if (type === "assistant") {
        const m = str(obj(entry.message).model);
        if (m) this.model = m;
      }
      return;
    }

    if (type === "user") {
      if (entry.isMeta === true || entry.isCompactSummary === true) return;
      const content = obj(entry.message).content;
      if (typeof content === "string") {
        const trimmed = content.trim();
        if (trimmed) this.startTurn(trimmed, ts);
        return;
      }
      if (!Array.isArray(content)) return;

      const userParts: string[] = [];
      for (const rawBlock of content) {
        if (typeof rawBlock === "string") {
          if (rawBlock.trim()) userParts.push(rawBlock.trim());
          continue;
        }
        const block = obj(rawBlock);
        const blockType = str(block.type);
        if (blockType === "tool_result") {
          const callId = str(block.tool_use_id);
          const isError = block.is_error === true;
          const outText = extractPlainTextBlocks(block.content, new Set(["text"]));
          const tool = this.findToolById(callId);
          if (tool) {
            tool.status = isError ? "failed" : "completed";
            if (outText.trim()) tool.outputPreview = capHeadTail(outText.trim(), 8192, 4096);
          }
          if (isError) {
            this.hasError = true;
            const turn = this.ensureTurn(ts);
            turn.errors.push({
              message: outText.trim() || "Tool execution failed",
              code: null,
              contextLabel: tool?.title ?? (callId || null),
              timestamp: ts,
            });
          }
        } else if (blockType === "text" || !blockType) {
          const text = str(block.text).trim();
          if (text) userParts.push(text);
        }
      }

      if (userParts.length > 0) {
        this.startTurn(userParts.join("\n"), ts);
      }
      return;
    }

    if (type === "assistant") {
      const msg = obj(entry.message);
      const model = str(msg.model);
      if (model) this.model = model;
      const content = msg.content;
      const turn = this.ensureTurn(ts);
      if (model) turn.model = model;

      if (typeof content === "string") {
        if (content.trim()) turn.assistantParts.push(content);
      } else if (Array.isArray(content)) {
        for (const rawBlock of content) {
          if (typeof rawBlock === "string") {
            if (rawBlock.trim()) turn.assistantParts.push(rawBlock);
            continue;
          }
          const block = obj(rawBlock);
          const blockType = str(block.type);
          if (blockType === "text") {
            const text = str(block.text);
            if (text.trim()) turn.assistantParts.push(text);
          } else if (blockType === "thinking") {
            const thinking = str(block.thinking) || str(block.text);
            if (thinking.trim()) turn.reasoningParts.push(thinking.trim());
          } else if (blockType === "tool_use") {
            const name = str(block.name) || "tool";
            const callId = str(block.id);
            const input = obj(block.input);
            const kind = inferToolKind(name);
            const files = extractPathsFromObject(input);
            const title = formatToolTitle(name, kind, input, files);
            const diffSummary = kind === "edit" || kind === "write" ? extractEditDiffSummary(input) : null;
            this.addTool(turn, { callId, toolKind: kind, title, files, diffSummary, timestamp: ts });
          }
        }
      }

      const hasEntryError =
        entry.isApiErrorMessage === true ||
        (entry.error !== undefined && entry.error !== null && entry.error !== false && entry.error !== "");
      if (hasEntryError) {
        const rawErr = entry.error;
        const errCode =
          typeof rawErr === "string" ? rawErr.trim() || null : str(obj(rawErr).type) || str(obj(rawErr).code) || null;
        const errMsg =
          (typeof rawErr === "object" && rawErr !== null ? str(obj(rawErr).message) : "") ||
          turn.assistantParts.at(-1)?.trim() ||
          (typeof rawErr === "string" ? rawErr.trim() : "") ||
          "Assistant API error";
        this.hasError = true;
        turn.status = "failed";
        turn.errors.push({
          message: capText(errMsg, 2048),
          code: errCode,
          contextLabel: null,
          timestamp: ts,
        });
      }
      return;
    }

    if (type === "system" && (entry.subtype === "error" || entry.isApiErrorMessage === true)) {
      const errMsg = str(entry.error) || str(entry.message) || str(obj(entry.error).message);
      if (errMsg) {
        this.hasError = true;
        const turn = this.ensureTurn(ts);
        turn.status = "failed";
        turn.errors.push({ message: errMsg, code: str(entry.subtype) || null, contextLabel: null, timestamp: ts });
      }
    }
  }

  private ingestCodex(entry: JsonObject, metadataOnly: boolean): void {
    const type = str(entry.type);
    const payload = obj(entry.payload);
    const ts = parseTimestamp(payload.timestamp) ?? parseTimestamp(entry.timestamp);
    this.recordTimestamp(ts);

    if (type === "session_meta") {
      const id = str(payload.id) || str(payload.session_id);
      if (id && !this.nativeId) this.nativeId = id;
      const cwd = str(payload.cwd);
      if (cwd) this.cwd = cwd;
      const branch = str(obj(payload.git).branch);
      if (branch) this.branch = branch;
      return;
    }

    if (type === "turn_context") {
      const model = str(payload.model).trim();
      // The session metadata can outlive a turn. Only the next user turn
      // consumes this exact record, including when a page lacks a context.
      this.pendingCodexModel = model ? { model, effort: str(payload.effort).trim() || null } : null;
      if (model) this.model = model;
      const cwd = str(payload.cwd);
      if (cwd && !this.cwd) this.cwd = cwd;
      return;
    }

    if (metadataOnly) return;

    if (type === "response_item") {
      const pType = str(payload.type);
      if (pType === "message") {
        const role = str(payload.role);
        if (role === "user") {
          const text = extractCodexUserMessageText(payload.content);
          if (!text) return;
          if (this.lastCodexUserSource === "event_msg" && this.currentTurn?.userText === text) {
            return;
          }
          this.lastCodexUserSource = "response_item";
          this.lastCodexAssistantSource = null;
          this.startTurn(text, ts);
          return;
        }
        if (role === "assistant") {
          const text = extractPlainTextBlocks(payload.content, new Set(["output_text", "text"])).trim();
          if (!text) return;
          const turn = this.ensureTurn(ts);
          if (this.lastCodexAssistantSource === "event_msg" && turn.assistantParts.at(-1) === text) {
            return;
          }
          this.lastCodexAssistantSource = "response_item";
          turn.assistantParts.push(text);
          return;
        }
        return;
      }

      if (pType === "reasoning" || pType === "magpie_reasoning") {
        const text = extractCodexReasoningText(payload);
        if (text) {
          const turn = this.ensureTurn(ts);
          turn.reasoningParts.push(text);
        }
        return;
      }

      if (pType === "function_call" || pType === "custom_tool_call") {
        const name = str(payload.name) || "tool";
        const lowerName = name.toLowerCase();
        const callId = str(payload.call_id) || str(payload.id);
        const kind = inferToolKind(name);
        let inputObj: JsonObject = {};
        let rawInput = "";
        if (typeof payload.arguments === "string") {
          rawInput = payload.arguments;
          inputObj = parseLine(payload.arguments) ?? {};
        } else if (payload.arguments && typeof payload.arguments === "object") {
          inputObj = obj(payload.arguments);
        } else if (typeof payload.input === "string") {
          rawInput = payload.input;
          inputObj = parseLine(payload.input) ?? {};
        } else if (payload.input && typeof payload.input === "object") {
          inputObj = obj(payload.input);
        }

        const isPatchTool = lowerName === "apply_patch" || lowerName === "patch";
        const patchText = rawInput || str(inputObj.patch) || str(inputObj.input) || str(inputObj.diff);
        const patchFiles = isPatchTool && patchText ? extractApplyPatchFiles(patchText) : [];
        const files = patchFiles.length > 0 ? patchFiles : extractPathsFromObject(inputObj);
        const title = formatToolTitle(name, kind, inputObj, files);
        let diffSummary: string | null = null;
        if (kind === "edit" || kind === "write") {
          if (rawInput) {
            diffSummary = capText(rawInput, 4096);
          } else if (patchText) {
            diffSummary = capText(patchText, 4096);
          } else {
            diffSummary = extractEditDiffSummary(inputObj);
            if (!diffSummary && Object.keys(inputObj).length > 0) {
              try {
                diffSummary = capText(JSON.stringify(inputObj), 4096);
              } catch {
                diffSummary = null;
              }
            }
          }
        }
        const turn = this.ensureTurn(ts);
        this.addTool(turn, { callId, toolKind: kind, title, files, diffSummary, timestamp: ts });
        return;
      }

      if (
        pType === "function_call_output" ||
        pType === "custom_tool_call_output" ||
        pType === "local_shell_call_output"
      ) {
        const callId = str(payload.call_id) || str(payload.id);
        const output =
          typeof payload.output === "string"
            ? payload.output
            : extractPlainTextBlocks(payload.output, new Set(["text", "output_text"]));
        const tool = this.findToolById(callId);
        let failed = false;
        const directExitCode = num(payload.exit_code ?? obj(payload.metadata).exit_code);
        if (directExitCode !== null && directExitCode !== 0) {
          failed = true;
        } else if (output) {
          const parsedOut = parseLine(output);
          const exitCode = num(parsedOut?.exit_code ?? obj(parsedOut?.metadata).exit_code);
          if ((exitCode !== null && exitCode !== 0) || parsedOut?.is_error === true) {
            failed = true;
          } else if (EXIT_CODE_FAIL_RE.test(output)) {
            failed = true;
          }
        }
        if (tool) {
          tool.status = failed ? "failed" : "completed";
          if (output.trim()) tool.outputPreview = capHeadTail(output.trim(), 8192, 4096);
        }
        if (failed) {
          this.hasError = true;
          const turn = this.ensureTurn(ts);
          turn.errors.push({
            message: capText(output.trim() || "Tool command failed", 2048),
            code: null,
            contextLabel: tool?.title ?? (callId || null),
            timestamp: ts,
          });
        }
        return;
      }

      if (pType === "local_shell_call") {
        const action = obj(payload.action);
        const rawCmd = action.command;
        const cmd = normalizeCodexCommandText(rawCmd);
        const classified = classifyCodexCommand(
          {
            type: "commandExecution",
            command: rawCmd,
            cwd: str(action.working_directory) || str(action.cwd) || this.cwd || "",
          },
          this.cwd ?? "",
        );
        const files = [...new Set(classified.locations.map((loc) => loc.path).filter(Boolean))];
        const turn = this.ensureTurn(ts);
        this.addTool(turn, {
          callId: str(payload.call_id) || str(payload.id),
          toolKind: classified.toolKind,
          title: cmd ? cleanSingleLine(cmd, 180) : classified.title || "shell",
          files,
          timestamp: ts,
        });
        return;
      }

      if (pType === "web_search_call") {
        const action = obj(payload.action);
        const actionType = str(action.type);
        const url = str(action.url).trim();
        const query = str(action.query).trim() || str(payload.query).trim();
        const queries = arr(action.queries)
          .map(str)
          .map((v) => v.trim())
          .filter(Boolean);
        const pattern = str(action.pattern).trim();
        const isOpenPage = actionType === "openPage" || actionType === "open_page";
        const toolKind: ToolKind = isOpenPage ? "fetch" : "search";
        const label = isOpenPage ? url : query || queries.join(" · ") || pattern || url;
        const title = isOpenPage
          ? label
            ? `open_page ${cleanSingleLine(label, 120)}`
            : "open_page"
          : label
            ? `web_search ${cleanSingleLine(label, 120)}`
            : "web_search";
        const turn = this.ensureTurn(ts);
        this.addTool(turn, {
          callId: str(payload.call_id) || str(payload.id),
          toolKind,
          title,
          files: [],
          timestamp: ts,
        });
        return;
      }
      return;
    }

    if (type === "event_msg") {
      const pType = str(payload.type);
      if (pType === "user_message") {
        const text = (str(payload.message) || str(payload.text) || extractCodexUserMessageText(payload.content)).trim();
        if (!text || isCodexBootstrapText(text)) return;
        if (this.lastCodexUserSource === "response_item" && this.currentTurn?.userText === text) {
          return;
        }
        this.lastCodexUserSource = "event_msg";
        this.lastCodexAssistantSource = null;
        this.startTurn(text, ts);
        return;
      }
      if (pType === "agent_message") {
        const text = (str(payload.message) || str(payload.text)).trim();
        if (!text) return;
        const turn = this.ensureTurn(ts);
        if (this.lastCodexAssistantSource === "response_item" && turn.assistantParts.at(-1) === text) {
          return;
        }
        this.lastCodexAssistantSource = "event_msg";
        turn.assistantParts.push(text);
        return;
      }
      if (pType === "agent_reasoning") {
        const text = str(payload.text).trim();
        if (text) {
          const turn = this.ensureTurn(ts);
          if (turn.reasoningParts.at(-1) !== text) turn.reasoningParts.push(text);
        }
        return;
      }
      if (pType === "turn_aborted") {
        if (this.currentTurn) this.currentTurn.status = "interrupted";
        return;
      }
      if (pType === "error") {
        const errMsg = str(payload.message) || str(payload.error) || "Codex error";
        this.hasError = true;
        const turn = this.ensureTurn(ts);
        turn.status = "failed";
        turn.errors.push({
          message: errMsg,
          code: str(payload.code) || null,
          contextLabel: null,
          timestamp: ts,
        });
        return;
      }
      if (pType === "task_complete") {
        if (this.currentTurn && this.currentTurn.status === "unknown") {
          this.currentTurn.status = "completed";
        }
        return;
      }
      if (pType === "exec_command_begin") {
        const callId = str(payload.call_id) || str(payload.id);
        const classified = classifyCodexCommand(
          {
            type: "commandExecution",
            command: payload.command,
            cwd: payload.cwd ?? this.cwd ?? "",
            commandActions: payload.commandActions ?? payload.command_actions ?? payload.parsed_cmd,
          },
          this.cwd ?? "",
        );
        const uniqueFiles = [...new Set(classified.locations.map((loc) => loc.path).filter(Boolean))];
        const cmdStr = normalizeCodexCommandText(payload.command);
        const title = cmdStr
          ? cleanSingleLine(cmdStr, 180)
          : classified.title && classified.title !== "Run command"
            ? cleanSingleLine(classified.title, 180)
            : uniqueFiles[0]
              ? `${classified.toolKind} ${uniqueFiles[0]}`
              : "shell";
        const existing = callId ? this.findToolById(callId) : undefined;
        if (existing) {
          if (classified.toolKind !== "execute" || existing.toolKind === "other") {
            existing.toolKind = classified.toolKind;
          }
          if (!existing.title || existing.title === "shell") existing.title = title;
          for (const f of uniqueFiles) {
            if (f && !existing.files.includes(f)) existing.files.push(f);
          }
        } else {
          const turn = this.ensureTurn(ts);
          this.addTool(turn, {
            callId,
            toolKind: classified.toolKind,
            title,
            files: uniqueFiles,
            timestamp: ts,
          });
        }
        return;
      }
      if (pType === "item_completed") {
        this.ingestCodexItemCompleted(payload, ts);
      }
    }
  }

  private ingestCodexItemCompleted(payload: JsonObject, ts: number | null): void {
    const item = obj(payload.item);
    const itemType = str(item.type);
    if (!itemType) return;
    const callId = str(item.call_id) || str(item.id) || str(payload.call_id) || str(payload.item_id);
    const existing = callId ? this.findToolById(callId) : undefined;
    const mergeFiles = (target: MutableTool, files: readonly string[]): void => {
      if (files.length === 0) return;
      const seen = new Set(target.files);
      for (const f of files) {
        if (f && !seen.has(f)) {
          seen.add(f);
          target.files.push(f);
        }
      }
    };

    if (itemType === "CommandExecution" || itemType === "commandExecution") {
      const classified = classifyCodexCommand(
        {
          type: "commandExecution",
          command: item.command,
          cwd: item.cwd ?? this.cwd ?? "",
          commandActions: item.commandActions ?? item.command_actions ?? item.parsed_cmd,
        },
        this.cwd ?? "",
      );
      const uniqueFiles = [...new Set(classified.locations.map((loc) => loc.path).filter(Boolean))];
      const toolKind: ToolKind = classified.toolKind;
      const cmdStr = normalizeCodexCommandText(item.command);
      const output = (
        str(item.aggregated_output) ||
        str(item.aggregatedOutput) ||
        str(item.output) ||
        str(item.stdout)
      ).trim();
      const exitCode = num(item.exit_code ?? item.exitCode);
      const rawStatus = str(item.status).toLowerCase();
      const failed = (exitCode !== null && exitCode !== 0) || rawStatus === "failed" || rawStatus === "error";
      const title = cmdStr
        ? cleanSingleLine(cmdStr, 180)
        : classified.title && classified.title !== "Run command"
          ? cleanSingleLine(classified.title, 180)
          : uniqueFiles[0]
            ? `${toolKind} ${uniqueFiles[0]}`
            : "shell";
      const turn = this.ensureTurn(ts);
      const wasFailed = existing?.status === "failed";
      if (existing) {
        if (toolKind !== "execute" || existing.toolKind === "other") existing.toolKind = toolKind;
        if (!existing.title || existing.title === "shell") existing.title = title;
        mergeFiles(existing, uniqueFiles);
        existing.status = failed ? "failed" : "completed";
        if (output) existing.outputPreview = capHeadTail(output, 8192, 4096);
      } else {
        this.addTool(turn, {
          callId,
          toolKind,
          title,
          files: uniqueFiles,
          status: failed ? "failed" : "completed",
          outputPreview: output ? capHeadTail(output, 8192, 4096) : null,
          timestamp: ts,
        });
      }
      if (failed && !wasFailed) {
        this.hasError = true;
        turn.errors.push({
          message: capText(output || "Command failed", 2048),
          code: null,
          contextLabel: existing?.title ?? title,
          timestamp: ts,
        });
      }
      return;
    }

    if (itemType === "FileChange" || itemType === "fileChange") {
      const files: string[] = [];
      const diffParts: string[] = [];
      const rawChanges = item.changes;
      if (Array.isArray(rawChanges)) {
        for (const rawChange of rawChanges) {
          const c = obj(rawChange);
          const p = str(c.path).trim();
          if (p) files.push(p);
          const d = str(c.diff) || str(c.unified_diff);
          if (d) diffParts.push(d);
        }
      } else if (rawChanges && typeof rawChanges === "object") {
        for (const [pathKey, rawVal] of Object.entries(obj(rawChanges))) {
          if (pathKey.trim()) files.push(pathKey.trim());
          const c = obj(rawVal);
          const d = str(c.diff) || str(c.unified_diff);
          if (d) diffParts.push(d);
        }
      }
      const uniqueFiles = [...new Set(files)];
      const diffSummary = diffParts.length > 0 ? capText(diffParts.join("\n"), 4096) : null;
      const rawStatus = str(item.status).toLowerCase();
      const failed = rawStatus === "failed" || rawStatus === "declined" || rawStatus === "error";
      const title = uniqueFiles.length > 0 ? `apply_patch ${uniqueFiles[0]}` : "Edit files";
      const turn = this.ensureTurn(ts);
      if (existing) {
        existing.toolKind = "edit";
        mergeFiles(existing, uniqueFiles);
        if (diffSummary) existing.diffSummary = diffSummary;
        existing.status = failed ? "failed" : "completed";
        this.hasDiff = true;
        this.addModifiedFiles(uniqueFiles);
      } else {
        this.addTool(turn, {
          callId,
          toolKind: "edit",
          title,
          files: uniqueFiles,
          diffSummary,
          status: failed ? "failed" : "completed",
          timestamp: ts,
        });
      }
      return;
    }

    if (itemType === "ImageView" || itemType === "imageView") {
      const path = str(item.path).trim() || str(item.file_path).trim();
      const files = path ? [path] : [];
      const title = path ? `view_image ${path}` : "view_image";
      const turn = this.ensureTurn(ts);
      if (existing) {
        existing.toolKind = "read";
        mergeFiles(existing, files);
        if (!existing.title) existing.title = title;
      } else {
        this.addTool(turn, { callId, toolKind: "read", title, files, timestamp: ts });
      }
      return;
    }

    if (itemType === "McpToolCall" || itemType === "mcpToolCall") {
      const server = str(item.server).trim();
      const toolName = str(item.tool).trim() || str(item.name).trim();
      const title = server && toolName ? `${server}.${toolName}` : toolName || server || "mcp";
      const args = obj(item.arguments);
      const files = extractPathsFromObject(args);
      const errMsg = str(obj(item.error).message) || (typeof item.error === "string" ? item.error.trim() : "");
      const rawStatus = str(item.status).toLowerCase();
      const failed = Boolean(errMsg) || rawStatus === "failed" || rawStatus === "error";
      const outText =
        errMsg ||
        extractPlainTextBlocks(obj(item.result).content ?? item.result, new Set(["text", "output_text"])).trim();
      const turn = this.ensureTurn(ts);
      const wasFailed = existing?.status === "failed";
      if (existing) {
        existing.toolKind = "mcp";
        if (!existing.title) existing.title = title;
        mergeFiles(existing, files);
        existing.status = failed ? "failed" : "completed";
        if (outText) existing.outputPreview = capHeadTail(outText, 8192, 4096);
      } else {
        this.addTool(turn, {
          callId,
          toolKind: "mcp",
          title,
          files,
          status: failed ? "failed" : "completed",
          outputPreview: outText ? capHeadTail(outText, 8192, 4096) : null,
          timestamp: ts,
        });
      }
      if (failed && !wasFailed) {
        this.hasError = true;
        turn.errors.push({
          message: capText(errMsg || "MCP tool failed", 2048),
          code: null,
          contextLabel: existing?.title ?? title,
          timestamp: ts,
        });
      }
      return;
    }

    if (itemType === "Extension" || itemType === "extension" || itemType === "WebSearch" || itemType === "webSearch") {
      const action = obj(item.action);
      const actionType = str(action.type);
      const url = str(action.url).trim() || str(item.url).trim();
      const query = str(action.query).trim() || str(item.query).trim();
      const queries = arr(action.queries ?? item.queries)
        .map(str)
        .map((v) => v.trim())
        .filter(Boolean);
      const pattern = str(action.pattern).trim() || str(item.pattern).trim();
      const isFetch =
        actionType === "openPage" ||
        actionType === "open_page" ||
        actionType === "fetch" ||
        (!query && queries.length === 0 && !pattern && Boolean(url));
      const isSearch =
        !isFetch &&
        (Boolean(query) ||
          queries.length > 0 ||
          Boolean(pattern) ||
          actionType === "search" ||
          actionType === "findInPage" ||
          actionType === "find_in_page" ||
          itemType === "WebSearch" ||
          itemType === "webSearch");
      const rawName = str(item.name) || str(item.tool) || "extension";
      const toolKind: ToolKind = isFetch ? "fetch" : isSearch ? "search" : inferToolKind(rawName);
      const label = isFetch ? url : query || queries.join(" · ") || pattern || url;
      const title = isFetch
        ? label
          ? `fetch ${cleanSingleLine(label, 120)}`
          : rawName
        : isSearch
          ? label
            ? `web_search ${cleanSingleLine(label, 120)}`
            : "web_search"
          : rawName;
      const turn = this.ensureTurn(ts);
      if (existing) {
        existing.toolKind = toolKind;
        if (label) existing.title = title;
      } else {
        this.addTool(turn, { callId, toolKind, title, files: [], timestamp: ts });
      }
    }
  }

  private ingestPi(entry: JsonObject, metadataOnly: boolean): void {
    if (metadataOnly) {
      this.applyPiEntry(entry, true);
      return;
    }
    if (str(entry.type) === "session_info") {
      const name = str(entry.name) || str(entry.title);
      if (name.trim()) this.explicitTitle = name.trim();
    }
    this.piBufferedEntries.push(entry);
    this.piFinalized = false;
  }

  private applyPiEntry(entry: JsonObject, metadataOnly: boolean): void {
    const type = str(entry.type);
    const ts = parseTimestamp(entry.timestamp);
    this.recordTimestamp(ts);

    if (type === "session") {
      const id = str(entry.id);
      if (id && !this.nativeId) this.nativeId = id;
      const cwd = str(entry.cwd);
      if (cwd) this.cwd = cwd;
      return;
    }

    if (type === "model_change") {
      const provider = str(entry.provider);
      const modelId = str(entry.modelId);
      if (modelId) this.model = provider ? `${provider}/${modelId}` : modelId;
      return;
    }

    if (type === "session_info") {
      const name = str(entry.name) || str(entry.title);
      if (name.trim()) this.explicitTitle = name.trim();
      return;
    }

    if (metadataOnly) return;

    if (type === "compaction" || type === "branch_summary") {
      const summary = str(entry.summary).trim();
      const label = type === "compaction" ? "[Context compacted]" : "[Branch summary]";
      const turn = this.ensureTurn(ts);
      turn.assistantParts.push(summary ? `${label}\n${summary}` : label);
      return;
    }

    if (type !== "message") return;

    const msg = obj(entry.message);
    const role = str(msg.role);
    const msgTs = parseTimestamp(msg.timestamp) ?? ts;
    this.recordTimestamp(msgTs);

    if (role === "user") {
      const text = extractPlainTextBlocks(msg.content, new Set(["text"])).trim();
      if (text) this.startTurn(text, msgTs);
      return;
    }

    if (role === "bashExecution") {
      const cmd = str(msg.command).trim();
      const outText = (
        typeof msg.output === "string" ? msg.output : extractPlainTextBlocks(msg.content, new Set(["text"]))
      ).trim();
      const exitCode = num(msg.exitCode ?? msg.exit_code);
      const failed = msg.isError === true || msg.cancelled === true || (exitCode !== null && exitCode !== 0);
      const turn = this.ensureTurn(msgTs);
      const callId = str(entry.id) || `bash-${turn.tools.length + 1}`;
      const title = cmd ? cleanSingleLine(cmd, 180) : "bash";
      this.addTool(turn, {
        callId,
        toolKind: "execute",
        title,
        files: [],
        status: failed ? "failed" : "completed",
        outputPreview: outText ? capHeadTail(outText, 8192, 4096) : null,
        timestamp: msgTs,
      });
      if (failed) {
        this.hasError = true;
        turn.errors.push({
          message: capText(outText || "Command failed", 2048),
          code: null,
          contextLabel: title,
          timestamp: msgTs,
        });
      }
      return;
    }

    if (role === "assistant") {
      const provider = str(msg.provider);
      const modelId = str(msg.model);
      if (modelId) {
        this.model = provider && !modelId.includes("/") ? `${provider}/${modelId}` : modelId;
      }
      const turn = this.ensureTurn(msgTs);
      if (this.model) turn.model = this.model;

      const content = msg.content;
      if (typeof content === "string") {
        if (content.trim()) turn.assistantParts.push(content);
      } else if (Array.isArray(content)) {
        for (const rawBlock of content) {
          if (typeof rawBlock === "string") {
            if (rawBlock.trim()) turn.assistantParts.push(rawBlock);
            continue;
          }
          const block = obj(rawBlock);
          const blockType = str(block.type);
          if (blockType === "text") {
            const text = str(block.text);
            if (text.trim()) turn.assistantParts.push(text);
          } else if (blockType === "thinking") {
            const thinking = str(block.thinking) || str(block.text);
            if (thinking.trim()) turn.reasoningParts.push(thinking.trim());
          } else if (blockType === "toolCall" || blockType === "tool_use") {
            const name = str(block.name) || "tool";
            const callId = str(block.id);
            const args = obj(block.arguments ?? block.input);
            const kind = inferToolKind(name);
            const files = extractPathsFromObject(args);
            const title = formatToolTitle(name, kind, args, files);
            const diffSummary = kind === "edit" || kind === "write" ? extractEditDiffSummary(args) : null;
            this.addTool(turn, { callId, toolKind: kind, title, files, diffSummary, timestamp: msgTs });
          }
        }
      }

      const stopReason = str(msg.stopReason);
      if (stopReason === "error") {
        turn.status = "failed";
        this.hasError = true;
        const errMsg = str(msg.errorMessage) || "Assistant turn failed";
        turn.errors.push({ message: errMsg, code: "error", contextLabel: null, timestamp: msgTs });
      } else if (stopReason === "aborted") {
        turn.status = "interrupted";
      } else if (stopReason === "stop") {
        turn.status = "completed";
      }
      return;
    }

    if (role === "toolResult") {
      const callId = str(msg.toolCallId);
      const isError = msg.isError === true;
      const outText = extractPlainTextBlocks(msg.content, new Set(["text"])).trim();
      const tool = this.findToolById(callId);
      if (tool) {
        tool.status = isError ? "failed" : "completed";
        if (outText) tool.outputPreview = capHeadTail(outText, 8192, 4096);
        // Harvest files touched by nested calls (e.g. Pi `codemode` executing `read`/`edit`/`write`).
        const nestedCalls = arr(obj(msg.nestedCalls).calls);
        if (nestedCalls.length > 0) {
          const seen = new Set(tool.files);
          for (const rawNested of nestedCalls) {
            const nested = obj(rawNested);
            const nestedName = str(nested.name);
            const nestedKind = inferToolKind(nestedName);
            const nestedFiles = extractPathsFromObject(obj(nested.arguments));
            for (const f of nestedFiles) {
              if (!seen.has(f)) {
                seen.add(f);
                tool.files.push(f);
              }
            }
            if ((nestedKind === "edit" || nestedKind === "write") && nestedFiles.length > 0) {
              this.hasDiff = true;
              this.addModifiedFiles(nestedFiles);
            }
          }
        }
      }
      if (isError) {
        this.hasError = true;
        const turn = this.ensureTurn(msgTs);
        turn.errors.push({
          message: capText(outText || "Tool failed", 2048),
          code: null,
          contextLabel: tool?.title ?? (str(msg.toolName) || null),
          timestamp: msgTs,
        });
      }
    }
  }

  private ingestGrok(entry: JsonObject, metadataOnly: boolean): void {
    const params = obj(entry.params);
    const sid = str(params.sessionId);
    if (sid && !this.nativeId) this.nativeId = sid;
    const paramsMeta = obj(params._meta);
    const ts = parseTimestamp(paramsMeta.agentTimestampMs ?? entry.timestamp);
    this.recordTimestamp(ts);

    const method = str(entry.method);
    const upd = obj(params.update);
    const kind = str(upd.sessionUpdate);
    if (!kind) return;

    if (kind === "session_info_update") {
      const nextTitle = sanitizeNativeTitle(str(upd.title));
      if (nextTitle) this.explicitTitle = nextTitle;
      return;
    }

    if (metadataOnly) {
      if (kind === "user_message_chunk") {
        const m = str(obj(upd._meta).modelId);
        if (m) this.model = m;
      }
      return;
    }

    if (method === "_x.ai/session/update") {
      if (kind === "turn_completed") {
        const turn = this.currentTurn;
        if (turn) {
          const reason = str(upd.stop_reason).toLowerCase();
          if (reason === "cancelled") turn.status = "interrupted";
          else if (reason === "refusal" || reason === "error") {
            turn.status = "failed";
            this.hasError = true;
          } else {
            turn.status = "completed";
          }
        }
        this.grokTurnHasOutput = true;
      }
      return;
    }

    if (method !== "session/update") return;

    if (kind === "user_message_chunk") {
      const updMeta = obj(upd._meta);
      const m = str(updMeta.modelId);
      if (m) this.model = m;
      const text = str(obj(upd.content).text);
      if (!text) return;
      const promptIdx = num(updMeta.promptIndex);
      const isNewTurn =
        !this.currentTurn ||
        this.grokTurnHasOutput ||
        (promptIdx !== null && this.lastGrokPromptIndex !== null && promptIdx !== this.lastGrokPromptIndex);
      if (isNewTurn) {
        this.startTurn(text, ts);
        this.grokTurnHasOutput = false;
        this.lastGrokPromptIndex = promptIdx;
      } else if (this.currentTurn) {
        this.currentTurn.userText += text;
        if (!this.firstUserPrompt && this.currentTurn.userText.trim()) {
          this.firstUserPrompt = this.currentTurn.userText.trim();
        }
      }
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = str(obj(upd.content).text);
      if (!text) return;
      const turn = this.ensureTurn(ts);
      this.grokTurnHasOutput = true;
      if (this.model && !turn.model) turn.model = this.model;
      if (turn.assistantParts.length === 0) turn.assistantParts.push(text);
      else turn.assistantParts[turn.assistantParts.length - 1] += text;
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text = str(obj(upd.content).text);
      if (!text) return;
      const turn = this.ensureTurn(ts);
      this.grokTurnHasOutput = true;
      if (turn.reasoningParts.length === 0) turn.reasoningParts.push(text);
      else turn.reasoningParts[turn.reasoningParts.length - 1] += text;
      return;
    }

    if (kind === "tool_call") {
      const turn = this.ensureTurn(ts);
      this.grokTurnHasOutput = true;
      const callId = str(upd.toolCallId);
      const xaiTool = obj(obj(upd._meta)["x.ai/tool"]);
      const rawName = str(xaiTool.name) || str(upd.title) || "tool";
      const rawKind = (str(upd.kind) || str(xaiTool.kind)).toLowerCase();
      const toolKind: ToolKind =
        rawKind === "read" ||
        rawKind === "edit" ||
        rawKind === "write" ||
        rawKind === "search" ||
        rawKind === "execute" ||
        rawKind === "fetch" ||
        rawKind === "mcp" ||
        rawKind === "agent"
          ? rawKind
          : rawKind === "delete" || rawKind === "move"
            ? "edit"
            : inferToolKind(rawName);
      const args = obj(upd.rawInput);
      const locFiles = arr(upd.locations)
        .map((loc) => str(obj(loc).path).trim())
        .filter(Boolean);
      const extracted = extractAcpToolContent(upd.content);
      const files = [...new Set([...extractPathsFromObject(args), ...locFiles, ...extracted.files])];
      const title = str(upd.title) || formatToolTitle(rawName, toolKind, args, files);
      const diffSummary =
        extracted.diffSummary ?? (toolKind === "edit" || toolKind === "write" ? extractEditDiffSummary(args) : null);
      this.addTool(turn, { callId, toolKind, title, files, diffSummary, timestamp: ts });
      return;
    }

    if (kind === "tool_call_update") {
      const callId = str(upd.toolCallId);
      const tool = this.findToolById(callId);
      const rawStatus = str(upd.status || obj(paramsMeta.updateParams).status).toLowerCase();
      const updTitle = str(upd.title);
      if (tool) {
        const rawKind = str(upd.kind).toLowerCase();
        if (
          rawKind === "read" ||
          rawKind === "edit" ||
          rawKind === "write" ||
          rawKind === "search" ||
          rawKind === "execute" ||
          rawKind === "fetch" ||
          rawKind === "mcp" ||
          rawKind === "agent"
        ) {
          tool.toolKind = rawKind;
        } else if (rawKind === "delete" || rawKind === "move") {
          tool.toolKind = "edit";
        }
        if (updTitle && updTitle.length > tool.title.length) tool.title = updTitle;
        if (rawStatus === "failed" || rawStatus === "error") {
          tool.status = "failed";
          this.hasError = true;
        } else if (rawStatus === "completed") {
          tool.status = "completed";
        }
        const extracted = extractAcpToolContent(upd.content);
        const updArgs = obj(upd.rawInput);
        const locFiles = arr(upd.locations)
          .map((loc) => str(obj(loc).path).trim())
          .filter(Boolean);
        const newFiles = [...new Set([...extractPathsFromObject(updArgs), ...locFiles, ...extracted.files])];
        if (newFiles.length > 0) {
          const seen = new Set(tool.files);
          for (const f of newFiles) {
            if (!seen.has(f)) {
              seen.add(f);
              tool.files.push(f);
            }
          }
        }
        const nextDiff =
          extracted.diffSummary ??
          (tool.toolKind === "edit" || tool.toolKind === "write" ? extractEditDiffSummary(updArgs) : null);
        if (nextDiff) tool.diffSummary = nextDiff;
        if (tool.toolKind === "edit" || tool.toolKind === "write" || extracted.diffSummary) {
          this.hasDiff = true;
          this.addModifiedFiles(newFiles.length > 0 ? newFiles : tool.files);
        }
        if (extracted.text) tool.outputPreview = capHeadTail(extracted.text, 8192, 4096);
      }
    }
  }

  toHistoryTurns(dropLeadingOrphanIfOtherTurnsExist = false): NativeHistoryTurn[] {
    this.finalize();
    let source = this.turns;
    if (dropLeadingOrphanIfOtherTurnsExist && source.length > 1 && source[0]?.isContinuation && !source[0]?.userText) {
      source = source.slice(1);
    }

    return source.map((turn, idx): NativeHistoryTurn => {
      const reasoning = turn.reasoningParts.join("\n").trim();
      const tools: NativeHistoryToolSummary[] = turn.tools.map((t) => ({
        toolKind: t.toolKind,
        title: cleanSingleLine(t.title, 200) || "tool",
        status: t.status,
        files: t.files.slice(0, 12),
        ...(t.outputPreview ? { outputPreview: capHeadTail(sanitizeText(t.outputPreview), 2048, 1024) } : {}),
      }));
      return {
        turnIndex: idx + 1,
        userText: sanitizeText(turn.userText),
        assistantText: sanitizeText(turn.assistantParts.join("\n")),
        ...(reasoning ? { reasoningText: capText(sanitizeText(reasoning), 16_384) } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.runtimeModel ? { runtimeModel: turn.runtimeModel } : {}),
        status: turn.status,
        timestamp: turn.timestamp,
      };
    });
  }

  toExtractDocs(maxExtractedTextBytes: number): { docs: NativeSessionExtractDoc[]; truncatedByTextCap: boolean } {
    this.finalize();
    const docs: NativeSessionExtractDoc[] = [];
    let usedBytes = 0;
    let truncatedByTextCap = false;

    const pushDoc = (doc: NativeSessionExtractDoc): boolean => {
      const docBytes =
        Buffer.byteLength(doc.title, "utf8") +
        Buffer.byteLength(doc.meta, "utf8") +
        Buffer.byteLength(doc.content, "utf8") +
        Buffer.byteLength(doc.aux, "utf8");
      if (docBytes === 0) return true;
      if (usedBytes + docBytes > maxExtractedTextBytes) {
        truncatedByTextCap = true;
        return false;
      }
      usedBytes += docBytes;
      docs.push(doc);
      return true;
    };

    for (const turn of this.turns) {
      if (turn.userText) {
        const ok = pushDoc({
          turnIndex: turn.turnIndex,
          field: "user",
          contextLabel: null,
          title: "",
          meta: "",
          content: capText(sanitizeText(turn.userText), 32_768),
          aux: "",
          timestamp: turn.timestamp,
        });
        if (!ok) break;
      }

      const assistantJoined = turn.assistantParts.join("\n").trim();
      if (assistantJoined) {
        const ok = pushDoc({
          turnIndex: turn.turnIndex,
          field: "assistant",
          contextLabel: null,
          title: "",
          meta: turn.model ?? "",
          content: capText(sanitizeText(assistantJoined), 32_768),
          aux: "",
          timestamp: turn.timestamp,
        });
        if (!ok) break;
      }

      const reasoningJoined = turn.reasoningParts.join("\n").trim();
      if (reasoningJoined) {
        const ok = pushDoc({
          turnIndex: turn.turnIndex,
          field: "reasoning",
          contextLabel: null,
          title: "",
          meta: "",
          content: "",
          aux: capText(sanitizeText(reasoningJoined), 3_072),
          timestamp: turn.timestamp,
        });
        if (!ok) break;
      }

      for (const tool of turn.tools) {
        const title = cleanSingleLine(tool.title, 240);
        const meta = tool.files.join(" ");
        const content = tool.diffSummary ? capText(sanitizeText(tool.diffSummary), 1_536) : "";
        // Skip raw file-content dumps from read/search tools in the trigram aux index (paths stay in title/meta).
        const isReadLike = /^(?:read|read_file|view_file|glob|grep|find|list_dir|search)\b/i.test(title);
        const aux = tool.outputPreview && !isReadLike ? capHeadTail(sanitizeText(tool.outputPreview), 1_536, 768) : "";
        const ok = pushDoc({
          turnIndex: turn.turnIndex,
          field: "tool",
          contextLabel: tool.files[0] ?? (title || null),
          title,
          meta,
          content,
          aux,
          timestamp: tool.timestamp ?? turn.timestamp,
        });
        if (!ok) break;
      }
      if (truncatedByTextCap) break;

      for (const err of turn.errors) {
        const ok = pushDoc({
          turnIndex: turn.turnIndex,
          field: "error",
          contextLabel: err.contextLabel,
          title: "",
          meta: err.code ?? "",
          content: capText(sanitizeText(err.message), 4096),
          aux: "",
          timestamp: err.timestamp ?? turn.timestamp,
        });
        if (!ok) break;
      }
      if (truncatedByTextCap) break;
    }

    return { docs, truncatedByTextCap };
  }
}

// ---------------------------------------------------------------------------
// 1. Disk Discovery (Claude, Codex, Pi) — Zero Subprocesses
// ---------------------------------------------------------------------------

interface CodexIndexEntry {
  threadName: string | null;
  updatedAt: number | null;
}

async function readCodexSessionIndex(rootDir: string, signal?: AbortSignal): Promise<Map<string, CodexIndexEntry>> {
  const indexMap = new Map<string, CodexIndexEntry>();
  const indexPath = join(rootDir, "session_index.jsonl");
  const info = await stat(indexPath).catch(() => null);
  if (!info?.isFile() || info.size <= 0) return indexMap;

  await streamJsonlLines(
    indexPath,
    {
      startOffset: 0,
      maxBytesToScan: CODEX_INDEX_MAX_BYTES,
      maxLineBytes: MAX_LINE_BYTES,
      ...(signal ? { signal } : {}),
    },
    (line) => {
      const entry = parseLine(line);
      if (!entry) return;
      const id = str(entry.id).trim();
      if (!id) return;
      const threadName = str(entry.thread_name).trim() || null;
      const updatedAt = parseTimestamp(entry.updated_at);
      indexMap.set(id, { threadName, updatedAt });
    },
  ).catch(() => {});

  return indexMap;
}

function defaultTitleFor(executor: NativeDiskExecutor, nativeId: string): string {
  const label =
    executor === "claude" ? "Claude" : executor === "codex" ? "Codex" : executor === "grok" ? "Grok Build" : "Pi";
  return `${label} ${nativeId.slice(0, 8)}`;
}

async function readGrokSummaryMeta(sessionDir: string): Promise<{
  nativeId: string | null;
  cwd: string | null;
  title: string | null;
  model: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  turnCount: number | null;
} | null> {
  try {
    const raw = await readFile(join(sessionDir, "summary.json"), "utf8");
    const parsed = obj(JSON.parse(raw));
    const info = obj(parsed.info);
    const nativeId = str(info.id).trim() || null;
    const cwd = str(info.cwd).trim() || null;
    const title =
      sanitizeNativeTitle(str(parsed.generated_title)) ??
      sanitizeNativeTitle(str(parsed.session_summary)) ??
      sanitizeNativeTitle(str(parsed.last_turn_summary)) ??
      null;
    const model = str(parsed.current_model_id).trim() || null;
    const createdAt = parseTimestamp(parsed.created_at);
    const updatedAt = parseTimestamp(parsed.updated_at ?? parsed.last_active_at);
    const nextTurn = num(parsed.next_trace_turn);
    const turnCount = nextTurn !== null && nextTurn > 0 ? Math.trunc(nextTurn) : null;
    return { nativeId, cwd, title, model, createdAt, updatedAt, turnCount };
  } catch {
    return null;
  }
}

function decodeGrokCwdDir(encoded: string): string | null {
  if (!encoded) return null;
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.startsWith("/") || /^[A-Za-z]:[\\/]/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

async function discoverGrokTarget(
  target: NativeDiskScanTarget,
  opts: DiscoverDiskNativeSessionsOptions,
): Promise<ScannedNativeSession[]> {
  const cwdEntries = await readdir(target.rootDir, { withFileTypes: true }).catch(() => []);
  const discovered: Array<{ file: DiscoveredFile; cwdDirName: string; sessionDir: string; sessionDirName: string }> =
    [];

  for (const cwdEntry of cwdEntries) {
    if (opts.signal?.aborted) break;
    if ((!cwdEntry.isDirectory() && !cwdEntry.isSymbolicLink()) || cwdEntry.name.startsWith(".")) continue;
    const cwdPath = join(target.rootDir, cwdEntry.name);
    const sessEntries = await readdir(cwdPath, { withFileTypes: true }).catch(() => []);
    for (const sessEntry of sessEntries) {
      if (opts.signal?.aborted) break;
      if ((!sessEntry.isDirectory() && !sessEntry.isSymbolicLink()) || sessEntry.name.startsWith(".")) continue;
      const sessionDir = join(cwdPath, sessEntry.name);
      const updatesPath = join(sessionDir, "updates.jsonl");
      const info = await stat(updatesPath).catch(() => null);
      if (!info?.isFile() || info.size === 0) continue;
      discovered.push({
        file: {
          filePath: updatesPath,
          name: "updates.jsonl",
          mtimeMs: info.mtimeMs,
          birthtimeMs: info.birthtimeMs,
          size: info.size,
        },
        cwdDirName: cwdEntry.name,
        sessionDir,
        sessionDirName: sessEntry.name,
      });
    }
  }

  discovered.sort((a, b) => b.file.mtimeMs - a.file.mtimeMs);
  const limit = opts.limitPerExecutor;
  const candidates = limit !== undefined ? discovered.slice(0, Math.max(limit * 2, limit + 16)) : discovered;

  const scanned = await mapWithConcurrency(
    candidates,
    IO_CONCURRENCY,
    async (item): Promise<ScannedNativeSession | null> => {
      if (opts.signal?.aborted) return null;
      const [summary, head] = await Promise.all([
        readGrokSummaryMeta(item.sessionDir),
        readJsonlHead(item.file.filePath, DISCOVERY_HEAD_BYTES, {
          ...(opts.signal ? { signal: opts.signal } : {}),
        }).catch(() => null),
      ]);
      if (!head) return null;

      let firstUserPrompt: string | null = null;
      let userTurns = 0;
      let model = summary?.model ?? null;
      let createdAt = summary?.createdAt ?? null;
      let lastPromptIdx: number | null = null;
      let hasAssistantOrTool = false;

      for (const line of head.lines) {
        const entry = parseLine(line);
        if (!entry) continue;
        const params = obj(entry.params);
        const ts = parseTimestamp(obj(params._meta).agentTimestampMs ?? entry.timestamp);
        if (ts !== null && (createdAt === null || ts < createdAt)) createdAt = ts;
        if (str(entry.method) !== "session/update") continue;
        const upd = obj(params.update);
        const kind = str(upd.sessionUpdate);
        if (kind === "user_message_chunk") {
          const m = str(obj(upd._meta).modelId);
          if (m && !model) model = m;
          const text = str(obj(upd.content).text);
          const pIdx = num(obj(upd._meta).promptIndex);
          if (text) {
            if (
              userTurns === 0 ||
              hasAssistantOrTool ||
              (pIdx !== null && lastPromptIdx !== null && pIdx !== lastPromptIdx)
            ) {
              userTurns += 1;
              hasAssistantOrTool = false;
              lastPromptIdx = pIdx;
              if (!firstUserPrompt) firstUserPrompt = text;
            } else if (userTurns === 1 && firstUserPrompt) {
              firstUserPrompt += text;
            }
          }
        } else if (kind === "agent_message_chunk" || kind === "tool_call") {
          hasAssistantOrTool = true;
        }
      }

      // Skip empty hook-only sessions with zero conversation turns.
      if (head.eof && userTurns === 0 && !summary?.title && (summary?.turnCount ?? 0) === 0) {
        return null;
      }

      const nativeId = summary?.nativeId || item.sessionDirName;
      const cwd = summary?.cwd || decodeGrokCwdDir(item.cwdDirName);
      const explicitTitle = summary?.title ?? null;
      const cleanPrompt = firstUserPrompt ? stripInjectedPromptEnvelopes(firstUserPrompt) : "";
      const previewSource = cleanPrompt || explicitTitle || "";
      const titleSource = explicitTitle || cleanPrompt || "";
      const title = titleSource ? cleanSingleLine(titleSource, 100) : defaultTitleFor("grok", nativeId);
      const preview = previewSource ? cleanSingleLine(previewSource, 240) : null;
      const updatedAt = Math.max(Math.trunc(item.file.mtimeMs), summary?.updatedAt ?? 0);
      const resolvedCreatedAt = createdAt ?? Math.trunc(item.file.birthtimeMs || item.file.mtimeMs);

      return {
        executor: "grok",
        nativeId,
        title,
        cwd,
        updatedAt,
        turnCount: summary?.turnCount ?? (head.eof ? userTurns : null),
        preview,
        sourceKind: "disk_jsonl",
        filePath: item.file.filePath,
        fileMtimeMs: item.file.mtimeMs,
        fileSize: item.file.size,
        createdAt: resolvedCreatedAt,
        branch: null,
        model,
        profileName: target.profileName ?? null,
      };
    },
  );

  const valid = scanned.filter((s): s is ScannedNativeSession => s !== null);
  return limit !== undefined ? valid.slice(0, limit) : valid;
}

async function discoverClaudeTarget(
  target: NativeDiskScanTarget,
  opts: DiscoverDiskNativeSessionsOptions,
): Promise<ScannedNativeSession[]> {
  const files = await collectJsonlFiles(target.rootDir, {
    minDepth: 1,
    maxDepth: 1,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const limit = opts.limitPerExecutor;
  // Keep modest headroom when limitPerExecutor is set in case top files are pure sidechains.
  const candidates = limit !== undefined ? files.slice(0, Math.max(limit * 2, limit + 16)) : files;

  const scanned = await mapWithConcurrency(
    candidates,
    IO_CONCURRENCY,
    async (file): Promise<ScannedNativeSession | null> => {
      if (opts.signal?.aborted) return null;
      const head = await readJsonlHead(file.filePath, DISCOVERY_HEAD_BYTES, {
        ...(opts.signal ? { signal: opts.signal } : {}),
      }).catch(() => null);
      if (!head) return null;

      let lines = head.lines;
      let eof = head.eof;
      const fileStemId = basename(file.name, ".jsonl");

      const scanLines = (rawLines: string[]) => {
        let nativeId = "";
        let cwd: string | null = null;
        let branch: string | null = null;
        let model: string | null = null;
        let createdAt: number | null = null;
        let customTitle: string | null = null;
        let aiTitle: string | null = null;
        let summary: string | null = null;
        let agentName: string | null = null;
        let firstUserPrompt: string | null = null;
        let lastPrompt: string | null = null;
        let userTurns = 0;
        let sidechainMessages = 0;
        let mainMessages = 0;

        for (const line of rawLines) {
          const entry = parseLine(line);
          if (!entry) continue;
          if (entry.isSidechain === true) {
            if (entry.type === "user" || entry.type === "assistant") sidechainMessages += 1;
            continue;
          }
          const sid = str(entry.sessionId);
          if (sid && !nativeId) nativeId = sid;
          const c = str(entry.cwd);
          if (c && !cwd) cwd = c;
          const b = str(entry.gitBranch);
          if (b && !branch) branch = b;
          const ts = parseTimestamp(entry.timestamp);
          if (ts !== null && (createdAt === null || ts < createdAt)) createdAt = ts;

          const type = str(entry.type);
          if (type === "custom-title") {
            const val = sanitizeNativeTitle(str(entry.customTitle));
            if (val) customTitle = val;
          } else if (type === "ai-title") {
            const val = sanitizeNativeTitle(str(entry.aiTitle));
            if (val) aiTitle = val;
          } else if (type === "summary") {
            const val = sanitizeNativeTitle(str(entry.summary));
            if (val) summary = val;
          } else if (type === "agent-name") {
            const val = sanitizeNativeTitle(str(entry.agentName));
            if (val) agentName = val;
          } else if (type === "last-prompt") {
            const lp = str(entry.lastPrompt).trim();
            if (lp) lastPrompt = lp;
          } else if (type === "user") {
            if (entry.isMeta === true || entry.isCompactSummary === true) continue;
            mainMessages += 1;
            const content = obj(entry.message).content;
            const text =
              typeof content === "string" ? content.trim() : extractPlainTextBlocks(content, new Set(["text"])).trim();
            if (text) {
              userTurns += 1;
              if (!firstUserPrompt) firstUserPrompt = text;
            }
          } else if (type === "assistant") {
            mainMessages += 1;
            const m = str(obj(entry.message).model);
            if (m && !model) model = m;
          }
        }

        return {
          nativeId,
          cwd,
          branch,
          model,
          createdAt,
          customTitle,
          aiTitle,
          summary,
          agentName,
          firstUserPrompt,
          lastPrompt,
          userTurns,
          sidechainMessages,
          mainMessages,
        };
      };

      let parsed = scanLines(lines);
      if (!parsed.firstUserPrompt && !eof) {
        const expanded = await readJsonlHead(file.filePath, DISCOVERY_EXPANDED_HEAD_BYTES, {
          ...(opts.signal ? { signal: opts.signal } : {}),
        }).catch(() => null);
        if (expanded) {
          lines = expanded.lines;
          eof = expanded.eof;
          parsed = scanLines(lines);
        }
      }

      // Claude appends custom-title / ai-title / summary / last-prompt near the end of transcripts;
      // scan a bounded tail window on larger files so renames and generated titles are never missed.
      let tailParsed: ReturnType<typeof scanLines> | null = null;
      if (!eof) {
        const tail = await readJsonlTail(file.filePath, DISCOVERY_HEAD_BYTES, {
          ...(opts.signal ? { signal: opts.signal } : {}),
        }).catch(() => null);
        if (tail && tail.lines.length > 0) {
          tailParsed = scanLines(tail.lines);
        }
      }

      // Skip pure sidechain files that contain only sidechain messages and zero main-thread messages.
      if (eof && parsed.sidechainMessages > 0 && parsed.mainMessages === 0) {
        return null;
      }

      const nativeId = parsed.nativeId || tailParsed?.nativeId || fileStemId;
      const explicitTitle =
        tailParsed?.customTitle ??
        parsed.customTitle ??
        tailParsed?.aiTitle ??
        parsed.aiTitle ??
        tailParsed?.summary ??
        parsed.summary ??
        tailParsed?.agentName ??
        parsed.agentName ??
        null;
      const cleanFirstPrompt = parsed.firstUserPrompt ? stripInjectedPromptEnvelopes(parsed.firstUserPrompt) : "";
      const cleanLastPrompt =
        (tailParsed?.lastPrompt ? stripInjectedPromptEnvelopes(tailParsed.lastPrompt) : "") ||
        (parsed.lastPrompt ? stripInjectedPromptEnvelopes(parsed.lastPrompt) : "");
      const previewSource = cleanFirstPrompt || cleanLastPrompt || explicitTitle || "";
      const preview = previewSource ? cleanSingleLine(previewSource, 240) : null;
      const titleSource = explicitTitle || cleanFirstPrompt || cleanLastPrompt || "";
      const title = titleSource ? cleanSingleLine(titleSource, 100) : defaultTitleFor("claude", nativeId);
      const updatedAt = Math.trunc(file.mtimeMs);
      const createdAt = parsed.createdAt ?? Math.trunc(file.birthtimeMs || file.mtimeMs);

      return {
        executor: "claude",
        nativeId,
        title,
        cwd: parsed.cwd,
        updatedAt,
        turnCount: eof ? parsed.userTurns : null,
        preview,
        sourceKind: "disk_jsonl",
        filePath: file.filePath,
        fileMtimeMs: file.mtimeMs,
        fileSize: file.size,
        createdAt,
        branch: parsed.branch,
        model: parsed.model,
        profileName: target.profileName ?? null,
      };
    },
  );

  const valid = scanned.filter((s): s is ScannedNativeSession => s !== null);
  return limit !== undefined ? valid.slice(0, limit) : valid;
}

async function discoverCodexTarget(
  target: NativeDiskScanTarget,
  opts: DiscoverDiskNativeSessionsOptions,
): Promise<ScannedNativeSession[]> {
  const [indexMap, activeFiles, archivedFiles] = await Promise.all([
    readCodexSessionIndex(target.rootDir, opts.signal),
    collectJsonlFiles(join(target.rootDir, "sessions"), {
      minDepth: 0,
      maxDepth: 5,
      ...(opts.signal ? { signal: opts.signal } : {}),
    }),
    collectJsonlFiles(join(target.rootDir, "archived_sessions"), {
      minDepth: 0,
      maxDepth: 2,
      ...(opts.signal ? { signal: opts.signal } : {}),
    }),
  ]);

  const files = [...activeFiles, ...archivedFiles].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = opts.limitPerExecutor;
  const candidates = limit !== undefined ? files.slice(0, Math.max(limit * 2, limit + 16)) : files;

  const scanned = await mapWithConcurrency(
    candidates,
    IO_CONCURRENCY,
    async (file): Promise<ScannedNativeSession | null> => {
      if (opts.signal?.aborted) return null;
      const head = await readJsonlHead(file.filePath, DISCOVERY_HEAD_BYTES, {
        ...(opts.signal ? { signal: opts.signal } : {}),
      }).catch(() => null);
      if (!head) return null;

      const parseHead = (rawLines: string[]) => {
        let nativeId = "";
        let cwd: string | null = null;
        let branch: string | null = null;
        let model: string | null = null;
        let createdAt: number | null = null;
        let firstUserPrompt: string | null = null;
        let userTurns = 0;
        let sawSessionMeta = false;
        let isSubagent = false;
        let lastUserSource: "response_item" | "event_msg" | null = null;
        let lastUserText: string | null = null;

        for (const line of rawLines) {
          const entry = parseLine(line);
          if (!entry) continue;
          const type = str(entry.type);
          const payload = obj(entry.payload);
          const ts = parseTimestamp(payload.timestamp) ?? parseTimestamp(entry.timestamp);
          if (ts !== null && (createdAt === null || ts < createdAt)) createdAt = ts;

          if (type === "session_meta") {
            sawSessionMeta = true;
            if (isCodexSubagentSource(payload.source)) isSubagent = true;
            const id = str(payload.id) || str(payload.session_id);
            if (id) nativeId = id;
            const c = str(payload.cwd);
            if (c) cwd = c;
            const b = str(obj(payload.git).branch);
            if (b) branch = b;
          } else if (type === "turn_context") {
            const m = str(payload.model);
            if (m && !model) model = m;
            const c = str(payload.cwd);
            if (c && !cwd) cwd = c;
          } else if (type === "response_item" && str(payload.type) === "message") {
            const role = str(payload.role);
            if (role === "user") {
              const text = extractCodexUserMessageText(payload.content);
              if (text) {
                if (lastUserSource === "event_msg" && lastUserText === text) continue;
                lastUserSource = "response_item";
                lastUserText = text;
                userTurns += 1;
                if (!firstUserPrompt) firstUserPrompt = text;
              }
            } else if (role === "assistant") {
              lastUserSource = null;
              lastUserText = null;
            }
          } else if (type === "event_msg" && str(payload.type) === "user_message") {
            const text = (
              str(payload.message) ||
              str(payload.text) ||
              extractCodexUserMessageText(payload.content)
            ).trim();
            if (text && !isCodexBootstrapText(text)) {
              if (lastUserSource === "response_item" && lastUserText === text) continue;
              lastUserSource = "event_msg";
              lastUserText = text;
              userTurns += 1;
              if (!firstUserPrompt) firstUserPrompt = text;
            }
          } else if (type === "event_msg" && str(payload.type) === "agent_message") {
            lastUserSource = null;
            lastUserText = null;
          }
        }

        return { nativeId, cwd, branch, model, createdAt, firstUserPrompt, userTurns, sawSessionMeta, isSubagent };
      };

      let eof = head.eof;
      let parsed = parseHead(head.lines);
      const provisionalId = parsed.nativeId || extractCodexIdFromName(file.filePath);
      const indexed = indexMap.get(provisionalId);

      // If session_meta was >32 KiB, or thread_name is absent and the AGENTS.md bootstrap exceeded 32 KiB,
      // do one bounded expanded head read (128 KiB) to pick up metadata / first real user prompt.
      if (!eof && (!parsed.sawSessionMeta || (!indexed?.threadName && !parsed.firstUserPrompt))) {
        const expanded = await readJsonlHead(file.filePath, DISCOVERY_EXPANDED_HEAD_BYTES, {
          ...(opts.signal ? { signal: opts.signal } : {}),
        }).catch(() => null);
        if (expanded) {
          eof = expanded.eof;
          parsed = parseHead(expanded.lines);
        }
      }

      if (parsed.isSubagent) return null;

      const nativeId = parsed.nativeId || provisionalId;
      const indexEntry = indexMap.get(nativeId) ?? indexed;
      const threadName = sanitizeNativeTitle(indexEntry?.threadName);
      const cleanPrompt = parsed.firstUserPrompt ? stripInjectedPromptEnvelopes(parsed.firstUserPrompt) : "";
      const titleSource = threadName || cleanPrompt || "";
      const previewSource = cleanPrompt || threadName || "";

      const title = titleSource ? cleanSingleLine(titleSource, 100) : defaultTitleFor("codex", nativeId);
      const preview = previewSource ? cleanSingleLine(previewSource, 240) : null;
      const updatedAt = Math.max(Math.trunc(file.mtimeMs), indexEntry?.updatedAt ?? 0);
      const createdAt = parsed.createdAt ?? Math.trunc(file.birthtimeMs || file.mtimeMs);

      return {
        executor: "codex",
        nativeId,
        title,
        cwd: parsed.cwd,
        updatedAt,
        turnCount: eof ? parsed.userTurns : null,
        preview,
        sourceKind: "disk_jsonl",
        filePath: file.filePath,
        fileMtimeMs: file.mtimeMs,
        fileSize: file.size,
        createdAt,
        branch: parsed.branch,
        model: parsed.model,
        profileName: target.profileName ?? null,
      };
    },
  );

  const valid = scanned.filter((s): s is ScannedNativeSession => s !== null);
  return limit !== undefined ? valid.slice(0, limit) : valid;
}

async function discoverPiTarget(
  target: NativeDiskScanTarget,
  opts: DiscoverDiskNativeSessionsOptions,
): Promise<ScannedNativeSession[]> {
  const files = await collectJsonlFiles(target.rootDir, {
    minDepth: 0,
    maxDepth: 2,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const limit = opts.limitPerExecutor;
  const candidates = limit !== undefined ? files.slice(0, Math.max(limit * 2, limit + 16)) : files;

  const scanned = await mapWithConcurrency(
    candidates,
    IO_CONCURRENCY,
    async (file): Promise<ScannedNativeSession | null> => {
      if (opts.signal?.aborted) return null;
      const head = await readJsonlHead(file.filePath, DISCOVERY_HEAD_BYTES, {
        ...(opts.signal ? { signal: opts.signal } : {}),
      }).catch(() => null);
      if (!head) return null;

      const parseHead = (rawLines: string[]) => {
        const rawEntries: JsonObject[] = [];
        let explicitName: string | null = null;
        for (const line of rawLines) {
          const entry = parseLine(line);
          if (!entry) continue;
          if (str(entry.type) === "session_info") {
            const n = str(entry.name) || str(entry.title);
            if (n.trim()) explicitName = n.trim();
          }
          rawEntries.push(entry);
        }
        const activeEntries = reconstructPiActiveEntries(rawEntries);

        let nativeId = "";
        let cwd: string | null = null;
        let model: string | null = null;
        let createdAt: number | null = null;
        let firstUserPrompt: string | null = null;
        let userTurns = 0;

        for (const entry of activeEntries) {
          const type = str(entry.type);
          const ts = parseTimestamp(entry.timestamp);
          if (ts !== null && (createdAt === null || ts < createdAt)) createdAt = ts;

          if (type === "session") {
            const id = str(entry.id);
            if (id) nativeId = id;
            const c = str(entry.cwd);
            if (c) cwd = c;
          } else if (type === "model_change") {
            const provider = str(entry.provider);
            const modelId = str(entry.modelId);
            if (modelId) model = provider ? `${provider}/${modelId}` : modelId;
          } else if (type === "session_info") {
            const n = str(entry.name) || str(entry.title);
            if (n.trim()) explicitName = n.trim();
          } else if (type === "message") {
            const msg = obj(entry.message);
            const role = str(msg.role);
            if (role === "user") {
              const text = extractPlainTextBlocks(msg.content, new Set(["text"])).trim();
              if (text) {
                userTurns += 1;
                if (!firstUserPrompt) firstUserPrompt = text;
              }
            } else if (role === "assistant" && !model) {
              const provider = str(msg.provider);
              const modelId = str(msg.model);
              if (modelId) model = provider && !modelId.includes("/") ? `${provider}/${modelId}` : modelId;
            }
          }
        }

        return { nativeId, cwd, model, explicitName, createdAt, firstUserPrompt, userTurns };
      };

      let eof = head.eof;
      let parsed = parseHead(head.lines);

      if (!eof && (!parsed.firstUserPrompt || !parsed.cwd)) {
        const expanded = await readJsonlHead(file.filePath, DISCOVERY_EXPANDED_HEAD_BYTES, {
          ...(opts.signal ? { signal: opts.signal } : {}),
        }).catch(() => null);
        if (expanded) {
          eof = expanded.eof;
          parsed = parseHead(expanded.lines);
        }
      }

      let explicitName = parsed.explicitName;

      // Pi appends `session_info` lines whenever `set_session_name` runs; read a bounded tail window
      // on larger files so later renames override earlier names.
      if (!eof) {
        const tail = await readJsonlTail(file.filePath, DISCOVERY_HEAD_BYTES, {
          ...(opts.signal ? { signal: opts.signal } : {}),
        }).catch(() => null);
        if (tail) {
          for (const line of tail.lines) {
            const entry = parseLine(line);
            if (!entry || str(entry.type) !== "session_info") continue;
            const n = str(entry.name) || str(entry.title);
            if (n.trim()) explicitName = n.trim();
          }
        }
      }

      const resolvedId = parsed.nativeId || extractPiIdFromName(file.filePath);
      const cleanExplicitName = sanitizeNativeTitle(explicitName);
      const cleanPrompt = parsed.firstUserPrompt ? stripInjectedPromptEnvelopes(parsed.firstUserPrompt) : "";
      const titleSource = cleanExplicitName || cleanPrompt || "";
      const previewSource = cleanPrompt || cleanExplicitName || "";
      const title = titleSource ? cleanSingleLine(titleSource, 100) : defaultTitleFor("pi", resolvedId);
      const preview = previewSource ? cleanSingleLine(previewSource, 240) : null;
      const updatedAt = Math.trunc(file.mtimeMs);
      const resolvedCreatedAt = parsed.createdAt ?? Math.trunc(file.birthtimeMs || file.mtimeMs);

      return {
        executor: "pi",
        nativeId: resolvedId,
        title,
        cwd: parsed.cwd,
        updatedAt,
        turnCount: eof ? parsed.userTurns : null,
        preview,
        sourceKind: "disk_jsonl",
        filePath: file.filePath,
        fileMtimeMs: file.mtimeMs,
        fileSize: file.size,
        createdAt: resolvedCreatedAt,
        branch: null,
        model: parsed.model,
        profileName: target.profileName ?? null,
      };
    },
  );

  const valid = scanned.filter((s): s is ScannedNativeSession => s !== null);
  return limit !== undefined ? valid.slice(0, limit) : valid;
}

/**
 * Discover native sessions across disk scan targets without spawning any external Agent process.
 * Returns deduplicated sessions sorted newest-first.
 */
export async function discoverDiskNativeSessions(
  targets: readonly NativeDiskScanTarget[],
  opts: DiscoverDiskNativeSessionsOptions = {},
): Promise<ScannedNativeSession[]> {
  const perTarget = await Promise.all(
    targets.map(async (target) => {
      if (opts.signal?.aborted) return [];
      switch (target.executor) {
        case "claude":
          return discoverClaudeTarget(target, opts);
        case "codex":
          return discoverCodexTarget(target, opts);
        case "pi":
          return discoverPiTarget(target, opts);
        case "grok":
          return discoverGrokTarget(target, opts);
      }
    }),
  );

  // Deduplicate by (executor, nativeId), keeping the newest updatedAt/mtimeMs.
  const deduped = new Map<string, ScannedNativeSession>();
  for (const list of perTarget) {
    for (const session of list) {
      const key = `${session.executor}:${session.nativeId}`;
      const existing = deduped.get(key);
      if (!existing || (session.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
        deduped.set(key, session);
      }
    }
  }

  const byExecutor = new Map<string, ScannedNativeSession[]>();
  for (const session of deduped.values()) {
    const bucket = byExecutor.get(session.executor);
    if (bucket) bucket.push(session);
    else byExecutor.set(session.executor, [session]);
  }

  const merged: ScannedNativeSession[] = [];
  for (const list of byExecutor.values()) {
    list.sort((a, b) => (b.updatedAt ?? b.fileMtimeMs ?? 0) - (a.updatedAt ?? a.fileMtimeMs ?? 0));
    merged.push(...(opts.limitPerExecutor !== undefined ? list.slice(0, opts.limitPerExecutor) : list));
  }

  merged.sort((a, b) => (b.updatedAt ?? b.fileMtimeMs ?? 0) - (a.updatedAt ?? a.fileMtimeMs ?? 0));
  return merged;
}

// ---------------------------------------------------------------------------
// 2. Incremental Indexing Extractor
// ---------------------------------------------------------------------------

/**
 * Stream newly appended JSONL lines starting at `startOffset` and extract redacted searchable
 * turn docs + updated session metadata, returning the exact `nextOffset` bookmark.
 */
export async function extractDiskNativeSessionIncremental(
  input: ExtractDiskNativeSessionInput,
): Promise<NativeSessionIncrementalResult> {
  const prev = input.existingSession;
  const info = await stat(input.filePath).catch(() => null);
  if (!info?.isFile()) {
    const fallbackSession: ScannedNativeSession = prev ?? {
      executor: input.executor,
      nativeId: input.nativeId,
      title: defaultTitleFor(input.executor, input.nativeId),
      cwd: null,
      updatedAt: null,
      turnCount: 0,
      preview: null,
      sourceKind: "disk_jsonl",
      filePath: input.filePath,
      fileMtimeMs: null,
      fileSize: null,
      createdAt: null,
    };
    return {
      session: fallbackSession,
      nextOffset: Math.max(0, Math.trunc(input.startOffset ?? 0)),
      truncatedIndex: false,
      parseStatus: "error",
      docs: [],
    };
  }

  // If the file was truncated or rewritten smaller than our previous bookmark, reset to 0.
  const requestedOffset = Math.max(0, Math.trunc(input.startOffset ?? 0));
  const wasReset = requestedOffset > info.size || (prev?.fileSize != null && info.size < prev.fileSize);
  const effectiveStartOffset = wasReset ? 0 : requestedOffset;

  const collector = new NativeTranscriptCollector(
    input.executor,
    input.nativeId,
    effectiveStartOffset > 0 && prev
      ? {
          cwd: prev.cwd,
          branch: prev.branch ?? null,
          model: prev.model ?? null,
          firstUserPrompt: prev.preview,
          createdAt: prev.createdAt ?? null,
          baseTurnCount: prev.turnCount ?? 0,
          modifiedFiles: prev.modifiedFiles ?? [],
          hasDiff: prev.hasDiff ?? false,
          hasTool: prev.hasTool ?? false,
          hasError: prev.hasError ?? false,
        }
      : {
          cwd: prev?.cwd ?? null,
          branch: prev?.branch ?? null,
          model: prev?.model ?? null,
          createdAt: prev?.createdAt ?? null,
        },
  );

  const maxBytesToScan = input.maxIndexBytes ?? DEFAULT_INCREMENTAL_SCAN_BYTES;
  const streamed = await streamJsonlLines(
    input.filePath,
    {
      startOffset: effectiveStartOffset,
      maxBytesToScan,
      maxLineBytes: MAX_LINE_BYTES,
      ...(input.signal ? { signal: input.signal } : {}),
    },
    (line) => {
      collector.ingestLine(line, false);
    },
  );
  collector.finalize();

  const { docs, truncatedByTextCap } = collector.toExtractDocs(MAX_INDEX_TEXT_PER_SESSION);
  const truncatedIndex = streamed.truncated || truncatedByTextCap;

  let parseStatus: "ok" | "partial" | "error";
  if (collector.malformedLines > 0 && collector.validJsonLines === 0) {
    parseStatus = "error";
  } else if (truncatedIndex || streamed.skippedOversizedLines > 0 || collector.malformedLines > 0) {
    parseStatus = "partial";
  } else {
    parseStatus = "ok";
  }

  const fallbackTitle = defaultTitleFor(input.executor, input.nativeId);
  const prevTitle = prev?.title && prev.title !== fallbackTitle ? prev.title : null;
  const resolvedExplicit = collector.resolvedExplicitTitle();
  const titleSource = resolvedExplicit || prevTitle || collector.firstUserPrompt || collector.lastPromptFallback || "";
  const previewSource =
    collector.firstUserPrompt || prev?.preview || collector.lastPromptFallback || resolvedExplicit || "";

  const session: ScannedNativeSession = {
    executor: input.executor,
    nativeId: collector.nativeId || input.nativeId,
    title: titleSource ? cleanSingleLine(titleSource, 100) : fallbackTitle,
    cwd: collector.cwd ?? prev?.cwd ?? null,
    updatedAt: Math.max(Math.trunc(info.mtimeMs), prev?.updatedAt ?? 0),
    turnCount: collector.totalTurnCount,
    preview: previewSource ? cleanSingleLine(previewSource, 240) : null,
    sourceKind: "disk_jsonl",
    filePath: input.filePath,
    fileMtimeMs: info.mtimeMs,
    fileSize: info.size,
    createdAt: collector.createdAt ?? prev?.createdAt ?? Math.trunc(info.birthtimeMs || info.mtimeMs),
    branch: collector.branch ?? prev?.branch ?? null,
    model: collector.model ?? prev?.model ?? null,
    profileName: prev?.profileName ?? null,
    modifiedFiles: [...collector.modifiedFiles],
    hasDiff: collector.hasDiff,
    hasTool: collector.hasTool,
    hasError: collector.hasError,
  };

  return {
    session,
    nextOffset: streamed.nextOffset,
    truncatedIndex,
    parseStatus,
    docs,
  };
}

// ---------------------------------------------------------------------------
// 3. Disk Session File Resolution & Bounded Read-Only Pagination
// ---------------------------------------------------------------------------

/** Locate the on-disk JSONL file for a specific `(executor, nativeId)` without spawning any CLI. */
export async function resolveDiskNativeSessionFile(
  executor: NativeDiskExecutor,
  nativeId: string,
  opts: { cwd?: string | null; env?: NodeJS.ProcessEnv; rootDir?: string } = {},
): Promise<string | null> {
  const env = opts.env ?? process.env;

  if (executor === "claude") {
    const projectsRoot = opts.rootDir ?? resolveClaudeProjectsRoot(env);
    const filename = `${nativeId}.jsonl`;
    if (opts.cwd) {
      const direct = join(projectsRoot, claudeProjectSlug(opts.cwd), filename);
      const info = await stat(direct).catch(() => null);
      if (info?.isFile()) return direct;
      const realCwd = await realpath(opts.cwd).catch(() => null);
      if (realCwd && realCwd !== opts.cwd) {
        const directReal = join(projectsRoot, claudeProjectSlug(realCwd), filename);
        const realInfo = await stat(directReal).catch(() => null);
        if (realInfo?.isFile()) return directReal;
      }
    }
    const projectDirs = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
    for (const dir of projectDirs) {
      if (!dir.isDirectory() && !dir.isSymbolicLink()) continue;
      if (dir.name.startsWith(".")) continue;
      const candidate = join(projectsRoot, dir.name, filename);
      const info = await stat(candidate).catch(() => null);
      if (info?.isFile()) return candidate;
    }
    return null;
  }

  if (executor === "codex") {
    const codexRoot = opts.rootDir ?? resolveCodexRoot(env);
    const [activeFiles, archivedFiles] = await Promise.all([
      collectJsonlFiles(join(codexRoot, "sessions"), { minDepth: 0, maxDepth: 5 }),
      collectJsonlFiles(join(codexRoot, "archived_sessions"), { minDepth: 0, maxDepth: 2 }),
    ]);
    const all = [...activeFiles, ...archivedFiles];
    const exactSuffix = `-${nativeId}.jsonl`;
    const exactName = `${nativeId}.jsonl`;
    for (const file of all) {
      if (file.name === exactName || file.name.endsWith(exactSuffix)) {
        return file.filePath;
      }
    }
    // Fallback: inspect session_meta head on files if custom filenames were used.
    for (const file of all.slice(0, 64)) {
      const head = await readJsonlHead(file.filePath, DISCOVERY_HEAD_BYTES).catch(() => null);
      if (!head) continue;
      for (const line of head.lines) {
        const entry = parseLine(line);
        if (entry?.type === "session_meta") {
          const p = obj(entry.payload);
          if (str(p.id) === nativeId || str(p.session_id) === nativeId) return file.filePath;
          break;
        }
      }
    }
    return null;
  }

  if (executor === "grok") {
    const grokRoot = opts.rootDir ?? resolveGrokSessionsRoot(env);
    if (opts.cwd) {
      const direct = join(grokRoot, encodeURIComponent(opts.cwd), nativeId, "updates.jsonl");
      const info = await stat(direct).catch(() => null);
      if (info?.isFile()) return direct;
      const realCwd = await realpath(opts.cwd).catch(() => null);
      if (realCwd && realCwd !== opts.cwd) {
        const directReal = join(grokRoot, encodeURIComponent(realCwd), nativeId, "updates.jsonl");
        const realInfo = await stat(directReal).catch(() => null);
        if (realInfo?.isFile()) return directReal;
      }
    }
    const cwdDirs = await readdir(grokRoot, { withFileTypes: true }).catch(() => []);
    for (const dir of cwdDirs) {
      if ((!dir.isDirectory() && !dir.isSymbolicLink()) || dir.name.startsWith(".")) continue;
      const candidate = join(grokRoot, dir.name, nativeId, "updates.jsonl");
      const info = await stat(candidate).catch(() => null);
      if (info?.isFile()) return candidate;
    }
    return null;
  }

  // executor === "pi"
  const piRoot = opts.rootDir ?? resolvePiSessionsRoot(env);
  const all = await collectJsonlFiles(piRoot, { minDepth: 0, maxDepth: 2 });
  const exactSuffix = `_${nativeId}.jsonl`;
  const exactName = `${nativeId}.jsonl`;
  for (const file of all) {
    if (file.name === exactName || file.name.endsWith(exactSuffix)) {
      return file.filePath;
    }
  }
  for (const file of all.slice(0, 64)) {
    const head = await readJsonlHead(file.filePath, 8192).catch(() => null);
    if (!head) continue;
    for (const line of head.lines) {
      const entry = parseLine(line);
      if (entry?.type === "session") {
        if (str(entry.id) === nativeId) return file.filePath;
        break;
      }
    }
  }
  return null;
}

/** Slice a full turn array into a consistent reverse-paginated `NativeHistoryPageResult`. */
export function paginateNativeHistoryTurns(
  turns: readonly NativeHistoryTurn[],
  opts: {
    beforeTurn?: number;
    limit?: number;
    truncatedLargeFile?: boolean;
    sourceBytes?: number | null;
    title?: string | null;
  } = {},
): NativeHistoryPageResult {
  const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 30)));
  const numbered = turns.map(
    (t, i): NativeHistoryTurn => ({
      ...t,
      turnIndex: t.turnIndex ?? i + 1,
    }),
  );

  const totalTurns = numbered.length;
  let endExclusive = totalTurns;
  if (opts.beforeTurn !== undefined && Number.isFinite(opts.beforeTurn)) {
    const cutoff = Math.trunc(opts.beforeTurn);
    endExclusive = numbered.findIndex((t) => (t.turnIndex ?? 0) >= cutoff);
    if (endExclusive < 0) endExclusive = totalTurns;
  }

  const startIndex = Math.max(0, endExclusive - limit);
  const page = numbered.slice(startIndex, endExclusive);
  const oldestTurnIndex = page[0]?.turnIndex ?? null;

  return {
    turns: page,
    totalTurns,
    hasMore: startIndex > 0,
    oldestTurnIndex,
    truncatedLargeFile: opts.truncatedLargeFile ?? false,
    sourceBytes: opts.sourceBytes ?? null,
    ...(opts.title !== undefined ? { title: opts.title } : {}),
  };
}

/**
 * Safe bounded read-only history pagination for Claude, Codex, and Pi JSONL files.
 * - Files <= 8 MiB: streams all turns in 64 KiB chunks (skipping >256 KiB lines) and slices the page.
 * - Files > 8 MiB (e.g. 785 MiB Codex rollouts): reads bounded head + tail windows with
 *   `truncatedLargeFile: true` so preview stays fast (<150ms) and memory-bounded.
 */
export async function readDiskNativeHistoryPage(
  input: ReadDiskNativeHistoryPageInput,
): Promise<NativeHistoryPageResult> {
  let resolvedPath: string | null = null;
  if (input.filePath) {
    const info = await stat(input.filePath).catch(() => null);
    if (info?.isFile()) resolvedPath = input.filePath;
  }
  if (!resolvedPath) {
    resolvedPath = await resolveDiskNativeSessionFile(input.executor, input.nativeId, {
      cwd: input.cwd ?? null,
      env: input.env ?? process.env,
    });
  }
  if (!resolvedPath) {
    return {
      turns: [],
      totalTurns: 0,
      hasMore: false,
      oldestTurnIndex: null,
      truncatedLargeFile: false,
      sourceBytes: null,
    };
  }

  const collector = new NativeTranscriptCollector(input.executor, input.nativeId);
  const bounded = await readBoundedJsonlTurns(
    resolvedPath,
    {
      maxFullScanBytes: LARGE_HISTORY_FULL_SCAN_MAX_BYTES,
      headBytes: LARGE_PREVIEW_HEAD_BYTES,
      tailBytes: LARGE_PREVIEW_TAIL_BYTES,
      maxLineBytes: MAX_LINE_BYTES,
    },
    {
      onLine: (line, phase) => {
        collector.ingestLine(line, phase === "head");
      },
      getTurns: () => collector.toHistoryTurns(true),
    },
  ).catch(() => null);

  if (!bounded) {
    return {
      turns: [],
      totalTurns: 0,
      hasMore: false,
      oldestTurnIndex: null,
      truncatedLargeFile: false,
      sourceBytes: null,
    };
  }

  let resolvedTitle = sanitizeNativeTitle(collector.resolvedExplicitTitle());
  if (!resolvedTitle && input.executor === "codex") {
    const idx = await readCodexSessionIndex(resolveCodexRoot(input.env ?? process.env)).catch(() => null);
    const threadName = idx?.get(input.nativeId)?.threadName ?? null;
    resolvedTitle = sanitizeNativeTitle(threadName);
  }
  if (!resolvedTitle && input.executor === "grok") {
    const summary = await readGrokSummaryMeta(dirname(resolvedPath)).catch(() => null);
    resolvedTitle = sanitizeNativeTitle(summary?.title);
  }

  return paginateNativeHistoryTurns(bounded.turns, {
    ...(input.beforeTurn !== undefined ? { beforeTurn: input.beforeTurn } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    truncatedLargeFile: bounded.truncatedLargeFile,
    sourceBytes: bounded.fileSize,
    title: resolvedTitle,
  });
}
