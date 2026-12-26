// Pure <companionDir> workspace file helpers (browser-safe; zero node:* imports):
// - Non-destructive AGENTS.md managed block (<!-- RAMULUS COMPANION MANAGED BEGIN/END -->)
// - SOUL.md & MATTER.md serialization/parsing
// - Directory collision & containment guardrails
// - Instruction byte budget accounting (80% warn / 100% over)
import type { CompanionMatter, CompanionPersona } from "@ramulus/core";

export const COMPANION_MANAGED_BEGIN = "<!-- RAMULUS COMPANION MANAGED BEGIN -->";
export const COMPANION_MANAGED_END = "<!-- RAMULUS COMPANION MANAGED END -->";

export const COMPANION_WORKSPACE_SUBDIRS = [
  "memory",
  "memory/.archive",
  "matters",
  "triggers",
  "inbox",
  "work",
  "docs",
  "outputs",
  "scratch",
] as const;

export const CODEX_INSTRUCTION_LIMIT_BYTES = 32_768;

const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function sanitizeCompanionSlug(input: string, fallback = "companion"): string {
  let normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-");
  while (normalized.startsWith("-")) normalized = normalized.slice(1);
  while (normalized.endsWith("-")) normalized = normalized.slice(0, -1);
  return (normalized || fallback).slice(0, 64);
}

// ── AGENTS.md Managed Block ───────────────────────────────────────────────────

export type ManagedAgentsUpsertResult =
  { ok: true; content: string } | { ok: false; code: "malformed_markers" | "duplicate_markers"; message: string };

