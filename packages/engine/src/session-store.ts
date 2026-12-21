// Durable JSONL session persistence for the built-in Ramulus Engine.
import { createHash, randomUUID } from "node:crypto";
import { appendFile, type FileHandle, mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  type NativeHistoryToolSummary,
  type NativeHistoryTurn,
  type NativeSessionSummary,
  type ScannedNativeSession,
  sanitizeNativeTitle,
} from "@ramulus/core";
import { engineToolKind, engineToolTitle } from "./tools.ts";
import type { EngineMessage } from "./types.ts";

const HEAD_READ_BYTES = 64 * 1024;
const TAIL_READ_BYTES = 32 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_BATCH_SIZE = 512 * 1024;
const MAX_LINE_BYTES = 256 * 1024;
const MAX_META_CACHE_ENTRIES = 256;
const DEFAULT_HISTORY_PAGE_LIMIT = 30;
const MAX_TOOL_OUTPUT_PREVIEW_CHARS = 400;
const MAX_MODIFIED_FILES = 16;
const MAX_SHARED_SCAN_STORES = 16;
const MIN_DISK_PREFIX_SOURCE_BYTES = 1024 * 1024;
const MAX_DISK_PREFIX_BYTES = 16 * 1024;

export interface StoredSessionHeader {
  type: "meta";
  sessionId: string;
  cwd: string;
  createdAt: number;
  title?: string | undefined;
}

export interface StoredCompactionRecord {
  type: "compaction";
  summary: string;
  keepFromMessageIndex: number;
  timestamp: number;
  prefix?: ResumePrefix;
}

/** State immediately before the first original message kept by a compaction. */
interface ResumePrefix {
  offset: number;
  messageCount: number;
  currentTurn: number;
  maxTurn: number;
  header: StoredSessionHeader | null;
}

function emptyPrefix(): ResumePrefix {
  return { offset: 0, messageCount: 0, currentTurn: 0, maxTurn: 0, header: null };
}

export interface StoredSessionInfoRecord {
  type: "session_info";
  title: string;
  updatedAt: number;
}

export interface LoadedEngineSession {
  header: StoredSessionHeader;
  /** Active LLM context messages (incorporating the latest non-destructive compaction checkpoint if any). */
  messages: EngineMessage[];
  /** Full lossless message history across all turns (for turn-level fork & auditing). */
  allMessages: EngineMessage[];
  maxTurnIndex: number;
}

export interface ScanEngineSessionsOptions {
  limit?: number | undefined;
}

export interface EngineHistoryPageOptions {
  beforeTurn?: number | undefined;
  limit?: number | undefined;
}

export interface EngineHistoryPageResult {
  turns: NativeHistoryTurn[];
  totalTurns: number;
  hasMore: boolean;
  oldestTurnIndex: number | null;
  truncatedLargeFile: boolean;
  sourceBytes: number | null;
  title?: string | null;
}

interface ParsedSessionMeta {
  cwd: string;
  createdAt: number;
  title: string;
  preview: string | null;
  turnCount: number;
  hasTool: boolean;
  hasError: boolean;
  hasDiff: boolean;
  modifiedFiles: string[];
}

interface CachedSessionMetaEntry {
  mtimeMs: number;
  size: number;
  value: ParsedSessionMeta | null;
}

type ParsedSessionLine =
  StoredSessionHeader | StoredCompactionRecord | StoredSessionInfoRecord | { type: "msg"; message: EngineMessage };

interface TurnBuilder {
  turnIndex: number;
  userText: string;
  assistantText: string;
  reasoningParts: string[];
  tools: NativeHistoryToolSummary[];
  toolCallById: Map<string, NativeHistoryToolSummary>;
  status: NativeHistoryTurn["status"];
  timestamp: number | null;
}

function isValidTurnIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function toIntTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed tool argument JSON
  }
  return {};
}

