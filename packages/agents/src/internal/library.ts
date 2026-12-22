import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type LibraryLaunch,
  type LibraryMcp,
  libraryNativeHookEvent,
  translateLibraryHookMatcher,
} from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import { parseAgyDirArgs } from "./acp-discovery.ts";
import { AgentError } from "./errors.ts";
import { linkDirectory, linkInput, stageInputs } from "./isolation-links.ts";
import { libraryJsonHooks } from "./library-hooks.ts";
import {
  cleanupClaudeCommandStubs,
  isBuiltinSystemSkill,
  isGeneralBuiltinSkill,
  isSkillRoutable,
  resolveSharedSystemSkillCacheRoot,
  SKILL_ROUTER_NAME,
  type StageSkillRouterResult,
  SYSTEM_SKILL_ROUTER_NAME,
  stageSkillsWithRouter,
  stageSystemSkillRouter,
  writeSkillDir,
} from "./skill-router.ts";
import { renderSubagentFile } from "./subagents.ts";

async function writeOwned(path: string, text: string, ensureDir = true) {
  if (ensureDir) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, text, { flag: "wx", mode: 0o600 });
    await rename(staging, path);
  } catch (error) {
    await unlink(staging).catch(() => undefined);
    throw error;
  }
}

async function writeOwnedIfChanged(path: string, text: string): Promise<void> {
  try {
    const existing = await readFile(path, "utf8");
    if (existing === text) return;
  } catch {
    // Missing or unreadable — write fresh below.
  }
  await writeOwned(path, text);
}

export interface StageLibraryResult {
  systemRouterPath: string | null;
  userRouter: StageSkillRouterResult | null;
  directUserNames: string[];
  generalBuiltinNames: string[];
}

// These adapters already give their runtime a private discovery directory. Pi and OMP
// receive explicit file/directory flags instead. Prompt-only clients use the index.
const NATIVE_SKILL_ROOTS = new Set(["codex", "claude", "gemini", "opencode", "kilo", "copilot", "qoder", "codebuddy"]);

function partitionSkills(skills: LibraryLaunch["skills"]) {
  const userSkills = skills.filter((s) => !isBuiltinSystemSkill(s));
  const userNames = new Set(userSkills.map((s) => s.name.toLowerCase()));
  const builtinSkills = skills.filter((s) => isBuiltinSystemSkill(s) && !userNames.has(s.name.toLowerCase()));
  return { userSkills, builtinSkills };
}

async function exposeNativeSkill(root: string, skill: LibraryLaunch["skills"][number]) {
  const entry = join(root, skill.name);
  const target = join(root, SYSTEM_SKILL_ROUTER_NAME, ".skills", skill.name);
  // The per-Agent target follows changes to the shared, digest-keyed cache.
  const destination = await readlink(entry).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "EINVAL" && error.code !== "UNKNOWN") throw error;
    return null;
  });
  if (destination === target) return;
  await rm(entry, { recursive: true, force: true });
  try {
    await linkDirectory(target, entry);
  } catch (error) {
    if (
      !["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
    await writeSkillDir(entry, skill);
  }
}

export async function stageLibrary(
  library: LibraryLaunch,
  instructionPath: string,
  skillsRoot: string,
  options: { executor?: string; claudeCommandsDir?: string } = {},
): Promise<StageLibraryResult> {
  const { userSkills, builtinSkills } = partitionSkills(library.skills);
  const sharedCacheRoot = resolveSharedSystemSkillCacheRoot(library.directory);
  const scanRoot = NATIVE_SKILL_ROOTS.has(options.executor ?? "");
  const general = builtinSkills.filter(isGeneralBuiltinSkill);
  const generalBuiltinNames = general.map((s) => s.name);
  const direct = scanRoot ? general : [];
  const preserveTopLevel = new Set([SYSTEM_SKILL_ROUTER_NAME, ...direct.map((s) => s.name)]);
  // A user override can replace a native link on resume. Never write a user guide or
  // slash stub through that link into a shared system cache (including dangling links).
  await stageInputs(
    userSkills.map(async (s) => {
      const entry = join(skillsRoot, s.name);
      const info = await lstat(entry).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (info?.isSymbolicLink()) await unlink(entry);
    }),
  );
  const instructionsTask = library.instructions
    ? writeOwnedIfChanged(instructionPath, `${library.instructions}\n`)
    : null;
  const systemTask = stageSystemSkillRouter({
    skills: builtinSkills,
    skillsRoot,
    sharedCacheRoot,
    nativeDiscovery: scanRoot || options.executor === "pi" || options.executor === "omp",
  }).then(async (router) => {
    await stageInputs(direct.map((skill) => exposeNativeSkill(skillsRoot, skill)));
    return router;
  });

  if (library.skillRouter?.enabled && userSkills.length > 0) {
    const [, systemRouter, userRouter] = await stageInputs([
      instructionsTask,
      systemTask,
      stageSkillsWithRouter({
        executor: options.executor ?? "generic",
        skills: userSkills,
        skillsRoot,
        ...(options.claudeCommandsDir ? { claudeCommandsDir: options.claudeCommandsDir } : {}),
        generateSlashStubs: library.skillRouter.generateSlashStubs ?? true,
        preserveTopLevel,
      }),
    ]);
    return {
      systemRouterPath: systemRouter?.routerSkillPath ?? null,
      generalBuiltinNames,
      userRouter,
      directUserNames: userRouter.directNames,
    };
  }

  // Clean stale skill subdirectories from prior turns/revisions inside the Host-owned staging root,
  // preserving `ramulus-env` when built-in skills are staged alongside direct user skills.
  const activeNames = new Set([...preserveTopLevel, ...userSkills.map((s) => s.name)]);
  const [, systemRouter] = await stageInputs([
    instructionsTask,
    systemTask,
    options.claudeCommandsDir ? cleanupClaudeCommandStubs(options.claudeCommandsDir) : Promise.resolve(),
    (async () => {
      const existing = await readdir(skillsRoot).catch(() => [] as string[]);
      const stale = existing.filter((name) => !activeNames.has(name));
      await stageInputs([
        ...stale.map((name) => rm(join(skillsRoot, name), { recursive: true, force: true })),
        ...userSkills.map((skill) => writeSkillDir(join(skillsRoot, skill.name), skill)),
      ]);
    })(),
  ]);
  return {
    systemRouterPath: systemRouter?.routerSkillPath ?? null,
    generalBuiltinNames,
    userRouter: null,
    directUserNames: userSkills.map((s) => s.name),
  };
}

export function requiredVariable(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new AgentError("library_configuration", `Library MCP environment variable is not set: ${name}`);
  return value;
}

export function vaultEnvVarName(credentialId: string, field = "bearerToken"): string {
  const safeId = credentialId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  const safeField = field.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  return `RAMULUS_VAULT_${safeId}_${safeField}`;
}

/** Expands `${VAR}` placeholders using the supplied variable resolver. */
function expandHeaderValue(raw: string, variable: (name: string) => string): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => variable(name));
}

