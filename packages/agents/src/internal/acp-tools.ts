// Pure ACP v1 tool classification, rich content/output extraction, streaming delta, and plan parsing helpers.
import type { PlanEntry, ToolKind } from "@ramulus/core";
import { arr, obj, str } from "./json.ts";

const MAX_RAW_OUTPUT_JSON_CHARS = 16_000;
const MAX_TRACKED_STREAM_CHARS = 128_000;

export interface ClassifyAcpToolInput {
  kind?: string | null | undefined;
  title?: string | null | undefined;
  name?: string | null | undefined;
  rawInput?: unknown;
  isSubagent?: boolean | undefined;
}

const MCP_PREFIX_RE = /^mcp(?:__|\/|:)/i;
const MCP_RESOURCE_TOOL_RE = /^(?:read_mcp_resource|list_mcp_resources(?:_templates)?)$/i;

const AGENT_TOKEN_RE =
  /(?:^|_)(?:subagent|sub_agent|delegate|spawn_agent|invoke_subagent|task_agent|agent_tool)(?:$|_)/;
const FETCH_TOKEN_RE =
  /(?:^|_)(?:web_fetch|fetch_url|open_url|read_url|read_url_content|fetch|browser|browse|http_get|http_request|curl|download)(?:$|_)/;
const EXECUTE_TOKEN_RE =
  /(?:^|_)(?:bash|shell|run_command|run_shell|run_shell_command|exec|exec_command|execute|terminal|powershell|pwsh|cmd|command_execution|run_in_terminal|run_terminal)(?:$|_)/;
const WRITE_TOKEN_RE =
  /(?:^|_)(?:write_file|write_to_file|create_file|create_new_file|save_file|new_file|make_file|write)(?:$|_)/;
const EDIT_TOKEN_RE =
  /(?:^|_)(?:edit_file|multi_edit|multiedit|replace|replace_in_file|replace_file_content|search_replace|str_replace|patch|apply_patch|patch_file|delete_file|remove_file|move_file|rename_file|notebook_edit|edit)(?:$|_)/;
const SEARCH_TOKEN_RE =
  /(?:^|_)(?:grep|grep_search|ripgrep|rg|glob|find|find_by_name|find_files|search|search_files|code_search|web_search|tool_search|semantic_search|symbol_search)(?:$|_)/;
const READ_TOKEN_RE =
  /(?:^|_)(?:read_file|view_file|view_file_outline|view_code_item|cat|open_file|get_file|list_dir|list_directory|list_files|ls|stat_file|read)(?:$|_)/;

function normalizeToolToken(raw: string): string {
  return raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function classifyFromNormalizedText(raw: string): ToolKind | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (MCP_PREFIX_RE.test(trimmed) || MCP_RESOURCE_TOOL_RE.test(trimmed)) return "mcp";

  const norm = normalizeToolToken(trimmed);
  if (!norm) return null;

  if (AGENT_TOKEN_RE.test(norm)) return "agent";
  // Check explicit web_search / tool_search before generic fetch/read; check search_replace under edit before search.
  if (/(?:^|_)(?:web_search|tool_search|grep_search|code_search|semantic_search|symbol_search)(?:$|_)/.test(norm)) {
    return "search";
  }
  if (/(?:^|_)(?:search_replace|str_replace|replace_in_file|replace_file_content)(?:$|_)/.test(norm)) {
    return "edit";
  }
  if (FETCH_TOKEN_RE.test(norm)) return "fetch";
  if (EXECUTE_TOKEN_RE.test(norm)) return "execute";
  if (WRITE_TOKEN_RE.test(norm)) return "write";
  if (EDIT_TOKEN_RE.test(norm)) return "edit";
  if (SEARCH_TOKEN_RE.test(norm)) return "search";
  if (READ_TOKEN_RE.test(norm)) return "read";
  return null;
}

/**
 * Classifies an ACP tool call into Ramulus's canonical `ToolKind` using subagent flags,
 * MCP naming conventions, explicit ACP `kind`, and normalized tool name/title/input fallbacks.
 */