function formatOutputPreview(content: string): string | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_TOOL_OUTPUT_PREVIEW_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_TOOL_OUTPUT_PREVIEW_CHARS - 1)}…`;
}

function parseSessionLine(line: string, fallbackCreatedAt: number): ParsedSessionLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (
      obj.type === "meta" &&
      typeof obj.sessionId === "string" &&
      obj.sessionId &&
      typeof obj.cwd === "string" &&
      obj.cwd
    ) {
      return {
        type: "meta",
        sessionId: obj.sessionId,
        cwd: obj.cwd,
        createdAt: toIntTimestamp(obj.createdAt) ?? fallbackCreatedAt,
        ...(typeof obj.title === "string" ? { title: obj.title } : {}),
      };
    }
    if (obj.type === "msg" && obj.message && typeof obj.message === "object") {
      return { type: "msg", message: obj.message as EngineMessage };
    }
    if (
      obj.type === "compaction" &&
      typeof obj.summary === "string" &&
      typeof obj.keepFromMessageIndex === "number" &&
      Number.isInteger(obj.keepFromMessageIndex) &&
      obj.keepFromMessageIndex >= 0
    ) {
      return {
        type: "compaction",
        summary: obj.summary,
        keepFromMessageIndex: obj.keepFromMessageIndex,
        timestamp: toIntTimestamp(obj.timestamp) ?? fallbackCreatedAt,
        ...(validResumePrefix(obj.prefix, obj.keepFromMessageIndex) ? { prefix: obj.prefix } : {}),
      };
    }
    if (obj.type === "session_info" && typeof obj.title === "string" && obj.title.trim()) {
      return {
        type: "session_info",
        title: obj.title.trim(),
        updatedAt: toIntTimestamp(obj.updatedAt) ?? fallbackCreatedAt,
      };
    }
  } catch {
    // Skip malformed or partial JSONL lines
  }
  return null;
}

function validResumePrefix(value: unknown, keepFrom: number): value is ResumePrefix {
  if (!value || typeof value !== "object") return false;
  const p = value as ResumePrefix;
  return (
    p.messageCount === keepFrom &&
    Number.isSafeInteger(p.offset) &&
    p.offset >= 0 &&
    Number.isSafeInteger(p.currentTurn) &&
    p.currentTurn >= 0 &&
    Number.isSafeInteger(p.maxTurn) &&
    p.maxTurn >= p.currentTurn &&
    (p.offset === 0
      ? p.header === null
      : p.header?.type === "meta" && typeof p.header.sessionId === "string" && typeof p.header.cwd === "string")
  );
}

// A checkpoint written without an offset needs one full replay. Save the resulting hint
// beside large archives so another Engine process can also seek directly to the retained turns.
async function readDiskPrefix(file: string, identity: string, keepFrom: number): Promise<ResumePrefix | undefined> {
  const fh = await open(file, "r").catch(() => undefined);
  if (!fh) return;
  try {
    const bytes = await readRange(fh, 0, MAX_DISK_PREFIX_BYTES + 1);
    if (bytes.length > MAX_DISK_PREFIX_BYTES) return;
    const end = bytes.indexOf(0x0a);
    if (end !== 64) return;
    const body = bytes.subarray(end + 1);
    if (createHash("sha256").update(body).digest("hex") !== bytes.toString("ascii", 0, end)) return;
    const value = JSON.parse(body.toString("utf8"));
    if (value.identity === identity && validResumePrefix(value.prefix, keepFrom)) return value.prefix;
  } catch {
    // A missing, partial or obsolete cache is rebuilt from the authoritative transcript.
  } finally {
    await fh.close();
  }
}

async function writeDiskPrefix(file: string, identity: string, prefix: ResumePrefix): Promise<void> {
  const body = JSON.stringify({ identity, prefix });
  if (Buffer.byteLength(body) + 65 > MAX_DISK_PREFIX_BYTES) return;
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${createHash("sha256").update(body).digest("hex")}\n${body}`, { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

async function readRange(fh: FileHandle, position: number, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(maxBytes);
  let offset = 0;
  while (offset < maxBytes) {
    const { bytesRead } = await fh.read(buf, offset, maxBytes - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === maxBytes ? buf : buf.subarray(0, offset);
}

/**
 * Stream newline-delimited records. Preview callers skip oversized lines while lossless
 * transcript readers can request unbounded line length and larger sequential reads.
 */
async function streamJsonlLinesBounded(
  fh: FileHandle,
  start: number,
  end: number,
  onLine: (line: string, offset: number) => void | boolean,
  maxLineBytes = MAX_LINE_BYTES,
  readBytes = STREAM_CHUNK_BYTES,
): Promise<number> {
  const chunk = Buffer.allocUnsafe(Math.min(readBytes, Math.max(0, end - start)));
  const parts: Buffer[] = [];
  let lineBytes = 0;
  let skipping = false;
  let skippedOversizedLines = 0;
  let position = start;
  let lineStart = start;

  while (position < end) {
    const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, end - position), position);
    if (bytesRead === 0) break;
    position += bytesRead;

    const view = chunk.subarray(0, bytesRead);
    let cursor = 0;
    while (cursor < view.length) {
      const nlIdx = view.indexOf(0x0a, cursor);
      const segmentEnd = nlIdx === -1 ? view.length : nlIdx;
      const segLen = segmentEnd - cursor;

      if (skipping) {
        if (nlIdx !== -1) skipping = false;
      } else if (lineBytes + segLen > maxLineBytes) {
        parts.length = 0;
        lineBytes = 0;
        skippedOversizedLines += 1;
        skipping = nlIdx === -1;
      } else {
        if (segLen > 0) {
          if (nlIdx !== -1 && parts.length === 0) {
            const end = view[segmentEnd - 1] === 0x0d ? segmentEnd - 1 : segmentEnd;
            if (end > cursor) {
              if (onLine(view.subarray(cursor, end).toString("utf8"), lineStart) === true) return skippedOversizedLines;
            }
          } else {
            parts.push(Buffer.from(view.subarray(cursor, segmentEnd)));
            lineBytes += segLen;
          }
        }
        if (nlIdx !== -1 && parts.length > 0) {
          const firstPart = parts[0];
          const combined = parts.length === 1 && firstPart ? firstPart : Buffer.concat(parts, lineBytes);
          parts.length = 0;
          lineBytes = 0;
          const end =
            combined.length > 0 && combined[combined.length - 1] === 0x0d ? combined.length - 1 : combined.length;
          if (end > 0) {
            if (onLine(combined.subarray(0, end).toString("utf8"), lineStart) === true) return skippedOversizedLines;
          }
        }
      }

      if (nlIdx === -1) break;
      cursor = nlIdx + 1;
      lineStart = position - bytesRead + cursor;
    }
  }

  if (!skipping && parts.length > 0) {
    const firstPart = parts[0];
    const combined = parts.length === 1 && firstPart ? firstPart : Buffer.concat(parts, lineBytes);
    const end = combined.length > 0 && combined[combined.length - 1] === 0x0d ? combined.length - 1 : combined.length;
    if (end > 0) {
      onLine(combined.subarray(0, end).toString("utf8"), lineStart);
    }
  }

  return skippedOversizedLines;
}

// Search backward for the canonical record prefix. A partial trailing checkpoint is ignored.
// Older and noncanonical JSONL still replays through the forward parser below.
async function latestCompaction(fh: FileHandle, size: number): Promise<StoredCompactionRecord | null> {
  const marker = Buffer.from('\n{"type":"compaction",');
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - STREAM_CHUNK_BYTES);
    const chunk = await readRange(fh, start, Math.min(size - start, end - start + marker.length - 1));
    let index = chunk.lastIndexOf(marker, end - start - 1);
    while (index >= 0) {
      const offset = start + index + 1;
      let record: ParsedSessionLine | null = null;
      await streamJsonlLinesBounded(
        fh,
        offset,
        size,
        (line) => {
          record = parseSessionLine(line, 0);
          return true;
        },
        Infinity,
      );
      const parsed = record as ParsedSessionLine | null;
      if (parsed?.type === "compaction") return parsed;
      if (index === 0) break;
      index = chunk.lastIndexOf(marker, index - 1);
    }
    end = start;
  }
  return null;
}