/** Config for native clients that resolve references themselves or receive values over their private protocol. */
export function mcpConfig(
  server: LibraryMcp,
  variable: (name: string) => string,
): Record<string, string | string[] | Record<string, string>> {
  if (server.transport === "stdio") {
    return {
      command: server.command,
      args: server.args,
      env: Object.fromEntries(server.env.map((entry) => [entry.name, variable(entry.variable)])),
    };
  }
  const headers: Record<string, string> = {};
  for (const h of server.headers ?? []) {
    if (h.credentialId) {
      headers[h.name] = variable(vaultEnvVarName(h.credentialId, h.credentialField ?? "apiKey"));
    } else {
      headers[h.name] = expandHeaderValue(h.value, variable);
    }
  }
  const bearerVar =
    server.bearerTokenEnv ??
    (server.bearerCredentialId ? vaultEnvVarName(server.bearerCredentialId, "bearerToken") : undefined);
  if (bearerVar && !headers.Authorization) {
    headers.Authorization = `Bearer ${variable(bearerVar)}`;
  }
  return {
    type: server.transport === "sse" ? "sse" : "http",
    url: server.url,
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

/** Stages Codex runtime subagents under `<library.directory>/agents/<name>.toml` and returns config paths. */
export async function stageCodexSubagents(
  library: LibraryLaunch,
): Promise<Array<{ name: string; description: string; configFile: string }>> {
  if (!library.subagents?.length) return [];
  const agentsDir = join(library.directory, "agents");
  await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  return stageInputs(
    library.subagents.map(async (sub) => {
      const configFile = join(agentsDir, `${sub.name}.toml`);
      await writeOwnedIfChanged(configFile, renderSubagentFile("codex-toml", sub));
      return { name: sub.name, description: sub.description, configFile };
    }),
  );
}

async function stageAndPruneSubagents(
  agentsDir: string,
  subagents: NonNullable<LibraryLaunch["subagents"]>,
  format: Parameters<typeof renderSubagentFile>[0],
  extension = ".md",
): Promise<void> {
  const activeSubFiles = new Set(subagents.map((sub) => `${sub.name}${extension}`));
  const existing = await readdir(agentsDir).catch(() => [] as string[]);
  const stale = existing.filter((name) => !activeSubFiles.has(name));
  if (subagents.length > 0) await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  await stageInputs([
    ...stale.map((name) => rm(join(agentsDir, name), { recursive: true, force: true })),
    ...subagents.map((sub) =>
      writeOwnedIfChanged(join(agentsDir, `${sub.name}${extension}`), renderSubagentFile(format, sub)),
    ),
  ]);
}

export async function stageClaudeLibrary(library: LibraryLaunch) {
  const instructions = join(library.directory, "instructions.md");
  const skillsDir = join(library.directory, ".claude", "skills");
  const commandsDir = join(library.directory, ".claude", "commands");
  const args: string[] = [];
  const deniedMcpTools: string[] = [];
  for (const { name, server } of library.servers) {
    for (const tool of server.disabledTools ?? []) {
      deniedMcpTools.push(`mcp__${name}__${tool}`);
    }
  }
  const tasks: Promise<unknown>[] = [
    stageLibrary(library, instructions, skillsDir, { executor: "claude", claudeCommandsDir: commandsDir }),
    stageAndPruneSubagents(join(library.directory, ".claude", "agents"), library.subagents ?? [], "claude-md"),
  ];
  if (library.hooks.length || deniedMcpTools.length) {
    const path = join(library.directory, "claude-settings.json");
    const settingsPayload: Record<string, unknown> = {};
    if (library.hooks.length) settingsPayload.hooks = libraryJsonHooks("claude", library.hooks);
    if (deniedMcpTools.length) settingsPayload.permissions = { deny: deniedMcpTools };
    tasks.push(writeOwnedIfChanged(path, JSON.stringify(settingsPayload)));
    args.push("--settings", path);
  }
  if (library.instructions) args.push("--append-system-prompt-file", instructions);
  if (library.skills.length || library.subagents?.length) args.push("--add-dir", library.directory);
  if (library.servers.length) {
    const path = join(library.directory, "mcp.json");
    const mcpServers = Object.fromEntries(
      library.servers.map(({ name, server }) => [
        name,
        { type: server.transport, ...mcpConfig(server, (key) => `\${${key}}`) },
      ]),
    );
    tasks.push(writeOwnedIfChanged(path, JSON.stringify({ mcpServers })));
    args.push("--mcp-config", path);
  }
  await stageInputs(tasks);
  return args;
}

const MAX_COMPACTION_GUIDANCE_CHARS = 1400;

function compactGuidanceText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length <= MAX_COMPACTION_GUIDANCE_CHARS) return trimmed;
  const slice = trimmed.slice(0, MAX_COMPACTION_GUIDANCE_CHARS);
  const cut = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const head = cut > MAX_COMPACTION_GUIDANCE_CHARS * 0.7 ? slice.slice(0, cut) : slice;
  return `${head.trimEnd()}…`;
}