export interface ManagedAgentsExtractResult {
  valid: boolean;
  code?: "malformed_markers" | "duplicate_markers";
  managed: string | null;
  userContent: string;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

export function extractManagedAgentsBlock(markdown: string): ManagedAgentsExtractResult {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const beginCount = countOccurrences(normalized, COMPANION_MANAGED_BEGIN);
  const endCount = countOccurrences(normalized, COMPANION_MANAGED_END);
  if (beginCount > 1 || endCount > 1) {
    return { valid: false, code: "duplicate_markers", managed: null, userContent: normalized };
  }
  if (beginCount !== endCount) {
    return { valid: false, code: "malformed_markers", managed: null, userContent: normalized };
  }
  if (beginCount === 0) {
    return { valid: true, managed: null, userContent: normalized };
  }
  const beginIdx = normalized.indexOf(COMPANION_MANAGED_BEGIN);
  const endIdx = normalized.indexOf(COMPANION_MANAGED_END);
  if (endIdx < beginIdx) {
    return { valid: false, code: "malformed_markers", managed: null, userContent: normalized };
  }
  const inner = normalized.slice(beginIdx + COMPANION_MANAGED_BEGIN.length, endIdx).trim();
  const before = normalized.slice(0, beginIdx).trimEnd();
  const after = normalized.slice(endIdx + COMPANION_MANAGED_END.length).trimStart();
  const userContent = [before, after].filter(Boolean).join("\n\n");
  return { valid: true, managed: inner, userContent };
}

export function upsertManagedAgentsBlock(
  existingMarkdown: string | null | undefined,
  managedInnerBody: string,
): ManagedAgentsUpsertResult {
  const inner = managedInnerBody.replace(/\r\n/g, "\n").trim();
  const block = `${COMPANION_MANAGED_BEGIN}\n${inner}\n${COMPANION_MANAGED_END}`;
  const raw = (existingMarkdown ?? "").replace(/\r\n/g, "\n");
  if (!raw.trim()) {
    return { ok: true, content: `${block}\n` };
  }

  const beginCount = countOccurrences(raw, COMPANION_MANAGED_BEGIN);
  const endCount = countOccurrences(raw, COMPANION_MANAGED_END);
  if (beginCount > 1 || endCount > 1) {
    return {
      ok: false,
      code: "duplicate_markers",
      message: "AGENTS.md contains duplicate RAMULUS COMPANION MANAGED markers; please repair markers before syncing.",
    };
  }
  if (beginCount !== endCount) {
    return {
      ok: false,
      code: "malformed_markers",
      message: "AGENTS.md contains an unclosed RAMULUS COMPANION MANAGED marker; please repair markers before syncing.",
    };
  }
  if (beginCount === 0) {
    return { ok: true, content: `${raw.trimEnd()}\n\n${block}\n` };
  }

  const beginIdx = raw.indexOf(COMPANION_MANAGED_BEGIN);
  const endIdx = raw.indexOf(COMPANION_MANAGED_END);
  if (endIdx < beginIdx) {
    return {
      ok: false,
      code: "malformed_markers",
      message: "AGENTS.md has RAMULUS COMPANION MANAGED END before BEGIN; please repair markers before syncing.",
    };
  }
  const before = raw.slice(0, beginIdx);
  const after = raw.slice(endIdx + COMPANION_MANAGED_END.length);
  const combined = `${before}${block}${after}`;
  return { ok: true, content: combined.endsWith("\n") ? combined : `${combined}\n` };
}

export function renderManagedAgentsSection(input: {
  companionName: string;
  slug: string;
  soulRelPath?: string;
  memoryRelPath?: string;
  summaryLines?: readonly string[];
  genuiEnabled?: boolean;
}): string {
  const soulPath = input.soulRelPath ?? "SOUL.md";
  const memoryPath = input.memoryRelPath ?? "MEMORY.md";
  const lines = [
    `## Ramulus Companion Managed Runtime (${input.companionName} · \`${input.slug}\`)`,
    `- Follow \`${soulPath}\`. Keep memory and reminders private to this Companion.`,
    "- **Workers and delegates** — complete your brief, including follow-ups. Leave memory alone. Inputs are read-only unless edits are authorized. Report privately. Skip Main’s rules.",
    "- **Main only** — keep reasoning, stdout, tool logs and private reports out of chat. Plain text is for Host recovery only.",
    '  - Reply within seconds via `"$RAMULUS_CLI_BIN" companion publish --intent answer --text "…"`. Do ordinary work yourself, including follow-ups, several lookups, calculations and small comparisons. For quick tasks, read first and publish once.',
    "  - If needed, publish one short `--intent progress` sentence and continue yourself. Check scope first when duration is uncertain. Tool count and a few seconds of work never justify delegation.",
    '  - Only for confirmed long-running work such as a large batch or sustained wait, explain why it will take time and start one Worker within grants and user limits via `"$RAMULUS_CLI_BIN" companion worker start --title "…" --brief "…" --json`. Use a short public title. Specify inputs, a 30-second checkpoint and a stop condition. Never substitute native subagents. Check the accepted `workerId`.',
    "  - Confirm handoffs via `--intent answer` in one short sentence. If blocked, state why and what can happen next. Skip file lists and internal details. End the turn. Do not wait or poll. Leave slow work to Workers. Deliver a verified finding or concrete blocker within 60 seconds.",
    "  - On wake, verify and publish actionable changes or blockers immediately. One sentence per update. Finish with a complete `--intent answer` or ask via `--intent question` with optional `--choice`. Use `--text-file -` and a quoted heredoc for multiline Markdown.",
    `  - In trusted chats, use \`${memoryPath}\` on start or resume. See \`ramulus-companion-main\` for \`"$RAMULUS_CLI_BIN" companion memory\` commands. Never edit memory files directly.`,
    "  - With automatic memory on, save durable preferences, corrections and project conventions this turn. Skip one-time requests. Never save or repeat secrets. If unsure, keep existing notes.",
    "  - Act on requests to remember, update or forget before replying even with automatic memory off. Read current content first. Merge duplicates, preserve unrelated notes and remove forgotten details from notes and index. Never archive to forget. Leave pins alone unless asked. Read back changes.",
    '  - Housekeeping uses saved notes only. Never extract new facts from chat. Skip pinned topics, uncertain changes and large deletions. End maintenance and empty wakes with `"$RAMULUS_CLI_BIN" companion turn silence --reason "no_public_update"`.',
    "- Schedule recurring work with `ramulus plan list` and `ramulus plan create` (see `ramulus-plans`). Use `ramulus companion watch add` for events or files. Verify and confirm setup promptly. Skip polling.",
    "- Keep decisions and external actions in Main. Give Workers a read-only brief by default. Use a Workbench Worktree Agent for authorized repository edits.",
    '- Load matching Ramulus Skills directly. Use `ramulus-env` (`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"` or `load_skill`) for discovery. Respect the active role and grants.',
    ...(input.genuiEnabled === false
      ? []
      : [
          "- Main only — before publishing charts, flows, 3+ options, timelines or UI evidence, use `ramulus-genui` for one visual. Skip simple replies. Include a fenced `genui` HTML block in `companion publish --intent answer --text-file -` or put the published `::genui{...}` reference on a bare Markdown line outside code fences. For temporary media use `genui publish` with absolute paths so the Host archives them.",
        ]),
    "- Workspace layout: `matters/` (ongoing work), `triggers/` (watches and reminders), `inbox/` (incoming files), `work/`, `docs/`, `outputs/` (deliverables), `scratch/<taskId>/<workerId>/` (isolated Worker files).",
    ...(input.summaryLines ?? []),
  ];
  return lines.join("\n");
}

// ── SOUL.md ───────────────────────────────────────────────────────────────────

const SOUL_OWNED = new Set(["tone", "greeting", "rules"]);

function splitExtraH2Sections(markdown: string): Array<{ heading: string; body: string }> {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const extras: Array<{ heading: string; body: string }> = [];
  let current: { heading: string; lines: string[] } | null = null;
  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line)?.[1];
    if (h2) {
      if (current && !SOUL_OWNED.has(current.heading.trim().toLowerCase())) {
        extras.push({ heading: current.heading.trim(), body: current.lines.join("\n").trim() });
      }
      current = { heading: h2.trim(), lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current && !SOUL_OWNED.has(current.heading.trim().toLowerCase())) {
    extras.push({ heading: current.heading.trim(), body: current.lines.join("\n").trim() });
  }
  return extras;
}

export function renderSoulMd(persona: CompanionPersona, existing?: string | null): string {
  const name = persona.name.trim() || "Ramulus";
  const tone = persona.tone.trim();
  const greeting = persona.greeting.trim();
  const rules = persona.rules.map((r) => r.trim()).filter(Boolean);
  const blocks: string[] = [
    `# ${name}`,
    `## Tone\n\n${tone}`,
    `## Greeting\n\n${greeting}`,
    `## Rules\n\n${rules.map((r) => `- ${r}`).join("\n")}`,
  ];
  if (existing) {
    for (const extra of splitExtraH2Sections(existing)) {
      blocks.push(extra.body ? `## ${extra.heading}\n\n${extra.body}` : `## ${extra.heading}`);
    }
  }
  return `${blocks.join("\n\n")}\n`;
}

export function parseSoulMd(markdown: string): Partial<CompanionPersona> {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let name: string | undefined;
  let section: string | null = null;
  const buckets: Record<string, string[]> = {};
  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line)?.[1];
    if (h1 && name === undefined) {
      name = h1.trim();
      continue;
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line)?.[1];
    if (h2) {
      section = h2.trim().toLowerCase();
      buckets[section] = buckets[section] ?? [];
      continue;
    }
    if (section) buckets[section]?.push(line);
  }
  const out: Partial<CompanionPersona> = {};
  if (name) out.name = name;
  const tone = buckets.tone?.join("\n").trim();
  if (tone !== undefined) out.tone = tone;
  const greeting = buckets.greeting?.join("\n").trim();
  if (greeting !== undefined) out.greeting = greeting;
  if (buckets.rules) {
    out.rules = buckets.rules.map((l) => /^\s*[-*]\s+(.+)$/.exec(l)?.[1]?.trim() ?? "").filter(Boolean);
  }
  return out;
}

