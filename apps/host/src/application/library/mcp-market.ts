// MCP Market: Multi-source aggregator (Curated verified catalog + Official MCP Registry + npm Registry + GitHub MCP repos + PyPI)
// + local runtime availability hints (npx/uvx/docker) + supercharged smart paste (multi-server JSON, claude/codex mcp add, bare npm, GitHub owner/repo, URLs, CLI commands).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { preparePathSpawn } from "@ramulus/agents/launch";
import type {
  LibraryMcp,
  MarketMcpEnvSpec,
  MarketMcpItem,
  MarketMcpPage,
  MarketMcpRuntime,
  McpMarketView,
} from "@ramulus/core";
import type { CommandStore } from "../ports.ts";
import { CURATED_MCP_SERVERS } from "./mcp-market-catalog.ts";
import { mcpCommandName } from "./mcp-npx.ts";

export type { McpMarketView };

const execFileAsync = promisify(execFile);
const REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0.1/servers";
const NPM_SEARCH_URL = "https://registry.npmjs.org/-/v1/search";
const NPM_PACKAGE_URL = "https://registry.npmjs.org";
const GITHUB_SEARCH_URL = "https://api.github.com/search/repositories";
const CACHE_TTL_MS = 15 * 60_000;
const RUNTIME_CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 128;

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const PYPI_QUERY_RE = /^[a-z0-9][a-z0-9_.-]{2,64}$/i;
const SCOPED_NPM_RE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:@[a-z0-9._-]+)?$/i;
const UNSCOPED_MCP_NPM_RE = /^(?=.*[-_.])[a-z0-9][a-z0-9._-]*mcp[a-z0-9._-]*(?:@[a-z0-9._-]+)?$/i;
const GENERIC_NON_PACKAGE_QUERIES = new Set(["mcp-server", "mcp-servers", "server-mcp", "my-mcp"]);
const GITHUB_SHORTHAND_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{2,100})$/;

export interface LocalMcpRuntimes {
  npx: boolean;
  uvx: boolean;
  docker: boolean;
}

export interface McpMarketServiceOptions {
  getEnv?: () => NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch | undefined;
}

function inferRuntime(server: LibraryMcp): MarketMcpRuntime {
  if (server.transport !== "stdio") return "remote";
  const cmd = mcpCommandName(server.command);
  if (cmd === "npx" || cmd === "bunx" || cmd === "pnpm") return "npx";
  if (cmd === "uvx" || cmd === "uv") return "uvx";
  if (cmd === "docker" || cmd === "podman") return "docker";
  return "binary";
}

async function probeBinaryAvailable(bin: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    if (process.platform === "win32") return Boolean(await preparePathSpawn(bin, [], env));
    if (process.env.VITEST) return true;
    await execFileAsync("which", [bin], { env, timeout: 1_500 });
    return true;
  } catch {
    return false;
  }
}

function inferCategory(tags: readonly string[], name: string, desc: string): string {
  const hay = `${tags.join(" ")} ${name} ${desc}`.toLowerCase();
  if (/\b(doc|docs|wiki|notion|confluence|obsidian|arxiv|reference)\b/.test(hay)) return "docs";
  if (/\b(search|exa|brave|tavily|firecrawl|crawl|scrape|web|fetch|jina|amap|maps|youtube)\b/.test(hay))
    return "search";
  if (
    /\b(postgres|sqlite|sql|database|supabase|neon|redis|clickhouse|mongo|mongodb|mysql|prisma|duckdb|pinecone|qdrant|snowflake|vector)\b/.test(
      hay,
    )
  ) {
    return "database";
  }
  if (/\b(figma|design|ui|canvas|browser|playwright|screenshot|shadcn|webflow|miro)\b/.test(hay)) return "design";
  if (
    /\b(linear|jira|atlassian|asana|slack|discord|airtable|hubspot|intercom|lark|feishu|pm|issue|calendar|gmail|mail)\b/.test(
      hay,
    )
  ) {
    return "productivity";
  }
  if (
    /\b(vercel|cloudflare|stripe|paypal|square|sentry|aws|azure|gcp|deploy|cloud|docker|k8s|kubernetes|terraform|datadog|grafana|netlify|render|railway|upstash|resend)\b/.test(
      hay,
    )
  ) {
    return "cloud";
  }
  return "dev";
}

function inferAuthKind(server: LibraryMcp, requiredEnv: readonly string[]): "none" | "oauth" | "api_key" | "env" {
  if (server.transport !== "stdio") {
    if (server.oauth) return "oauth";
    if (server.bearerTokenEnv || server.bearerCredentialId || requiredEnv.length > 0) return "api_key";
    if (server.headers?.some((h) => /auth|key|token/i.test(h.name))) return "api_key";
    return "none";
  }
  return requiredEnv.length > 0 || server.env.length > 0 ? "env" : "none";
}

function inferPackageName(server: LibraryMcp): string | null {
  if (server.transport !== "stdio") return null;
  const cmd = mcpCommandName(server.command);
  if (cmd === "npx" || cmd === "bunx" || cmd === "uvx") {
    const pkg = server.args.find((a) => !a.startsWith("-"));
    return pkg ? stripPackageVersionTag(pkg) : null;
  }
  if (cmd === "pnpm" && server.args[0] === "dlx") {
    const pkg = server.args.slice(1).find((a) => !a.startsWith("-"));
    return pkg ? stripPackageVersionTag(pkg) : null;
  }
  return null;
}

function stripPackageVersionTag(rawPkg: string): string {
  const trimmed = rawPkg.trim();
  if (!trimmed) return "";
  return trimmed.replace(/(?!^)@[^/]+$/, "");
}

function enrichItem(item: Omit<MarketMcpItem, "installedEntryId">): Omit<MarketMcpItem, "installedEntryId"> {
  const authKind = item.authKind ?? inferAuthKind(item.server, item.requiredEnv);
  const category = item.category ?? inferCategory(item.tags, item.name, item.description);
  const runtime = item.runtime ?? inferRuntime(item.server);
  const packageName = item.packageName !== undefined ? item.packageName : inferPackageName(item.server);
  const envSpecs: MarketMcpEnvSpec[] | undefined =
    item.envSpecs ??
    (item.requiredEnv.length > 0
      ? item.requiredEnv.map((name) => ({ name, required: true, secret: /KEY|TOKEN|SECRET|PASS/i.test(name) }))
      : undefined);
  return {
    ...item,
    official: item.official ?? item.source === "featured",
    category,
    authKind,
    runtime,
    ...(packageName ? { packageName } : {}),
    ...(envSpecs && envSpecs.length > 0 ? { envSpecs } : {}),
  };
}

export const FEATURED_MCP_SERVERS: readonly Omit<MarketMcpItem, "installedEntryId">[] =
  CURATED_MCP_SERVERS.map(enrichItem);

function slugify(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 64) || "custom-mcp"
  );
}