async function readSessionWindow(
  fh: FileHandle,
  size: number,
  start: ResumePrefix,
  keepFrom: number,
  prefixOnly = false,
) {
  const state = { ...start };
  const messages: EngineMessage[] = [];
  let prefix: ResumePrefix | null = null;
  let checkpoint: StoredCompactionRecord | null = null;
  await streamJsonlLinesBounded(
    fh,
    start.offset,
    size,
    (line, offset) => {
      const parsed = parseSessionLine(line, 0);
      if (!parsed) return;
      if (parsed.type === "meta") state.header = parsed;
      if (parsed.type === "session_info" && state.header) state.header = { ...state.header, title: parsed.title };
      if (parsed.type === "compaction") checkpoint = parsed;
      if (parsed.type !== "msg") return;
      if (state.messageCount >= keepFrom) {
        prefix ??= { ...state, offset };
        if (prefixOnly) return true;
        messages.push(parsed.message);
      }
      const msg = parsed.message;
      state.messageCount++;
      if (isValidTurnIndex(msg.turnIndex)) state.currentTurn = msg.turnIndex;
      else if (msg.role === "user") state.currentTurn++;
      state.maxTurn = Math.max(state.maxTurn, state.currentTurn);
    },
    Infinity,
  ); // Resume and fork must preserve valid messages of every supported size.
  return {
    state,
    messages,
    prefix: (prefix as ResumePrefix | null) ?? { ...state, offset: size },
    checkpoint: checkpoint as StoredCompactionRecord | null,
  };
}

function finalizeTurnBuilder(builder: TurnBuilder) {
  return {
    turnIndex: builder.turnIndex,
    userText: builder.userText,
    assistantText: builder.assistantText,
    ...(builder.reasoningParts.length > 0 ? { reasoningText: builder.reasoningParts.join("\n\n") } : {}),
    ...(builder.tools.length > 0 ? { tools: builder.tools } : {}),
    status: builder.status,
    timestamp: builder.timestamp,
  } satisfies NativeHistoryTurn;
}

function createTurnBuilder(turnIndex: number, userText: string, timestamp: number | null): TurnBuilder {
  return {
    turnIndex,
    userText,
    assistantText: "",
    reasoningParts: [],
    tools: [],
    toolCallById: new Map(),
    status: "completed",
    timestamp,
  };
}

interface HistoryRange {
  start: number;
  end: number;
  firstTurn?: number;
  skippedTurns: number;
}

async function streamHistoryTurns(
  fh: FileHandle,
  range: HistoryRange,
  onTurn: (turn: NativeHistoryTurn & { turnIndex: number }, offset: number) => void,
) {
  let hasHeader = range.firstTurn !== undefined;
  let explicitTitle: string | null = null;
  let current: TurnBuilder | null = null;
  let currentExplicitTurnIndex: number | null = null;
  let lastTurnIndex = (range.firstTurn ?? 1) - 1;
  let turnStart = range.start;

  const flushCurrent = () => {
    if (!current) return;
    onTurn(finalizeTurnBuilder(current), turnStart);
    current = null;
  };

  const ensureTurnForNonUser = (
    msg: Extract<EngineMessage, { role: "assistant" | "tool" }>,
    offset: number,
  ): TurnBuilder | null => {
    if (isValidTurnIndex(msg.turnIndex)) {
      if (!current || (currentExplicitTurnIndex !== null && msg.turnIndex !== currentExplicitTurnIndex)) {
        flushCurrent();
        turnStart = offset;
        current = createTurnBuilder(msg.turnIndex, "", toIntTimestamp(msg.timestamp));
        currentExplicitTurnIndex = msg.turnIndex;
        if (msg.turnIndex > lastTurnIndex) lastTurnIndex = msg.turnIndex;
      }
      return current;
    }
    return current;
  };

  const skippedOversizedLines = await streamJsonlLinesBounded(fh, range.start, range.end, (line, offset) => {
    const parsed = parseSessionLine(line, 0);
    if (!parsed) return;
    if (parsed.type === "meta") {
      hasHeader = true;
      const t = sanitizeNativeTitle(parsed.title);
      if (t) explicitTitle = t;
      return;
    }
    if (parsed.type === "session_info") {
      const t = sanitizeNativeTitle(parsed.title);
      if (t) explicitTitle = t;
      return;
    }
    if (parsed.type === "compaction") {
      return;
    }
    const msg = parsed.message;
    if (msg.role === "user") {
      const text = typeof msg.text === "string" ? msg.text : "";
      if (current && isValidTurnIndex(msg.turnIndex) && msg.turnIndex === currentExplicitTurnIndex) {
        current.userText = current.userText ? `${current.userText}\n${text}` : text;
      } else {
        flushCurrent();
        const turnIndex = isValidTurnIndex(msg.turnIndex) ? msg.turnIndex : lastTurnIndex + 1;
        currentExplicitTurnIndex = isValidTurnIndex(msg.turnIndex) ? msg.turnIndex : null;
        if (turnIndex > lastTurnIndex) lastTurnIndex = turnIndex;
        turnStart = offset;
        current = createTurnBuilder(turnIndex, text, toIntTimestamp(msg.timestamp));
      }
      return;
    }

    if (msg.role === "assistant") {
      const target = ensureTurnForNonUser(msg, offset);
      if (!target) return;
      if (typeof msg.text === "string" && msg.text) {
        target.assistantText = target.assistantText ? `${target.assistantText}\n${msg.text}` : msg.text;
      }
      if (typeof msg.reasoning === "string" && msg.reasoning.trim()) {
        target.reasoningParts.push(msg.reasoning.trim());
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          if (!tc || typeof tc.name !== "string") continue;
          const args = parseJsonRecord(typeof tc.argumentsJson === "string" ? tc.argumentsJson : "{}");
          const files = typeof args.path === "string" && args.path.trim() ? [args.path.trim()] : [];
          const summary: NativeHistoryToolSummary = {
            toolKind: engineToolKind(tc.name),
            title: engineToolTitle(tc.name, args),
            status: "unknown",
            files,
          };
          target.tools.push(summary);
          if (typeof tc.id === "string" && tc.id) {
            target.toolCallById.set(tc.id, summary);
          }
        }
      }
      return;
    }

    if (msg.role === "tool") {
      const target = ensureTurnForNonUser(msg, offset);
      if (!target) return;
      const status: NativeHistoryToolSummary["status"] = msg.isError ? "failed" : "completed";
      const outputPreview = typeof msg.content === "string" ? formatOutputPreview(msg.content) : undefined;
      const existing = typeof msg.toolCallId === "string" ? target.toolCallById.get(msg.toolCallId) : undefined;
      if (existing) {
        existing.status = status;
        if (outputPreview !== undefined) existing.outputPreview = outputPreview;
      } else {
        const toolName = typeof msg.name === "string" && msg.name ? msg.name : "tool";
        target.tools.push({
          toolKind: engineToolKind(toolName),
          title: toolName,
          status,
          files: [],
          ...(outputPreview !== undefined ? { outputPreview } : {}),
        });
      }
    }
  });

  if (hasHeader) {
    flushCurrent();
  }

  return {
    hasHeader,
    title: explicitTitle,
    truncatedLargeFile: skippedOversizedLines > 0,
  };
}