// ── MATTER.md ─────────────────────────────────────────────────────────────────

export function renderMatterMd(matter: CompanionMatter, body = ""): string {
  const frontmatter = [
    "---",
    `id: ${JSON.stringify(matter.matterId)}`,
    `slug: ${JSON.stringify(matter.slug)}`,
    `title: ${JSON.stringify(matter.title)}`,
    `status: ${JSON.stringify(matter.status)}`,
    `coordinationId: ${matter.coordinationId ? JSON.stringify(matter.coordinationId) : "null"}`,
    `linkedWorkers: [${matter.linkedWorkerIds.map((id) => JSON.stringify(id)).join(", ")}]`,
    `linkedAgents: [${matter.linkedAgentRefs.map((r) => JSON.stringify(`${r.hostId}:${r.agentId}`)).join(", ")}]`,
    `linkedDelegations: [${matter.linkedDelegationIds.map((id) => JSON.stringify(id)).join(", ")}]`,
    `createdAt: ${matter.createdAt}`,
    `updatedAt: ${matter.updatedAt}`,
    "---",
  ].join("\n");
  const cleanBody = body.replace(/\r\n/g, "\n").trim();
  return cleanBody ? `${frontmatter}\n\n${cleanBody}\n` : `${frontmatter}\n\n# ${matter.title}\n`;
}

