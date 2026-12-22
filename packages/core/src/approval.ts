// Structured human-readable permission approval risk classification shared across adapters, Host, and UI.
import { z } from "zod";
import { clampText } from "./text-bounds.ts";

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

// Display only. Classify the original input before masking any values or compacting setup.
export function redactApprovalText(value: string): string {
  return value
    .replace(/\b(Bearer|Basic|Ramulus-Host|Ramulus-Device|Ramulus-Agent)\s+[\w.~+/-]+=*/gi, "$1 [REDACTED]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/\b(?:github_pat_|gh[pousr]_|sk-|xox[baprs]-)[\w-]{8,}/g, "[REDACTED]")
    .replace(
      /(\b[\w-]{0,96}(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|authorization|cookie)[\w-]{0,96}["']?\s*[:=]\s*|--(?:token|password|api-key|secret)\s+)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|<>"']+)/gi,
      "$1[REDACTED]",
    );
}

// Only abbreviate literal setup. Keep substitutions, redirects and compound commands visible.
function compactSetup(command: string): string {
  const shell = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh[ \t]+-(?:lc|c)[ \t]+([\s\S]+)$/.exec(command);
  let body = shell?.[1] ?? command;
  if (shell) {
    const quoted = /^'([^']*)'$|^"([^"\\]*)"$/.exec(body);
    if (quoted) body = quoted[1] ?? quoted[2] ?? body;
    else if (!/^(?:export[ \t]+)?(?:PATH|TMPDIR)=/.test(body)) return command;
  }
  return body.replace(
    /(^|[;\n])([ \t]*)(?:export[ \t]+)?((?:PATH|TMPDIR)=[^;\n]+)(?=[;\n])/g,
    (setup, separator: string, space: string, values: string) => {
      const assignments = values.trim().split(/[ \t]+/);
      if (
        !assignments.every((part) =>
          /^(?:PATH|TMPDIR)=(?:"(?:[\w./:+@%-]|\$PATH|\$\{PATH\})+"|(?:[\w./:+@%-]|\$PATH|\$\{PATH\})+)$/.test(part),
        )
      )
        return setup;
      return separator + space + assignments.map((part) => `${part.split("=", 1)[0]}=…`).join(" ");
    },
  );
}

function compactArgument(part: string): string {
  if (part.length <= 90) return part;
  // Don't let a long argument hide a destructive substitution or a force flag.
  if (HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(part))) return part;
  return clampText(part, 60) + part.slice(-28).replace(/^[\uDC00-\uDFFF]/, "");
}