export function classifyAcpToolKind(input: ClassifyAcpToolInput): ToolKind {
  if (input.isSubagent) return "agent";

  const rawName = (input.name ?? "").trim();
  const rawTitle = (input.title ?? "").trim();
  if (
    MCP_PREFIX_RE.test(rawName) ||
    MCP_PREFIX_RE.test(rawTitle) ||
    MCP_RESOURCE_TOOL_RE.test(rawName) ||
    MCP_RESOURCE_TOOL_RE.test(rawTitle)
  ) {
    return "mcp";
  }

  const explicitKind = (input.kind ?? "").trim().toLowerCase();
  switch (explicitKind) {
    case "read":
      return "read";
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "write":
      return "write";
    case "search":
      return "search";
    case "execute":
      return "execute";
    case "fetch":
      return "fetch";
    case "mcp":
      return "mcp";
    case "agent":
      return "agent";
    default:
      break;
  }

  const fromName = classifyFromNormalizedText(rawName);
  if (fromName) return fromName;

  const fromTitle = classifyFromNormalizedText(rawTitle);
  if (fromTitle) return fromTitle;

  const rawObj = obj(input.rawInput);
  if (typeof rawObj.command === "string" || typeof rawObj.cmd === "string") {
    return "execute";
  }
  if (typeof rawObj.url === "string" && /^https?:\/\//i.test(rawObj.url.trim())) {
    return "fetch";
  }

  return "other";
}

interface ExtractedBlock {
  text: string | null;
  mediaLabel: string | null;
}

function extractSingleContentBlock(value: unknown): ExtractedBlock {
  if (typeof value === "string") {
    return { text: value || null, mediaLabel: null };
  }
  if (!value || typeof value !== "object") {
    return { text: null, mediaLabel: null };
  }
  const rec = obj(value);
  const type = str(rec.type).trim().toLowerCase();

  if (type === "text" || (!type && typeof rec.text === "string")) {
    const t = str(rec.text);
    return { text: t || null, mediaLabel: null };
  }

  if (type === "resource") {
    const res = obj(rec.resource);
    const embeddedText = str(res.text);
    if (embeddedText) return { text: embeddedText, mediaLabel: null };
    const uri = str(res.uri).trim();
    const mime = str(res.mimeType).trim();
    if (uri) {
      return { text: `[Resource: ${uri}${mime ? ` (${mime})` : ""}]`, mediaLabel: null };
    }
    return { text: null, mediaLabel: null };
  }

  if (type === "resource_link") {
    const uri = str(rec.uri).trim();
    const label = str(rec.title).trim() || str(rec.name).trim();
    if (label && uri) return { text: `[${label}](${uri})`, mediaLabel: null };
    if (uri) return { text: uri, mediaLabel: null };
    return { text: label || null, mediaLabel: null };
  }

  if (type === "image") {
    const mime = str(rec.mimeType).trim();
    const uri = str(rec.uri).trim();
    const suffix = [mime, uri].filter(Boolean).join(", ");
    return { text: null, mediaLabel: `[Image${suffix ? `: ${suffix}` : ""}]` };
  }

  if (type === "audio") {
    const mime = str(rec.mimeType).trim();
    return { text: null, mediaLabel: `[Audio${mime ? `: ${mime}` : ""}]` };
  }

  if (type === "terminal") {
    const out = str(rec.output);
    if (out) return { text: out, mediaLabel: null };
    const termId = str(rec.terminalId).trim();
    return { text: termId ? `[Terminal: ${termId}]` : null, mediaLabel: null };
  }

  if (rec.content !== undefined) {
    const nested = extractAcpContentText(rec.content);
    return { text: nested || null, mediaLabel: null };
  }

  return { text: null, mediaLabel: null };
}

/**
 * Extracts displayable text from any ACP `ContentBlock` or array of `ContentBlock`s
 * (`text`, `resource`, `resource_link`, `image`, `audio`). Media labels are used only
 * when no text/resource blocks are present so text output stays clean.
 */
