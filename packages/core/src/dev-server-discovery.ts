// Shared pure rules for local dev-server discovery across Host and Desktop:
// socket/process parsing, Ramulus/daemon noise filtering, framework classification,
// HTTP response gating, comment-safe HTML metadata extraction, and display labeling.
import type { BrowserDiscoveredServerKind } from "./browser.ts";

export interface ListeningSocketRow {
  pid: number;
  process: string;
  host: string;
  port: number;
  rawName: string;
}

export interface ProcessMeta {
  pid: number;
  ppid: number;
  name?: string;
  commandLine: string;
}

export interface DevServerCandidateInput {
  pid: number;
  ppid?: number;
  process: string;
  commandLine?: string;
  cwd?: string;
  host: string;
  port: number;
  workspaceMatch: boolean;
  excludedPorts?: ReadonlySet<number>;
  excludedPids?: ReadonlySet<number>;
}

export interface DevServerHttpProbeDecision {
  accept: boolean;
  kind: BrowserDiscoveredServerKind;
}

export const IGNORED_DEV_SERVER_PROCESSES = new Set([
  // OS & system services
  "controlcenter",
  "rapportd",
  "mdnsresponder",
  "airplayxpchelper",
  "sharingd",
  "cupsd",
  "sshd",
  "ssh",
  "autossh",
  "launchd",
  "system",
  "svchost",
  "services",
  "lsass",
  "wininit",
  "spoolsv",
  "explorer",
  "searchhost",
  "runtimebroker",
  // Proxies, VPNs, tunnels, debuggers
  "clash",
  "clash-verge",
  "verge-mihomo",
  "mihomo",
  "cloudflared",
  "tailscaled",
  "tailscale",
  "ngrok",
  "frpc",
  "frps",
  "sing-box",
  "xray",
  "v2ray",
  "hysteria",
  "tuic",
  "trojan",
  "ss-local",
  "privoxy",
  "polipo",
  "squid",
  "mitmproxy",
  "charles",
  "proxyman",
  "whistle",
  // Databases & infra daemons
  "postgres",
  "mysqld",
  "mariadbd",
  "redis-server",
  "valkey-server",
  "mongod",
  "memcached",
  "nats-server",
  "etcd",
  "consul",
  "clickhouse",
  "influxd",
  "minio",
  // Desktop apps, browsers, editors, container runtimes, Ramulus ecosystem
  "spotify",
  "dropbox",
  "onedrive",
  "figma_agent",
  "raycast",
  "1password",
  "bitwarden",
  "slack",
  "discord",
  "notion",
  "linear",
  "obsidian",
  "vscode",
  "code",
  "cursor",
  "zed",
  "warp",
  "iterm2",
  "wechat",
  "telegram",
  "feishu",
  "lark",
  "dingtalk",
  "syncthing",
  "docker",
  "com.docker.backend",
  "orbstack",
  "colima",
  "limactl",
  "lume",
  "qemu-system",
  "cockpit-tools",
  "adb",
  "magpie",
  "orca",
  "orcad",
  "ramulus",
  "ramulus-computer",
  "cua-driver",
  "agent-browser",
  "google chrome",
  "chrome",
  "chromium",
  "msedge",
  "safari",
  "firefox",
  "arc",
  "brave browser",
  "electron",
  // External AI Agent CLIs & local model servers
  "agy",
  "antigravity",
  "opencode",
  "claude",
  "codex",
  "gemini",
  "amp",
  "droid",
  "kiro",
  "pi",
  "goose",
  "cline",
  "aider",
  "hermes",
  "openclaw",
  "nanobot",
  "ollama",
  "lmstudio",
  "llama-server",
  "vllm",
]);

