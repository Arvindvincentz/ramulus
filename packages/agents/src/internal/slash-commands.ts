// Shared slash-command normalization and parsing across Claude Code, Codex, Pi, and ACP adapters.
import { resolve, sep } from "node:path";
import type { LibraryLaunch, SkillDiscoveryEntry, SlashCommand } from "@ramulus/core";
import { arr, obj, str } from "./json.ts";
import { isPiGoalCommand } from "./pi-goal.ts";
import { resolveSharedSystemSkillCacheRoot } from "./skill-router.ts";

const HIDDEN_INTERNAL_COMMANDS = new Set(["workflow-launch-exec", "color", "focus", "heapdump"]);

const SCOPE_SUFFIX_RE = /\((user|project|global|repo|system|workspace|plugin|bundled)\)$/i;

export function normalizeSlashName(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+/, "");
  if (!cleaned || /\s/.test(cleaned)) return "";
  return cleaned;
}

export function isHiddenInternalCommand(name: string): boolean {
  return name.startsWith("__") || HIDDEN_INTERNAL_COMMANDS.has(name.toLowerCase());
}

export function stripScopeSuffix(rawDescription: string): { description: string; scope: string | null } {
  const trimmed = rawDescription.trim();
  const match = SCOPE_SUFFIX_RE.exec(trimmed);
  if (!match) return { description: trimmed, scope: null };
  const scope = (match[1] ?? "").toLowerCase() || null;
  return { description: trimmed.slice(0, match.index).trim(), scope };
}

function cleanStringArray(raw: unknown): string[] | undefined {
  const list = arr(raw)
    .map((item) => normalizeSlashName(str(item)))
    .filter(Boolean);
  return list.length > 0 ? [...new Set(list)] : undefined;
}

function recordDiscoveredSkill(
  byName: Map<string, SkillDiscoveryEntry>,
  ordered: SkillDiscoveryEntry[],
  entry: SkillDiscoveryEntry,
): void {
  const existing = byName.get(entry.name);
  if (!existing) {
    const item: SkillDiscoveryEntry = { ...entry };
    byName.set(entry.name, item);
    ordered.push(item);
    return;
  }
  if (!existing.enabled && entry.enabled) {
    existing.enabled = true;
    if (entry.nativePath) existing.nativePath = entry.nativePath;
    if (entry.scope) existing.scope = entry.scope;
    return;
  }
  if (!existing.nativePath && entry.nativePath) existing.nativePath = entry.nativePath;
  if (!existing.scope && entry.scope) existing.scope = entry.scope;
}

export interface ParsedClaudeCommands {
  commands: SlashCommand[];
  discoveredSkills: SkillDiscoveryEntry[];
}

/** Merge additional skill entries (e.g. from Claude `system:init` `skills[]`) into an existing discovery list. */
export function mergeClaudeSkillEntries(
  existing: readonly SkillDiscoveryEntry[],
  rawSkills: unknown,
): SkillDiscoveryEntry[] {
  const out: SkillDiscoveryEntry[] = [];
  const byName = new Map<string, SkillDiscoveryEntry>();
  for (const item of existing) {
    recordDiscoveredSkill(byName, out, item);
  }
  for (const raw of arr(rawSkills)) {
    if (typeof raw === "string") {
      const name = normalizeSlashName(raw);
      if (!name || isHiddenInternalCommand(name)) continue;
      recordDiscoveredSkill(byName, out, { name, nativePath: null, scope: null, enabled: true });
      continue;
    }
    const rec = obj(raw);
    const name = normalizeSlashName(str(rec.name));
    if (!name || isHiddenInternalCommand(name)) continue;
    const nativePath = str(rec.path).trim() || str(rec.nativePath).trim() || null;
    const scope = str(rec.scope).trim().toLowerCase() || null;
    const enabled = rec.enabled !== false;
    recordDiscoveredSkill(byName, out, { name, nativePath, scope, enabled });
  }
  return out;
}

/**
 * Parse `response.commands[]` (and optional `response.skills[]`) returned by Claude Code
 * stream-json `control_request: initialize` into both `SlashCommand[]` and `SkillDiscoveryEntry[]`.
 */