function inspectMetaMessageFlags(
  msg: EngineMessage,
  state: { hasTool: boolean; hasError: boolean; hasDiff: boolean; modifiedFiles: Set<string> },
): void {
  const mutatingTools = new Set(["write_file", "edit_file", "delete_file", "move_file", "generate_image"]);
  if (msg.role === "assistant" && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
    state.hasTool = true;
    for (const tc of msg.toolCalls) {
      if (mutatingTools.has(tc.name)) {
        state.hasDiff = true;
        if (state.modifiedFiles.size < MAX_MODIFIED_FILES) {
          const args = parseJsonRecord(tc.argumentsJson);
          const candidatePath =
            (typeof args.path === "string" && args.path.trim()) ||
            (typeof args.destination === "string" && args.destination.trim()) ||
            (typeof args.output_path === "string" && args.output_path.trim()) ||
            "";
          if (candidatePath) {
            state.modifiedFiles.add(candidatePath);
          }
        }
      }
    }
  } else if (msg.role === "tool") {
    state.hasTool = true;
    if (msg.isError) state.hasError = true;
    if (mutatingTools.has(msg.name)) state.hasDiff = true;
  }
}

async function readSessionMetaBounded(
  filePath: string,
  nativeId: string,
): Promise<{ mtimeMs: number; size: number; value: ParsedSessionMeta | null }> {
  const fh = await open(filePath, "r");
  try {
    const info = await fh.stat();
    const { mtimeMs, size } = info;
    if (size <= 0) return { mtimeMs, size, value: null };

    const fallbackCreatedAt = Math.trunc(mtimeMs);
    const hasGap = size > HEAD_READ_BYTES + TAIL_READ_BYTES;

    let headLines: string[];
    let tailLines: string[] = [];

    if (!hasGap) {
      const headBuf = await readRange(fh, 0, Math.min(size, HEAD_READ_BYTES));
      const fullBuf =
        size > HEAD_READ_BYTES
          ? Buffer.concat([headBuf, await readRange(fh, HEAD_READ_BYTES, size - HEAD_READ_BYTES)])
          : headBuf;
      headLines = fullBuf.toString("utf8").split(/\r?\n/);
    } else {
      const headBuf = await readRange(fh, 0, HEAD_READ_BYTES);
      const lastNl = headBuf.lastIndexOf(0x0a);
      headLines = lastNl !== -1 ? headBuf.subarray(0, lastNl).toString("utf8").split(/\r?\n/) : [];

      const tailOffset = size - TAIL_READ_BYTES;
      const tailBuf = await readRange(fh, tailOffset, TAIL_READ_BYTES);
      const firstNl = tailBuf.indexOf(0x0a);
      tailLines =
        firstNl !== -1 && firstNl + 1 < tailBuf.length
          ? tailBuf
              .subarray(firstNl + 1)
              .toString("utf8")
              .split(/\r?\n/)
          : [];
    }

    let header: StoredSessionHeader | null = null;
    let explicitTitle: string | null = null;
    let firstUserText: string | null = null;
    let headCurrentTurn = 0;
    let headMaxTurn = 0;
    let headMaxExplicitTurn = 0;
    const flags = {
      hasTool: false,
      hasError: false,
      hasDiff: false,
      modifiedFiles: new Set<string>(),
    };

    for (const line of headLines) {
      const parsed = parseSessionLine(line, fallbackCreatedAt);
      if (!parsed) continue;
      if (parsed.type === "meta") {
        header = parsed;
        const t = sanitizeNativeTitle(parsed.title);
        if (t) explicitTitle = t;
      } else if (parsed.type === "session_info") {
        const t = sanitizeNativeTitle(parsed.title);
        if (t) explicitTitle = t;
      } else if (parsed.type === "msg") {
        const msg = parsed.message;
        if (msg.role === "user" && firstUserText === null && typeof msg.text === "string") {
          firstUserText = msg.text;
        }
        if (isValidTurnIndex(msg.turnIndex)) {
          headCurrentTurn = msg.turnIndex;
          if (msg.turnIndex > headMaxTurn) headMaxTurn = msg.turnIndex;
          if (msg.turnIndex > headMaxExplicitTurn) headMaxExplicitTurn = msg.turnIndex;
        } else if (msg.role === "user") {
          headCurrentTurn += 1;
          if (headCurrentTurn > headMaxTurn) headMaxTurn = headCurrentTurn;
        }
        inspectMetaMessageFlags(msg, flags);
      }
    }

    let tailCurrentTurn = 0;
    let tailMaxExplicitTurn = 0;
    let tailLegacyUsers = 0;

    for (const line of tailLines) {
      const parsed = parseSessionLine(line, fallbackCreatedAt);
      if (!parsed) continue;
      if (parsed.type === "meta") {
        if (!header) header = parsed;
        const t = sanitizeNativeTitle(parsed.title);
        if (t && !explicitTitle) explicitTitle = t;
      } else if (parsed.type === "session_info") {
        const t = sanitizeNativeTitle(parsed.title);
        if (t) explicitTitle = t;
      } else if (parsed.type === "msg") {
        const msg = parsed.message;
        if (msg.role === "user" && firstUserText === null && typeof msg.text === "string") {
          firstUserText = msg.text;
        }
        if (isValidTurnIndex(msg.turnIndex)) {
          tailCurrentTurn = msg.turnIndex;
          if (msg.turnIndex > tailMaxExplicitTurn) tailMaxExplicitTurn = msg.turnIndex;
        } else if (msg.role === "user") {
          tailLegacyUsers += 1;
          if (tailCurrentTurn > 0) tailCurrentTurn += 1;
        }
        inspectMetaMessageFlags(msg, flags);
      }
    }

    if (!header) return { mtimeMs, size, value: null };

    const turnCount = !hasGap
      ? headMaxTurn
      : headMaxExplicitTurn > 0 || tailMaxExplicitTurn > 0
        ? Math.max(headMaxTurn, tailMaxExplicitTurn, tailCurrentTurn)
        : headMaxTurn + tailLegacyUsers;

    const preview = firstUserText !== null ? firstUserText.slice(0, 120) : null;
    const headerTitle = explicitTitle ?? header.title?.trim();
    const title = headerTitle || preview || `Ramulus ${nativeId.slice(0, 8)}`;

    return {
      mtimeMs,
      size,
      value: {
        cwd: header.cwd,
        createdAt: Math.trunc(header.createdAt),
        title,
        preview,
        turnCount,
        hasTool: flags.hasTool,
        hasError: flags.hasError,
        hasDiff: flags.hasDiff,
        modifiedFiles: [...flags.modifiedFiles],
      },
    };
  } finally {
    await fh.close();
  }
}