function formatBuiltinRosterPreview(builtinSkills: readonly { name: string }[]): string {
  const names = builtinSkills.map((s) => s.name);
  const maxShown = 16;
  const shown = names.slice(0, maxShown).join(", ");
  const extra = names.length > maxShown ? `, +${names.length - maxShown} more` : "";
  return `${builtinSkills.length} built-in Ramulus skills: ${shown}${extra}`;
}

function builtinGuidePointer(skills: LibraryLaunch["skills"], root: string) {
  const index = join(root, SYSTEM_SKILL_ROUTER_NAME);
  return `- **${SYSTEM_SKILL_ROUTER_NAME}** (${formatBuiltinRosterPreview(skills)}): Read \`${join(index, "SKILL.md")}\` for routing or its sibling \`.skills/<name>/SKILL.md\` directly.`;
}

/** Builds a compact staged Skills manifest pointing to on-disk `SKILL.md` files for prompt fallback. */
export function formatGenericAcpSkillsManifest(library: LibraryLaunch, skillsRoot: string): string {
  if (library.skills.length === 0) return "";
  const { builtinSkills, userSkills } = partitionSkills(library.skills);
  const lines: string[] = [
    "## Ramulus Staged Skills (load on demand)",
    "When a task matches one of the skills below, read its `SKILL.md` (and any `references/*.md` it links to) before proceeding:",
  ];
  if (builtinSkills.length > 0) {
    lines.push(builtinGuidePointer(builtinSkills, skillsRoot));
  }
  if (library.skillRouter?.enabled && userSkills.length > 0) {
    const routed = userSkills.filter(isSkillRoutable);
    const direct = userSkills.filter((s) => !isSkillRoutable(s));
    if (routed.length > 0) {
      lines.push(
        `- **${SKILL_ROUTER_NAME}** (${routed.length} routed skills): Read \`${join(skillsRoot, SKILL_ROUTER_NAME, "SKILL.md")}\``,
      );
    }
    for (const s of direct) {
      const desc = s.description.replace(/\s+/g, " ").trim().slice(0, 140);
      lines.push(`- **${s.name}**: ${desc} — Read \`${join(skillsRoot, s.name, "SKILL.md")}\``);
    }
  } else {
    for (const s of userSkills) {
      const desc = s.description.replace(/\s+/g, " ").trim().slice(0, 140);
      lines.push(`- **${s.name}**: ${desc} — Read \`${join(skillsRoot, s.name, "SKILL.md")}\``);
    }
  }
  return lines.join("\n");
}

/** Builds the first-turn fallback context block for ACP agents without native instruction/skill flags. */
export function buildGenericAcpPromptContext(library: LibraryLaunch, skillsRoot: string): string | null {
  const parts: string[] = [];
  if (library.instructions.trim()) parts.push(library.instructions.trim());
  const skillsBlock = formatGenericAcpSkillsManifest(library, skillsRoot);
  if (skillsBlock) parts.push(skillsBlock);
  if (parts.length === 0) return null;
  return `<ramulus-library-context>\n${parts.join("\n\n")}\n</ramulus-library-context>`;
}

/** Builds a compact post-compaction reminder to refresh Ramulus environment awareness on generic ACP sessions. */
export function buildGenericAcpCompactionReminder(library: LibraryLaunch, skillsRoot: string): string | null {
  const parts: string[] = [];
  const guidance = library.l0Bootstrap?.trim() || compactGuidanceText(library.instructions);
  if (guidance) parts.push(guidance);
  const { builtinSkills } = partitionSkills(library.skills);
  if (builtinSkills.length > 0) {
    parts.push(builtinGuidePointer(builtinSkills, skillsRoot));
  }
  if (parts.length === 0) return null;
  return `<ramulus-env-reminder>\n${parts.join("\n\n")}\n</ramulus-env-reminder>`;
}