export function parseClaudeCommandsWithSkills(rawCommands: unknown, rawSkills?: unknown): ParsedClaudeCommands {
  const commands: SlashCommand[] = [];
  const discoveredSkills: SkillDiscoveryEntry[] = [];
  const discoveredByName = new Map<string, SkillDiscoveryEntry>();
  const seen = new Set<string>();
  for (const entry of arr(rawCommands)) {
    const rec = obj(entry);
    const name = normalizeSlashName(str(rec.name));
    if (!name || isHiddenInternalCommand(name)) continue;
    const isBuiltin = rec.builtin === true;
    const enabled = rec.enabled !== false;
    const { description, scope: descScope } = stripScopeSuffix(str(rec.description));
    const explicitScope = str(rec.scope).trim().toLowerCase() || null;
    const scope = isBuiltin ? "builtin" : (explicitScope ?? descScope);
    const nativePath = str(rec.path).trim() || str(rec.nativePath).trim() || null;
    if (!isBuiltin) {
      recordDiscoveredSkill(discoveredByName, discoveredSkills, {
        name,
        nativePath,
        scope,
        enabled,
      });
    }
    if (!enabled || seen.has(name)) continue;
    seen.add(name);
    const argumentHint = str(rec.argumentHint).trim() || null;
    const aliases = cleanStringArray(rec.aliases);
    commands.push({
      id: `claude:${name}`,
      name,
      description,
      ...(argumentHint ? { argumentHint } : {}),
      ...(aliases ? { aliases } : {}),
      source: isBuiltin ? "agent_builtin" : "agent_skill",
      ...(isBuiltin && name === "goal" ? { goalActions: ["clear"] } : {}),
      execution: "prompt",
      scope,
      ...(nativePath ? { nativePath } : {}),
      behavior: isBuiltin ? "arm_command" : "insert_chip",
    });
  }
  const mergedSkills =
    rawSkills !== undefined ? mergeClaudeSkillEntries(discoveredSkills, rawSkills) : discoveredSkills;
  return { commands, discoveredSkills: mergedSkills };
}

/** Parse `response.commands[]` returned by Claude Code stream-json `control_request: initialize`. */
export function parseClaudeCommands(rawCommands: unknown): SlashCommand[] {
  return parseClaudeCommandsWithSkills(rawCommands).commands;
}

export interface ParsedCodexSkills {
  commands: SlashCommand[];
  skillsByName: Map<string, { name: string; path: string }>;
  discoveredSkills: SkillDiscoveryEntry[];
}

/** Parse `skills/list` response returned by Codex `app-server`. */
export function parseCodexSkills(
  rawResponse: unknown,
  library?: Pick<LibraryLaunch, "skills" | "directory">,
): ParsedCodexSkills {
  const commands: SlashCommand[] = [];
  const skillsByName = new Map<string, { name: string; path: string }>();
  const discoveredSkills: SkillDiscoveryEntry[] = [];
  const discoveredByName = new Map<string, SkillDiscoveryEntry>();
  // Codex may return the canonical shared-cache path ahead of a same-name user
  // guide. Preserve native order among user guides and only defer our built-ins.
  let data = arr(obj(rawResponse).data)
    .flatMap((entry) => arr(obj(entry).skills))
    .map(obj);
  const builtinNames = new Set(library?.skills.filter((s) => s.source === "builtin").map((s) => s.name));
  if (library && builtinNames.size) {
    const cache = resolveSharedSystemSkillCacheRoot(library.directory);
    const roots = [resolve(library.directory, "skills") + sep, ...(cache ? [resolve(cache) + sep] : [])];
    const staged = new Set(
      data.filter(
        (skill) => builtinNames.has(str(skill.name)) && roots.some((root) => str(skill.path).startsWith(root)),
      ),
    );
    const overrides = new Set(
      data
        .filter((skill) => !staged.has(skill) && skill.enabled !== false && str(skill.path).trim())
        .map((skill) => str(skill.name)),
    );
    data = data.filter((skill) => !staged.has(skill) || !overrides.has(str(skill.name)));
  }
  for (const skill of data) {
    const name = normalizeSlashName(str(skill.name));
    if (!name) continue;
    const path = str(skill.path).trim();
    const scope = str(skill.scope).trim().toLowerCase() || null;
    const enabled = skill.enabled !== false;
    recordDiscoveredSkill(discoveredByName, discoveredSkills, {
      name,
      nativePath: path || null,
      scope,
      enabled,
    });
    if (!enabled) continue;
    if (!path || skillsByName.has(name)) continue;
    skillsByName.set(name, { name, path });
    const iface = obj(skill.interface);
    const displayName = str(iface.displayName).trim() || null;
    const shortDesc = str(iface.shortDescription).trim() || str(skill.shortDescription).trim();
    const description = shortDesc || str(skill.description).trim();
    commands.push({
      id: `codex:skill:${name}`,
      name,
      ...(displayName && displayName !== name ? { displayName } : {}),
      description,
      source: "agent_skill",
      execution: "structured_skill",
      scope,
      nativePath: path,
      behavior: "insert_chip",
    });
  }
  return { commands, skillsByName, discoveredSkills };
}