/**
 * Derive the current 1-based max turn index from persisted engine messages.
 * Falls back to counting `role === "user"` messages when legacy entries have no `turnIndex`.
 */
export function deriveMaxTurnIndex(messages: readonly EngineMessage[]): number {
  let currentTurn = 0;
  let maxTurn = 0;
  for (const msg of messages) {
    if (isValidTurnIndex(msg.turnIndex)) {
      currentTurn = msg.turnIndex;
      if (msg.turnIndex > maxTurn) maxTurn = msg.turnIndex;
    } else if (msg.role === "user") {
      currentTurn += 1;
      if (currentTurn > maxTurn) maxTurn = currentTurn;
    }
  }
  return maxTurn;
}

/**
 * Return a copy of `messages` containing only entries belonging to turns `<= fromTurnIndex`.
 * For legacy messages without `turnIndex`, counts `role === "user"` boundaries in order.
 */
export function truncateMessagesToTurn(messages: readonly EngineMessage[], fromTurnIndex: number): EngineMessage[] {
  const kept: EngineMessage[] = [];
  let currentTurn = 0;
  for (const msg of messages) {
    if (isValidTurnIndex(msg.turnIndex)) {
      currentTurn = msg.turnIndex;
    } else if (msg.role === "user") {
      currentTurn += 1;
    }
    if (currentTurn <= fromTurnIndex) {
      kept.push({ ...msg });
    }
  }
  return kept;
}

const MAX_INLINE_IMAGE_BASE64_DISK = 48 * 1024;
const MAX_PERSISTED_TOOL_CONTENT_CHARS = 128 * 1024;

/**
 * Strip heavy base64 blobs from messages before persisting to JSONL whenever a `filePath`
 * reference is present (or when inline base64 would blow past `MAX_LINE_BYTES = 256 KiB`),
 * so history streaming never silently skips turns that include screenshots or large tool outputs.
 */
export function sanitizeMessageForDisk(message: EngineMessage): EngineMessage {
  if (message.role === "user") {
    const images = message.images?.map((img) => {
      if (img.filePath) {
        return { mimeType: img.mimeType, filePath: img.filePath, ...(img.name ? { name: img.name } : {}) };
      }
      if (img.base64 && img.base64.length <= MAX_INLINE_IMAGE_BASE64_DISK) {
        return img;
      }
      return { mimeType: img.mimeType, ...(img.name ? { name: img.name } : {}) };
    });
    const documents = message.documents?.map((doc) =>
      doc.filePath
        ? { mimeType: doc.mimeType, filePath: doc.filePath, ...(doc.name ? { name: doc.name } : {}) }
        : { mimeType: doc.mimeType, ...(doc.name ? { name: doc.name } : {}) },
    );
    return {
      ...message,
      ...(images?.length ? { images } : {}),
      ...(documents?.length ? { documents } : {}),
    };
  }
  if (message.role === "tool") {
    const content =
      message.content.length > MAX_PERSISTED_TOOL_CONTENT_CHARS
        ? `${message.content.slice(0, MAX_PERSISTED_TOOL_CONTENT_CHARS)}\n[... persisted tool output truncated at ${MAX_PERSISTED_TOOL_CONTENT_CHARS} chars]`
        : message.content;
    const images = message.images?.map((img) =>
      img.filePath
        ? { mimeType: img.mimeType, filePath: img.filePath, ...(img.name ? { name: img.name } : {}) }
        : { mimeType: img.mimeType, ...(img.name ? { name: img.name } : {}) },
    );
    return {
      ...message,
      content,
      ...(images?.length ? { images } : {}),
    };
  }
  return message;
}

// Record byte offsets only. Thin the index for very large sessions to bound retained memory.
class HistoryOffsets {
  private points: { turn: number; offset: number }[] = [];
  private stride = 1;
  count = 0;
  ordered = true;
  private previous = 0;

  add(turn: number, offset: number) {
    if (turn <= this.previous) this.ordered = false;
    this.previous = turn;
    if (this.ordered && this.count % this.stride === 0) {
      if (this.points.length === 8192) {
        this.points = this.points.filter((_, index) => index % 2 === 0);
        this.stride *= 2;
      }
      this.points.push({ turn, offset });
    }
    this.count++;
  }