const IGNORED_COMMAND_LINE_PATTERNS: readonly RegExp[] = [
  // Ramulus Host, Supervisor, Desktop, Relay, Computer, and ACP discovery helpers
  /(?:^|[/\\\s])apps[/\\]host[/\\]src[/\\]main\.[cm]?[jt]s\b/i,
  /(?:^|[/\\\s])host[/\\]main\.mjs\b/i,
  /(?:^|[/\\\s])out[/\\]main[/\\]supervisor\.js\b/i,
  /ramulus-acp-discovery/i,
  /[/\\]Ramulus\.app[/\\]/i,
  /\bramulus-computer\b/i,
  /\bramulbot\b/i,
  /(?:^|[/\\\s])apps[/\\]relay[/\\]src[/\\]main\.[cm]?[jt]s\b/i,
  // External Agent daemons, ACP/MCP bridges, LSPs, tunnels, proxies
  /\bhermes_cli\.main\b/i,
  /\bhermes-agent\b/i,
  /\bopencode\b.*\bserve\b/i,
  /\bagy\b.*\bacp\b/i,
  /\bcloudflared\b/i,
  /\bzorocloud\b/i,
  /tailscale[^/\\]*[/\\]server\.py\b/i,
  /@modelcontextprotocol\//i,
  /\bmcp[-_]?server\b/i,
  /\b(?:typescript-|eslint|pyright|yaml-|json-|css-|html-)?language[-_]?server\b/i,
  /\b(?:eslint_d|prettierd|tsserver|pylsp|rust-analyzer|clangd|gopls)\b/i,
  /\bplaywright\b.*\b(?:run-server|launch-server)\b/i,
  /\bagent-browser\b/i,
  /\b(?:chromedriver|geckodriver)\b/i,
];

const RAMULUS_SUPERVISOR_CMD_PATTERNS: readonly RegExp[] = [
  /[/\\]supervisor\.m?js\b/i,
  /[/\\]Ramulus\.app[/\\]/i,
  /[/\\]apps[/\\]desktop[/\\]/i,
  /\belectron\b/i,
];

const BACKGROUND_DAEMON_CWD_PATTERNS: readonly RegExp[] = [
  /^\/$/,
  /^\/var\/folders\//i,
  /^\/private\/var\/folders\//i,
  /^\/tmp(?:\/|$)/i,
  /^\/private\/tmp(?:\/|$)/i,
  /\/Library\/Application Support\//i,
  /\\AppData\\(?:Local|Roaming)\\/i,
];

const SPECIFIC_FRAMEWORKS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bvitepress\b/i, label: "VitePress" },
  { pattern: /\bstorybook\b/i, label: "Storybook" },
  { pattern: /\bdocusaurus\b/i, label: "Docusaurus" },
  { pattern: /\bsvelte-?kit\b/i, label: "SvelteKit" },
  { pattern: /\b(?:next(?:-server)?|next[/\\]dist[/\\]bin[/\\]next)\b/i, label: "Next.js" },
  { pattern: /\b(?:nuxt|nuxi)\b/i, label: "Nuxt" },
  { pattern: /\bastro\b/i, label: "Astro" },
  { pattern: /\b(?:remix|react-router)\b/i, label: "Remix" },
  { pattern: /\bvite\b/i, label: "Vite" },
  { pattern: /\brsbuild\b/i, label: "Rsbuild" },
  { pattern: /\brspack\b/i, label: "Rspack" },
  { pattern: /\bwebpack(?:-dev-server)?\b/i, label: "Webpack" },
  { pattern: /\bparcel\b/i, label: "Parcel" },
  { pattern: /\besbuild\b/i, label: "esbuild" },
  { pattern: /\bexpo\b/i, label: "Expo" },
  { pattern: /\b(?:metro|react-native)\b/i, label: "Metro" },
  { pattern: /\b(?:@angular\/cli|ng\s+serve)\b/i, label: "Angular" },
  { pattern: /\bgatsby\b/i, label: "Gatsby" },
  { pattern: /\bhugo\b/i, label: "Hugo" },
  { pattern: /\bjekyll\b/i, label: "Jekyll" },
  { pattern: /\b(?:eleventy|@11ty)\b/i, label: "Eleventy" },
  { pattern: /\bmkdocs\b/i, label: "MkDocs" },
  { pattern: /\bfastapi\b/i, label: "FastAPI" },
  { pattern: /\buvicorn\b/i, label: "Uvicorn" },
  { pattern: /\bgunicorn\b/i, label: "Gunicorn" },
  { pattern: /\b(?:django|manage\.py\s+runserver)\b/i, label: "Django" },
  { pattern: /\bflask\b/i, label: "Flask" },
  { pattern: /\bstreamlit\b/i, label: "Streamlit" },
  { pattern: /\bgradio\b/i, label: "Gradio" },
  { pattern: /\bjupyter\b/i, label: "Jupyter" },
  { pattern: /\b(?:rails|puma)\b/i, label: "Rails" },
  { pattern: /\b(?:laravel|artisan\s+serve)\b/i, label: "Laravel" },
  { pattern: /\b(?:phoenix|mix\s+phx\.server)\b/i, label: "Phoenix" },
  { pattern: /\b(?:spring-boot|mvnw|gradlew)\b/i, label: "Spring" },
  { pattern: /\b(?:trunk|dioxus)\b/i, label: "Rust" },
  { pattern: /\b(?:caddy)\b/i, label: "Caddy" },
  { pattern: /\b(?:nginx)\b/i, label: "Nginx" },
  { pattern: /\b(?:http\.server|http-server|live-server|browser-sync|sirv)\b/i, label: "Static" },
];

