// Claude Code / Codex / Pi Plugin Bundle importer & lifecycle manager.
// Probes `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.codex-plugin/plugin.json`,
// and Pi `package.json` (`pi` object), expands contents into `pluginBundle`-tagged Library entries,
// resolves `${CLAUDE_PLUGIN_ROOT}` & `${CLAUDE_PLUGIN_DATA}`, and detects Claude native double-loading.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { detectInstalledExecutor, NATIVE_SYNC_SPECS } from "@ramulus/agents";
import {
  type ExecutorId,
  type LibraryHook,
  type LibraryMcp,
  type LibraryPluginCandidate,
  type LibraryPluginCounts,
  type LibraryPluginEntry,
  type LibraryPluginFormat,
  type LibraryPluginProbeResult,
  type LibraryResource,
  type LibraryTarget,
  libraryHookEventFromNative,
  type MarketPluginItem,
  normalizeGitCloneInput,
} from "@ramulus/core";
import { parseFrontmatter } from "@ramulus/profile";
import { newId } from "../../util/ids.ts";
import { expandHomePath } from "../../util/paths.ts";
import type { GitCloneTracker } from "../../workspace/git-clone.ts";
import type { CommandStore, GitCloneRunner } from "../ports.ts";
import { copySkillDirFiltered, extractSkillMetadataFromDir, type SkillStoreService } from "./skill-store.ts";

const execFileAsync = promisify(execFile);
const PLUGIN_PROBE_CACHE_TTL_MS = 15 * 60_000;
const MAX_PLUGIN_PROBE_CACHE_ENTRIES = 12;

interface PluginProbeCacheEntry {
  dir: string;
  repo: string | null;
  ref: string | null;
  commit: string | null;
  subpath: string;
  expiresAt: number;
}

const CURATED_MARKET_PLUGINS: readonly Omit<MarketPluginItem, "installed">[] = [
  {
    id: "claude:agent-sdk-dev",
    name: "agent-sdk-dev",
    title: "Agent SDK Dev (Anthropic)",
    description: "Development kit for working with the Claude Agent SDK",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "agents"],
  },
  {
    id: "claude:frontend-design",
    name: "frontend-design",
    title: "Frontend Design (Anthropic)",
    description: "Official Anthropic Claude Code plugin for distinctive, high-craft web interfaces",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "design", "ui"],
  },
  {
    id: "claude:feature-dev",
    name: "feature-dev",
    title: "Feature Dev (Anthropic)",
    description:
      "A guided feature development workflow with codebase exploration, architecture design, and quality review",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "workflow"],
  },
  {
    id: "claude:code-review",
    name: "code-review",
    title: "Code Review (Anthropic)",
    description: "Structured pull-request and diff review skills, hooks, and review subagents",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "review", "git"],
  },
  {
    id: "claude:commit-commands",
    name: "commit-commands",
    title: "Commit Commands (Anthropic)",
    description: "Commands for common Git commit, push, and pull-request workflows",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "git", "workflow"],
  },
  {
    id: "claude:hookify",
    name: "hookify",
    title: "Hookify (Anthropic)",
    description: "Create custom Claude Code hooks from conversation patterns or explicit rules",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "hooks", "automation"],
  },
  {
    id: "claude:plugin-dev",
    name: "plugin-dev",
    title: "Plugin Dev (Anthropic)",
    description: "Build and validate Claude Code plugins with guidance for hooks, MCP, commands, agents, and skills",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "development", "plugins"],
  },
  {
    id: "claude:pr-review-toolkit",
    name: "pr-review-toolkit",
    title: "PR Review Toolkit (Anthropic)",
    description: "Specialized pull-request review agents for comments, tests, error handling, types, and code quality",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "review", "pull-requests"],
  },
  {
    id: "claude:security-guidance",
    name: "security-guidance",
    title: "Security Guidance (Anthropic)",
    description: "Security review guidance for Claude-generated code, including injection, XSS, SSRF, and secrets",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "security", "review"],
  },
  {
    id: "claude:ralph-loop",
    name: "ralph-loop",
    title: "Ralph Loop (Anthropic)",
    description: "Iterative development loops that let Claude repeatedly inspect and improve the same task",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "workflow", "iteration"],
  },
  {
    id: "claude:github",
    name: "github",
    title: "GitHub (Anthropic)",
    description:
      "GitHub repository management through issues, pull requests, code review, search, and the official MCP server",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "github", "mcp"],
  },
  {
    id: "claude:playwright",
    name: "playwright",
    title: "Playwright (Anthropic)",
    description: "Browser automation and end-to-end testing through the Microsoft Playwright MCP server",
    format: "claude",
    source: "anthropics/claude-plugins-official",
    homepage: "https://github.com/anthropics/claude-plugins-official",
    tags: ["official", "testing", "browser"],
  },
  {
    id: "claude:superpowers",
    name: "superpowers",
    title: "Superpowers (obra)",
    description: "Complete TDD, debugging, brainstorming, planning, and code-review skill suite",
    format: "claude",
    source: "obra/superpowers",
    homepage: "https://github.com/obra/superpowers",
    tags: ["workflow", "tdd", "planning"],
  },
  {
    id: "claude:trailofbits-security",
    name: "trailofbits-skills",
    title: "Trail of Bits Security Plugins",
    description: "Security auditing, insecure-defaults, property-based testing, and static analysis plugins",
    format: "claude",
    source: "trailofbits/skills",
    homepage: "https://github.com/trailofbits/skills",
    tags: ["security", "audit", "testing"],
  },
];

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "plugin"
  );
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function expandPluginVars(text: string, pluginRoot: string, pluginData: string): string {
  const token = (k: string) => ["$", "{", k, "}"].join("");
  return text
    .replaceAll(token("CLAUDE_PLUGIN_ROOT"), pluginRoot)
    .replaceAll(token("CLAUDE_PLUGIN_DATA"), pluginData)
    .replaceAll(token("CODEX_PLUGIN_ROOT"), pluginRoot);
}