function packageNameToSlug(pkgName: string): string {
  const base = stripPackageVersionTag(pkgName);
  const scoped = /^@([^/]+)\/(.+)$/.exec(base);
  if (scoped?.[1] && scoped[2]) {
    const scope = scoped[1];
    const pkg = scoped[2];
    if (/^(?:mcp|mcp-server|server|server-mcp)$/i.test(pkg)) {
      return slugify(scope);
    }
    const cleanedPkg = pkg
      .replace(/^mcp-server-/, "")
      .replace(/^server-/, "")
      .replace(/-mcp-server$/, "")
      .replace(/-mcp$/, "");
    if (/^modelcontextprotocol$/i.test(scope)) {
      return slugify(cleanedPkg || pkg);
    }
    if (cleanedPkg.toLowerCase().startsWith(scope.toLowerCase())) {
      return slugify(cleanedPkg);
    }
    if (cleanedPkg.length <= 4) {
      return slugify(`${scope}-${cleanedPkg}`);
    }
    return slugify(cleanedPkg || `${scope}-${pkg}`);
  }
  const cleaned = base
    .replace(/^mcp-server-/, "")
    .replace(/^server-/, "")
    .replace(/-mcp-server$/, "")
    .replace(/-mcp$/, "");
  return slugify(cleaned || base);
}

function normalizeRepoUrl(raw: unknown): string | null {
  const candidate =
    typeof raw === "string"
      ? raw.trim()
      : raw && typeof raw === "object" && typeof (raw as { url?: unknown }).url === "string"
        ? (raw as { url: string }).url.trim()
        : "";
  if (!candidate) return null;
  const cleaned = candidate.replace(/^git\+/, "").replace(/\.git$/i, "");
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  const sshMatch = /^git@github\.com:([^/]+\/[^/]+)$/i.exec(cleaned);
  if (sshMatch?.[1]) return `https://github.com/${sshMatch[1]}`;
  return null;
}

function normalizeUrlWithoutHashOrCreds(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

function serverEndpointKey(server: LibraryMcp): string {
  if (server.transport !== "stdio") {
    return `url:${server.url.replace(/\/+$/, "").toLowerCase()}`;
  }
  const normalizedArgs = server.args.map((a) => (a.startsWith("-") ? a : stripPackageVersionTag(a)));
  return `cmd:${server.command} ${normalizedArgs.join(" ")}`.trim().toLowerCase();
}

function splitShellArgs(raw: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    // Drive and UNC paths can end in a separator immediately before a space or closing quote.
    // Elsewhere keep shell escapes for spaces and punctuation, but leave e.g. relative\file intact.
    if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
      const next = raw[i + 1] ?? "";
      const windowsPath = /^(?:[a-z]:|\\\\|\.{1,2}\\)/i.test(cur);
      if (
        !windowsPath &&
        (next === '"' || (next === "\\" && cur.length > 0) || (!quote && /[\s'&|<>;$()]/.test(next)))
      ) {
        cur += next;
        i++;
        continue;
      }
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) args.push(cur);
  return args;
}

function extractEnvVarName(rawVal: unknown, fallbackKey: string): string {
  if (typeof rawVal === "string") {
    const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(rawVal.trim());
    if (m?.[1] && ENV_NAME_RE.test(m[1])) return m[1];
  }
  return fallbackKey;
}

function isServerDefObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.command === "string" ||
    typeof rec.url === "string" ||
    typeof rec.httpUrl === "string" ||
    typeof rec.serverUrl === "string"
  );
}

function buildJsonMcpItem(
  rawName: string,
  def: Record<string, unknown>,
  usedNames: Set<string>,
): Omit<MarketMcpItem, "installedEntryId"> | null {
  const baseName = slugify(rawName);
  let name = baseName;
  let suffix = 2;
  while (usedNames.has(name)) {
    name = `${baseName}-${suffix++}`;
  }

  const rawUrl =
    typeof def.url === "string"
      ? def.url.trim()
      : typeof def.httpUrl === "string"
        ? def.httpUrl.trim()
        : typeof def.serverUrl === "string"
          ? def.serverUrl.trim()
          : null;
  if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
    const cleanUrl = normalizeUrlWithoutHashOrCreds(rawUrl);
    if (!cleanUrl) return null;
    const isSse = def.type === "sse" || def.transport === "sse" || /\/sse\/?$/i.test(cleanUrl);
    const rawHeaders =
      def.headers && typeof def.headers === "object" && !Array.isArray(def.headers)
        ? Object.entries(def.headers as Record<string, unknown>)
            .filter(([k, v]) => HEADER_NAME_RE.test(k.trim()) && typeof v === "string")
            .map(([k, v]) => ({ name: k.trim(), value: String(v) }))
        : [];
    const bearerTokenEnv =
      typeof def.bearerTokenEnv === "string" && ENV_NAME_RE.test(def.bearerTokenEnv.trim())
        ? def.bearerTokenEnv.trim()
        : null;
    usedNames.add(name);
    return enrichItem({
      id: `custom:json:${name}`,
      name,
      title: rawName.trim() || name,
      description: `Pasted JSON (${isSse ? "SSE" : "HTTP"}): ${cleanUrl}`.slice(0, 200),
      source: "custom",
      official: false,
      tags: [isSse ? "sse" : "http", "json"],
      server: {
        transport: isSse ? "sse" : "http",
        url: cleanUrl,
        bearerTokenEnv,
        ...(rawHeaders.length ? { headers: rawHeaders } : {}),
      },
      requiredEnv: bearerTokenEnv ? [bearerTokenEnv] : [],
    });
  }

  if (typeof def.command === "string" && def.command.trim()) {
    const args = Array.isArray(def.args) ? def.args.filter((a): a is string => typeof a === "string") : [];
    const envEntries =
      def.env && typeof def.env === "object" && !Array.isArray(def.env)
        ? Object.entries(def.env as Record<string, unknown>)
            .filter(([k]) => ENV_NAME_RE.test(k.trim()))
            .map(([k, v]) => {
              const key = k.trim();
              return { name: key, variable: extractEnvVarName(v, key) };
            })
        : [];
    const requiredEnv = envEntries.map((e) => e.name);
    usedNames.add(name);
    return enrichItem({
      id: `custom:json:${name}`,
      name,
      title: rawName.trim() || name,
      description: `Pasted JSON (stdio): ${def.command.trim()} ${args.join(" ")}`.slice(0, 180),
      source: "custom",
      official: false,
      tags: ["stdio", "json"],
      server: { transport: "stdio", command: def.command.trim(), args, env: envEntries },
      requiredEnv,
    });
  }
  return null;
}

function parseJsonMcpSnippets(raw: string): Omit<MarketMcpItem, "installedEntryId">[] {
  if (!raw.startsWith("{")) return [];
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];

    const container =
      obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
        ? (obj.mcpServers as Record<string, unknown>)
        : obj.mcp && typeof obj.mcp === "object" && !Array.isArray(obj.mcp)
          ? (obj.mcp as Record<string, unknown>)
          : obj.servers && typeof obj.servers === "object" && !Array.isArray(obj.servers)
            ? (obj.servers as Record<string, unknown>)
            : null;

    const usedNames = new Set<string>();
    const out: Omit<MarketMcpItem, "installedEntryId">[] = [];

    if (container) {
      for (const [key, def] of Object.entries(container)) {
        if (!isServerDefObject(def)) continue;
        const item = buildJsonMcpItem(key, def, usedNames);
        if (item) out.push(item);
      }
      return out;
    }

    if (isServerDefObject(obj)) {
      const name = typeof obj.name === "string" && obj.name.trim() ? obj.name : "custom-mcp";
      const item = buildJsonMcpItem(name, obj, usedNames);
      return item ? [item] : [];
    }

    // Bare server map without outer wrapper: { "a": { command: ... }, "b": { url: ... } }
    for (const [key, def] of Object.entries(obj)) {
      if (!isServerDefObject(def)) continue;
      const item = buildJsonMcpItem(key, def, usedNames);
      if (item) out.push(item);
    }
    return out;
  } catch {
    return [];
  }
}