const PACKAGE_MANAGER_DEV_RE =
  /(?:^|[/\\\s])(?:pnpm|npm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?(?:dev|start|preview|serve)(?:\s|$)/i;

const GENERIC_RUNTIMES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /^bun$/i, label: "Bun" },
  { pattern: /^deno$/i, label: "Deno" },
  { pattern: /^node(?:js)?$/i, label: "Node" },
  { pattern: /^python[\d.]*$/i, label: "Python" },
  { pattern: /^ruby[\d.]*$/i, label: "Ruby" },
  { pattern: /^php[\d.]*$/i, label: "PHP" },
  { pattern: /^go$/i, label: "Go" },
  { pattern: /^java$/i, label: "Java" },
  { pattern: /^cargo$/i, label: "Rust" },
];

export function normalizeProcessKey(name: string): string {
  return name
    .replace(/\\x20/giu, " ")
    .trim()
    .toLowerCase()
    .replace(/\.exe$/iu, "");
}

export function isRamulusSupervisorCommand(commandLine: string): boolean {
  if (!commandLine) return false;
  return RAMULUS_SUPERVISOR_CMD_PATTERNS.some((re) => re.test(commandLine));
}

export function detectDevServerFramework(
  processName: string,
  commandLine = "",
  headers?: { poweredBy?: string | null; server?: string | null },
): { framework: string | null; isKnownDevServer: boolean } {
  const haystack = `${processName} ${commandLine}`.trim();
  for (const item of SPECIFIC_FRAMEWORKS) {
    if (item.pattern.test(haystack)) {
      return { framework: item.label, isKnownDevServer: true };
    }
  }
  const powered = `${headers?.poweredBy ?? ""} ${headers?.server ?? ""}`.trim();
  if (powered) {
    if (/next\.js/i.test(powered)) return { framework: "Next.js", isKnownDevServer: true };
    if (/nuxt/i.test(powered)) return { framework: "Nuxt", isKnownDevServer: true };
    if (/express/i.test(powered)) return { framework: "Express", isKnownDevServer: true };
    if (/fastify/i.test(powered)) return { framework: "Fastify", isKnownDevServer: true };
    if (/hono/i.test(powered)) return { framework: "Hono", isKnownDevServer: true };
    if (/uvicorn/i.test(powered)) return { framework: "Uvicorn", isKnownDevServer: true };
    if (/werkzeug/i.test(powered)) return { framework: "Flask", isKnownDevServer: true };
    if (/vite/i.test(powered)) return { framework: "Vite", isKnownDevServer: true };
  }
  if (commandLine && PACKAGE_MANAGER_DEV_RE.test(commandLine)) {
    return { framework: "Dev Server", isKnownDevServer: true };
  }
  const key = normalizeProcessKey(processName);
  for (const item of GENERIC_RUNTIMES) {
    if (item.pattern.test(key)) {
      return { framework: item.label, isKnownDevServer: false };
    }
  }
  return { framework: null, isKnownDevServer: false };
}