export function approvalCommandSummary(command: string): string {
  const preview = compactSetup(redactApprovalText(command).trim())
    .replace(/\r?\n/g, " ↵ ")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (preview.length <= 160) return preview;
  const parts = preview
    .split(/([;&|<>↵]+)/)
    .map(compactArgument)
    .join("");
  if (parts.length <= 320) return parts;
  // Preserve an explicitly marked excerpt of the first high-risk operation in the omitted middle.
  const middle = parts.slice(144, -72);
  const risk = HIGH_RISK_COMMAND_PATTERNS.map((re) => middle.search(re)).filter((at) => at >= 0);
  const excerpt = risk.length ? clampText(middle.slice(Math.min(...risk)), 100) : "";
  return clampText(parts, 145) + (excerpt ? `${excerpt}…` : "") + parts.slice(-72).replace(/^[\uDC00-\uDFFF]/, "");
}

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
export function classifyApprovalRisk(input: ClassifyApprovalInput, redact = redactApprovalText): ApprovalRiskView {
  const rawTitle = input.title.trim();
  const rawDetail = input.detail?.trim() || null;
  const rawCommand = input.command?.trim() || extractCommandFromText(rawTitle, rawDetail);
  const rawPaths = normalizePaths(input.paths ?? extractPathsFromText(rawTitle, rawDetail));
  const combined = [rawTitle, rawDetail ?? "", rawCommand ?? "", ...rawPaths].join("\n");
  const toolKind = (input.toolKind ?? "").toLowerCase();

  const riskPaths = rawCommand ? [...rawPaths, ...extractPathsFromText(compactSetup(rawCommand), null)] : rawPaths;
  const touchesSensitivePath = riskPaths.some((p) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(p)));
  const hasHighRiskCommand =
    (rawCommand !== null && HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(rawCommand))) ||
    HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(combined));

  const title = redact(rawTitle);
  const detail = rawDetail && redact(rawDetail);
  const command = rawCommand && redact(rawCommand);
  const preview = command ? approvalCommandSummary(command) : "";
  // PATH entries and the shell binary are not file targets. Keep the original paths for risk checks.
  const paths = input.paths
    ? rawPaths.map(redact)
    : extractPathsFromText(
        command ? compactSetup(command) : title,
        command && detail?.includes(command) ? null : detail,
      );
  const cwd = input.cwd ? redact(input.cwd) : null;
  if (
    touchesSensitivePath ||
    hasHighRiskCommand ||
    (command && (toolKind === "delete" || DELETE_TOOL_KEYWORDS.test(rawTitle)))
  ) {
    return {
      riskTier: "high_risk",
      actionKind: command ? "run_command" : touchesSensitivePath ? "system" : "delete_file",
      targetPaths: paths,
      command,
      cwd,
      summaryKey: command ? "approval.summary.highRiskCommand" : "approval.summary.highRiskPath",
      summaryParams: command ? { command: preview } : { target: truncate(paths[0] ?? title, 80) },
      summaryFallback: command
        ? `High-risk command: ${preview}`
        : `Sensitive system access: ${truncate(paths[0] ?? title, 80)}`,
      technicalDetail: detail ?? command ?? title,
    };
  }

  const firstPath = paths[0];
  if (!command && (toolKind === "delete" || DELETE_TOOL_KEYWORDS.test(rawTitle))) {
    return {
      riskTier: "high_risk",
      actionKind: "delete_file",
      targetPaths: paths,
      command,
      cwd,
      summaryKey: firstPath ? "approval.summary.deleteFiles" : "approval.summary.deleteGeneric",
      summaryParams: firstPath ? { count: paths.length, target: basenameLike(firstPath) } : undefined,
      summaryFallback: firstPath
        ? `Delete ${paths.length === 1 ? basenameLike(firstPath) : `${paths.length} files`}`
        : title || "Delete files",
      technicalDetail: detail ?? title,
    };
  }

  if (toolKind === "execute" || command !== null || EXEC_TOOL_KEYWORDS.test(rawTitle)) {
    return {
      riskTier: "execute",
      actionKind: "run_command",
      targetPaths: paths,
      command,
      cwd,
      summaryKey: command ? "approval.summary.runCommand" : "approval.summary.runGeneric",
      summaryParams: command ? { command: preview } : undefined,
      summaryFallback: command ? `Run command: ${preview}` : title || "Run a local command",
      technicalDetail: detail ?? command ?? title,
    };
  }

  if (toolKind === "edit" || toolKind === "write" || WRITE_TOOL_KEYWORDS.test(rawTitle)) {
    return {
      riskTier: "write",
      actionKind: toolKind === "write" || /\bcreate\b/i.test(rawTitle) ? "create_file" : "edit_file",
      targetPaths: paths,
      command: null,
      cwd,
      summaryKey: firstPath ? "approval.summary.editFiles" : "approval.summary.editGeneric",
      summaryParams: firstPath ? { count: paths.length, target: basenameLike(firstPath) } : undefined,
      summaryFallback: firstPath
        ? `Modify ${paths.length === 1 ? basenameLike(firstPath) : `${paths.length} files`}`
        : title || "Modify workspace files",
      technicalDetail: detail ?? title,
    };
  }

  if (toolKind === "fetch" || toolKind === "search" || NET_TOOL_KEYWORDS.test(rawTitle)) {
    return {
      riskTier: "read",
      actionKind: "network",
      targetPaths: paths,
      command: null,
      cwd,
      summaryKey: "approval.summary.network",
      summaryParams: { target: truncate(title, 80) },
      summaryFallback: title || "Access web or external data",
      technicalDetail: detail ?? title,
    };
  }

  if (toolKind === "read" || READ_TOOL_KEYWORDS.test(rawTitle)) {
    return {
      riskTier: "read",
      actionKind: "read_file",
      targetPaths: paths,
      command: null,
      cwd,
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
    cwd,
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
  const cmdMatch = source.match(/(?:^|\n)(?:command|cmd)\s*:\s*([\s\S]+)/i);
  if (cmdMatch?.[1]) return cmdMatch[1].trim();
  const dollarMatch = source.match(/^\$[ \t]+(\S[\s\S]*)$/m);
  if (dollarMatch?.[1]) return dollarMatch[1].trim();
  return null;
}

function extractPathsFromText(title: string, detail: string | null): string[] {
  const source = [title, detail ?? ""].join("\n");
  const matches = source.match(/(?:~\/|\/[\w.-]+\/|[A-Za-z]:\\[\w.\\-]+)[\w./\\-]+/g) ?? [];
  return normalizePaths(matches);
}