export interface ParsedMatterMd {
  meta: Record<string, string | number | string[] | null>;
  body: string;
}

export function parseMatterMd(markdown: string): ParsedMatterMd {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: normalized.trim() };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const split = endIdx >= 0 ? endIdx : normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  if (split < 0) {
    return { meta: {}, body: normalized.trim() };
  }
  const rawYaml = normalized.slice(4, split);
  const body = (endIdx >= 0 ? normalized.slice(split + 5) : "").trim();
  const meta: Record<string, string | number | string[] | null> = {};
  for (const line of rawYaml.split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const rawVal = line.slice(idx + 1).trim();
    if (!key) continue;
    if (rawVal === "null") meta[key] = null;
    else if (/^\d+$/.test(rawVal)) meta[key] = Number.parseInt(rawVal, 10);
    else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      try {
        const arr = JSON.parse(rawVal);
        if (Array.isArray(arr)) meta[key] = arr.map(String);
      } catch {
        meta[key] = [];
      }
    } else if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
      try {
        meta[key] = JSON.parse(rawVal) as string;
      } catch {
        meta[key] = rawVal.slice(1, -1);
      }
    } else {
      meta[key] = rawVal;
    }
  }
  return { meta, body };
}

// ── Directory Collision & Containment Checks ──────────────────────────────────

export const DEFAULT_SYSTEM_CRITICAL_PATHS = [
  "/",
  "/Users",
  "/System",
  "/Applications",
  "/etc",
  "/var",
  "/usr",
  "/tmp",
  "/bin",
  "/sbin",
  "/Library",
  "/private",
  "/private/tmp",
  "/private/var",
  "/private/etc",
] as const;