export function shouldIgnoreDevServerCandidate(input: DevServerCandidateInput): boolean {
  if (input.excludedPorts?.has(input.port)) return true;
  if (input.excludedPids?.has(input.pid)) return true;
  const procKey = normalizeProcessKey(input.process);
  if (IGNORED_DEV_SERVER_PROCESSES.has(procKey)) return true;
  const cmd = (input.commandLine ?? "").trim();
  if (cmd && IGNORED_COMMAND_LINE_PATTERNS.some((re) => re.test(cmd))) {
    return true;
  }
  const cwd = (input.cwd ?? "").trim();
  if (cwd && !input.workspaceMatch) {
    const { isKnownDevServer } = detectDevServerFramework(input.process, cmd);
    if (!isKnownDevServer && BACKGROUND_DAEMON_CWD_PATTERNS.some((re) => re.test(cwd))) {
      return true;
    }
  }
  return false;
}

export function evaluateDevServerHttpProbe(params: {
  status: number;
  contentType: string;
  workspaceMatch: boolean;
  isKnownDevServer: boolean;
}): DevServerHttpProbeDecision {
  const ct = params.contentType.toLowerCase();
  const isHtml = ct.includes("text/html") || ct.includes("application/xhtml+xml");
  const isApiData = ct.includes("application/json") || ct.includes("+json") || ct.includes("text/plain");

  if (isHtml) {
    if (params.status >= 200 && params.status < 400) {
      return { accept: true, kind: "web" };
    }
    if ((params.status === 404 || params.status === 500) && params.workspaceMatch && params.isKnownDevServer) {
      return { accept: true, kind: "web" };
    }
    return { accept: false, kind: "web" };
  }

  if (isApiData && params.workspaceMatch && params.status >= 200 && params.status < 400) {
    return { accept: true, kind: "api" };
  }

  return { accept: false, kind: "web" };
}