/** Stages Skills and Instructions for ACP agents without native skill-root config, with env pointers and prompt fallback. */
export async function stageGenericAcpLibrary(library: LibraryLaunch, env: NodeJS.ProcessEnv, executor = "generic") {
  const instructions = join(library.directory, "instructions.md");
  const skills = join(library.directory, "skills");
  await stageLibrary(library, instructions, skills, { executor });
  return {
    ...env,
    ...(library.skills.length ? { RAMULUS_SKILLS_DIR: skills } : {}),
    ...(library.instructions ? { RAMULUS_INSTRUCTIONS_FILE: instructions } : {}),
  };
}

/** Droid merges a single --settings file for this process. Keep approved hooks out of shared catalog files. */
export async function stageDroidSettings(library: LibraryLaunch, gateway?: Record<string, unknown>): Promise<string> {
  const path = join(library.directory, "droid-settings.json");
  await writeOwnedIfChanged(
    path,
    JSON.stringify({ ...gateway, hooks: libraryJsonHooks("factory-droid", library.hooks) }),
  );
  return path;
}

/** Both CLIs accept a process-scoped instruction file on their ACP command. */
export async function stageAcpPromptFile(
  library: LibraryLaunch,
  env: NodeJS.ProcessEnv,
  executor: "factory-droid" | "minimax-code",
) {
  const staged = await stageGenericAcpLibrary(library, env, executor);
  const context = buildGenericAcpPromptContext(library, join(library.directory, "skills"));
  if (!context) return { env: staged, args: [] };
  const path = join(library.directory, "acp-context.md");
  await writeOwnedIfChanged(path, context);
  return { env: staged, args: ["--append-system-prompt-file", path] };
}

export async function stagePiLibrary(library: LibraryLaunch, env: NodeJS.ProcessEnv) {
  const instructions = join(library.directory, "instructions.md");
  const skills = join(library.directory, "skills");
  const staged = await stageLibrary(library, instructions, skills, { executor: "pi" });
  const args: string[] = [];
  if (library.instructions) args.push("--append-system-prompt", instructions);
  if (staged.systemRouterPath) {
    // Keep ramulus-env as the compact environment index, while exposing each general
    // built-in Skill directly so Pi can discover its name and description on startup.
    args.push("--skill", staged.systemRouterPath);
    for (const name of staged.generalBuiltinNames) {
      args.push("--skill", join(skills, SYSTEM_SKILL_ROUTER_NAME, ".skills", name, "SKILL.md"));
    }
  }
  if (staged.userRouter) {
    if (staged.userRouter.routerSkillPath) args.push("--skill", staged.userRouter.routerSkillPath);
    for (const name of staged.userRouter.directNames) args.push("--skill", join(skills, name, "SKILL.md"));
    for (const stubPath of staged.userRouter.stubPaths) args.push("--skill", stubPath);
  } else {
    for (const name of staged.directUserNames) args.push("--skill", join(skills, name, "SKILL.md"));
  }
  if (library.servers.length) {
    // Pi calls this extension's registration on native startup. The file contains only
    // variable references and trusted code generated here, never executable Skill content.
    // Pi's `@earendil-works/pi-mcp` only supports Streamable HTTP (not legacy SSE), accepts
    // `timeout` in seconds, and hides disabled tools via `toolExposure: { [tool]: "hidden" }`.
    const entries = library.servers.map(({ name, server }) => {
      if (server.transport === "sse") {
        throw new AgentError(
          "unsupported",
          `Pi does not support legacy SSE MCP servers (${name}); use Streamable HTTP or stdio instead`,
        );
      }
      const base: Record<string, unknown> = mcpConfig(server, (key) => {
        requiredVariable(env, key);
        return `\${${key}}`;
      });
      if (typeof server.startupTimeoutSec === "number" && server.startupTimeoutSec > 0) {
        base.timeout = server.startupTimeoutSec;
      }
      if (server.disabledTools?.length) {
        base.toolExposure = Object.fromEntries(server.disabledTools.map((tool) => [tool, "hidden"]));
      }
      return [name, base];
    });
    const path = join(library.directory, "mcp.mjs");
    await writeOwnedIfChanged(
      path,
      `export default function (pi) {\n  for (const [name, config] of ${JSON.stringify(entries)}) {\n    pi.registerMcpServer(name, config);\n  }\n}\n`,
    );
    args.push("--extension", path);
  }
  return args;
}

function parseOpenCodeOverrides(content: string | undefined) {
  if (!content) return {};
  try {
    const parsed: Record<string, unknown> = JSON.parse(content);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("Expected a JSON object");
    return parsed;
  } catch {
    throw new AgentError("library_configuration", "Cannot merge OPENCODE_CONFIG_CONTENT: must be a JSON object");
  }
}

export type OpenCodePermissionPolicy = "ask" | "allow" | Record<string, "ask" | "allow" | "deny">;

/**
 * Merges a top-level OpenCode `permission` policy into `OPENCODE_CONFIG_CONTENT`
 * while preserving any staged Library instructions, skills, subagents or user JSON overrides.
 */