export function normalizeCanonicalPath(raw: string, caseInsensitive = false): string {
  const unified = raw.replace(/\\/g, "/").replace(/\/+/g, "/");
  let trimmed = unified;
  while (trimmed.length > 1 && trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

export function pathsEqualOrNested(aRaw: string, bRaw: string, caseInsensitive = false): boolean {
  const a = normalizeCanonicalPath(aRaw, caseInsensitive);
  const b = normalizeCanonicalPath(bRaw, caseInsensitive);
  if (!a || !b) return false;
  if (a === b) return true;
  const aPrefix = a === "/" ? "/" : `${a}/`;
  const bPrefix = b === "/" ? "/" : `${b}/`;
  return b.startsWith(aPrefix) || a.startsWith(bPrefix);
}

export interface CompanionDirectoryCollisionConstraints {
  otherCompanionPaths?: readonly string[];
  workspacePaths?: readonly string[];
  dataDir?: string | null;
  homeDir?: string | null;
  systemCriticalPaths?: readonly string[];
  caseInsensitive?: boolean;
}

export type CompanionDirectoryValidationResult =
  { ok: true } | { ok: false; code: "path_collision"; reason: string; conflictPath: string };

/**
 * Validates that a canonicalized Companion directory does not equal or nest with:
 * (a) another Companion's directory, (b) any registered Workbench Workspace,
 * (c) <ramulusDataDir>, (d) homedir ~, or (e) system critical directories.
 */
export function validateCompanionDirectoryCandidate(
  candidateCanonicalPath: string,
  constraints: CompanionDirectoryCollisionConstraints,
): CompanionDirectoryValidationResult {
  const ci = constraints.caseInsensitive ?? false;
  const candidate = normalizeCanonicalPath(candidateCanonicalPath, ci);
  if (!candidate) {
    return { ok: false, code: "path_collision", reason: "Directory path cannot be empty.", conflictPath: "" };
  }

  const checkEqualOnly = (
    target: string | null | undefined,
    label: string,
  ): CompanionDirectoryValidationResult | null => {
    if (!target) return null;
    const norm = normalizeCanonicalPath(target, ci);
    if (candidate === norm) {
      return {
        ok: false,
        code: "path_collision",
        reason: `Companion directory cannot be ${label} (${target}).`,
        conflictPath: target,
      };
    }
    return null;
  };

  const homeHit = checkEqualOnly(constraints.homeDir, "your user home directory");
  if (homeHit) return homeHit;

  for (const sysPath of constraints.systemCriticalPaths ?? DEFAULT_SYSTEM_CRITICAL_PATHS) {
    const hit = checkEqualOnly(sysPath, "a system critical directory");
    if (hit) return hit;
  }

  for (const companionPath of constraints.otherCompanionPaths ?? []) {
    if (pathsEqualOrNested(candidate, companionPath, ci)) {
      return {
        ok: false,
        code: "path_collision",
        reason: `Companion directory overlaps with another Companion directory (${companionPath}).`,
        conflictPath: companionPath,
      };
    }
  }

  for (const wsPath of constraints.workspacePaths ?? []) {
    if (pathsEqualOrNested(candidate, wsPath, ci)) {
      return {
        ok: false,
        code: "path_collision",
        reason: `Companion directory overlaps with registered Workspace (${wsPath}).`,
        conflictPath: wsPath,
      };
    }
  }

  if (constraints.dataDir && pathsEqualOrNested(candidate, constraints.dataDir, ci)) {
    return {
      ok: false,
      code: "path_collision",
      reason: `Companion directory cannot overlap with Ramulus data directory (${constraints.dataDir}).`,
      conflictPath: constraints.dataDir,
    };
  }

  return { ok: true };
}

// ── Instruction Byte Budget ───────────────────────────────────────────────────

export interface InstructionBudgetResult {
  usedBytes: number;
  limitBytes: number;
  ratio: number;
  status: "ok" | "warn_80" | "over_100";
  breakdown: Array<{ label: string; bytes: number }>;
}

export function computeInstructionBudget(
  parts: readonly { label: string; textOrBytes: string | number }[],
  limitBytes = CODEX_INSTRUCTION_LIMIT_BYTES,
): InstructionBudgetResult {
  const safeLimit = Math.max(1, limitBytes);
  const breakdown: Array<{ label: string; bytes: number }> = [];
  let usedBytes = 0;
  for (const part of parts) {
    const bytes =
      typeof part.textOrBytes === "number" ? Math.max(0, part.textOrBytes) : utf8ByteLength(part.textOrBytes);
    usedBytes += bytes;
    breakdown.push({ label: part.label, bytes });
  }
  const ratio = usedBytes / safeLimit;
  const status: InstructionBudgetResult["status"] =
    usedBytes > safeLimit ? "over_100" : usedBytes >= safeLimit * 0.8 ? "warn_80" : "ok";
  return { usedBytes, limitBytes: safeLimit, ratio, status, breakdown };
}