export interface ParsedPiCommands {
  commands: SlashCommand[];
  /** Maps canonical skill trigger name (e.g. "cua-driver") to exact Pi invocation token (e.g. "/skill:cua-driver"). */
  skillInvokeMap: Map<string, string>;
  discoveredSkills: SkillDiscoveryEntry[];
}

/** Parse `get_commands` response returned by Pi `--mode rpc`. */
export function parsePiCommands(rawCommands: unknown): ParsedPiCommands {
  const commands: SlashCommand[] = [];
  const skillInvokeMap = new Map<string, string>();
  const discoveredSkills: SkillDiscoveryEntry[] = [];
  const discoveredByName = new Map<string, SkillDiscoveryEntry>();
  const seen = new Set<string>();
  for (const raw of arr(rawCommands)) {
    const rec = obj(raw);
    const rawName = normalizeSlashName(str(rec.name));
    if (!rawName || isHiddenInternalCommand(rawName)) continue;
    const rawSource = str(rec.source).trim().toLowerCase();
    const sourceInfo = obj(rec.sourceInfo);
    const scope = str(sourceInfo.scope).trim().toLowerCase() || null;
    const nativePath =
      str(sourceInfo.path).trim() ||
      str(sourceInfo.filePath).trim() ||
      str(rec.path).trim() ||
      str(rec.filePath).trim() ||
      null;
    const enabled = rec.enabled !== false;
    const description = str(rec.description).trim();

    if (rawSource === "skill" || rawName.startsWith("skill:")) {
      const slug = rawName.startsWith("skill:") ? rawName.slice("skill:".length) : rawName;
      if (!slug) continue;
      recordDiscoveredSkill(discoveredByName, discoveredSkills, {
        name: slug,
        nativePath,
        scope,
        enabled,
      });
      if (!enabled || seen.has(`skill:${slug}`)) continue;
      seen.add(`skill:${slug}`);
      const invokeText = `/${rawName}`;
      skillInvokeMap.set(slug, invokeText);
      commands.push({
        id: `pi:skill:${slug}`,
        name: slug,
        invokeText,
        description,
        source: "agent_skill",
        execution: "structured_skill",
        scope,
        ...(nativePath ? { nativePath } : {}),
        behavior: "insert_chip",
      });
      continue;
    }

    if (!enabled || seen.has(rawName)) continue;
    seen.add(rawName);
    const isPrompt = rawSource === "prompt";
    commands.push({
      id: `pi:${rawSource || "extension"}:${rawName}`,
      name: rawName,
      description,
      source: isPrompt ? "agent_prompt" : "agent_extension",
      ...(isPiGoalCommand(rec)
        ? { goalRequiresTools: true, goalActions: ["status", "pause", "resume", "clear", "stop"] }
        : {}),
      execution: "prompt",
      scope,
      behavior: isPrompt ? "insert_chip" : "arm_command",
    });
  }
  return { commands, skillInvokeMap, discoveredSkills };
}

// ACP advertises only a name, hint and description. Restrict shortcuts to known
// grammars that the installed runtime actually advertises in this catalog.
function acpGoalActions(executor: string, name: string, usage: string): SlashCommand["goalActions"] {
  if (executor === "opencode" && name === "goal" && usage.includes("[pause|resume|clear]")) {
    return ["pause", "resume", "clear"];
  }
  if (executor === "codebuddy" && name === "goal") {
    if (/\bpause\b/.test(usage) && /\bresume\b/.test(usage)) return ["pause", "resume", "clear"];
    if (/\/goal clear\b/.test(usage)) return ["clear"];
  }
  if (executor === "grok" && name === "goal") {
    if (/\bpause\b/.test(usage) && /\bresume\b/.test(usage) && /\bclear\b/.test(usage)) {
      return ["status", "pause", "resume", "clear"];
    }
  }
  if (executor === "devin" && name === "goal") {
    if (/\bpause\b/.test(usage) || /\bresume\b/.test(usage) || /\bclear\b/.test(usage)) {
      return ["pause", "resume", "clear"];
    }
  }
  if (executor === "goose") {
    if (name === "goal" && /\/goal off\b/.test(usage)) return ["off"];
    if (name === "grind" && /\/grind off\b/.test(usage)) return ["off"];
  }
  return undefined;
}

export interface ParsedAcpCommands {
  commands: SlashCommand[];
  discoveredSkills: SkillDiscoveryEntry[];
}