function parseCliMcpAdd(rest: string[]): Omit<MarketMcpItem, "installedEntryId">[] {
  let transport: "http" | "sse" | "stdio" | null = null;
  let flagUrl: string | null = null;
  const envEntries: Array<{ name: string; variable: string }> = [];
  const envSeen = new Set<string>();
  const headers: Array<{ name: string; value: string }> = [];
  const positionals: string[] = [];
  let stdioCmdTokens: string[] = [];

  const pushEnv = (spec: string) => {
    const eq = spec.indexOf("=");
    const rawKey = (eq >= 0 ? spec.slice(0, eq) : spec).trim();
    const rawVal = eq >= 0 ? spec.slice(eq + 1).trim() : "";
    if (!ENV_NAME_RE.test(rawKey) || envSeen.has(rawKey)) return;
    envSeen.add(rawKey);
    envEntries.push({ name: rawKey, variable: extractEnvVarName(rawVal, rawKey) });
  };

  const pushHeader = (spec: string) => {
    const colon = spec.indexOf(":");
    if (colon <= 0) return;
    const hName = spec.slice(0, colon).trim();
    const hVal = spec.slice(colon + 1).trim();
    if (!HEADER_NAME_RE.test(hName)) return;
    headers.push({ name: hName, value: hVal });
  };

  const setTransport = (val: string) => {
    const norm = val.trim().toLowerCase();
    if (norm === "http" || norm === "streamable-http" || norm === "streamable_http") transport = "http";
    else if (norm === "sse") transport = "sse";
    else if (norm === "stdio") transport = "stdio";
  };

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i] ?? "";
    if (tok === "--") {
      stdioCmdTokens = rest.slice(i + 1);
      break;
    }
    if (tok === "--transport" || tok === "-t") {
      const next = rest[++i];
      if (next) setTransport(next);
      continue;
    }
    if (tok.startsWith("--transport=")) {
      setTransport(tok.slice("--transport=".length));
      continue;
    }
    if (tok === "-e" || tok === "--env") {
      const next = rest[++i];
      if (next) pushEnv(next);
      continue;
    }
    if (tok.startsWith("--env=")) {
      pushEnv(tok.slice("--env=".length));
      continue;
    }
    if (tok === "-H" || tok === "--header") {
      const next = rest[++i];
      if (next) pushHeader(next);
      continue;
    }
    if (tok.startsWith("--header=")) {
      pushHeader(tok.slice("--header=".length));
      continue;
    }
    if (tok === "--scope" || tok === "-s") {
      i++;
      continue;
    }
    if (tok.startsWith("--scope=")) {
      continue;
    }
    if (tok === "--url") {
      const next = rest[++i];
      if (next) flagUrl = next;
      continue;
    }
    if (tok.startsWith("--url=")) {
      flagUrl = tok.slice("--url=".length);
      continue;
    }
    if (tok.startsWith("-")) {
      // Skip unknown flags cleanly without crashing CLI paste parsing
      continue;
    }
    positionals.push(tok);
    if (positionals.length === 2 && !/^https?:\/\//i.test(tok)) {
      stdioCmdTokens = [tok, ...rest.slice(i + 1)];
      positionals.pop();
      break;
    }
  }

  const rawName = positionals[0]?.trim();
  if (!rawName) return [];
  const name = slugify(rawName);

  const remoteCandidate = flagUrl ?? (positionals[1] && /^https?:\/\//i.test(positionals[1]) ? positionals[1] : null);
  if (remoteCandidate && transport !== "stdio") {
    const cleanUrl = normalizeUrlWithoutHashOrCreds(remoteCandidate);
    if (!cleanUrl) return [];
    const isSse = transport === "sse" || /\/sse\/?$/i.test(cleanUrl);
    return [
      enrichItem({
        id: `custom:cli:${name}`,
        name,
        title: rawName,
        description: `Pasted CLI (${isSse ? "SSE" : "HTTP"}): ${cleanUrl}`.slice(0, 200),
        source: "custom",
        official: false,
        tags: [isSse ? "sse" : "http", "cli"],
        server: {
          transport: isSse ? "sse" : "http",
          url: cleanUrl,
          bearerTokenEnv: null,
          ...(headers.length ? { headers } : {}),
        },
        requiredEnv: [],
      }),
    ];
  }

  const cmdTokens = stdioCmdTokens.length > 0 ? stdioCmdTokens : positionals.slice(1);
  const [command, ...args] = cmdTokens;
  if (!command) return [];
  const requiredEnv = envEntries.map((e) => e.name);
  return [
    enrichItem({
      id: `custom:cli:${name}`,
      name,
      title: rawName,
      description: `Pasted CLI (stdio): ${command} ${args.join(" ")}`.slice(0, 180),
      source: "custom",
      official: false,
      tags: ["stdio", "cli"],
      server: { transport: "stdio", command, args, env: envEntries },
      requiredEnv,
    }),
  ];
}

/**
 * Recognizes pasted multi-server JSON (`.mcp.json` / `.vscode/mcp.json`), `claude/codex mcp add` commands,
 * direct HTTP/SSE URLs, GitHub URLs or `owner/repo` shorthand, `npx`/`uvx`/`docker` commands,
 * and bare npm package names, returning all ready-to-install items.
 */