export function parseLsofListening(output: string): ListeningSocketRow[] {
  const results: ListeningSocketRow[] = [];
  const seen = new Set<string>();
  let pid = 0;
  let proc = "";
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1).trim();
    if (tag === "p") {
      pid = Number.parseInt(value, 10) || 0;
      proc = "";
    } else if (tag === "c") {
      proc = value.replace(/\\x20/giu, " ");
    } else if (tag === "n" && pid > 0) {
      const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/u.exec(value);
      if (!match) continue;
      const rawHost = match[1] ?? "";
      const port = Number.parseInt(match[2] ?? "", 10);
      if (!Number.isInteger(port) || port < 80 || port > 65535) continue;
      const host =
        rawHost === "*" || rawHost === "0.0.0.0" || rawHost === "127.0.0.1"
          ? "127.0.0.1"
          : rawHost === "[::1]" || rawHost === "[::]"
            ? "[::1]"
            : rawHost === "localhost"
              ? "localhost"
              : null;
      if (!host) continue;
      const key = `${pid}:${host}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ pid, process: proc || "server", host, port, rawName: value });
    }
  }
  return results;
}

export function parseLsofCwd(output: string): Map<number, string> {
  const map = new Map<number, string>();
  let pid = 0;
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1).trim();
    if (tag === "p") pid = Number.parseInt(value, 10) || 0;
    else if (tag === "n" && pid > 0 && value) map.set(pid, value);
  }
  return map;
}

export function parsePsProcessTable(output: string): Map<number, ProcessMeta> {
  const map = new Map<number, ProcessMeta>();
  for (const rawLine of output.split(/\r?\n/u)) {
    const m = /^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\S.*)$/u.exec(rawLine);
    if (!m) continue;
    const pid = Number.parseInt(m[1] ?? "", 10);
    const ppid = Number.parseInt(m[2] ?? "", 10);
    const commandLine = (m[3] ?? "").trim();
    if (Number.isSafeInteger(pid) && pid > 0) {
      map.set(pid, { pid, ppid: Number.isSafeInteger(ppid) ? ppid : 0, commandLine });
    }
  }
  return map;
}

export function parseWindowsNetstatListening(
  stdout: string,
  processNames?: ReadonlyMap<number, string>,
): ListeningSocketRow[] {
  const results: ListeningSocketRow[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/u);
    if (parts.length < 5) continue;
    const proto = parts[0]?.toUpperCase();
    const localAddr = parts[1] ?? "";
    const state = parts[3]?.toUpperCase();
    const pid = Number.parseInt(parts[4] ?? "", 10);
    if (proto !== "TCP" || state !== "LISTENING" || !Number.isSafeInteger(pid) || pid <= 0) continue;
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/u.exec(localAddr);
    if (!match) continue;
    const rawHost = match[1] ?? "";
    const port = Number.parseInt(match[2] ?? "", 10);
    if (!Number.isInteger(port) || port < 80 || port > 65535) continue;
    const host =
      rawHost === "0.0.0.0" || rawHost === "*" || rawHost === "127.0.0.1"
        ? "127.0.0.1"
        : rawHost === "[::]" || rawHost === "::" || rawHost === "[::1]"
          ? "[::1]"
          : rawHost === "localhost"
            ? "localhost"
            : null;
    if (!host) continue;
    const key = `${pid}:${host}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      pid,
      process: processNames?.get(pid) || "process",
      host,
      port,
      rawName: localAddr,
    });
  }
  return results;
}

export function parseWindowsProcessJson(stdout: string): Map<number, ProcessMeta> {
  const map = new Map<number, ProcessMeta>();
  const trimmed = stdout.trim();
  if (!trimmed) return map;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const row = item as { ProcessId?: unknown; ParentProcessId?: unknown; Name?: unknown; CommandLine?: unknown };
      const pid = typeof row.ProcessId === "number" ? row.ProcessId : Number.parseInt(String(row.ProcessId ?? ""), 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      const ppidRaw =
        typeof row.ParentProcessId === "number"
          ? row.ParentProcessId
          : Number.parseInt(String(row.ParentProcessId ?? "0"), 10);
      const name = typeof row.Name === "string" && row.Name.trim() ? row.Name.trim() : "process";
      const commandLine = typeof row.CommandLine === "string" ? row.CommandLine.trim() : "";
      map.set(pid, {
        pid,
        ppid: Number.isSafeInteger(ppidRaw) && ppidRaw >= 0 ? ppidRaw : 0,
        name,
        commandLine,
      });
    }
  } catch {
    // Ignore malformed JSON from PowerShell.
  }
  return map;
}

export function parseWindowsTasklistCsv(stdout: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const match = /^"([^"]+)","(\d+)"/u.exec(line);
    if (!match) continue;
    const name = match[1]?.trim();
    const pid = Number.parseInt(match[2] ?? "", 10);
    if (name && Number.isSafeInteger(pid) && pid > 0) {
      map.set(pid, name);
    }
  }
  return map;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp|#x([0-9a-f]+)|#(\d+));/giu, (match, hex?: string, dec?: string) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      switch (match.toLowerCase()) {
        case "&amp;":
          return "&";
        case "&lt;":
          return "<";
        case "&gt;":
          return ">";
        case "&quot;":
          return '"';
        case "&#39;":
        case "&apos;":
          return "'";
        case "&nbsp;":
          return " ";
        default:
          return match;
      }
    })
    .trim();
}