export function mergeOpenCodePermissionConfig(
  env: NodeJS.ProcessEnv,
  permission: OpenCodePermissionPolicy,
  executor: "opencode" | "kilo" = "opencode",
): NodeJS.ProcessEnv {
  const key = executor === "kilo" ? "KILO_CONFIG_CONTENT" : "OPENCODE_CONFIG_CONTENT";
  const overrides = parseOpenCodeOverrides(env[key]);
  overrides.permission = permission;
  return {
    ...env,
    [key]: JSON.stringify(overrides),
  };
}

export async function stageOpenCodeLibrary(
  library: LibraryLaunch,
  env: NodeJS.ProcessEnv,
  executor: "opencode" | "kilo" = "opencode",
) {
  const key = executor === "kilo" ? "KILO_CONFIG_CONTENT" : "OPENCODE_CONFIG_CONTENT";
  const disabledMcpTools: string[] = [];
  for (const { name, server } of library.servers) {
    for (const tool of server.disabledTools ?? []) {
      disabledMcpTools.push(`${name}_${tool}`);
    }
  }
  const instructions = join(library.directory, "instructions.md");
  const skills = join(library.directory, "skills");
  await stageLibrary(library, instructions, skills, { executor });
  if (!library.instructions && !library.skills.length && !library.subagents?.length && !disabledMcpTools.length)
    return env;
  const overrides = parseOpenCodeOverrides(env[key]);
  if (disabledMcpTools.length) {
    const existingTools =
      overrides.tools && typeof overrides.tools === "object" && !Array.isArray(overrides.tools)
        ? { ...(overrides.tools as Record<string, unknown>) }
        : {};
    for (const toolKey of disabledMcpTools) {
      existingTools[toolKey] = false;
    }
    overrides.tools = existingTools;
  }
  if (library.subagents?.length) {
    const agentsDir = join(library.directory, "agents");
    const existingAgents =
      overrides.agent && typeof overrides.agent === "object" && !Array.isArray(overrides.agent)
        ? { ...(overrides.agent as Record<string, unknown>) }
        : {};
    await mkdir(agentsDir, { recursive: true, mode: 0o700 });
    await stageInputs(
      library.subagents.map((sub) => {
        if (!Object.hasOwn(existingAgents, sub.name)) {
          existingAgents[sub.name] = {
            description: sub.description,
            mode: "subagent",
            prompt: sub.text.trim(),
            ...(sub.model ? { model: sub.model } : {}),
          };
        }
        return writeOwnedIfChanged(join(agentsDir, `${sub.name}.md`), renderSubagentFile("opencode-md", sub));
      }),
    );
    overrides.agent = existingAgents;
  }
  const append = (key: string, value: string) => {
    const existing = overrides[key];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new AgentError("library_configuration", `OpenCode ${key} configuration must be an array`);
    }
    overrides[key] = [...(existing ?? []), value];
  };
  if (library.instructions) append("instructions", instructions);
  if (library.skills.length) {
    if (executor === "kilo") {
      const cfg = overrides.skills;
      if (cfg !== undefined && (!cfg || typeof cfg !== "object" || Array.isArray(cfg)))
        throw new AgentError("library_configuration", "Kilo skills configuration must be an object");
      const prior = cfg as { paths?: unknown[] } | undefined;
      if (prior?.paths !== undefined && !Array.isArray(prior.paths))
        throw new AgentError("library_configuration", "Kilo skill paths must be an array");
      overrides.skills = { ...prior, paths: [...(prior?.paths ?? []), skills] };
    } else append("skills", skills);
  }
  return {
    ...env,
    [key]: JSON.stringify(overrides),
    ...(library.skills.length ? { RAMULUS_SKILLS_DIR: skills } : {}),
  };
}

