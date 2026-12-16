// Structured human-readable permission approval risk classification shared across adapters, Host, and UI.
import { z } from "zod";

export const ApprovalRiskTier = z.enum(["read", "write", "execute", "high_risk"]);
export type ApprovalRiskTier = z.infer<typeof ApprovalRiskTier>;

export const ApprovalActionKind = z.enum([
  "read_file",
  "edit_file",
  "create_file",
  "delete_file",
  "run_command",
  "network",
  "system",
  "other",
]);
export type ApprovalActionKind = z.infer<typeof ApprovalActionKind>;

export const ApprovalRiskView = z.object({
  riskTier: ApprovalRiskTier,
  actionKind: ApprovalActionKind,
  targetPaths: z.array(z.string()).default([]),
  command: z.string().nullable().default(null),
  cwd: z.string().nullable().default(null),
  /** Optional i18n message key rendered by clients (e.g. "approval.summary.editFiles"). */
  summaryKey: z.string().nullable().default(null),
  summaryParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  /** Neutral fallback summary when summaryKey is absent or unknown. */
  summaryFallback: z.string(),
  /** Raw protocol payload or full command collapsed behind "Technical details". */
  technicalDetail: z.string().nullable().default(null),
});
export type ApprovalRiskView = z.infer<typeof ApprovalRiskView>;

const HIGH_RISK_COMMAND_PATTERNS = [
  /\brm\s+-[a-zA-Z]*[rf]/i,
  /\bsudo\b/i,
  /\bchmod\s+777\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bcurl\b.*\|\s*(sh|bash|zsh)\b/i,
  /\bwget\b.*\|\s*(sh|bash|zsh)\b/i,
  /\bgit\s+push\s+.*--force\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bdrop\s+(table|database)\b/i,
];

const SENSITIVE_PATH_PATTERNS = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.env(\.|$)/i,
  /(^|[\\/])vault\.(enc|key|dpapi)$/i,
  /^\/etc\//i,
  /^\/System\//i,
  /^[A-Za-z]:\\Windows\\/i,
];

const READ_TOOL_KEYWORDS = /\b(read|view|list|glob|grep|search|find|inspect|cat|head|tail|stat)\b/i;
const DELETE_TOOL_KEYWORDS = /\b(delete|remove|unlink|rmdir|rm|purge|drop)\b/i;
const WRITE_TOOL_KEYWORDS = /\b(write|edit|patch|modify|update|create|save|apply_patch|multiedit|notebookedit)\b/i;
const EXEC_TOOL_KEYWORDS = /\b(bash|shell|exec|execute|run|terminal|command|python|node|bun|npm|pnpm|uv)\b/i;
const NET_TOOL_KEYWORDS = /\b(fetch|web|http|curl|wget|browser|search_web|web_search|download|network)\b/i;

export interface ClassifyApprovalInput {
  title: string;
  detail?: string | null | undefined;
  toolKind?: string | null | undefined;
  command?: string | null | undefined;
  cwd?: string | null | undefined;
  paths?: readonly string[] | undefined;
}

/**
 * Classifies a native Agent permission request into a human-readable risk tier and
 * structured summary so every client can render calm, plain-language approval cards.
 */