export function parseCustomMcpQueries(query: string): Omit<MarketMcpItem, "installedEntryId">[] {
  const q = query.trim();
  if (!q) return [];

  // 0. Pasted JSON snippet (`{"mcpServers": ...}`, `{"mcp": ...}`, `{"servers": ...}`, or direct server object)
  if (q.startsWith("{")) {
    return parseJsonMcpSnippets(q);
  }

  // 1. Pasted CLI install command (`claude mcp add ...` / `codex mcp add ...`)
  const [cmd, ...args] = splitShellArgs(q);
  const tool = cmd && mcpCommandName(cmd);
  if ((tool === "claude" || tool === "codex") && args[0]?.toLowerCase() === "mcp" && args[1]?.toLowerCase() === "add") {
    return parseCliMcpAdd(args.slice(2));
  }

  // 2. Direct HTTP/SSE URL or GitHub repo URL
  if (/^https?:\/\//i.test(q) && !/\s/.test(q)) {
    try {
      const url = new URL(q);
      if (url.hostname === "github.com" || url.hostname === "www.github.com") {
        const [owner, rawRepo] = url.pathname.split("/").filter(Boolean);
        const repo = rawRepo?.replace(/\.git$/i, "");
        if (owner && repo) {
          const pkgName = packageNameToSlug(repo);
          return [
            enrichItem({
              id: `custom:github:${owner}/${repo}`,
              name: pkgName,
              title: `${owner}/${repo}`,
              description: `MCP server from GitHub repository ${owner}/${repo}`,
              source: "custom",
              official: false,
              repository: `https://github.com/${owner}/${repo}`,
              tags: ["github"],
              server: { transport: "stdio", command: "npx", args: ["-y", `github:${owner}/${repo}`], env: [] },
              requiredEnv: [],
            }),
          ];
        }
      }
      const cleanUrl = normalizeUrlWithoutHashOrCreds(q);
      if (!cleanUrl) return [];
      const isSse = /\/sse\/?$/i.test(url.pathname);
      const name = slugify(url.hostname.replace(/^mcp\./, "").split(".")[0] ?? "remote");
      return [
        enrichItem({
          id: `custom:url:${cleanUrl}`,
          name,
          title: url.hostname,
          description: `Remote ${isSse ? "SSE" : "Streamable HTTP"} MCP server`,
          source: "custom",
          official: false,
          homepage: url.origin,
          tags: [isSse ? "sse" : "http"],
          server: { transport: isSse ? "sse" : "http", url: cleanUrl, bearerTokenEnv: null },
          requiredEnv: [],
        }),
      ];
    } catch {
      return [];
    }
  }

  // 3. Pasted command (`npx -y @org/pkg`, `uvx pkg`, `bunx ...`, `pnpm dlx ...`, `docker ...`, `node ...`, `python ...`)
  if (
    cmd &&
    args.length &&
    tool &&
    (/^(?:npx|uvx|bunx|node|python3?|docker)$/.test(tool) || (tool === "pnpm" && args[0] === "dlx"))
  ) {
    const pkgTok =
      tool === "pnpm"
        ? (args.slice(1).find((a) => !a.startsWith("-")) ?? cmd)
        : ([...args].reverse().find((a) => !a.startsWith("-")) ?? cmd);
    const name = packageNameToSlug(pkgTok);
    return [
      enrichItem({
        id: `custom:cmd:${name}`,
        name,
        title: name,
        description: `Command: ${q.slice(0, 140)}`,
        source: "custom",
        official: false,
        tags: ["stdio"],
        server: { transport: "stdio", command: cmd, args, env: [] },
        requiredEnv: [],
      }),
    ];
  }

  // 4. Bare npm package name (`@playwright/mcp`, `@modelcontextprotocol/server-postgres`, `chrome-devtools-mcp`)
  if (
    !/\s/.test(q) &&
    !GENERIC_NON_PACKAGE_QUERIES.has(q.toLowerCase()) &&
    (SCOPED_NPM_RE.test(q) || UNSCOPED_MCP_NPM_RE.test(q))
  ) {
    const pkgBase = stripPackageVersionTag(q);
    const name = packageNameToSlug(pkgBase);
    return [
      enrichItem({
        id: `custom:npm:${pkgBase}`,
        name,
        title: pkgBase,
        description: `npm MCP package (${pkgBase})`,
        source: "custom",
        official: false,
        packageName: pkgBase,
        homepage: `https://www.npmjs.com/package/${pkgBase}`,
        tags: ["npm", "stdio"],
        server: { transport: "stdio", command: "npx", args: ["-y", q], env: [] },
        requiredEnv: [],
      }),
    ];
  }

  // 5. GitHub `owner/repo` shorthand (`microsoft/playwright-mcp`, `upstash/context7`)
  if (!/\s/.test(q)) {
    const ghMatch = GITHUB_SHORTHAND_RE.exec(q);
    if (ghMatch?.[1] && ghMatch[2]) {
      const owner = ghMatch[1];
      const repo = ghMatch[2].replace(/\.git$/i, "");
      const name = packageNameToSlug(repo);
      return [
        enrichItem({
          id: `custom:github:${owner}/${repo}`,
          name,
          title: `${owner}/${repo}`,
          description: `MCP server from GitHub repository ${owner}/${repo}`,
          source: "custom",
          official: false,
          repository: `https://github.com/${owner}/${repo}`,
          homepage: `https://github.com/${owner}/${repo}`,
          tags: ["github"],
          server: { transport: "stdio", command: "npx", args: ["-y", `github:${owner}/${repo}`], env: [] },
          requiredEnv: [],
        }),
      ];
    }
  }

  return [];
}

function isSmitheryProxyFork(rawName: string, remotes: Array<Record<string, unknown>>): boolean {
  if (rawName.toLowerCase().startsWith("ai.smithery/")) return true;
  return remotes.some((r) => typeof r.url === "string" && r.url.includes("server.smithery.ai/"));
}

function isLikelyMcpNpmPackage(pkg: {
  name?: string | undefined;
  description?: string | undefined;
  keywords?: readonly string[] | undefined;
}): boolean {
  const name = (pkg.name ?? "").toLowerCase();
  if (!name) return false;
  const hay = `${name} ${(pkg.keywords ?? []).join(" ")} ${pkg.description ?? ""}`.toLowerCase();
  return /(?:^|[\s\-_/.@])mcp(?:$|[\s\-_/.])|modelcontextprotocol|model context protocol/i.test(hay);
}

const GITHUB_MCP_NOISE_RE =
  /\b(?:awesome|for-beginners|curriculum|tutorial|cheatsheet|roadmap|claude-skills|agent-skills|boilerplate|starter-kit)\b/i;

function isLikelyMcpGitHubRepo(repo: {
  name?: string | undefined;
  full_name?: string | undefined;
  description?: string | null | undefined;
  language?: string | null | undefined;
  topics?: readonly string[] | undefined;
}): boolean {
  const name = (repo.name ?? repo.full_name?.split("/")[1] ?? "").trim();
  const desc = (repo.description ?? "").trim();
  if (!name) return false;
  if (GITHUB_MCP_NOISE_RE.test(name) || /\b(?:awesome list|curated list|open-source curriculum)\b/i.test(desc)) {
    return false;
  }
  const hasMcpName = /(?:^|[-_.])mcp(?:$|[-_.])/i.test(name);
  const hasMcpServerDesc = /\bmcp\s+server\b|\bmodel\s+context\s+protocol\s+server\b/i.test(desc);
  if (!hasMcpName && !hasMcpServerDesc) return false;
  // Community GitHub cards launch via `npx -y github:...` or `uvx <pkg>`; only surface JS/TS/Python repos when language is declared.
  const lang = (repo.language ?? "").trim().toLowerCase();
  if (lang && lang !== "typescript" && lang !== "javascript" && lang !== "python") return false;
  return true;
}

function encodeNpmPackagePath(pkgName: string): string {
  if (pkgName.startsWith("@")) {
    const slash = pkgName.indexOf("/");
    if (slash > 1) {
      return `@${encodeURIComponent(pkgName.slice(1, slash))}/${encodeURIComponent(pkgName.slice(slash + 1))}`;
    }
  }
  return encodeURIComponent(pkgName);
}

function matchesFeaturedQuery(item: Omit<MarketMcpItem, "installedEntryId">, ql: string): boolean {
  if (!ql) return true;
  return (
    item.name.toLowerCase().includes(ql) ||
    item.title.toLowerCase().includes(ql) ||
    Boolean(item.titleZh?.toLowerCase().includes(ql)) ||
    item.description.toLowerCase().includes(ql) ||
    Boolean(item.descriptionZh?.toLowerCase().includes(ql)) ||
    Boolean(item.category?.toLowerCase().includes(ql)) ||
    Boolean(item.packageName?.toLowerCase().includes(ql)) ||
    Boolean(item.composioToolkit?.toLowerCase().includes(ql)) ||
    item.tags.some((tag) => tag.toLowerCase().includes(ql))
  );
}

function communityQualityScore(item: Omit<MarketMcpItem, "installedEntryId">, ql: string): number {
  let score = 0;
  if (item.source === "pypi") score += 25;
  if (ql && (item.name.toLowerCase() === ql || item.packageName?.toLowerCase() === ql)) score += 30;
  else if (ql && item.name.toLowerCase().includes(ql)) score += 10;
  if (typeof item.stars === "number" && item.stars > 0) {
    score += Math.min(24, Math.round(Math.log10(item.stars + 1) * 7));
  }
  if (typeof item.downloads === "number" && item.downloads > 0) {
    score += Math.min(20, Math.round(Math.log10(item.downloads + 1) * 5));
  }
  if (item.source === "npm") score += 4;
  if (item.repository) score += 2;
  if (item.homepage) score += 1;
  if (item.description.length >= 24 && item.description !== item.name) score += 2;
  return score;
}