function stripHtmlComments(input: string): string {
  let out = input;
  let searchFrom = 0;
  while (true) {
    const idx = out.indexOf("<!--", searchFrom);
    if (idx === -1) break;
    const end = out.indexOf("-->", idx + 4);
    if (end === -1) break;
    out = out.slice(0, idx) + out.slice(end + 3);
    searchFrom = Math.max(0, idx - 3);
  }
  return out;
}

export function extractHtmlHeadMeta(html: string, baseUrl: string): { title: string | null; favicon: string | null } {
  const withoutComments = stripHtmlComments(html);
  let forTitle = withoutComments;
  let prevTitle: string;
  do {
    prevTitle = forTitle;
    forTitle = forTitle.replace(/<(script|style|template|svg)\b[^>]*>[\s\S]*?<\/\1[^>]*>/giu, "");
  } while (forTitle !== prevTitle);
  const titleMatch = /<title\b[^>]*>([\s\S]{0,240}?)<\/title>/iu.exec(forTitle);
  const rawTitle = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].replace(/\s+/gu, " ")) : "";
  const title =
    rawTitle && !rawTitle.includes("-->") && !/<\/?title\b/iu.test(rawTitle) ? rawTitle.slice(0, 120) : null;

  let favicon: string | null = null;
  const linkRe = /<link\b[^>]*>/giu;
  for (const match of withoutComments.matchAll(linkRe)) {
    const tag = match[0];
    if (!/\brel\s*=\s*["'][^"']*icon[^"']*["']/iu.test(tag)) continue;
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/iu.exec(tag);
    const href = hrefMatch?.[1]?.trim();
    if (!href) continue;
    if (href.startsWith("data:image/")) {
      favicon = href;
      break;
    }
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        favicon = resolved.href;
        break;
      }
    } catch {
      // Ignore malformed icon URLs.
    }
  }
  return { title, favicon };
}

function normalizePosixPath(p: string): string {
  const unified = p.replace(/\\/gu, "/");
  let end = unified.length;
  while (end > 0 && unified.charCodeAt(end - 1) === 47) end--;
  return end === unified.length ? unified : unified.slice(0, end);
}

function isUninformativeFolder(dirPath: string): boolean {
  const norm = normalizePosixPath(dirPath);
  if (!norm || norm === "/") return true;
  // User home directory root (e.g. /Users/alice, /home/alice, C:/Users/alice)
  if (/^(?:[a-z]:)?\/(?:Users|home)\/[^/]+$/iu.test(norm)) return true;
  if (BACKGROUND_DAEMON_CWD_PATTERNS.some((re) => re.test(norm))) return true;
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  if (!base || base.startsWith(".")) return true;
  return false;
}

export function resolveDevServerPresentation(params: {
  htmlTitle: string | null;
  framework: string | null;
  process: string;
  cwd: string;
  workspacePath: string | null;
  workspaceMatch: boolean;
  port: number;
}): { title: string; projectName: string | null } {
  const cwdNorm = normalizePosixPath(params.cwd);
  const wsNorm = params.workspacePath ? normalizePosixPath(params.workspacePath) : null;

  let projectName: string | null = null;
  if (params.workspaceMatch && wsNorm && cwdNorm && cwdNorm.startsWith(`${wsNorm}/`)) {
    const rel = cwdNorm.slice(wsNorm.length + 1);
    const segs = rel.split("/").filter(Boolean);
    if (segs.length > 0) {
      projectName = segs.length > 2 ? segs.slice(-2).join("/") : segs.join("/");
    }
  } else if (!params.workspaceMatch && cwdNorm && !isUninformativeFolder(cwdNorm)) {
    const base = cwdNorm.slice(cwdNorm.lastIndexOf("/") + 1);
    if (base) projectName = base;
  }

  let title = params.htmlTitle?.trim() || "";
  if (!title) {
    if (projectName && params.framework) title = `${projectName} · ${params.framework}`;
    else if (params.framework) title = `${params.framework} :${params.port}`;
    else if (projectName) title = `${projectName} :${params.port}`;
    else title = `${params.process} :${params.port}`;
  }

  return { title, projectName };
}