interface DetectedPlugin {
  name: string;
  title: string;
  description: string;
  format: LibraryPluginFormat;
  version: string | null;
  dir: string;
  subpath: string;
  counts: LibraryPluginCounts;
}

function parsePluginDir(dir: string, baseRoot: string): DetectedPlugin | null {
  const claudeManifest = readJsonSafe(join(dir, ".claude-plugin", "plugin.json"));
  const codexManifest = readJsonSafe(join(dir, ".codex-plugin", "plugin.json"));
  const pkgJson = readJsonSafe(join(dir, "package.json"));
  const piObj =
    pkgJson?.pi && typeof pkgJson.pi === "object" && !Array.isArray(pkgJson.pi)
      ? (pkgJson.pi as Record<string, unknown>)
      : null;

  let format: LibraryPluginFormat | null = null;
  let manifest: Record<string, unknown> | null = null;
  if (claudeManifest) {
    format = "claude";
    manifest = claudeManifest;
  } else if (codexManifest) {
    format = "codex";
    manifest = codexManifest;
  } else if (piObj && pkgJson) {
    format = "pi";
    manifest = pkgJson;
  } else {
    return null;
  }

  const rawName = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : basename(dir);
  const name = sanitizeSlug(rawName.replace(/^@[^/]+\//, ""));
  const title =
    (typeof manifest.displayName === "string" && manifest.displayName.trim()) ||
    (typeof manifest.title === "string" && manifest.title.trim()) ||
    rawName;
  const description = typeof manifest.description === "string" ? manifest.description.trim() : "";
  const version = typeof manifest.version === "string" ? manifest.version.trim() : null;
  const subpath = relative(baseRoot, dir).split(sep).join("/");

  const extracted = extractPluginContents(dir, format, dir, dir);
  return {
    name,
    title,
    description,
    format,
    version,
    dir,
    subpath,
    counts: {
      skills: extracted.skills.length,
      mcp: extracted.mcps.length,
      hooks: extracted.hooks.length,
      profiles: extracted.profiles.length,
      instructions: extracted.instructions.length,
    },
  };
}

interface ExtractedPluginContents {
  skills: Array<{ name: string; dir: string }>;
  mcps: Array<{ name: string; server: LibraryMcp }>;
  hooks: Array<LibraryHook>;
  profiles: Array<{ name: string; description: string; text: string; model?: string; effort?: string }>;
  instructions: Array<{ name: string; text: string }>;
}

function findDirsWithSkillMd(root: string, maxDepth = 3): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth || out.length >= 64) return;
    if (existsSync(join(dir, "SKILL.md"))) {
      out.push(dir);
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
      visit(join(dir, e.name), depth + 1);
    }
  };
  visit(root, 0);
  return out.sort();
}

