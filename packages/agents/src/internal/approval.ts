// Shared extraction and risk-view enrichment for native Agent permission approval requests.
import { type ApprovalRiskView, classifyApprovalRisk, type PermissionOption, redactApprovalText } from "@ramulus/core";
import { arr, type JsonObject, obj, redactCredentials, str } from "./json.ts";

const MAX_TECHNICAL_DETAIL_CHARS = 4_000;

export function defaultPermissionOptionLabel(kind: PermissionOption["kind"]): string {
  switch (kind) {
    case "allow_once":
      return "Allow once";
    case "allow_always":
      return "Allow always";
    case "reject_once":
      return "Deny";
    case "reject_always":
      return "Deny always";
  }
}

/** Map an adapter ToolKind or raw tool name into the vocabulary `classifyApprovalRisk` expects. */
export function normalizeApprovalToolKind(kind: string | null | undefined, toolName?: string | null): string | null {
  const lower = (kind ?? "").trim().toLowerCase();
  const nameLower = (toolName ?? "").trim().toLowerCase();
  if (lower === "delete" || /\b(delete|remove|unlink|rmdir)\b/.test(nameLower)) return "delete";
  if (lower === "execute") return "execute";
  if (lower === "edit" || lower === "write" || lower === "move") return "edit";
  if (lower === "fetch") return "fetch";
  if (lower === "read") return "read";
  if (lower === "search") {
    // Distinguish local filesystem search tools (Grep/Glob/find/ls) from web/network search.
    if (
      /^(grep|glob|find|ls|ripgrep|list_dir|find_by_name|grep_search|toolsearch|search_files|codebase_search|list_files|find_files)$/.test(
        nameLower,
      )
    ) {
      return "read";
    }
    return "search";
  }
  return null;
}

/** Extract a shell command string from structured tool input or protocol payload. */
export function extractApprovalCommand(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  const record = obj(value);
  for (const key of ["command", "cmd", "shellCommand", "shell_command", "CommandLine", "command_line", "commandLine"]) {
    const raw = record[key];
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    if (Array.isArray(raw)) {
      const joined = raw.map(str).filter(Boolean).join(" ").trim();
      if (joined) return joined;
    }
  }
  return null;
}

/** Extract a working directory from structured tool input or protocol payload. */
export function extractApprovalCwd(value: unknown): string | null {
  const record = obj(value);
  for (const key of [
    "cwd",
    "Cwd",
    "workdir",
    "workDir",
    "workingDirectory",
    "WorkingDirectory",
    "working_directory",
    "working_dir",
    "workingDir",
  ]) {
    const raw = str(record[key]).trim();
    if (raw) return raw;
  }
  return null;
}

/** Extract `agy.security.warning` metadata attached to risky permission options (e.g. Allow Always). */
export function extractAgySecurityWarning(options: readonly unknown[]): string | null {
  for (const entry of options) {
    const meta = obj(obj(entry)._meta);
    const warning = obj(meta["agy.security.warning"]);
    const text = str(warning.message).trim() || str(warning.title).trim();
    if (text) return text.slice(0, 512);
  }
  return null;
}

/** Extract concrete file/directory paths from structured tool inputs, locations, changes, or diffs. */
export function extractApprovalPaths(...sources: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  const visitList = (list: unknown) => {
    for (const item of arr(list)) {
      if (typeof item === "string") add(item);
      else {
        const rec = obj(item);
        add(rec.path);
        add(rec.file_path);
        add(rec.filePath);
        add(rec.target);
        add(rec.destination);
      }
    }
  };
  for (const source of sources) {
    if (typeof source === "string") {
      add(source);
      continue;
    }
    if (Array.isArray(source)) {
      visitList(source);
      continue;
    }
    const rec = obj(source);
    for (const key of [
      "file_path",
      "filePath",
      "path",
      "notebook_path",
      "target_path",
      "targetPath",
      "blocked_path",
      "grantRoot",
      "destination",
      "dest",
      "source",
      "src",
      "filename",
      "directory",
      "dir",
    ]) {
      add(rec[key]);
    }
    for (const key of [
      "paths",
      "files",
      "file_paths",
      "filePaths",
      "locations",
      "changes",
      "fileChanges",
      "roots",
      "read",
      "write",
    ]) {
      visitList(rec[key]);
    }
    // ACP ToolCallContent diff items carry `{ type: "diff", path }`.
    for (const item of arr(rec.content)) {
      const entry = obj(item);
      if (entry.type === "diff") add(entry.path);
    }
  }
  return out;
}

export function redactApproval(value: string): string {
  return redactApprovalText(redactCredentials(value));
}

/** Safely serialize raw protocol payloads for collapsible Technical Details, redacted and bounded. */
function formatTechnicalDetail(summaryDetail: string | null | undefined, rawPayload?: unknown): string | null {
  const summary = summaryDetail?.trim() || "";
  let rawText = "";
  if (rawPayload !== undefined && rawPayload !== null) {
    if (typeof rawPayload === "string") {
      rawText = rawPayload.trim();
    } else if (typeof rawPayload === "object") {
      const isEmptyObj = !Array.isArray(rawPayload) && Object.keys(rawPayload as JsonObject).length === 0;
      const isEmptyArr = Array.isArray(rawPayload) && rawPayload.length === 0;
      if (!isEmptyObj && !isEmptyArr) {
        try {
          rawText = JSON.stringify(
            rawPayload,
            (_key, v: unknown) => (typeof v === "string" ? redactApproval(v) : v),
            2,
          );
        } catch {
          rawText = "";
        }
      }
    }
  }
  const combined = summary && rawText && !summary.includes(rawText) ? `${summary}\n\n${rawText}` : rawText || summary;
  if (!combined) return null;
  const cleaned = redactApproval(combined);
  return cleaned.length > MAX_TECHNICAL_DETAIL_CHARS ? `${cleaned.slice(0, MAX_TECHNICAL_DETAIL_CHARS - 1)}…` : cleaned;
}

export interface BuildApprovalRiskViewInput {
  title: string;
  detail?: string | null | undefined;
  toolKind?: string | null | undefined;
  command?: string | null | undefined;
  cwd?: string | null | undefined;
  paths?: readonly string[] | undefined;
  rawPayload?: unknown;
}

export function buildApprovalRiskView(input: BuildApprovalRiskViewInput): ApprovalRiskView {
  const riskView = classifyApprovalRisk(
    {
      title: input.title,
      detail: input.detail ?? null,
      toolKind: input.toolKind ?? null,
      command: input.command ?? null,
      cwd: input.cwd ?? null,
      // Omit empty array so `classifyApprovalRisk` can fall back to extracting paths from title/detail.
      ...(input.paths && input.paths.length > 0 ? { paths: input.paths } : {}),
    },
    redactApproval,
  );
  const technicalDetail = formatTechnicalDetail(input.detail, input.rawPayload);
  if (technicalDetail) {
    return { ...riskView, technicalDetail };
  }
  return riskView;
}