  page(before: number | null, limit: number, size: number): HistoryRange {
    let lo = 0;
    let hi = this.points.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const point = this.points[mid];
      if (point && before !== null && point.turn >= before) hi = mid;
      else lo = mid + 1;
    }
    const end = this.points[lo]?.offset ?? size;
    // The cursor can fall between two sampled turns. Include that block plus enough earlier turns.
    const knownEligible = before === null ? this.count : Math.max(0, (lo - 1) * this.stride + 1);
    const block = Math.floor(Math.max(0, knownEligible - limit) / this.stride);
    const first = this.points[block];
    return { start: first?.offset ?? end, end, firstTurn: first?.turn ?? 1, skippedTurns: block * this.stride };
  }
}

interface HistoryIndexEntry {
  identity: string;
  offsets: HistoryOffsets;
  title: string | null;
  truncatedLargeFile: boolean;
}

export class EngineSessionStore {
  readonly #dir: string;
  readonly #historyIndexes = new Map<string, HistoryIndexEntry>();
  readonly #legacyPrefixes = new Map<string, { identity: string; prefix: ResumePrefix }>();
  readonly #metaCache = new Map<string, CachedSessionMetaEntry>();

  constructor(dataDir: string) {
    this.#dir = join(dataDir, "engine-sessions");
  }