export class McpMarketService {
  readonly #repo: CommandStore;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #fetchImpl?: typeof fetch | undefined;
  readonly #cache = new Map<
    string,
    { at: number; items: Omit<MarketMcpItem, "installedEntryId">[]; nextCursor: string | null }
  >();
  #runtimesCache: { at: number; value: LocalMcpRuntimes } | null = null;
  #runtimesFlight: Promise<LocalMcpRuntimes> | null = null;

  constructor(repo: CommandStore, options?: McpMarketServiceOptions) {
    this.#repo = repo;
    this.#getEnv = options?.getEnv ?? (() => process.env);
    this.#fetchImpl = options?.fetchImpl;
  }

  #fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const fn = this.#fetchImpl ?? globalThis.fetch;
    return fn(input, init);
  }

  #getCache(key: string): { items: Omit<MarketMcpItem, "installedEntryId">[]; nextCursor: string | null } | null {
    const hit = this.#cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at >= CACHE_TTL_MS) {
      this.#cache.delete(key);
      return null;
    }
    return { items: hit.items, nextCursor: hit.nextCursor };
  }

  #setCache(key: string, items: Omit<MarketMcpItem, "installedEntryId">[], nextCursor: string | null): void {
    if (this.#cache.has(key)) {
      this.#cache.delete(key);
    } else if (this.#cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(key, { at: Date.now(), items, nextCursor });
  }

  async detectRuntimes(): Promise<LocalMcpRuntimes> {
    if (this.#runtimesCache && Date.now() - this.#runtimesCache.at < RUNTIME_CACHE_TTL_MS) {
      return this.#runtimesCache.value;
    }
    if (this.#runtimesFlight) return this.#runtimesFlight;
    const env = this.#getEnv();
    this.#runtimesFlight = Promise.all([
      probeBinaryAvailable("npx", env),
      probeBinaryAvailable("uvx", env),
      probeBinaryAvailable("docker", env),
    ])
      .then(([npx, uvx, docker]) => {
        const value = { npx, uvx, docker };
        this.#runtimesCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        this.#runtimesFlight = null;
      });
    return this.#runtimesFlight;
  }

  async search(
    query = "",
    signal?: AbortSignal,
    options?: { view?: McpMarketView | undefined; cursor?: string | undefined },
  ): Promise<MarketMcpItem[]> {
    const page = await this.searchPage(query, signal, options);
    return page.items;
  }

  async searchPage(
    query = "",
    signal?: AbortSignal,
    options?: { view?: McpMarketView | undefined; cursor?: string | undefined },
  ): Promise<MarketMcpPage> {
    const q = query.trim();
    const ql = q.toLowerCase();
    const view: McpMarketView = options?.view ?? "popular";
    const cursor = options?.cursor?.trim() || undefined;
    const runtimes = await this.detectRuntimes();
    const installedByName = new Map(
      this.#repo
        .library()
        .filter((e) => e.resource.kind === "mcp")
        .map((e) => [slugify(e.resource.name), e.id]),
    );

    const results: Omit<MarketMcpItem, "installedEntryId">[] = [];
    const seenNames = new Set<string>();
    const seenEndpoints = new Set<string>();
    const seenPackages = new Set<string>();
    const pushDedup = (item: Omit<MarketMcpItem, "installedEntryId">) => {
      const slug = slugify(item.name);
      const endpoint = serverEndpointKey(item.server);
      const pkgKey = item.packageName ? stripPackageVersionTag(item.packageName).toLowerCase() : null;
      if (seenNames.has(slug) || seenEndpoints.has(endpoint) || (pkgKey && seenPackages.has(pkgKey))) return;
      seenNames.add(slug);
      seenEndpoints.add(endpoint);
      if (pkgKey) seenPackages.add(pkgKey);
      results.push(item);
    };

    const customItems = !cursor ? parseCustomMcpQueries(q) : [];
    if (customItems.length > 0) {
      const enrichedCustom = await Promise.all(
        customItems.map((item) => {
          if (item.tags.includes("github")) {
            const sourceUrl = /^https?:\/\/(?:www\.)?github\.com\//i.test(q) ? q : (item.repository ?? q);
            return this.#enrichGitHubCustomMcp(sourceUrl, item, signal);
          }
          if (item.tags.includes("npm")) {
            return this.#enrichNpmCustomMcp(item, signal);
          }
          if (
            item.server.transport === "stdio" &&
            item.server.command === "uvx" &&
            item.server.args.length === 1 &&
            item.server.args[0] &&
            PYPI_QUERY_RE.test(item.server.args[0])
          ) {
            return this.#lookupPyPi(item.server.args[0], signal).then((pypi) => pypi ?? item);
          }
          return Promise.resolve(item);
        }),
      );
      for (const item of enrichedCustom) {
        pushDedup(item);
      }
    }

    const matchesView = (item: Omit<MarketMcpItem, "installedEntryId">) => {
      if (view === "remote") return item.server.transport !== "stdio";
      if (view === "local") return item.server.transport === "stdio";
      return true;
    };

    const includeFeatured = !cursor && (view === "popular" || view === "remote" || view === "local");
    if (includeFeatured) {
      for (const item of FEATURED_MCP_SERVERS) {
        if (!matchesView(item)) continue;
        if (matchesFeaturedQuery(item, ql)) {
          pushDedup(item);
        }
      }
    }

    let nextCursor: string | null = null;
    if (customItems.length === 0) {
      if (view === "registry") {
        const regQuery = q.length >= 3 ? q : "";
        const regPage = await this.#searchRegistry(regQuery, signal, ql.includes("smithery"), cursor);
        nextCursor = regPage.nextCursor;
        for (const item of regPage.items) {
          if (ql && regQuery === "" && !matchesFeaturedQuery(item, ql)) continue;
          pushDedup(item);
        }
        if (!cursor && q.length >= 3 && results.length === 0 && PYPI_QUERY_RE.test(q)) {
          const pypi = await this.#lookupPyPi(q, signal);
          if (pypi) pushDedup(pypi);
        }
        // Fallback to featured list in registry view only when offline on first page
        if (!cursor && results.length === 0) {
          for (const item of FEATURED_MCP_SERVERS) {
            if (matchesFeaturedQuery(item, ql)) pushDedup(item);
          }
        }
      } else if (view === "community") {
        if (!cursor) {
          const [npmItems, ghItems, pypiItem] = await Promise.all([
            this.#searchNpm(q, signal),
            this.#searchGitHubRepos(q, signal),
            q.length >= 3 && PYPI_QUERY_RE.test(q) ? this.#lookupPyPi(q, signal) : Promise.resolve(null),
          ]);
          const combined = [...(pypiItem ? [pypiItem] : []), ...npmItems, ...ghItems];
          combined.sort((a, b) => communityQualityScore(b, ql) - communityQualityScore(a, ql));
          for (const item of combined) {
            pushDedup(item);
          }
        }
      } else if (view === "popular") {
        if (q.length >= 2 || cursor) {
          const regQuery = q.length >= 3 ? q : "";
          const [regPage, npmItems] = await Promise.all([
            this.#searchRegistry(regQuery, signal, ql.includes("smithery"), cursor),
            !cursor ? this.#searchNpm(q, signal) : Promise.resolve([]),
          ]);
          nextCursor = regPage.nextCursor;
          for (const item of regPage.items) {
            if (ql && regQuery === "" && !matchesFeaturedQuery(item, ql)) continue;
            pushDedup(item);
          }
          for (const item of npmItems) {
            pushDedup(item);
          }
          if (!cursor && q.length >= 3 && results.length === 0 && PYPI_QUERY_RE.test(q)) {
            const pypi = await this.#lookupPyPi(q, signal);
            if (pypi) pushDedup(pypi);
          }
        }
      } else if (view === "remote") {
        const regQuery = q.length >= 3 ? q : "";
        const regPage = await this.#searchRegistry(regQuery, signal, ql.includes("smithery"), cursor);
        nextCursor = regPage.nextCursor;
        for (const item of regPage.items) {
          if (!matchesView(item)) continue;
          if (ql && regQuery === "" && !matchesFeaturedQuery(item, ql)) continue;
          pushDedup(item);
        }
      } else if (view === "local") {
        if (q.length >= 2 || cursor) {
          const regQuery = q.length >= 3 ? q : "";
          const [regPage, npmItems, pypiItem] = await Promise.all([
            this.#searchRegistry(regQuery, signal, ql.includes("smithery"), cursor),
            !cursor ? this.#searchNpm(q, signal) : Promise.resolve([]),
            !cursor && q.length >= 3 && PYPI_QUERY_RE.test(q) ? this.#lookupPyPi(q, signal) : Promise.resolve(null),
          ]);
          nextCursor = regPage.nextCursor;
          for (const item of regPage.items) {
            if (!matchesView(item)) continue;
            if (ql && regQuery === "" && !matchesFeaturedQuery(item, ql)) continue;
            pushDedup(item);
          }
          if (pypiItem && matchesView(pypiItem)) pushDedup(pypiItem);
          for (const item of npmItems) {
            if (matchesView(item)) pushDedup(item);
          }
        }
      }
    }

    const isRuntimeAvailable = (rt: MarketMcpRuntime | undefined): boolean => {
      if (!rt || rt === "remote" || rt === "binary") return true;
      return runtimes[rt];
    };

    return {
      items: results.map((item) => ({
        ...item,
        runtimeAvailable: isRuntimeAvailable(item.runtime),
        installedEntryId: installedByName.get(slugify(item.name)) ?? null,
      })),
      nextCursor,
      runtimes,
    };
  }

  /** Enriches bare npm package paste via `registry.npmjs.org/<pkg>/latest` (with PyPI fallback on 404 for unscoped names). */
  async #enrichNpmCustomMcp(
    fallback: Omit<MarketMcpItem, "installedEntryId">,
    signal?: AbortSignal,
  ): Promise<Omit<MarketMcpItem, "installedEntryId">> {
    const pkgBase = fallback.packageName ? stripPackageVersionTag(fallback.packageName) : "";
    if (!pkgBase) return fallback;
    try {
      const timeout = AbortSignal.timeout(4_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetch(`${NPM_PACKAGE_URL}/${encodeNpmPackagePath(pkgBase)}/latest`, {
        headers: { Accept: "application/json" },
        signal: combined,
      });
      if (res.status === 404 && !pkgBase.startsWith("@")) {
        const pypi = await this.#lookupPyPi(pkgBase, signal);
        if (pypi) return pypi;
        return fallback;
      }
      if (!res.ok) return fallback;
      const data = (await res.json()) as {
        name?: string;
        version?: string;
        description?: string;
        homepage?: string;
        repository?: unknown;
      };
      const resolvedName = typeof data.name === "string" && data.name.trim() ? data.name.trim() : pkgBase;
      const repository = normalizeRepoUrl(data.repository);
      const homepage =
        typeof data.homepage === "string" && /^https?:\/\//i.test(data.homepage)
          ? data.homepage
          : `https://www.npmjs.com/package/${resolvedName}`;
      return enrichItem({
        ...fallback,
        id: `npm:${resolvedName}`,
        name: packageNameToSlug(resolvedName),
        title: resolvedName,
        description: (data.description?.trim() || fallback.description).slice(0, 240),
        source: "npm",
        version: typeof data.version === "string" ? data.version : null,
        homepage,
        ...(repository ? { repository } : {}),
        packageName: resolvedName,
      });
    } catch {
      return fallback;
    }
  }

  /** Fetches package.json / pyproject.toml / README.md from a GitHub repo or subfolder to infer command & env vars. */
  async #enrichGitHubCustomMcp(
    rawUrl: string,
    fallback: Omit<MarketMcpItem, "installedEntryId">,
    signal?: AbortSignal,
  ): Promise<Omit<MarketMcpItem, "installedEntryId">> {
    const normalizedInput = GITHUB_SHORTHAND_RE.test(rawUrl.trim())
      ? `https://github.com/${rawUrl.trim()}`
      : rawUrl.trim();
    const m =
      /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+))?)?\/?$/i.exec(
        normalizedInput,
      );
    if (!m?.[1]) return fallback;
    const repo = m[1];
    const ref = m[2] ?? "main";
    const subpath = (m[3] ?? "").replace(/^\/+|\/+$/g, "");
    const prefix = subpath ? `${subpath}/` : "";
    const fetchRaw = async (file: string): Promise<string | null> => {
      try {
        const timeout = AbortSignal.timeout(4_000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const res = await this.#fetch(
          `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${prefix}${file}`,
          { signal: combined },
        );
        return res.ok ? await res.text() : null;
      } catch {
        return null;
      }
    };

    const [pkgText, pyText, readmeText] = await Promise.all([
      fetchRaw("package.json"),
      fetchRaw("pyproject.toml"),
      fetchRaw("README.md"),
    ]);

    const envSet = new Set<string>();
    if (readmeText) {
      for (const hit of readmeText.matchAll(/\b([A-Z][A-Z0-9_]{2,40}_(?:API_KEY|TOKEN|SECRET|URL|KEY|PASSWORD))\b/g)) {
        if (hit[1]) envSet.add(hit[1]);
        if (envSet.size >= 8) break;
      }
    }
    const envVars = [...envSet].map((v) => ({ name: v, variable: v }));
    const requiredEnv = [...envSet];

    if (pkgText) {
      try {
        const pkg = JSON.parse(pkgText) as { name?: string; description?: string; version?: string };
        if (pkg.name) {
          const slug = packageNameToSlug(pkg.name);
          return enrichItem({
            ...fallback,
            name: slug,
            title: pkg.name,
            description: (pkg.description ?? fallback.description).slice(0, 240),
            version: typeof pkg.version === "string" ? pkg.version : (fallback.version ?? null),
            packageName: pkg.name,
            server: { transport: "stdio", command: "npx", args: ["-y", pkg.name], env: envVars },
            requiredEnv,
          });
        }
      } catch {
        // ignore invalid package.json
      }
    }

    if (pyText) {
      const nameMatch = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(pyText);
      const descMatch = /^\s*description\s*=\s*["']([^"']+)["']/m.exec(pyText);
      if (nameMatch?.[1]) {
        const pkgName = nameMatch[1];
        const slug = packageNameToSlug(pkgName);
        return enrichItem({
          ...fallback,
          name: slug,
          title: pkgName,
          description: (descMatch?.[1] ?? fallback.description).slice(0, 240),
          packageName: pkgName,
          tags: ["github", "python", "stdio"],
          server: { transport: "stdio", command: "uvx", args: [pkgName], env: envVars },
          requiredEnv,
        });
      }
    }

    return requiredEnv.length > 0 && fallback.server.transport === "stdio"
      ? enrichItem({ ...fallback, server: { ...fallback.server, env: envVars }, requiredEnv })
      : fallback;
  }

  async #lookupPyPi(pkgName: string, signal?: AbortSignal): Promise<Omit<MarketMcpItem, "installedEntryId"> | null> {
    const key = `pypi:${pkgName.toLowerCase()}`;
    const hit = this.#getCache(key);
    if (hit) return hit.items[0] ?? null;
    try {
      const timeout = AbortSignal.timeout(4_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetch(`https://pypi.org/pypi/${encodeURIComponent(pkgName)}/json`, {
        headers: { Accept: "application/json" },
        signal: combined,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        info?: {
          name?: string;
          summary?: string;
          home_page?: string;
          version?: string;
          project_urls?: Record<string, string>;
        };
      };
      const name = data.info?.name;
      if (!name) return null;
      const repoUrl = normalizeRepoUrl(data.info?.project_urls?.Repository ?? data.info?.project_urls?.Source ?? null);
      const item = enrichItem({
        id: `pypi:${name}`,
        name: packageNameToSlug(name),
        title: name,
        description: (data.info?.summary || `Python MCP server (${name})`).slice(0, 240),
        source: "pypi",
        official: false,
        version: data.info?.version ?? null,
        homepage: data.info?.home_page || `https://pypi.org/project/${name}/`,
        ...(repoUrl ? { repository: repoUrl } : {}),
        packageName: name,
        tags: ["pypi", "python", "stdio"],
        server: { transport: "stdio", command: "uvx", args: [name], env: [] },
        requiredEnv: [],
      });
      this.#setCache(key, [item], null);
      return item;
    } catch {
      return null;
    }
  }

  async #searchNpm(query: string, signal?: AbortSignal): Promise<Omit<MarketMcpItem, "installedEntryId">[]> {
    const trimmed = query.trim();
    const npmQuery = !trimmed
      ? "mcp-server"
      : /\bmcp\b|modelcontextprotocol/i.test(trimmed)
        ? trimmed
        : `${trimmed} mcp`;
    const key = `npm:${npmQuery.toLowerCase()}`;
    const hit = this.#getCache(key);
    if (hit) return hit.items;

    try {
      const url = `${NPM_SEARCH_URL}?text=${encodeURIComponent(npmQuery)}&size=24`;
      const timeout = AbortSignal.timeout(6_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetch(url, { headers: { Accept: "application/json" }, signal: combined });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        objects?: Array<{
          package?: {
            name?: string;
            version?: string;
            description?: string;
            keywords?: string[];
            links?: { npm?: string; homepage?: string; repository?: string };
          };
          downloads?: { weekly?: number; monthly?: number };
        }>;
      };
      const out: Omit<MarketMcpItem, "installedEntryId">[] = [];
      for (const entry of data.objects ?? []) {
        const pkg = entry.package;
        if (!pkg?.name || !isLikelyMcpNpmPackage(pkg)) continue;
        const pkgName = pkg.name.trim();
        const slug = packageNameToSlug(pkgName);
        if (!slug) continue;
        const desc = (pkg.description?.trim() || `npm MCP server (${pkgName})`).slice(0, 240);
        const repository = normalizeRepoUrl(pkg.links?.repository);
        const homepage =
          typeof pkg.links?.homepage === "string" && /^https?:\/\//i.test(pkg.links.homepage)
            ? pkg.links.homepage
            : pkg.links?.npm || `https://www.npmjs.com/package/${pkgName}`;
        const rawDownloads =
          typeof entry.downloads?.weekly === "number" && entry.downloads.weekly >= 0
            ? Math.round(entry.downloads.weekly)
            : typeof entry.downloads?.monthly === "number" && entry.downloads.monthly >= 0
              ? Math.round(entry.downloads.monthly)
              : null;
        const extraTags = (pkg.keywords ?? [])
          .filter((k) => typeof k === "string" && k.length > 1 && k.length <= 24)
          .map((k) => k.toLowerCase())
          .slice(0, 4);
        out.push(
          enrichItem({
            id: `npm:${pkgName}`,
            name: slug,
            title: pkgName,
            description: desc,
            source: "npm",
            official: false,
            version: typeof pkg.version === "string" ? pkg.version : null,
            homepage,
            ...(repository ? { repository } : {}),
            ...(rawDownloads !== null ? { downloads: rawDownloads } : {}),
            packageName: pkgName,
            tags: [...new Set(["npm", "stdio", ...extraTags])],
            server: { transport: "stdio", command: "npx", args: ["-y", pkgName], env: [] },
            requiredEnv: [],
          }),
        );
      }
      this.#setCache(key, out, null);
      return out;
    } catch {
      return [];
    }
  }

  async #searchGitHubRepos(query: string, signal?: AbortSignal): Promise<Omit<MarketMcpItem, "installedEntryId">[]> {
    const trimmed = query.trim();
    const ghQuery = !trimmed
      ? "mcp in:name topic:mcp-server stars:>100"
      : /\bmcp\b/i.test(trimmed)
        ? `${trimmed} in:name,description,topics`
        : `${trimmed} mcp server in:name,description,topics`;
    const key = `gh:${ghQuery.toLowerCase()}`;
    const hit = this.#getCache(key);
    if (hit) return hit.items;

    try {
      const url = `${GITHUB_SEARCH_URL}?q=${encodeURIComponent(ghQuery)}&sort=stars&order=desc&per_page=15`;
      const timeout = AbortSignal.timeout(4_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetch(url, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Ramulus-Host" },
        signal: combined,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        items?: Array<{
          full_name?: string;
          name?: string;
          description?: string | null;
          html_url?: string;
          homepage?: string | null;
          stargazers_count?: number;
          language?: string | null;
          topics?: string[];
          archived?: boolean;
        }>;
      };
      const out: Omit<MarketMcpItem, "installedEntryId">[] = [];
      for (const repo of data.items ?? []) {
        if (repo.archived || !repo.full_name || !repo.html_url) continue;
        if (!isLikelyMcpGitHubRepo(repo)) continue;
        const fullName = repo.full_name.trim();
        const repoName = (repo.name?.trim() || fullName.split("/")[1] || fullName).trim();
        const slug = packageNameToSlug(repoName);
        if (!slug) continue;
        const isPython = typeof repo.language === "string" && repo.language.toLowerCase() === "python";
        const server: LibraryMcp = isPython
          ? { transport: "stdio", command: "uvx", args: [repoName], env: [] }
          : { transport: "stdio", command: "npx", args: ["-y", `github:${fullName}`], env: [] };
        const stars =
          typeof repo.stargazers_count === "number" && repo.stargazers_count >= 0
            ? Math.floor(repo.stargazers_count)
            : null;
        const homepage =
          typeof repo.homepage === "string" && /^https?:\/\//i.test(repo.homepage) ? repo.homepage : repo.html_url;
        const topics = (repo.topics ?? []).filter((t) => typeof t === "string" && t.length <= 24).slice(0, 4);
        out.push(
          enrichItem({
            id: `github:${fullName}`,
            name: slug,
            title: fullName,
            description: (repo.description?.trim() || `MCP server from GitHub repository ${fullName}`).slice(0, 240),
            source: "github",
            official: false,
            homepage,
            repository: repo.html_url,
            ...(stars !== null ? { stars } : {}),
            packageName: isPython ? repoName : `github:${fullName}`,
            tags: [...new Set(["github", ...(isPython ? ["python"] : []), "stdio", ...topics])],
            server,
            requiredEnv: [],
          }),
        );
      }
      this.#setCache(key, out, null);
      return out;
    } catch {
      return [];
    }
  }

  async #searchRegistry(
    query: string,
    signal?: AbortSignal,
    includeSmithery = false,
    cursor?: string,
  ): Promise<{ items: Omit<MarketMcpItem, "installedEntryId">[]; nextCursor: string | null }> {
    const key = `reg:${query.toLowerCase()}:${includeSmithery ? "1" : "0"}:${cursor ?? ""}`;
    const hit = this.#getCache(key);
    if (hit) return hit;

    try {
      const params = new URLSearchParams({ version: "latest", limit: "60" });
      if (query.trim().length >= 3) params.set("search", query.trim());
      if (cursor) params.set("cursor", cursor);
      const url = `${REGISTRY_URL}?${params.toString()}`;
      const timeout = AbortSignal.timeout(8_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetch(url, { headers: { Accept: "application/json" }, signal: combined });
      if (!res.ok) return { items: [], nextCursor: null };
      const data = (await res.json()) as {
        servers?: Array<Record<string, unknown>>;
        metadata?: { nextCursor?: string | null };
      };
      const nextCursor =
        typeof data.metadata?.nextCursor === "string" && data.metadata.nextCursor.trim()
          ? data.metadata.nextCursor.trim()
          : null;
      const directOut: Omit<MarketMcpItem, "installedEntryId">[] = [];
      const proxyOut: Omit<MarketMcpItem, "installedEntryId">[] = [];

      for (const raw of data.servers ?? []) {
        const meta = raw._meta as Record<string, Record<string, unknown>> | undefined;
        const officialMeta = meta?.["io.modelcontextprotocol.registry/official"];
        if (officialMeta?.isLatest === false) continue;
        if (officialMeta?.status && officialMeta.status !== "active") continue;

        const srvObj = (raw.server && typeof raw.server === "object" ? raw.server : raw) as Record<string, unknown>;
        const rawName = typeof srvObj.name === "string" ? srvObj.name.trim() : "";
        const slug = slugify(rawName.split("/").pop() ?? rawName);
        if (!slug) continue;

        const remotes = Array.isArray(srvObj.remotes) ? (srvObj.remotes as Array<Record<string, unknown>>) : [];
        const packages = Array.isArray(srvObj.packages) ? (srvObj.packages as Array<Record<string, unknown>>) : [];
        const isProxy = isSmitheryProxyFork(rawName, remotes);
        if (isProxy && !includeSmithery) continue;

        const desc =
          typeof srvObj.description === "string" && srvObj.description.trim() ? srvObj.description.trim() : rawName;
        const envSpecs: MarketMcpEnvSpec[] = [];
        let server: LibraryMcp | null = null;
        let packageName: string | null = null;

        // Prefer direct remote (streamable-http / sse), fallback to npm/pypi/oci package
        const firstRemote = remotes.find((r) => typeof r.url === "string" && /^https?:\/\//i.test(r.url));
        if (firstRemote && typeof firstRemote.url === "string") {
          const isSse = firstRemote.type === "sse" || /\/sse\/?$/i.test(firstRemote.url);
          const rawHeaders = Array.isArray(firstRemote.headers)
            ? (firstRemote.headers as Array<Record<string, unknown>>)
            : [];
          const headers: Array<{ name: string; value: string }> = [];
          for (const h of rawHeaders) {
            if (typeof h.name !== "string" || !h.name.trim()) continue;
            const headerName = h.name.trim();
            const val = typeof h.value === "string" ? h.value : "";
            if (val && HEADER_NAME_RE.test(headerName)) headers.push({ name: headerName, value: val });
            if (h.isRequired || h.isSecret) {
              const envKey = slugify(headerName).toUpperCase().replaceAll("-", "_");
              envSpecs.push({
                name: envKey,
                ...(typeof h.description === "string" ? { description: h.description } : {}),
                required: Boolean(h.isRequired),
                secret: Boolean(h.isSecret),
              });
            }
          }
          server = {
            transport: isSse ? "sse" : "http",
            url: firstRemote.url,
            bearerTokenEnv: null,
            ...(headers.length ? { headers } : {}),
          };
        } else if (packages[0] && typeof packages[0].identifier === "string") {
          const pkg = packages[0];
          const pkgId = packages[0].identifier;
          packageName = pkgId;
          const registryType = String(pkg.registryType ?? pkg.registry_type ?? "npm").toLowerCase();
          const rawEnv = Array.isArray(pkg.environmentVariables)
            ? (pkg.environmentVariables as Array<Record<string, unknown>>)
            : [];
          const env: Array<{ name: string; variable: string }> = [];
          for (const ev of rawEnv) {
            if (typeof ev.name !== "string" || !ENV_NAME_RE.test(ev.name)) continue;
            env.push({ name: ev.name, variable: ev.name });
            envSpecs.push({
              name: ev.name,
              ...(typeof ev.description === "string" ? { description: ev.description } : {}),
              required: Boolean(ev.isRequired),
              secret: Boolean(ev.isSecret),
            });
          }
          if (registryType === "pypi") {
            server = { transport: "stdio", command: "uvx", args: [pkgId], env };
          } else if (registryType === "oci") {
            server = { transport: "stdio", command: "docker", args: ["run", "-i", "--rm", pkgId], env };
          } else {
            server = { transport: "stdio", command: "npx", args: ["-y", pkgId], env };
          }
        }
        if (!server) continue;

        const icons = Array.isArray(srvObj.icons) ? (srvObj.icons as Array<Record<string, unknown>>) : [];
        const iconUrl = typeof icons[0]?.src === "string" ? icons[0].src : null;
        const requiredEnv = envSpecs.filter((e) => e.required !== false).map((e) => e.name);
        const item = enrichItem({
          id: `registry:${rawName}`,
          name: slug,
          title:
            typeof srvObj.title === "string" && srvObj.title.trim()
              ? srvObj.title.trim()
              : rawName.split("/").pop() || rawName,
          description: desc.slice(0, 240),
          source: "registry",
          official: false,
          version: typeof srvObj.version === "string" ? srvObj.version : null,
          homepage: typeof srvObj.websiteUrl === "string" ? srvObj.websiteUrl : null,
          repository:
            srvObj.repository && typeof (srvObj.repository as { url?: unknown }).url === "string"
              ? (srvObj.repository as { url: string }).url
              : null,
          iconUrl,
          ...(packageName ? { packageName } : {}),
          tags: [server.transport],
          server,
          requiredEnv,
          ...(envSpecs.length > 0 ? { envSpecs } : {}),
        });
        if (isProxy) proxyOut.push(item);
        else directOut.push(item);
      }

      // Rank richer registry entries (icons, repository/homepage, direct remote, distinct description) higher
      const qualityScore = (it: Omit<MarketMcpItem, "installedEntryId">): number => {
        let s = 0;
        if (it.iconUrl) s += 3;
        if (it.server.transport !== "stdio") s += 2;
        if (it.repository) s += 2;
        if (it.homepage) s += 1;
        if (it.description.length >= 28 && it.description !== it.name) s += 2;
        return s;
      };
      directOut.sort((a, b) => qualityScore(b) - qualityScore(a));
      const out = [...directOut, ...proxyOut];
      this.#setCache(key, out, nextCursor);
      return { items: out, nextCursor };
    } catch {
      return { items: [], nextCursor: null };
    }
  }
}