/** Parse ACP `available_commands_update.availableCommands[]` into both `SlashCommand[]` and `SkillDiscoveryEntry[]`. */
export function parseAcpCommandsWithSkills(executorId: string, rawCommands: unknown): ParsedAcpCommands {
  const commands: SlashCommand[] = [];
  const discoveredSkills: SkillDiscoveryEntry[] = [];
  const discoveredByName = new Map<string, SkillDiscoveryEntry>();
  const seen = new Set<string>();
  for (const raw of arr(rawCommands)) {
    const rec = obj(raw);
    const rawName = normalizeSlashName(str(rec.name));
    if (!rawName || isHiddenInternalCommand(rawName)) continue;

    const meta = obj(rec._meta);
    const commandType = str(meta.commandType).trim().toLowerCase();
    const devinCategory = str(meta["cognition.ai/category"]).trim();
    const aliases = cleanStringArray(meta["cognition.ai/aliases"] ?? rec.aliases);
    const inputObj = obj(rec.input);
    const argumentHint = str(inputObj.hint).trim() || null;
    const { description, scope: suffixScope } = stripScopeSuffix(str(rec.description));
    const metaScope = str(meta.scope).trim().toLowerCase() || null;
    const nativePath =
      str(meta.path).trim() ||
      str(meta.nativePath).trim() ||
      str(rec.path).trim() ||
      str(rec.nativePath).trim() ||
      null;
    const enabled = rec.enabled !== false && meta.enabled !== false;

    const isSkillPrefixed = rawName.startsWith("skill:");
    const name = isSkillPrefixed ? rawName.slice("skill:".length) : rawName;
    if (!name) continue;

    const isSkill =
      isSkillPrefixed ||
      commandType === "skill" ||
      meta.isSkill === true ||
      str(meta.type).trim().toLowerCase() === "skill";
    const isExtension = commandType === "extension" || commandType === "mcp";
    const isPrompt = commandType === "prompt";
    const source: SlashCommand["source"] = isSkill
      ? "agent_skill"
      : isPrompt
        ? "agent_prompt"
        : isExtension
          ? "agent_extension"
          : "agent_builtin";

    const scope =
      suffixScope ||
      metaScope ||
      (devinCategory ? devinCategory.toLowerCase() : null) ||
      (commandType === "builtin" ? "builtin" : null);

    if (isSkill) {
      recordDiscoveredSkill(discoveredByName, discoveredSkills, {
        name,
        nativePath,
        scope,
        enabled,
      });
    }

    if (!enabled || seen.has(name)) continue;
    seen.add(name);

    const goalActions =
      source === "agent_builtin" && (name === "goal" || name === "grind")
        ? acpGoalActions(executorId, name, `${description} ${argumentHint ?? ""}`)
        : undefined;
    commands.push({
      id: `${executorId}:${name}`,
      ...(goalActions ? { goalActions } : {}),
      name,
      ...(isSkillPrefixed ? { invokeText: `/${rawName}` } : {}),
      description,
      ...(argumentHint ? { argumentHint } : {}),
      ...(aliases ? { aliases } : {}),
      source,
      execution: "prompt",
      ...(scope ? { scope } : {}),
      ...(nativePath ? { nativePath } : {}),
      behavior: isSkill || isPrompt ? "insert_chip" : "arm_command",
    });
  }
  return { commands, discoveredSkills };
}

/** Parse ACP `available_commands_update.availableCommands[]` across all 18 built-in ACP Agents + Custom ACP. */
export function parseAcpCommands(executorId: string, rawCommands: unknown): SlashCommand[] {
  return parseAcpCommandsWithSkills(executorId, rawCommands).commands;
}

/** Extract `SkillDiscoveryEntry[]` from parsed native `SlashCommand[]` (`source === "agent_skill"`). */
export function discoveredSkillsFromCommands(commands: readonly SlashCommand[]): SkillDiscoveryEntry[] {
  const out: SkillDiscoveryEntry[] = [];
  const byName = new Map<string, SkillDiscoveryEntry>();
  for (const cmd of commands) {
    if (cmd.source !== "agent_skill") continue;
    recordDiscoveredSkill(byName, out, {
      name: cmd.name,
      nativePath: cmd.nativePath ?? null,
      scope: cmd.scope ?? null,
      enabled: true,
    });
  }
  return out;
}

/** Strips Host/adapter-internal absolute paths before transmitting commands to any client. */
export function stripNativePaths(commands: readonly SlashCommand[]): SlashCommand[] {
  return commands.map((cmd) => {
    if (cmd.nativePath === undefined) return cmd;
    const { nativePath: _omitted, ...safe } = cmd;
    return safe;
  });
}