export function extractAcpContentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts: string[] = [];
    const media: string[] = [];
    for (const item of value) {
      const part = extractSingleContentBlock(item);
      if (part.text) texts.push(part.text);
      else if (part.mediaLabel) media.push(part.mediaLabel);
    }
    if (texts.length > 0) return texts.join("\n");
    return media.join("\n");
  }
  const single = extractSingleContentBlock(value);
  return single.text ?? single.mediaLabel ?? "";
}

/**
 * Extracts text from an ACP `ToolCallContent[]` array, handling `type: "content"`,
 * `type: "terminal"` (with `output` or `terminalId`), and unwrapped content blocks
 * while skipping `type: "diff"` entries (which are rendered separately as `FileDiff`s).
 */
export function extractAcpToolContentText(content: unknown): string {
  const items = arr(content);
  if (items.length === 0) return "";
  const texts: string[] = [];
  const media: string[] = [];
  for (const rawItem of items) {
    const item = obj(rawItem);
    const type = str(item.type).trim().toLowerCase();
    if (type === "diff") continue;
    if (type === "content") {
      const block = extractSingleContentBlock(item.content);
      if (block.text) texts.push(block.text);
      else if (block.mediaLabel) media.push(block.mediaLabel);
      continue;
    }
    if (type === "terminal") {
      const out = str(item.output);
      if (out) {
        texts.push(out);
      } else {
        const termId = str(item.terminalId).trim();
        if (termId) texts.push(`[Terminal: ${termId}]`);
      }
      continue;
    }
    const fallback = extractSingleContentBlock(rawItem);
    if (fallback.text) texts.push(fallback.text);
    else if (fallback.mediaLabel) media.push(fallback.mediaLabel);
  }
  if (texts.length > 0) return texts.join("\n");
  return media.join("\n");
}

const METADATA_ONLY_OUTPUT_KEYS = new Set(["exitCode", "exit_code", "status", "ok", "success"]);

function boundedJsonStringify(value: unknown, maxChars: number): string | null {
  try {
    const serialized = JSON.stringify(value, null, 2);
    if (!serialized || serialized === "{}" || serialized === "[]") return null;
    if (serialized.length <= maxChars) return serialized;
    return `${serialized.slice(0, maxChars)}\n…`;
  } catch {
    return null;
  }
}

/**
 * Extracts displayable text from arbitrary ACP `rawOutput` payloads, handling
 * `combinedOutput`/`combined_output`, `{ stdout, stderr }`, `output`/`result`/`summary`/`response`,
 * nested `ContentBlock`s, and a bounded JSON fallback for structured objects with meaningful fields.
 */
export function extractAcpRawOutput(rawOutput: unknown, maxChars = MAX_RAW_OUTPUT_JSON_CHARS): string | null {
  if (rawOutput === undefined || rawOutput === null) return null;
  if (typeof rawOutput === "string") return rawOutput || null;
  if (typeof rawOutput === "number" || typeof rawOutput === "boolean") return String(rawOutput);

  if (Array.isArray(rawOutput)) {
    const fromBlocks = extractAcpToolContentText(rawOutput) || extractAcpContentText(rawOutput);
    if (fromBlocks) return fromBlocks;
    return boundedJsonStringify(rawOutput, maxChars);
  }

  const rec = obj(rawOutput);
  const keys = Object.keys(rec);
  if (keys.length === 0) return null;

  const combined = str(rec.combinedOutput) || str(rec.combined_output);
  if (combined) return combined;

  const stdout = str(rec.stdout);
  const stderr = str(rec.stderr);
  if (stdout || stderr) {
    return [stdout, stderr].filter(Boolean).join("\n");
  }

  for (const field of ["output", "result", "summary", "response"] as const) {
    const val = rec[field];
    if (typeof val === "string" && val) return val;
    if (val && typeof val === "object") {
      const nested = extractAcpContentText(val);
      if (nested) return nested;
    }
  }

  const fromContent = extractAcpContentText(rawOutput);
  if (fromContent) return fromContent;

  const hasMeaningfulField = keys.some(
    (k) => !METADATA_ONLY_OUTPUT_KEYS.has(k) && rec[k] !== undefined && rec[k] !== null,
  );
  if (!hasMeaningfulField) return null;

  return boundedJsonStringify(rec, maxChars);
}