export function classifyApprovalRisk(input: ClassifyApprovalInput): ApprovalRiskView {
  const title = input.title.trim();
  const detail = input.detail?.trim() || null;
  const command = input.command?.trim() || extractCommandFromText(title, detail);
  const paths = normalizePaths(input.paths ?? extractPathsFromText(title, detail));
  const combined = [title, detail ?? "", command ?? "", ...paths].join("\n");
  const toolKind = (input.toolKind ?? "").toLowerCase();

  const touchesSensitivePath = paths.some((p) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(p)));
  const hasHighRiskCommand =
    (command !== null && HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(command))) ||
    HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(combined));

  if (touchesSensitivePath || hasHighRiskCommand) {
    return {
      riskTier: "high_risk",
      actionKind: command ? "run_command" : touchesSensitivePath ? "system" : "delete_file",
      targetPaths: paths,
      command,
      cwd: input.cwd ?? null,
      summaryKey: command ? "approval.summary.highRiskCommand" : "approval.summary.highRiskPath",
      summaryParams: command ? { command: truncate(command, 80) } : { target: truncate(paths[0] ?? title, 80) },
      summaryFallback: command
        ? `High-risk command: ${truncate(command, 80)}`
        : `Sensitive system access: ${truncate(paths[0] ?? title, 80)}`,
      technicalDetail: detail ?? command ?? title,
    };
  }

  const firstPath = paths[0];
  if (toolKind === "delete" || DELETE_TOOL_KEYWORDS.test(title)) {
    return {
      riskTier: "high_risk",
      actionKind: "delete_file",
      targetPaths: paths,
      command,
      cwd: input.cwd ?? null,
      summaryKey: firstPath ? "approval.summary.deleteFiles" : "approval.summary.deleteGeneric",
      summaryParams: firstPath ? { count: paths.length, target: basenameLike(firstPath) } : undefined,
      summaryFallback: firstPath
        ? `Delete ${paths.length === 1 ? basenameLike(firstPath) : `${paths.length} files`}`
        : title || "Delete files",
      technicalDetail: detail ?? title,
    };
  }

  if (toolKind === "execute" || command !== null || EXEC_TOOL_KEYWORDS.test(title)) {
    return {
      riskTier: "execute",
      actionKind: "run_command",
      targetPaths: paths,
      command,
      cwd: input.cwd ?? null,
      summaryKey: command ? "approval.summary.runCommand" : "approval.summary.runGeneric",
      summaryParams: command ? { command: truncate(command, 80) } : undefined,
      summaryFallback: command ? `Run command: ${truncate(command, 80)}` : title || "Run a local command",
      technicalDetail: detail ?? command ?? title,
    };
  }

  if (toolKind === "edit" || toolKind === "write" || WRITE_TOOL_KEYWORDS.test(title)) {
    return {
      riskTier: "write",
      actionKind: toolKind === "write" || /\bcreate\b/i.test(title) ? "create_file" : "edit_file",
      targetPaths: paths,
      command: null,
      cwd: input.cwd ?? null,
      summaryKey: firstPath ? "approval.summary.editFiles" : "approval.summary.editGeneric",
      summaryParams: firstPath ? { count: paths.length, target: basenameLike(firstPath) } : undefined,
      summaryFallback: firstPath
        ? `Modify ${paths.length === 1 ? basenameLike(firstPath) : `${paths.length} files`}`
        : title || "Modify workspace files",
      technicalDetail: detail ?? title,
    };
  }

  if (toolKind === "fetch" || toolKind === "search" || NET_TOOL_KEYWORDS.test(title)) {
    return {
      riskTier: "read",
      actionKind: "network",
      targetPaths: paths,
      command: null,
      cwd: input.cwd ?? null,
      summaryKey: "approval.summary.network",
      summaryParams: { target: truncate(title, 80) },
      summaryFallback: title || "Access web or external data",
      technicalDetail: detail ?? title,
    };
  }

  if (toolKind === "read" || READ_TOOL_KEYWORDS.test(title)) {
    return {
      riskTier: "read",
      actionKind: "read_file",
      targetPaths: paths,
      command: null,
      cwd: input.cwd ?? null,
      summaryKey: firstPath ? "approval.summary.readFiles" : "approval.summary.readGeneric",
      summaryParams: firstPath ? { count: paths.length, target: basenameLike(firstPath) } : undefined,
      summaryFallback: firstPath
        ? `Read ${paths.length === 1 ? basenameLike(firstPath) : `${paths.length} files`}`
        : title || "Read workspace files",
      technicalDetail: detail ?? title,
    };
  }

  return {
    riskTier: "write",
    actionKind: "other",
    targetPaths: paths,
    command: null,
    cwd: input.cwd ?? null,
    summaryKey: null,
    summaryFallback: title || "Permission requested",
    technicalDetail: detail ?? null,
  };
}

function truncate(text: string, max: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

function basenameLike(p: string): string {
  const clean = p.replace(/[\\/]+$/, "");
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function normalizePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim().replace(/^['"`]|['"`]$/g, "");
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 12) break;
  }
  return out;
}

function extractCommandFromText(title: string, detail: string | null): string | null {
  const source = detail ?? title;
  const cmdMatch = source.match(/(?:^|\n)(?:command|cmd)\s*:\s*(.+)/i);
  if (cmdMatch?.[1]) return cmdMatch[1].trim();
  const dollarMatch = source.match(/^\$[ \t]+(\S[^\r\n]*)$/m);
  if (dollarMatch?.[1]) return dollarMatch[1].trim();
  return null;
}

function extractPathsFromText(title: string, detail: string | null): string[] {
  const source = [title, detail ?? ""].join("\n");
  const matches = source.match(/(?:~\/|\/[\w.-]+\/|[A-Za-z]:\\[\w.\\-]+)[\w./\\-]+/g) ?? [];
  return normalizePaths(matches);
}