function extractPluginContents(
  dir: string,
  format: LibraryPluginFormat,
  pluginRoot: string,
  pluginData: string,
): ExtractedPluginContents {
  const skills: ExtractedPluginContents["skills"] = [];
  const mcps: ExtractedPluginContents["mcps"] = [];
  const hooks: ExtractedPluginContents["hooks"] = [];
  const profiles: ExtractedPluginContents["profiles"] = [];
  const instructions: ExtractedPluginContents["instructions"] = [];

  // 1. Skills
  const skillsRoot = join(dir, "skills");
  for (const sDir of findDirsWithSkillMd(skillsRoot)) {
    const meta = extractSkillMetadataFromDir(sDir, { name: sanitizeSlug(basename(sDir)) });
    skills.push({ name: meta.name, dir: sDir });
  }

  // 2. MCP servers (.mcp.json, mcp.json, or inline mcpServers in manifest)
  const mcpCandidates = [join(dir, ".mcp.json"), join(dir, "mcp.json")];
  const manifestPath =
    format === "claude"
      ? join(dir, ".claude-plugin", "plugin.json")
      : format === "codex"
        ? join(dir, ".codex-plugin", "plugin.json")
        : join(dir, "package.json");
  const manifestObj = readJsonSafe(manifestPath);
  const mcpMaps: Array<Record<string, unknown>> = [];
  if (manifestObj?.mcpServers && typeof manifestObj.mcpServers === "object" && !Array.isArray(manifestObj.mcpServers)) {
    mcpMaps.push(manifestObj.mcpServers as Record<string, unknown>);
  }
  for (const mcpFile of mcpCandidates) {
    const parsed = readJsonSafe(mcpFile);
    if (!parsed) continue;
    if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
      mcpMaps.push(parsed.mcpServers as Record<string, unknown>);
    } else {
      mcpMaps.push(parsed);
    }
  }
  const seenMcp = new Set<string>();
  for (const map of mcpMaps) {
    for (const [rawName, rawDef] of Object.entries(map)) {
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
      const slug = sanitizeSlug(rawName);
      if (seenMcp.has(slug)) continue;
      const def = rawDef as Record<string, unknown>;
      const url = typeof def.url === "string" ? expandPluginVars(def.url, pluginRoot, pluginData) : null;
      if (url && /^https?:\/\//i.test(url)) {
        seenMcp.add(slug);
        mcps.push({
          name: slug,
          server: {
            transport: def.type === "sse" ? "sse" : "http",
            url,
            bearerTokenEnv: null,
          },
        });
      } else if (typeof def.command === "string" && def.command.trim()) {
        seenMcp.add(slug);
        const command = expandPluginVars(def.command.trim(), pluginRoot, pluginData);
        const args = Array.isArray(def.args)
          ? def.args.map((a) => expandPluginVars(String(a), pluginRoot, pluginData))
          : [];
        const env: Array<{ name: string; variable: string }> = [];
        if (def.env && typeof def.env === "object" && !Array.isArray(def.env)) {
          for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
            const s = typeof v === "string" ? v.trim() : "";
            const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(s);
            if (m?.[1]) env.push({ name: k, variable: m[1] });
          }
        }
        mcps.push({ name: slug, server: { transport: "stdio", command, args, env } });
      }
    }
  }

  // 3. Hooks (hooks/hooks.json)
  const hooksJson = readJsonSafe(join(dir, "hooks", "hooks.json"));
  const hooksObj =
    hooksJson?.hooks && typeof hooksJson.hooks === "object" ? (hooksJson.hooks as Record<string, unknown>) : hooksJson;
  if (hooksObj && typeof hooksObj === "object") {
    let hookIdx = 0;
    for (const [nativeEvent, rawList] of Object.entries(hooksObj)) {
      if (!Array.isArray(rawList)) continue;
      const mappedEvent = libraryHookEventFromNative(format === "codex" ? "codex" : "claude", nativeEvent);
      if (!mappedEvent) continue;
      for (const item of rawList) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const matcher = typeof rec.matcher === "string" ? rec.matcher.replace(/^\^\(|\)\$$/g, "") : "";
        const handlers = Array.isArray(rec.hooks) ? rec.hooks : [rec];
        for (const h of handlers) {
          if (!h || typeof h !== "object" || Array.isArray(h)) continue;
          const handler = h as Record<string, unknown>;
          if (typeof handler.command !== "string" || !handler.command.trim()) continue;
          hookIdx++;
          const command = expandPluginVars(handler.command.trim(), pluginRoot, pluginData);
          const timeout =
            typeof handler.timeout === "number" && handler.timeout > 0
              ? Math.min(3600, Math.round(handler.timeout))
              : 30;
          hooks.push({
            kind: "hook",
            name: `${basename(dir)} ${nativeEvent} #${hookIdx}`.slice(0, 100),
            event: mappedEvent,
            command,
            matcher: /^[\w.:-]+(?:\s*[,|]\s*[\w.:-]+)*$/.test(matcher) ? matcher : "",
            timeout,
          });
        }
      }
    }
  }

  // 4. Subagents (agents/*.md or agents/*.toml)
  const agentsDir = join(dir, "agents");
  if (existsSync(agentsDir)) {
    try {
      for (const f of readdirSync(agentsDir, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        if (f.name.endsWith(".md")) {
          const raw = readFileSync(join(agentsDir, f.name), "utf8");
          const parsed = parseFrontmatter(raw);
          const name = sanitizeSlug(
            typeof parsed.data.name === "string" ? parsed.data.name : f.name.replace(/\.md$/, ""),
          );
          const desc =
            typeof parsed.data.description === "string" && parsed.data.description.trim()
              ? parsed.data.description.trim().slice(0, 256)
              : name;
          const body = parsed.body.trim() || raw.trim();
          const model = typeof parsed.data.model === "string" ? parsed.data.model.trim() : undefined;
          const effort = typeof parsed.data.effort === "string" ? parsed.data.effort.trim() : undefined;
          if (body)
            profiles.push({
              name,
              description: desc,
              text: body,
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            });
        } else if (f.name.endsWith(".toml")) {
          const raw = readFileSync(join(agentsDir, f.name), "utf8");
          const name = sanitizeSlug(f.name.replace(/\.toml$/, ""));
          const desc = /^\s*description\s*=\s*"([^"]+)"/m.exec(raw)?.[1] ?? name;
          const body = /developer_instructions\s*=\s*"""\n?([\s\S]*?)\n?"""/m.exec(raw)?.[1]?.trim() ?? "";
          if (body) profiles.push({ name, description: desc.slice(0, 256), text: body });
        }
      }
    } catch {
      // ignore
    }
  }

  // 5. Optional plugin instructions (AGENTS.md / CLAUDE.md inside plugin root when Pi or explicit)
  if (format === "pi") {
    for (const instrFile of ["AGENTS.md", "CLAUDE.md"]) {
      const full = join(dir, instrFile);
      if (existsSync(full)) {
        const text = readFileSync(full, "utf8").trim();
        if (text) instructions.push({ name: `${basename(dir)} instructions`, text: text.slice(0, 32_768) });
        break;
      }
    }
  }

  return { skills, mcps, hooks, profiles, instructions };
}