/**
 * Computes incremental streaming `outputDelta` from consecutive tool output snapshots
 * or incremental chunks, deduplicating identical snapshots and bounding tracked state.
 */
export function computeAcpOutputDelta(
  previousTracked: string,
  nextText: string,
): { delta: string | null; tracked: string } {
  if (!nextText) return { delta: null, tracked: previousTracked };
  if (!previousTracked) {
    return { delta: nextText, tracked: nextText.slice(-MAX_TRACKED_STREAM_CHARS) };
  }
  if (nextText === previousTracked) {
    return { delta: null, tracked: previousTracked };
  }
  if (nextText.startsWith(previousTracked)) {
    const delta = nextText.slice(previousTracked.length);
    return { delta: delta || null, tracked: nextText.slice(-MAX_TRACKED_STREAM_CHARS) };
  }
  const combined = `${previousTracked}${nextText}`;
  return {
    delta: nextText,
    tracked: combined.length > MAX_TRACKED_STREAM_CHARS ? combined.slice(-MAX_TRACKED_STREAM_CHARS) : combined,
  };
}

function normalizePlanEntryStatus(raw: unknown): PlanEntry["status"] {
  const value = str(raw).trim().toLowerCase();
  if (value === "completed" || value === "done" || value === "finished") return "completed";
  if (value === "in_progress" || value === "in-progress" || value === "active" || value === "running") {
    return "in_progress";
  }
  return "pending";
}

function parseMarkdownChecklist(markdown: string): PlanEntry[] {
  const lines = markdown.split(/\r?\n/);
  const checkedEntries: PlanEntry[] = [];
  const plainListEntries: PlanEntry[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const checkboxMatch = /^(?:[-*+]|\d+\.)\s+\[([^\]]*)\]\s+(.+)$/.exec(line);
    if (checkboxMatch?.[2]) {
      const marker = (checkboxMatch[1] ?? "").trim().toLowerCase();
      const status: PlanEntry["status"] =
        marker === "x"
          ? "completed"
          : marker === "-" || marker === "~" || marker === "/" || marker === ">"
            ? "in_progress"
            : "pending";
      const text = checkboxMatch[2].trim();
      if (text) checkedEntries.push({ text, status });
      continue;
    }
    const listMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (listMatch?.[1]) {
      const text = listMatch[1].trim();
      if (text) plainListEntries.push({ text, status: "pending" });
    }
  }
  if (checkedEntries.length > 0) return checkedEntries;
  if (plainListEntries.length > 0) return plainListEntries;
  const fallback = lines.map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
  return fallback ? [{ text: fallback.slice(0, 240), status: "in_progress" }] : [];
}

/**
 * Parses an ACP v1 `plan_update` payload supporting structured `items` (`entries` / `items`),
 * `markdown` checklists (`content`), and `file` URI references (`uri`).
 */
export function parseAcpPlanUpdate(rawPlan: unknown): PlanEntry[] | null {
  const plan = obj(rawPlan);
  if (Object.keys(plan).length === 0) return null;

  const type = str(plan.type).trim().toLowerCase();
  const rawItems = Array.isArray(plan.entries) ? plan.entries : Array.isArray(plan.items) ? plan.items : null;

  if (type === "items" || rawItems !== null) {
    return (rawItems ?? [])
      .map((raw): PlanEntry | null => {
        const entry = obj(raw);
        const text = (str(entry.content) || str(entry.text) || str(entry.title)).trim();
        if (!text) return null;
        return { text, status: normalizePlanEntryStatus(entry.status) };
      })
      .filter((entry): entry is PlanEntry => entry !== null);
  }

  if (type === "markdown" || typeof plan.content === "string") {
    const content = str(plan.content);
    return parseMarkdownChecklist(content);
  }

  if (type === "file" || typeof plan.uri === "string") {
    const uri = str(plan.uri).trim();
    if (!uri) return [];
    const display = uri.startsWith("file://") ? uri.slice("file://".length) : uri;
    return [{ text: `Plan: ${display}`, status: "in_progress" }];
  }

  return null;
}