async function mirrorChildren(source: string, destination: string, except: readonly string[] = []) {
  let names: string[];
  try {
    names = await readdir(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await stageInputs(
    names
      .filter(
        (name) =>
          !except.some((excluded) =>
            process.platform === "win32" ? excluded.toLowerCase() === name.toLowerCase() : excluded === name,
          ),
      )
      .map((name) => linkInput(join(source, name), join(destination, name))),
  );
}

export async function stageGeminiLibrary(library: LibraryLaunch, env: NodeJS.ProcessEnv) {
  const home = join(library.directory, "gemini");
  const excludedMcpTools = [
    ...new Set(library.servers.flatMap(({ server }) => server.disabledTools ?? []).filter(Boolean)),
  ];
  if (
    !library.instructions &&
    !library.skills.length &&
    !library.hooks.length &&
    !library.subagents?.length &&
    !excludedMcpTools.length
  ) {
    // Preserve a resumed Agent's native home after its only Hook was revoked.
    try {
      await stat(home);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return env;
      throw error;
    }
  }
  // ACP does not accept instructions, skill roots or hook definitions. Gemini
  // discovers them through extensions in the Agent-owned view of its home.
  const original = resolve(env.GEMINI_CLI_HOME || env.HOME || env.USERPROFILE || homedir());
  const originalConfig = join(original, ".gemini");
  const config = join(home, ".gemini");
  const name = `ramulus-library-${basename(library.directory)
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")}`;
  const extensions = join(config, "extensions");
  const extension = join(extensions, name);
  const agentsDir = join(config, "agents");
  const stagedSubagentFiles = (library.subagents ?? []).map((sub) => `${sub.name}.md`);
  // Ensure `config/agents` is always a real Host-owned directory, never a symlink into the user's `~/.gemini/agents`.
  try {
    if ((await lstat(agentsDir)).isSymbolicLink()) {
      await unlink(agentsDir);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await stageInputs([
    mkdir(extension, { recursive: true, mode: 0o700 }),
    mkdir(agentsDir, { recursive: true, mode: 0o700 }),
  ]);
  const activeSubFiles = new Set(stagedSubagentFiles);
  const existingAgentEntries = await readdir(agentsDir).catch(() => [] as string[]);
  await stageInputs(
    existingAgentEntries.map(async (entryName) => {
      if (activeSubFiles.has(entryName)) return;
      const full = join(agentsDir, entryName);
      const st = await lstat(full).catch(() => null);
      if (st && !st.isSymbolicLink()) {
        await rm(full, { recursive: true, force: true });
      }
    }),
  );
  const tasks: Promise<unknown>[] = [
    mirrorChildren(originalConfig, config, ["extensions", "agents"]),
    mirrorChildren(join(originalConfig, "extensions"), extensions, [name]),
    mirrorChildren(join(originalConfig, "agents"), agentsDir, stagedSubagentFiles),
    linkInput(join(original, ".agents"), join(home, ".agents")),
    stageLibrary(library, join(extension, "GEMINI.md"), join(extension, "skills"), { executor: "gemini" }),
    writeOwnedIfChanged(
      join(extension, "hooks", "hooks.json"),
      JSON.stringify({ hooks: libraryJsonHooks("gemini", library.hooks) }),
    ),
    writeOwnedIfChanged(
      join(extension, "gemini-extension.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        ...(library.instructions ? { contextFileName: "GEMINI.md" } : {}),
        ...(excludedMcpTools.length ? { excludeTools: excludedMcpTools } : {}),
      }),
    ),
  ];
  if (library.subagents?.length) {
    tasks.push(
      stageInputs(
        library.subagents.map((sub) =>
          writeOwnedIfChanged(join(agentsDir, `${sub.name}.md`), renderSubagentFile("gemini-md", sub)),
        ),
      ),
    );
  }
  await stageInputs(tasks);
  return {
    ...env,
    GEMINI_CLI_HOME: home,
    ...(library.skills.length ? { RAMULUS_SKILLS_DIR: join(extension, "skills") } : {}),
  };
}

/**
 * Stages GitHub Copilot CLI Library instructions, `.github/skills`, and `.github/agents/*.agent.md`
 * inside the Agent-owned directory, returning `--add-dir <library.directory>` so Copilot loads
 * Library skills and subagents natively without mutating user repos or `~/.copilot`.
 */
export async function stageCopilotLibrary(
  library: LibraryLaunch,
  env: NodeJS.ProcessEnv,
): Promise<{ env: NodeJS.ProcessEnv; args: string[] }> {
  const instructions = join(library.directory, "instructions.md");
  const skillsDir = join(library.directory, ".github", "skills");
  const agentsDir = join(library.directory, ".github", "agents");
  const subagents = library.subagents ?? [];

  if (!library.instructions && !library.skills.length && !subagents.length) {
    await stageLibrary(library, instructions, skillsDir, { executor: "copilot" });
    await stageAndPruneSubagents(agentsDir, subagents, "copilot-md", ".agent.md");
    return { env, args: [] };
  }

  await stageInputs([
    stageLibrary(library, instructions, skillsDir, { executor: "copilot" }),
    stageAndPruneSubagents(agentsDir, subagents, "copilot-md", ".agent.md"),
  ]);

  const args = library.skills.length || subagents.length ? ["--add-dir", library.directory] : [];
  return {
    env: {
      ...env,
      ...(library.skills.length ? { RAMULUS_SKILLS_DIR: skillsDir } : {}),
      ...(library.instructions ? { RAMULUS_INSTRUCTIONS_FILE: instructions } : {}),
    },
    args,
  };
}

const MAX_CLI_APPEND_SYSTEM_PROMPT_CHARS = 32_768;

function boundCliSystemPrompt(raw: string, instructionsPath: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length <= MAX_CLI_APPEND_SYSTEM_PROMPT_CHARS) return trimmed;
  const suffix = `\n\n[Truncated for CLI argument limit; read full instructions at ${instructionsPath}]`;
  const budget = MAX_CLI_APPEND_SYSTEM_PROMPT_CHARS - suffix.length;
  const slice = trimmed.slice(0, budget);
  const cut = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const head = cut > budget * 0.7 ? slice.slice(0, cut) : slice;
  return `${head.trimEnd()}${suffix}`;
}

/**
 * Stages Oh My Pi (`omp acp`) Library instructions and skills inside the Agent-owned directory,
 * returning repeatable `--append-system-prompt=<file>` and `--skill=<dir>` CLI flags.
 */
export async function stageOmpLibrary(
  library: LibraryLaunch,
  env: NodeJS.ProcessEnv,
): Promise<{ env: NodeJS.ProcessEnv; extraArgs: string[] }> {
  const instructions = join(library.directory, "instructions.md");
  const skills = join(library.directory, "skills");
  const hasInstructions = Boolean(library.instructions.trim());
  const staged = await stageLibrary(
    hasInstructions ? library : { ...library, instructions: "" },
    instructions,
    skills,
    { executor: "omp" },
  );

  const skillDirs: string[] = [];
  const pushDir = (dir: string) => {
    if (!skillDirs.includes(dir)) skillDirs.push(dir);
  };
  if (staged.systemRouterPath) {
    const index = dirname(staged.systemRouterPath);
    pushDir(index);
    for (const name of staged.generalBuiltinNames) pushDir(join(index, ".skills", name));
  }
  if (staged.userRouter) {
    if (staged.userRouter.routerSkillPath) pushDir(dirname(staged.userRouter.routerSkillPath));
    for (const name of staged.userRouter.directNames) pushDir(join(skills, name));
    for (const stubPath of staged.userRouter.stubPaths) pushDir(dirname(stubPath));
  } else {
    for (const name of staged.directUserNames) pushDir(join(skills, name));
  }

  const extraArgs: string[] = [];
  if (hasInstructions) extraArgs.push(`--append-system-prompt=${instructions}`);
  for (const dir of skillDirs) extraArgs.push(`--skill=${dir}`);

  return {
    env: {
      ...env,
      ...(library.skills.length ? { RAMULUS_SKILLS_DIR: skills } : {}),
      ...(hasInstructions ? { RAMULUS_INSTRUCTIONS_FILE: instructions } : {}),
    },
    extraArgs,
  };
}

/**
 * Stages a Claude-compatible plugin directory (`.claude-plugin/plugin.json`, `skills/`, `agents/*.md`),
 * optional `settings.json` hooks, and `--append-system-prompt` for ACP CLIs that share Claude's
 * plugin + settings CLI contract (`qodercli --acp`, `codebuddy --acp`).
 */
export async function stageClaudePluginAcpLibrary(
  library: LibraryLaunch,
  env: NodeJS.ProcessEnv,
  executor: "qoder" | "codebuddy",
): Promise<{ env: NodeJS.ProcessEnv; extraArgs: string[] }> {
  const hooksPayload = library.hooks.length > 0 ? libraryJsonHooks("claude", library.hooks) : null;
  const instructionsPath = join(library.directory, "instructions.md");
  const pluginDir = join(library.directory, "plugin");
  const manifestPath = join(pluginDir, ".claude-plugin", "plugin.json");
  const skillsDir = join(pluginDir, "skills");
  const agentsDir = join(pluginDir, "agents");
  const settingsPath = join(library.directory, "settings.json");
  const subagents = library.subagents ?? [];
  const hasInstructions = Boolean(library.instructions.trim());
  const hasPluginContent = library.skills.length > 0 || subagents.length > 0;

  const tasks: Promise<unknown>[] = [
    stageLibrary(hasInstructions ? library : { ...library, instructions: "" }, instructionsPath, skillsDir, {
      executor,
    }),
    stageAndPruneSubagents(agentsDir, subagents, "claude-md"),
  ];

  const extraArgs: string[] = [];
  if (hasPluginContent) {
    tasks.push(
      writeOwnedIfChanged(
        manifestPath,
        JSON.stringify({
          name: "ramulus-library",
          version: "1.0.0",
          description: "Ramulus staged session library",
        }),
      ),
    );
    extraArgs.push("--plugin-dir", pluginDir);
  }
  if (hasInstructions) {
    extraArgs.push("--append-system-prompt", boundCliSystemPrompt(library.instructions, instructionsPath));
  }
  if (hooksPayload) {
    tasks.push(writeOwnedIfChanged(settingsPath, JSON.stringify({ hooks: hooksPayload })));
    extraArgs.push("--settings", settingsPath);
  } else {
    tasks.push(rm(settingsPath, { force: true }).catch(() => {}));
  }

  await stageInputs(tasks);
  return {
    env: {
      ...env,
      ...(library.skills.length ? { RAMULUS_SKILLS_DIR: skillsDir } : {}),
      ...(hasInstructions ? { RAMULUS_INSTRUCTIONS_FILE: instructionsPath } : {}),
    },
    extraArgs,
  };
}

function buildGrokHooksJson(hooks: LibraryLaunch["hooks"]): Record<string, unknown> {
  const groups: Record<
    string,
    Array<{ matcher: string; hooks: Array<{ type: "command"; command: string; timeout: number }> }>
  > = {};
  for (const { hook } of hooks) {
    const event = libraryNativeHookEvent("grok", hook.event);
    if (!event) {
      throw new AgentError("unsupported", "Grok Build does not support the selected Library Hook event");
    }
    const matcher = translateLibraryHookMatcher("grok", hook.event, hook.matcher);
    groups[event] ??= [];
    groups[event].push({
      matcher,
      hooks: [{ type: "command", command: hook.command, timeout: hook.timeout }],
    });
  }
  return { hooks: groups };
}

/**
 * Stages Grok Build instructions/skills plus a session-scoped `--plugin-dir` containing
 * `.claude-plugin/plugin.json`, `hooks/hooks.json`, and `agents/*.md` whenever hooks or subagents
 * are adopted. Returns `pluginDir` (non-null only when hooks or subagents are present).
 */
export async function stageGrokLibrary(
  library: LibraryLaunch,
  env: NodeJS.ProcessEnv,
): Promise<{ env: NodeJS.ProcessEnv; pluginDir: string | null }> {
  const stagedEnv = await stageGenericAcpLibrary(library, env, "grok");
  const subagents = library.subagents ?? [];
  const pluginDir = join(library.directory, "grok-plugin");
  if (!library.hooks.length && !subagents.length) {
    return { env: stagedEnv, pluginDir: null };
  }

  const manifestPath = join(pluginDir, ".claude-plugin", "plugin.json");
  const hooksPath = join(pluginDir, "hooks", "hooks.json");
  const agentsDir = join(pluginDir, "agents");
  const grokHooks = library.hooks.length > 0 ? buildGrokHooksJson(library.hooks) : null;

  const tasks: Promise<unknown>[] = [
    writeOwnedIfChanged(
      manifestPath,
      JSON.stringify({
        name: "ramulus-library",
        version: "1.0.0",
        description: "Ramulus session library",
      }),
    ),
    grokHooks
      ? writeOwnedIfChanged(hooksPath, JSON.stringify(grokHooks))
      : rm(hooksPath, { force: true }).catch(() => {}),
    stageAndPruneSubagents(agentsDir, subagents, "grok-md"),
  ];

  await stageInputs(tasks);
  return { env: stagedEnv, pluginDir };
}

function buildAgyHooksBundle(hooks: LibraryLaunch["hooks"]): Record<string, unknown[]> {
  const bundle: Record<string, unknown[]> = {};
  for (const { hook } of hooks) {
    const event = libraryNativeHookEvent("agy", hook.event);
    if (!event) {
      throw new AgentError("unsupported", "Antigravity does not support the selected Library Hook event");
    }
    const matcher = translateLibraryHookMatcher("agy", hook.event, hook.matcher);
    const entry =
      event === "PreToolUse" || event === "PostToolUse"
        ? {
            matcher: matcher || "*",
            hooks: [{ type: "command", command: hook.command, timeout: hook.timeout }],
          }
        : { type: "command", command: hook.command, timeout: hook.timeout };
    bundle[event] ??= [];
    bundle[event].push(entry);
  }
  return bundle;
}

/**
 * Merges Ramulus session Library hooks into an Antigravity `config/hooks.json` without mutating
 * the user's real `~/.gemini/config/hooks.json` (preserving any existing user hook bundles).
 */
export async function writeAgyHooksJson(
  sourceGeminiDir: string,
  targetConfigDir: string,
  hooks: LibraryLaunch["hooks"],
): Promise<string> {
  const bundle = buildAgyHooksBundle(hooks);
  let root: Record<string, unknown> = {};
  try {
    const raw = await readFile(join(sourceGeminiDir, "config", "hooks.json"), "utf8");
    const parsed = JSON.parse(stripJsonComments(raw)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      root = { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // Missing or unreadable user hooks.json — start from empty object.
  }
  root["ramulus-library"] = bundle;
  const hooksPath = join(targetConfigDir, "hooks.json");
  await writeOwnedIfChanged(hooksPath, `${JSON.stringify(root, null, 2)}\n`);
  return hooksPath;
}

/**
 * Builds a non-mutating `--gemini-dir` overlay for Antigravity (`agy`) ONLY when session Library hooks
 * are adopted: symlinks `antigravity-cli` (keeping OAuth credentials, settings, and brain sessions in place)
 * and all other config files while providing session-local `config/hooks.json`.
 */
export async function stageAgyHooksOverlay(
  library: LibraryLaunch,
  env: NodeJS.ProcessEnv,
  extraArgs: readonly string[],
  cwd: string,
): Promise<{ extraArgs: string[]; hooksPath: string }> {
  const parsed = parseAgyDirArgs(env, extraArgs, cwd);
  if (/[/\\:]/.test(parsed.appData) || [".", "..", "config"].includes(parsed.appData.toLowerCase())) {
    throw new AgentError("library_configuration", "Antigravity isolation requires a single application directory name");
  }
  const overlayGemini = join(library.directory, "agy-hooks", ".gemini");
  const overlayConfig = join(overlayGemini, "config");
  await mkdir(overlayConfig, { recursive: true, mode: 0o700 });

  // Exclude the application directory here so only the explicitly resolved profile is linked.
  await stageInputs([
    mirrorChildren(parsed.geminiHome, overlayGemini, ["config", parsed.appData]),
    mirrorChildren(join(parsed.geminiHome, "config"), overlayConfig, ["hooks.json"]),
  ]);
  // Ensure `<overlayGemini>/<appData>` links to the resolved appDataPath if it exists on disk.
  const appDataExists = await stat(parsed.appDataPath)
    .then(() => true)
    .catch(() => false);
  if (appDataExists) {
    await linkInput(parsed.appDataPath, join(overlayGemini, parsed.appData));
  }
  const hooksPath = await writeAgyHooksJson(parsed.geminiHome, overlayConfig, library.hooks);
  return {
    extraArgs: [
      ...parsed.retained,
      "--gemini-dir",
      overlayGemini,
      "--app-data-dir",
      parsed.appData,
      ...parsed.trailing,
    ],
    hooksPath,
  };
}