export class LibraryPluginService {
  readonly #repo: CommandStore;
  readonly #skillStore: SkillStoreService;
  readonly #pluginsDir: string;
  readonly #pluginsDataDir: string;
  readonly #registryPath: string;
  readonly #home: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #checkPath: boolean;
  readonly #now: () => number;
  readonly #gitClones: GitCloneTracker | null;
  readonly #cloneRepo: GitCloneRunner | null;
  readonly #probeCache = new Map<string, PluginProbeCacheEntry>();

  constructor(options: {
    repo: CommandStore;
    skillStore: SkillStoreService;
    dataDir: string;
    home?: string;
    env?: NodeJS.ProcessEnv;
    checkPath?: boolean;
    now?: () => number;
    gitClones?: GitCloneTracker | null;
    cloneRepo?: GitCloneRunner | null;
  }) {
    this.#repo = options.repo;
    this.#skillStore = options.skillStore;
    this.#pluginsDir = join(options.dataDir, "library", "plugins");
    this.#pluginsDataDir = join(options.dataDir, "library", "plugins-data");
    this.#registryPath = join(this.#pluginsDir, "registry.json");
    this.#home = options.home ?? homedir();
    this.#env = options.env ?? process.env;
    this.#checkPath = options.checkPath ?? options.home === undefined;
    this.#now = options.now ?? (() => Date.now());
    this.#gitClones = options.gitClones ?? null;
    this.#cloneRepo = options.cloneRepo ?? null;
  }