  #filePath(sessionId: string): string {
    const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "");
    if (!safe) throw new Error("Invalid engine session id");
    return join(this.#dir, `${safe}.jsonl`);
  }

  #getCachedMeta(
    filePath: string,
    mtimeMs: number,
    size: number,
  ): { hit: true; value: ParsedSessionMeta | null } | { hit: false } {
    const cached = this.#metaCache.get(filePath);
    if (!cached || cached.mtimeMs !== mtimeMs || cached.size !== size) {
      return { hit: false };
    }
    // Refresh recency for LRU ordering
    this.#metaCache.delete(filePath);
    this.#metaCache.set(filePath, cached);
    return { hit: true, value: cached.value };
  }

  #setCachedMeta(filePath: string, entry: CachedSessionMetaEntry): void {
    if (this.#metaCache.has(filePath)) {
      this.#metaCache.delete(filePath);
    }
    this.#metaCache.set(filePath, entry);
    while (this.#metaCache.size > MAX_META_CACHE_ENTRIES) {
      const oldestKey = this.#metaCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.#metaCache.delete(oldestKey);
    }
  }

  async #readMetaCached(
    filePath: string,
    nativeId: string,
    mtimeMs: number,
    size: number,
  ): Promise<{ mtimeMs: number; size: number; meta: ParsedSessionMeta } | null> {
    const cached = this.#getCachedMeta(filePath, mtimeMs, size);
    if (cached.hit) {
      return cached.value ? { mtimeMs, size, meta: cached.value } : null;
    }
    const read = await readSessionMetaBounded(filePath, nativeId).catch(() => null);
    if (!read) return null;
    this.#setCachedMeta(filePath, read);
    return read.value ? { mtimeMs: read.mtimeMs, size: read.size, meta: read.value } : null;
  }

  async #listSessionFiles(): Promise<
    Array<{ name: string; nativeId: string; filePath: string; mtimeMs: number; size: number }>
  > {
    const names = (await readdir(this.#dir)).filter((n) => n.endsWith(".jsonl"));
    const files = [];
    for (let start = 0; start < names.length; start += 32) {
      const batch = await Promise.all(
        names.slice(start, start + 32).map(async (name) => {
          const filePath = join(this.#dir, name);
          const info = await stat(filePath).catch(() => null);
          return info?.isFile()
            ? { name, nativeId: basename(name, ".jsonl"), filePath, mtimeMs: info.mtimeMs, size: info.size }
            : null;
        }),
      );
      for (const file of batch) if (file) files.push(file);
    }
    return files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  }

  #dirEnsured = false;

  async #ensureDir(): Promise<void> {
    if (this.#dirEnsured) return;
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    this.#dirEnsured = true;
  }

  async create(sessionId: string, cwd: string): Promise<void> {
    await this.#ensureDir();
    const filePath = this.#filePath(sessionId);
    const header: StoredSessionHeader = { type: "meta", sessionId, cwd, createdAt: Date.now() };
    await writeFile(filePath, `${JSON.stringify(header)}\n`, { mode: 0o600 });
    this.#metaCache.delete(filePath);
  }

  async append(sessionId: string, message: EngineMessage): Promise<void> {
    await this.#ensureDir();
    const filePath = this.#filePath(sessionId);
    const diskMessage = sanitizeMessageForDisk(message);
    await appendFile(filePath, `${JSON.stringify({ type: "msg", message: diskMessage })}\n`, { mode: 0o600 });
    this.#metaCache.delete(filePath);
  }

  async setTitle(sessionId: string, title: string, updatedAt = Date.now()): Promise<boolean> {
    const clean = title.trim();
    if (!clean) return false;
    const filePath = this.#filePath(sessionId);
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile()) return false;
    const record: StoredSessionInfoRecord = {
      type: "session_info",
      title: clean,
      updatedAt: Math.trunc(updatedAt),
    };
    await appendFile(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    this.#metaCache.delete(filePath);
    return true;
  }

  /**
   * Append a non-destructive compaction checkpoint without erasing historical turns from disk.
   * `readHistory` / `readHistoryPage` / `fork(fromTurnIndex)` continue to see full lossless turns,
   * while `load()` reconstructs the compacted active context window automatically.
   */
  async appendCompaction(
    sessionId: string,
    summary: string,
    keepFromMessageIndex: number,
    timestamp = Date.now(),
  ): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const filePath = this.#filePath(sessionId);
    const fh = await open(filePath, "r");
    let prefix: ResumePrefix;
    try {
      const { size } = await fh.stat();
      const previous = (await latestCompaction(fh, size))?.prefix;
      const start =
        previous && previous.offset <= size && previous.messageCount <= keepFromMessageIndex ? previous : emptyPrefix();
      prefix = (await readSessionWindow(fh, size, start, keepFromMessageIndex, true)).prefix;
    } finally {
      await fh.close();
    }
    const record: StoredCompactionRecord = {
      type: "compaction",
      summary,
      keepFromMessageIndex: Math.max(0, Math.trunc(keepFromMessageIndex)),
      timestamp,
      ...(prefix.messageCount === keepFromMessageIndex ? { prefix } : {}),
    };
    await appendFile(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    this.#metaCache.delete(filePath);
  }

  async rewrite(
    sessionId: string,
    cwd: string,
    messages: readonly EngineMessage[],
    metaOverride?: { createdAt?: number; title?: string },
  ): Promise<void> {
    await this.#ensureDir();
    const filePath = this.#filePath(sessionId);
    let existingHeader: StoredSessionHeader | null = null;
    if (metaOverride?.createdAt === undefined || metaOverride?.title === undefined) {
      try {
        const existing = await this.#readTranscript(sessionId);
        existingHeader = existing?.header ?? null;
      } catch {
        existingHeader = null;
      }
    }
    const header: StoredSessionHeader = {
      type: "meta",
      sessionId,
      cwd,
      createdAt: metaOverride?.createdAt ?? existingHeader?.createdAt ?? Date.now(),
      ...((metaOverride?.title ?? existingHeader?.title)
        ? { title: metaOverride?.title ?? existingHeader?.title }
        : {}),
    };
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      const out = await open(tmpPath, "wx", 0o600);
      try {
        let batch = `${JSON.stringify(header)}\n`;
        for (const message of messages) {
          batch += `${JSON.stringify({ type: "msg", message: sanitizeMessageForDisk(message) })}\n`;
          if (batch.length >= TRANSCRIPT_BATCH_SIZE) {
            await out.writeFile(batch);
            batch = "";
          }
        }
        if (batch) await out.writeFile(batch);
      } finally {
        await out.close();
      }
      await rename(tmpPath, filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
    this.#metaCache.delete(filePath);
  }

  async #readTranscript(sessionId: string, allMessages?: EngineMessage[]) {
    const state: { header: StoredSessionHeader | null; checkpoint: StoredCompactionRecord | null } = {
      header: null,
      checkpoint: null,
    };
    let latestTitle: string | undefined;
    let fh: FileHandle | undefined;
    try {
      fh = await open(this.#filePath(sessionId), "r");
      const { size } = await fh.stat();
      await streamJsonlLinesBounded(
        fh,
        0,
        size,
        (line) => {
          if (!allMessages && line.startsWith('{"type":"msg",')) return;
          const parsed = parseSessionLine(line, Date.now());
          if (parsed?.type === "meta") {
            state.header = parsed;
            if (parsed.title?.trim()) latestTitle = parsed.title.trim();
          } else if (parsed?.type === "session_info") {
            latestTitle = parsed.title;
          } else if (parsed?.type === "msg") {
            allMessages?.push(parsed.message);
          } else if (parsed?.type === "compaction") {
            state.checkpoint = parsed;
          }
        },
        Infinity,
        TRANSCRIPT_BATCH_SIZE,
      );
      if (!state.header) return null;
      return {
        header: latestTitle ? { ...state.header, title: latestTitle } : state.header,
        checkpoint: state.checkpoint,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    } finally {
      await fh?.close();
    }
  }

  async load(sessionId: string): Promise<LoadedEngineSession | null> {
    const allMessages: EngineMessage[] = [];
    const transcript = await this.#readTranscript(sessionId, allMessages);
    if (!transcript) return null;
    const { header, checkpoint } = transcript;
    const messages = checkpoint ? allMessages.slice(checkpoint.keepFromMessageIndex) : allMessages;
    if (checkpoint) {
      messages.unshift({
        role: "user",
        text: `[Compacted context summary]\n${checkpoint.summary}`,
        isCompactionSummary: true,
        timestamp: checkpoint.timestamp,
      });
    }
    return { header, messages, allMessages, maxTurnIndex: deriveMaxTurnIndex(allMessages) };
  }

  async loadActive(sessionId: string) {
    const filePath = this.#filePath(sessionId);
    let fh: FileHandle | undefined;
    try {
      fh = await open(filePath, "r");
      const info = await fh.stat({ bigint: true });
      const size = Number(info.size);
      const checkpoint = await latestCompaction(fh, size);
      const keepFrom = checkpoint?.keepFromMessageIndex ?? 0;
      const identity = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
      const cached = this.#legacyPrefixes.get(filePath);
      const diskPrefixFile = `${filePath}.resume`;
      const mayPersist = checkpoint && !checkpoint.prefix && keepFrom > 0 && size >= MIN_DISK_PREFIX_SOURCE_BYTES;
      const knownPrefix = checkpoint?.prefix ?? (cached?.identity === identity ? cached.prefix : undefined);
      const diskPrefix =
        !knownPrefix && mayPersist ? await readDiskPrefix(diskPrefixFile, identity, keepFrom) : undefined;
      let start = knownPrefix ?? diskPrefix ?? emptyPrefix();
      if (start.offset > size || (start.header && start.header.sessionId !== sessionId)) start = emptyPrefix();
      let result = await readSessionWindow(fh, size, start, keepFrom);
      const actual = result.checkpoint ?? checkpoint;
      if (actual && actual.keepFromMessageIndex < keepFrom) {
        // A noncanonical checkpoint can use an older anchor than the backward search found.
        result = await readSessionWindow(fh, size, emptyPrefix(), actual.keepFromMessageIndex);
      }
      const { state, messages } = result;
      if (!state.header) return null;
      if (actual) {
        if (!actual.prefix && result.prefix.messageCount === actual.keepFromMessageIndex) {
          if (mayPersist && !knownPrefix && !diskPrefix && actual.keepFromMessageIndex === keepFrom)
            await writeDiskPrefix(diskPrefixFile, identity, result.prefix);
          this.#legacyPrefixes.delete(filePath);
          this.#legacyPrefixes.set(filePath, { identity, prefix: result.prefix });
          if (this.#legacyPrefixes.size > 16) {
            const oldest = this.#legacyPrefixes.keys().next();
            if (!oldest.done) this.#legacyPrefixes.delete(oldest.value);
          }
        }
        if (actual.keepFromMessageIndex > result.prefix.messageCount)
          messages.splice(0, actual.keepFromMessageIndex - result.prefix.messageCount);
        messages.unshift({
          role: "user",
          text: `[Compacted context summary]\n${actual.summary}`,
          isCompactionSummary: true,
          timestamp: actual.timestamp,
        });
      }
      return { header: state.header, messages, messageCount: state.messageCount, maxTurnIndex: state.maxTurn };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    } finally {
      await fh?.close();
    }
  }

  async list(cwd: string, limit = 30): Promise<NativeSessionSummary[]> {
    if (limit <= 0) return [];
    try {
      const sorted = await this.#listSessionFiles();
      const out: NativeSessionSummary[] = [];
      for (const item of sorted) {
        if (out.length >= limit) break;
        const resolved = await this.#readMetaCached(item.filePath, item.nativeId, item.mtimeMs, item.size);
        if (!resolved) continue;
        if (cwd && resolved.meta.cwd !== cwd) continue;
        out.push({
          executor: "ramulus",
          nativeId: item.nativeId,
          title: resolved.meta.title,
          cwd: resolved.meta.cwd,
          updatedAt: Math.trunc(resolved.mtimeMs),
          turnCount: resolved.meta.turnCount,
          preview: resolved.meta.preview,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async scanAll(opts?: ScanEngineSessionsOptions): Promise<ScannedNativeSession[]> {
    const maxItems = opts?.limit !== undefined ? Math.max(0, Math.trunc(opts.limit)) : Number.POSITIVE_INFINITY;
    if (maxItems <= 0) return [];
    try {
      const sorted = await this.#listSessionFiles();
      const out: ScannedNativeSession[] = [];
      for (const item of sorted) {
        if (out.length >= maxItems) break;
        const resolved = await this.#readMetaCached(item.filePath, item.nativeId, item.mtimeMs, item.size);
        if (!resolved) continue;
        out.push({
          executor: "ramulus",
          nativeId: item.nativeId,
          title: resolved.meta.title,
          cwd: resolved.meta.cwd,
          updatedAt: Math.trunc(resolved.mtimeMs),
          turnCount: resolved.meta.turnCount,
          preview: resolved.meta.preview,
          sourceKind: "disk_jsonl",
          filePath: item.filePath,
          fileMtimeMs: resolved.mtimeMs,
          fileSize: resolved.size,
          createdAt: resolved.meta.createdAt,
          modifiedFiles: resolved.meta.modifiedFiles,
          hasError: resolved.meta.hasError,
          hasDiff: resolved.meta.hasDiff,
          hasTool: resolved.meta.hasTool,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async readHistoryPage(sessionId: string, opts?: EngineHistoryPageOptions): Promise<EngineHistoryPageResult> {
    const limit = opts?.limit !== undefined ? Math.max(1, Math.trunc(opts.limit)) : DEFAULT_HISTORY_PAGE_LIMIT;
    const beforeTurn =
      opts?.beforeTurn !== undefined && Number.isFinite(opts.beforeTurn) ? Math.trunc(opts.beforeTurn) : null;
    const filePath = this.#filePath(sessionId);

    let fh: FileHandle | undefined;
    try {
      fh = await open(filePath, "r");
      const info = await fh.stat({ bigint: true });
      const sourceBytes = Number(info.size);
      const identity = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
      const existing = this.#historyIndexes.get(filePath);
      const cached = existing?.identity === identity ? existing : undefined;
      const offsets = cached?.offsets ?? new HistoryOffsets();
      const range = cached
        ? offsets.page(beforeTurn, limit, sourceBytes)
        : { start: 0, end: sourceBytes, skippedTurns: 0 };
      let eligible = range.skippedTurns;
      let turns: NativeHistoryTurn[] = [];
      const meta = await streamHistoryTurns(fh, range, (turn, offset) => {
        if (!cached) offsets.add(turn.turnIndex, offset);
        if (beforeTurn === null || turn.turnIndex < beforeTurn) {
          eligible++;
          turns.push(turn);
          if (turns.length > limit * 2) turns = turns.slice(-limit);
        }
      });
      const title = cached?.title ?? meta.title;
      const truncatedLargeFile = cached?.truncatedLargeFile ?? meta.truncatedLargeFile;
      if (meta.hasHeader && offsets.ordered) {
        this.#historyIndexes.delete(filePath);
        this.#historyIndexes.set(filePath, { identity, offsets, title, truncatedLargeFile });
        if (this.#historyIndexes.size > 16) {
          const oldest = this.#historyIndexes.keys().next().value;
          if (oldest !== undefined) this.#historyIndexes.delete(oldest);
        }
      }
      turns = meta.hasHeader ? turns.slice(-limit) : [];
      return {
        turns,
        totalTurns: meta.hasHeader ? offsets.count : 0,
        hasMore: meta.hasHeader && eligible > turns.length,
        oldestTurnIndex: turns[0]?.turnIndex ?? null,
        truncatedLargeFile,
        sourceBytes,
        title: meta.hasHeader ? title : null,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          turns: [],
          totalTurns: 0,
          hasMore: false,
          oldestTurnIndex: null,
          truncatedLargeFile: false,
          sourceBytes: null,
        };
      }
      throw error;
    } finally {
      await fh?.close();
    }
  }

  async readHistory(sessionId: string): Promise<NativeHistoryTurn[]> {
    return (await this.readHistoryPage(sessionId, { limit: Infinity })).turns;
  }
}

const sharedScanStores = new Map<string, EngineSessionStore>();

/**
 * Scan all built-in Ramulus engine `.jsonl` sessions under `<dataDir>/engine-sessions/`.
 * Reuses a bounded per-`dataDir` `EngineSessionStore` so Host scanners benefit from the `(mtimeMs, size)` LRU cache.
 */
export async function scanEngineSessions(
  dataDir: string,
  opts?: ScanEngineSessionsOptions,
): Promise<ScannedNativeSession[]> {
  const key = resolve(dataDir);
  let store = sharedScanStores.get(key);
  if (store) {
    sharedScanStores.delete(key);
    sharedScanStores.set(key, store);
  } else {
    store = new EngineSessionStore(key);
    sharedScanStores.set(key, store);
    while (sharedScanStores.size > MAX_SHARED_SCAN_STORES) {
      const oldest = sharedScanStores.keys().next().value;
      if (oldest === undefined) break;
      sharedScanStores.delete(oldest);
    }
  }
  return store.scanAll(opts);
}