  #pruneProbeCache(): void {
    const now = this.#now();
    for (const [key, entry] of this.#probeCache) {
      if (entry.expiresAt <= now || !existsSync(entry.dir)) {
        rmSync(entry.dir, { recursive: true, force: true });
        this.#probeCache.delete(key);
      }
    }
    while (this.#probeCache.size > MAX_PLUGIN_PROBE_CACHE_ENTRIES) {
      const oldestKey = this.#probeCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#probeCache.get(oldestKey);
      if (oldest) rmSync(oldest.dir, { recursive: true, force: true });
      this.#probeCache.delete(oldestKey);
    }
  }

  stop(): void {
    for (const entry of this.#probeCache.values()) {
      rmSync(entry.dir, { recursive: true, force: true });
    }
    this.#probeCache.clear();
  }

  #readRegistry(): LibraryPluginEntry[] {
    if (!existsSync(this.#registryPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.#registryPath, "utf8"));
      return Array.isArray(parsed) ? (parsed as LibraryPluginEntry[]) : [];
    } catch {
      return [];
    }
  }

  #writeRegistry(entries: readonly LibraryPluginEntry[]): void {
    mkdirSync(this.#pluginsDir, { recursive: true });
    const tmp = `${this.#registryPath}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
    renameSync(tmp, this.#registryPath);
  }

  /** Checks Claude Code's native `settings.json` `enabledPlugins` for potential double-loading. */
  detectClaudeNativeDoubleLoad(pluginName: string): string | null {
    const claudeDir = this.#env.CLAUDE_CONFIG_DIR?.trim() || join(this.#home, ".claude");
    const settingsPath = join(claudeDir, "settings.json");
    const settings = readJsonSafe(settingsPath);
    if (!settings?.enabledPlugins || typeof settings.enabledPlugins !== "object") return null;
    const enabled = settings.enabledPlugins as Record<string, unknown>;
    const lower = pluginName.toLowerCase();
    for (const [key, val] of Object.entries(enabled)) {
      if (val !== true) continue;
      const base = key.split("@")[0]?.toLowerCase() ?? "";
      if (base === lower || key.toLowerCase() === lower) {
        return `Claude Code also has native plugin "${key}" enabled in ~/.claude/settings.json; Ramulus skips targeting Claude to avoid double-loading.`;
      }
    }
    return null;
  }

  list(): LibraryPluginEntry[] {
    return this.#readRegistry().map((entry) => ({
      ...entry,
      nativeDoubleLoadWarning: this.detectClaudeNativeDoubleLoad(entry.name),
    }));
  }

  listMarket(): MarketPluginItem[] {
    const installed = new Set(this.#readRegistry().map((p) => p.name));
    return CURATED_MARKET_PLUGINS.map((item) => ({
      ...item,
      installed: installed.has(item.name),
    }));
  }

  #parsePluginSource(raw: string): {
    kind: "local" | "github" | "git";
    localPath: string | null;
    url: string | null;
    repo: string | null;
    ref: string;
    subpath: string;
  } {
    const input = raw.trim();
    if (input.startsWith("/") || input.startsWith("./") || input.startsWith("../") || input.startsWith("~")) {
      return { kind: "local", localPath: expandHomePath(input), url: null, repo: null, ref: "", subpath: "" };
    }
    const ghUrl =
      /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.+))?)?\/?$/i.exec(
        input,
      );
    if (ghUrl?.[1]) {
      return {
        kind: "github",
        localPath: null,
        url: `https://github.com/${ghUrl[1]}.git`,
        repo: ghUrl[1],
        ref: ghUrl[2] ?? "main",
        subpath: (ghUrl[3] ?? "").replace(/\/+$/, ""),
      };
    }
    const shortGh = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:@([^:/\s]+))?(?:[:#/](.+))?$/.exec(input);
    if (shortGh?.[1] && !input.includes("://")) {
      return {
        kind: "github",
        localPath: null,
        url: `https://github.com/${shortGh[1]}.git`,
        repo: shortGh[1],
        ref: shortGh[2] ?? "main",
        subpath: (shortGh[3] ?? "").replace(/^\/+|\/+$/g, ""),
      };
    }
    if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/i.test(input)) {
      return { kind: "git", localPath: null, url: input, repo: null, ref: "main", subpath: "" };
    }
    return { kind: "local", localPath: resolve(input), url: null, repo: null, ref: "", subpath: "" };
  }

  async #fetchSourceDir(
    rawSource: string,
    options: { skipCache?: boolean; operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<{
    rootDir: string;
    cleanup: () => void;
    repo: string | null;
    ref: string | null;
    commit: string | null;
    subpath: string;
  }> {
    const parsed = this.#parsePluginSource(rawSource);
    if (parsed.kind === "local") {
      if (!parsed.localPath || !existsSync(parsed.localPath) || !statSync(parsed.localPath).isDirectory()) {
        throw new Error(`Plugin directory not found: ${rawSource}`);
      }
      return {
        rootDir: parsed.localPath,
        cleanup: () => {},
        repo: null,
        ref: null,
        commit: null,
        subpath: "",
      };
    }

    this.#pruneProbeCache();
    const cacheKey = `${parsed.kind}:${parsed.repo ?? parsed.url}@${parsed.ref}:${parsed.subpath}`;
    if (!options.skipCache) {
      const hit = this.#probeCache.get(cacheKey);
      if (hit && hit.expiresAt > this.#now() && existsSync(hit.dir)) {
        if (options.operationId && this.#gitClones) {
          const cachedHandle = this.#gitClones.begin({
            operationId: options.operationId,
            scope: "library_plugin",
            label: parsed.repo ?? parsed.url ?? rawSource,
          });
          cachedHandle.complete();
        }
        return {
          rootDir: hit.dir,
          cleanup: () => {},
          repo: hit.repo,
          ref: hit.ref,
          commit: hit.commit,
          subpath: hit.subpath,
        };
      }
    }

    const dir = mkdtempSync(join(tmpdir(), "ramulus-plugin-clone-"));
    const cleanEnv: NodeJS.ProcessEnv = { ...this.#env, GIT_TERMINAL_PROMPT: "0" };
    for (const k of Object.keys(cleanEnv)) {
      if (k.startsWith("GIT_") && k !== "GIT_TERMINAL_PROMPT") delete cleanEnv[k];
    }
    const cloneUrl = parsed.url;
    if (!cloneUrl) throw new Error("Plugin source URL is missing");
    const flags = ["-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false"];
    const handle =
      options.operationId && this.#gitClones
        ? this.#gitClones.begin({
            operationId: options.operationId,
            scope: "library_plugin",
            label: parsed.repo ?? cloneUrl,
            targetPath: null,
            externalSignal: options.signal,
          })
        : null;
    try {
      if (!this.#cloneRepo) {
        throw new Error("Git clone runner is not configured for LibraryPluginService");
      }
      await this.#cloneRepo({
        url: cloneUrl,
        targetPath: dir,
        branch: parsed.ref || undefined,
        depth: 1,
        gitPrefixArgs: flags,
        env: this.#env,
        signal: handle?.signal ?? options.signal,
        stallTimeoutMs: 120_000,
        maxTotalTimeoutMs: 5 * 60_000,
        cleanTargetOnFailure: true,
        fallbackToDefaultBranchOnMissingRef: Boolean(parsed.ref),
        onProgress: handle ? (p) => handle.fromParsed(p) : undefined,
      });
      handle?.update({ phase: "registering", percent: 98, detail: null });
      const rev = await execFileAsync("git", ["-C", dir, "rev-parse", "HEAD"], {
        windowsHide: true,
        env: cleanEnv,
        timeout: 10_000,
      }).catch(() => ({ stdout: "" }));
      const commit = rev.stdout.trim() || null;
      const prev = this.#probeCache.get(cacheKey);
      if (prev && prev.dir !== dir) rmSync(prev.dir, { recursive: true, force: true });
      this.#probeCache.set(cacheKey, {
        dir,
        repo: parsed.repo,
        ref: parsed.ref || null,
        commit,
        subpath: parsed.subpath,
        expiresAt: this.#now() + PLUGIN_PROBE_CACHE_TTL_MS,
      });
      this.#pruneProbeCache();
      handle?.complete();
      return {
        rootDir: dir,
        cleanup: () => {},
        repo: parsed.repo,
        ref: parsed.ref || null,
        commit,
        subpath: parsed.subpath,
      };
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      const cancelled =
        (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "git_clone_cancelled") ||
        Boolean(handle?.signal.aborted || options.signal?.aborted);
      handle?.fail(err instanceof Error ? err.message : String(err), cancelled);
      throw err;
    }
  }

  #discoverPluginsInDir(scanRoot: string, baseRoot: string): { isMarketplace: boolean; plugins: DetectedPlugin[] } {
    // 1. Direct plugin at scanRoot?
    const direct = parsePluginDir(scanRoot, baseRoot);
    if (direct) return { isMarketplace: false, plugins: [direct] };

    // 2. Claude Marketplace `.claude-plugin/marketplace.json`?
    const marketplace = readJsonSafe(join(scanRoot, ".claude-plugin", "marketplace.json"));
    const plugins: DetectedPlugin[] = [];
    const seenDirs = new Set<string>();
    if (marketplace && Array.isArray(marketplace.plugins)) {
      for (const item of marketplace.plugins) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const src = typeof rec.source === "string" ? rec.source.replace(/^\.\//, "") : "";
        if (!src || src.includes("..")) continue;
        const pluginDir = resolve(scanRoot, src);
        if (!existsSync(pluginDir) || seenDirs.has(pluginDir)) continue;
        seenDirs.add(pluginDir);
        const det = parsePluginDir(pluginDir, baseRoot);
        if (det) {
          if (typeof rec.name === "string" && rec.name.trim()) det.name = sanitizeSlug(rec.name.trim());
          if (typeof rec.description === "string" && rec.description.trim() && !det.description) {
            det.description = rec.description.trim();
          }
          plugins.push(det);
        }
      }
      if (plugins.length > 0) return { isMarketplace: true, plugins };
    }

    // 3. Scan subdirectories up to depth 3 for plugin manifests
    const visit = (dir: string, depth: number) => {
      if (depth > 3 || plugins.length >= 64) return;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
        const full = join(dir, e.name);
        if (seenDirs.has(full)) continue;
        const det = parsePluginDir(full, baseRoot);
        if (det) {
          seenDirs.add(full);
          plugins.push(det);
        } else {
          visit(full, depth + 1);
        }
      }
    };
    visit(scanRoot, 0);
    return { isMarketplace: plugins.length > 1, plugins };
  }

  async probe(
    rawSource: string,
    options: { operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<LibraryPluginProbeResult> {
    const fetched = await this.#fetchSourceDir(rawSource, options);
    try {
      const scanRoot = fetched.subpath ? join(fetched.rootDir, fetched.subpath) : fetched.rootDir;
      const { isMarketplace, plugins } = this.#discoverPluginsInDir(scanRoot, fetched.rootDir);
      const installed = new Set(this.#readRegistry().map((p) => p.name));
      const candidates: LibraryPluginCandidate[] = plugins.map((p) => ({
        name: p.name,
        title: p.title,
        description: p.description,
        format: p.format,
        version: p.version,
        subpath: p.subpath,
        counts: p.counts,
        alreadyInstalled: installed.has(p.name),
        nativeDoubleLoadWarning: this.detectClaudeNativeDoubleLoad(p.name),
      }));
      const parsedLabel = normalizeGitCloneInput(rawSource).repoName;
      return {
        source: rawSource,
        label: fetched.repo ?? (parsedLabel || basename(fetched.rootDir)),
        repo: fetched.repo,
        ref: fetched.ref,
        commit: fetched.commit,
        isMarketplace,
        candidates,
      };
    } finally {
      fetched.cleanup();
    }
  }

  async install(options: {
    source: string;
    names?: readonly string[];
    executors?: readonly ExecutorId[];
    replaceExisting?: boolean;
    skipCache?: boolean;
    operationId?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<{ installed: LibraryPluginEntry[]; skipped: string[] }> {
    const fetched = await this.#fetchSourceDir(options.source, {
      ...(options.skipCache !== undefined ? { skipCache: options.skipCache } : {}),
      operationId: options.operationId,
      signal: options.signal,
    });
    try {
      const scanRoot = fetched.subpath ? join(fetched.rootDir, fetched.subpath) : fetched.rootDir;
      const { plugins } = this.#discoverPluginsInDir(scanRoot, fetched.rootDir);
      if (plugins.length === 0) {
        throw new Error(`No Claude, Codex, or Pi plugins found in ${options.source}`);
      }
      const nameFilter = options.names?.length ? new Set(options.names.map(sanitizeSlug)) : null;
      const now = this.#now();
      const registry = this.#readRegistry();
      const installed: LibraryPluginEntry[] = [];
      const skipped: string[] = [];

      // Default target executors: installed external executors (skipping claude if native double-load detected)
      const defaultExecutors: ExecutorId[] = options.executors?.length
        ? [...options.executors]
        : NATIVE_SYNC_SPECS.filter((s) =>
            detectInstalledExecutor(s, this.#home, this.#env, { checkPath: this.#checkPath }),
          ).map((s) => s.executor);

      for (const p of plugins) {
        if (nameFilter && !nameFilter.has(p.name)) continue;
        const existingIdx = registry.findIndex((r) => r.name === p.name);
        if (existingIdx >= 0 && !options.replaceExisting) {
          skipped.push(p.name);
          continue;
        }
        if (existingIdx >= 0) {
          this.remove(p.name);
        }

        const pluginDestDir = join(this.#pluginsDir, p.name);
        const pluginDataDir = join(this.#pluginsDataDir, p.name);
        rmSync(pluginDestDir, { recursive: true, force: true });
        mkdirSync(pluginDataDir, { recursive: true });
        copySkillDirFiltered(p.dir, pluginDestDir);

        const doubleLoad = this.detectClaudeNativeDoubleLoad(p.name);
        const targetExecutors = doubleLoad ? defaultExecutors.filter((ex) => ex !== "claude") : defaultExecutors;
        const targets: LibraryTarget[] = targetExecutors.map((executor) => ({ workspaceId: null, executor }));

        const contents = extractPluginContents(pluginDestDir, p.format, pluginDestDir, pluginDataDir);
        const createdEntryIds: string[] = [];
        const origin = {
          kind: "plugin" as const,
          pluginName: p.name,
          source: options.source,
          ...(p.version ? { version: p.version } : {}),
          importedAt: now,
        };

        const addEntry = (resource: LibraryResource, allowAutoTarget: boolean) => {
          const clash = this.#repo
            .library()
            .find((e) => e.resource.kind === resource.kind && e.resource.name === resource.name);
          if (clash) return;
          const entryId = newId("lib");
          this.#repo.saveLibraryEntry({
            id: entryId,
            revision: 1,
            createdAt: now,
            updatedAt: now,
            group: `plugin:${p.name}`,
            pluginBundle: p.name,
            origin,
            resource,
            targets: allowAutoTarget ? targets : [],
          });
          createdEntryIds.push(entryId);
        };

        // Install skills into disk SkillStore first
        const skillResources: Array<{ resource: LibraryResource }> = [];
        for (const sk of contents.skills) {
          const existsSkill = this.#repo
            .library()
            .some((e) => e.resource.kind === "skill" && e.resource.name === sk.name);
          const finalName = existsSkill ? sanitizeSlug(`${sk.name}-${p.name}`) : sk.name;
          const stored = this.#skillStore.installDirectory(finalName, sk.dir, {
            link: false,
            ...(finalName !== sk.name ? { rewriteName: finalName } : {}),
          });
          const meta = extractSkillMetadataFromDir(stored.dirPath, { name: finalName });
          skillResources.push({
            resource: {
              ...meta,
              name: finalName,
              ...(stored.hasCode ? { hasCode: true } : {}),
              ...(stored.assetFiles.length ? { assetFiles: stored.assetFiles } : {}),
            },
          });
        }

        this.#repo.write(() => {
          for (const { resource } of skillResources) addEntry(resource, true);
          for (const mcp of contents.mcps) addEntry({ kind: "mcp", name: mcp.name, server: mcp.server }, true);
          // Hooks start untargeted per Ramulus security invariant so operator explicitly enables them
          for (const hook of contents.hooks) addEntry(hook, false);
          for (const prof of contents.profiles) {
            addEntry(
              {
                kind: "profile",
                name: prof.name,
                description: prof.description,
                text: prof.text,
                access: "workspace",
                nativeSubagentEligible: true,
                ...(prof.model ? { model: prof.model } : {}),
                ...(prof.effort ? { effort: prof.effort } : {}),
              },
              true,
            );
          }
          for (const instr of contents.instructions) {
            addEntry({ kind: "instruction", name: instr.name, text: instr.text, order: 50 }, true);
          }
        });

        const record: LibraryPluginEntry = {
          name: p.name,
          title: p.title,
          description: p.description,
          format: p.format,
          version: p.version,
          source: options.source,
          repo: fetched.repo,
          ref: fetched.ref,
          subpath: p.subpath || null,
          commit: fetched.commit,
          installedAt: now,
          updatedAt: now,
          disabled: false,
          dirPath: pluginDestDir,
          entryIds: createdEntryIds,
          counts: {
            skills: contents.skills.length,
            mcp: contents.mcps.length,
            hooks: contents.hooks.length,
            profiles: contents.profiles.length,
            instructions: contents.instructions.length,
          },
          nativeDoubleLoadWarning: doubleLoad,
        };
        const refreshed = this.#readRegistry().filter((r) => r.name !== p.name);
        refreshed.push(record);
        this.#writeRegistry(refreshed);
        installed.push(record);
      }

      return { installed, skipped };
    } finally {
      fetched.cleanup();
    }
  }

  toggle(name: string, disabled: boolean): LibraryPluginEntry {
    const registry = this.#readRegistry();
    const idx = registry.findIndex((p) => p.name === name);
    const entry = idx >= 0 ? registry[idx] : undefined;
    if (!entry) throw new Error(`Plugin not found: ${name}`);
    const now = this.#now();
    this.#repo.write(() => {
      for (const libEntry of this.#repo.library()) {
        if (libEntry.pluginBundle !== name) continue;
        this.#repo.saveLibraryEntry({ ...libEntry, disabled, updatedAt: now });
      }
    });
    const updated: LibraryPluginEntry = {
      ...entry,
      disabled,
      updatedAt: now,
      nativeDoubleLoadWarning: this.detectClaudeNativeDoubleLoad(name),
    };
    registry[idx] = updated;
    this.#writeRegistry(registry);
    return updated;
  }

  async update(
    name: string,
    options: { operationId?: string | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<LibraryPluginEntry> {
    const existing = this.#readRegistry().find((p) => p.name === name);
    if (!existing) throw new Error(`Plugin not found: ${name}`);
    const res = await this.install({
      source: existing.source,
      names: [existing.name],
      replaceExisting: true,
      skipCache: true,
      operationId: options.operationId,
      signal: options.signal,
    });
    const updated = res.installed[0];
    if (!updated) throw new Error(`Failed to update plugin: ${name}`);
    return updated;
  }

  remove(name: string): { removedEntries: number } {
    const registry = this.#readRegistry();
    const existing = registry.find((p) => p.name === name);
    const ownedEntries = this.#repo.library().filter((e) => e.pluginBundle === name);
    const skillNamesToRemove: string[] = [];

    if (ownedEntries.length > 0) {
      this.#repo.write(() => {
        for (const e of ownedEntries) {
          if (e.resource.kind === "skill") skillNamesToRemove.push(e.resource.name);
          this.#repo.deleteLibraryEntry(e.id);
        }
      });
    }
    for (const sk of skillNamesToRemove) {
      this.#skillStore.removeSkillDir(sk);
    }
    if (existing) {
      rmSync(existing.dirPath, { recursive: true, force: true });
      this.#writeRegistry(registry.filter((p) => p.name !== name));
    }
    return { removedEntries: ownedEntries.length };
  }
}
