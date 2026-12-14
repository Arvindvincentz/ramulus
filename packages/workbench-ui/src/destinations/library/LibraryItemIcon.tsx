// Unified concentric icon tile for all Ramulus Library surfaces:
// Managed Rows, Market Cards, In-Your-Agents Rows, By-Agent Rows, Built-in Skills, Editors, and Plugins.
// Priority: frontmatter emoji -> curated Brand SVG -> Host-proxied site icon/favicon -> GitHub owner avatar -> semantic tinted icon.
import { isValidGitHubOwner, type LibraryEntry, parseGitHubUrlOrRef } from "@ramulus/core";
import { memo, useContext, useState } from "react";
import { Icon, type IconName } from "../../icons.tsx";
import { useGitHubAvatar } from "../../model/github-avatar.ts";
import { useSiteIcon } from "../../model/site-icon.ts";
import { ShellContext } from "../../shell/context.ts";
import { inferServiceBrand, ServiceBrandSvg } from "../../ui/ServiceBrandIcon.tsx";

export type LibraryItemIconKind = "skill" | "mcp" | "plugin" | "instruction" | "hook" | "profile" | "suite";

export type LibraryIconTone = "jade" | "sky" | "indigo" | "amber" | "rose" | "violet";

export interface LibraryItemIconProps {
  kind: LibraryItemIconKind;
  name?: string | null | undefined;
  title?: string | null | undefined;
  description?: string | null | undefined;
  iconUrl?: string | null | undefined;
  /** MCP remote URL. */
  url?: string | null | undefined;
  /** MCP stdio command or Hook command. */
  command?: string | null | undefined;
  /** MCP stdio args. */
  args?: readonly string[] | null | undefined;
  /** GitHub repository (`owner/repo` or `https://github.com/owner/repo`). */
  repo?: string | null | undefined;
  /** Homepage URL (e.g. `https://linear.app`). */
  homepage?: string | null | undefined;
  /** Explicit web domain (`linear.app`) or Ramulus SkillDomain (`worktree`, `spec`, ...). */
  domain?: string | null | undefined;
  tags?: readonly string[] | null | undefined;
  pluginBundle?: string | null | undefined;
  /** Optional single-grapheme emoji (e.g. from SKILL.md frontmatter). */
  emoji?: string | null | undefined;
  fallbackIcon?: IconName | undefined;
  /** Optional Host resource ID for multi-Host avatar routing. */
  resourceId?: string | undefined;
  size?: number | undefined;
  className?: string | undefined;
}

const LIBRARY_TONES: readonly LibraryIconTone[] = ["jade", "sky", "indigo", "amber", "rose", "violet"];

const IGNORED_SITE_DOMAINS = new Set([
  "github.com",
  "raw.githubusercontent.com",
  "gist.github.com",
  "githubusercontent.com",
  "npmjs.com",
  "registry.npmjs.org",
  "unpkg.com",
  "esm.sh",
  "jsr.io",
  "pypi.org",
  "files.pythonhosted.org",
  "skills.sh",
  "registry.modelcontextprotocol.io",
]);

const RESERVED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".localdomain"] as const;

const COMMON_DOMAIN_PREFIXES = ["mcp.", "api.", "connect.", "docs.", "app.", "www."] as const;

const SECOND_LEVEL_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "com.cn",
  "net.cn",
  "org.cn",
  "com.br",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "com.tw",
  "com.hk",
  "com.sg",
  "co.nz",
  "co.in",
  "com.mx",
  "co.za",
]);

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PUBLIC_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

function segmentGraphemes(text: string): string[] {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return [...seg.segment(text)].map((s) => s.segment);
  }
  return Array.from(text);
}

function normalizeSingleEmoji(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return null;
  // Reject URLs, icon names, and plain ASCII symbols/digits.
  if (/^[a-z0-9_.:/#-]+$/i.test(trimmed)) return null;
  const graphemes = segmentGraphemes(trimmed);
  if (graphemes.length !== 1) return null;
  const glyph = graphemes[0] ?? "";
  return EXTENDED_PICTOGRAPHIC_RE.test(glyph) ? glyph : null;
}

function isPublicHostname(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) return null;
  if (trimmed.includes("[") || trimmed.includes("]") || trimmed.includes(":") || /[\s/\\@?#]/.test(trimmed)) {
    return null;
  }
  const host = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  if (!host || host === "localhost" || host.includes("..")) return null;
  for (const suffix of RESERVED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return null;
  }
  const labels = host.split(".");
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1] ?? "";
  if (!PUBLIC_TLD_RE.test(tld)) return null;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
  }
  return host;
}

function stripDomainPrefixes(host: string): string {
  let current = host;
  for (let pass = 0; pass < 2; pass++) {
    let stripped = false;
    for (const prefix of COMMON_DOMAIN_PREFIXES) {
      if (!current.startsWith(prefix)) continue;
      const rest = current.slice(prefix.length);
      if (rest.includes(".") && !SECOND_LEVEL_PUBLIC_SUFFIXES.has(rest) && isPublicHostname(rest)) {
        current = rest;
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  return current;
}

function isIgnoredSiteHost(host: string): boolean {
  if (IGNORED_SITE_DOMAINS.has(host)) return true;
  if (host.endsWith(".github.com") || host.endsWith(".githubusercontent.com")) return true;
  if (host.endsWith(".npmjs.com") || host.endsWith(".pypi.org")) return true;
  return false;
}

function normalizeSafeHttpsIconUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== "443") return null;
    if (!isPublicHostname(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Extracts a validated GitHub owner login from `owner/repo`, `https://github.com/owner/repo`,
 * `https://raw.githubusercontent.com/owner/repo/...`, `git@github.com:owner/repo.git`, or `github:owner/repo`.
 * Returns `null` for plain words, local filesystem paths, non-GitHub hosts, or reserved GitHub routes.
 */
export function extractGitHubOwner(repoOrUrl?: string | null): string | null {
  const raw = repoOrUrl?.trim() ?? "";
  if (!raw || raw.length > 512) return null;

  // Reject local filesystem paths (`/Users/...`, `./foo`, `../foo`, `~/foo`, `C:\...`)
  if (/^(?:\/|\.\.?\/|~\/|[a-zA-Z]:\\)/.test(raw)) return null;

  // Handle raw.githubusercontent.com/<owner>/<repo>/...
  if (/^https?:\/\/raw\.githubusercontent\.com\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const parts = parsed.pathname.split("/").filter(Boolean);
      const owner = parts[0] ?? "";
      return parts.length >= 2 && isValidGitHubOwner(owner) ? owner : null;
    } catch {
      return null;
    }
  }

  // Strip optional `github:` prefix
  const withoutSchemePrefix = raw.replace(/^github:/i, "");

  // Normalize shorthand with @ref, #ref, :subpath, or extra /subpath segments (e.g. `anthropics/skills@main` or `anthropics/skills/pdf`)
  let candidate = withoutSchemePrefix;
  if (!/^(?:https?|ssh|git):\/\//i.test(candidate) && !/^[^@\s/:]+@[^:\s/]+:/i.test(candidate)) {
    const strippedRef = candidate.split(/[@#:]/, 1)[0] ?? candidate;
    const withoutHost = strippedRef.replace(/^(?:www\.)?github\.com\//i, "");
    if (!/^[a-z0-9.-]+\.[a-z]{2,}\//i.test(withoutHost)) {
      const parts = withoutHost.split("/").filter(Boolean);
      if (parts.length >= 2) {
        candidate = `${parts[0]}/${parts[1]}`;
      }
    }
  }

  const parsed = parseGitHubUrlOrRef(candidate, { requireRepoOrHost: true });
  return parsed?.owner && isValidGitHubOwner(parsed.owner) ? parsed.owner : null;
}

/**
 * Extracts a clean public site domain from an HTTPS URL or bare hostname,
 * stripping common API/MCP prefixes (`mcp.`, `api.`, `connect.`, `docs.`, `app.`, `www.`)
 * and ignoring generic code/package platforms (`github.com`, `npmjs.com`, `pypi.org`), localhost, and private/IP hosts.
 */
export function extractSiteDomain(urlOrHomepage?: string | null): string | null {
  const raw = urlOrHomepage?.trim() ?? "";
  if (!raw || raw.length > 2048) return null;

  let hostname: string | null = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:") return null;
      if (parsed.username || parsed.password) return null;
      hostname = isPublicHostname(parsed.hostname);
    } catch {
      return null;
    }
  } else {
    hostname = isPublicHostname(raw);
  }

  if (!hostname || isIgnoredSiteHost(hostname)) return null;
  const root = stripDomainPrefixes(hostname);
  if (isIgnoredSiteHost(root)) return null;
  return root;
}

/**
 * Reads an optional YAML frontmatter `emoji:` or `icon:` field from `SKILL.md` markdown text.
 * Returns the emoji only when it is a single valid emoji grapheme (rejecting icon names, URLs, and multi-char text).
 */
export function extractSkillEmoji(markdownText?: string | null): string | null {
  if (!markdownText) return null;
  const cleaned = markdownText.replace(/^\uFEFF/, "").trimStart();
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(cleaned);
  const frontmatter = fmMatch?.[1];
  if (!frontmatter) return null;

  const lines = frontmatter.split(/\r?\n/);
  let inMetadata = false;
  let emojiValue: string | null = null;
  let iconValue: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      inMetadata = /^metadata\s*:\s*$/.test(trimmed);
      const topMatch = /^(emoji|icon)\s*:\s*(.+)$/.exec(trimmed);
      if (topMatch) {
        const key = topMatch[1];
        const val = unquoteYamlScalar(topMatch[2] ?? "");
        if (key === "emoji" && !emojiValue) emojiValue = normalizeSingleEmoji(val);
        if (key === "icon" && !iconValue) iconValue = normalizeSingleEmoji(val);
      }
    } else if (inMetadata) {
      const nestedMatch = /^(emoji|icon)\s*:\s*(.+)$/.exec(trimmed);
      if (nestedMatch) {
        const key = nestedMatch[1];
        const val = unquoteYamlScalar(nestedMatch[2] ?? "");
        if (key === "emoji" && !emojiValue) emojiValue = normalizeSingleEmoji(val);
        if (key === "icon" && !iconValue) iconValue = normalizeSingleEmoji(val);
      }
    }
  }

  return emojiValue ?? iconValue;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  // Strip unquoted trailing inline comment (`🚀 # rocket`)
  const hashIdx = trimmed.indexOf(" #");
  return (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
}

/** Extracts all icon resolution signals cleanly from any persisted `LibraryEntry`. */
export function libraryEntryIconProps(entry: LibraryEntry): LibraryItemIconProps {
  const res = entry.resource;
  let description: string | undefined;
  let url: string | undefined;
  let command: string | undefined;
  let args: readonly string[] | undefined;
  let domain: string | undefined;
  let emoji: string | undefined;

  switch (res.kind) {
    case "skill":
      description = res.description;
      domain = res.domain;
      emoji = extractSkillEmoji(res.text) ?? undefined;
      break;
    case "mcp": {
      description = entry.note;
      const srv = res.server;
      if (srv.transport === "stdio") {
        command = srv.localOverride?.command ?? srv.command;
        args = srv.localOverride?.args ?? srv.args;
      } else {
        url = srv.url;
      }
      break;
    }
    case "hook":
      description = res.description ?? entry.note;
      command = res.command;
      break;
    case "instruction":
      description = entry.note;
      break;
    case "profile":
    case "suite":
      description = res.description;
      emoji = extractSkillEmoji(res.text) ?? undefined;
      break;
  }

  let repo: string | undefined;
  let homepage: string | undefined;
  const origin = entry.origin;
  if (origin) {
    switch (origin.kind) {
      case "github":
        repo = origin.repo;
        break;
      case "market":
        repo = origin.repo;
        homepage = origin.url;
        break;
      case "git":
        if (extractGitHubOwner(origin.url)) repo = origin.url;
        else homepage = origin.url;
        break;
      case "plugin":
        if (origin.source) {
          if (extractGitHubOwner(origin.source)) repo = origin.source;
          else homepage = origin.source;
        }
        break;
      default:
        break;
    }
  }
  if (!repo && entry.group && extractGitHubOwner(entry.group)) {
    repo = entry.group;
  }

  const pluginBundle = entry.pluginBundle ?? (origin?.kind === "plugin" ? origin.pluginName : undefined);

  return {
    kind: res.kind,
    name: res.name,
    ...(description ? { description } : {}),
    ...(url ? { url } : {}),
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(repo ? { repo } : {}),
    ...(homepage ? { homepage } : {}),
    ...(domain ? { domain } : {}),
    ...(pluginBundle ? { pluginBundle } : {}),
    ...(emoji ? { emoji } : {}),
  };
}

interface SemanticRule {
  tokens: readonly string[];
  icon: IconName;
  tone: LibraryIconTone;
}

const SKILL_DOMAIN_SEMANTICS: Readonly<Record<string, { icon: IconName; tone: LibraryIconTone }>> = {
  worktree: { icon: "branch", tone: "jade" },
  orchestration: { icon: "diagram", tone: "indigo" },
  plans: { icon: "calendarClock", tone: "amber" },
  spec: { icon: "spec", tone: "indigo" },
  genui: { icon: "palette", tone: "violet" },
  browser: { icon: "globe", tone: "sky" },
  computer: { icon: "monitor", tone: "sky" },
  companion: { icon: "companion", tone: "rose" },
  library: { icon: "suites", tone: "violet" },
  "workspace-ops": { icon: "term", tone: "jade" },
  help: { icon: "wiki", tone: "sky" },
  core: { icon: "sparkles", tone: "jade" },
};

const SEMANTIC_RULES: readonly SemanticRule[] = [
  {
    tokens: [
      "security",
      "audit",
      "auth",
      "oauth",
      "crypto",
      "vuln",
      "vulnerability",
      "secret",
      "vault",
      "permission",
      "pentest",
      "privacy",
      "compliance",
      "insecure",
    ],
    icon: "shield",
    tone: "rose",
  },
  {
    tokens: [
      "test",
      "tests",
      "testing",
      "qa",
      "e2e",
      "fuzz",
      "property",
      "vitest",
      "jest",
      "cypress",
      "verify",
      "verification",
      "acceptance",
      "assert",
      "coverage",
    ],
    icon: "checks",
    tone: "jade",
  },
  {
    tokens: [
      "sql",
      "db",
      "database",
      "databases",
      "schema",
      "migration",
      "migrations",
      "query",
      "warehouse",
      "orm",
      "nosql",
      "storage",
    ],
    icon: "server",
    tone: "indigo",
  },
  {
    tokens: [
      "ui",
      "ux",
      "design",
      "css",
      "theme",
      "themes",
      "style",
      "styling",
      "layout",
      "typography",
      "animation",
      "color",
      "icon",
      "icons",
      "svg",
      "frontend",
      "component",
      "canvas",
      "visual",
      "image",
      "imagegen",
      "mockup",
    ],
    icon: "palette",
    tone: "violet",
  },
  {
    tokens: [
      "git",
      "worktree",
      "branch",
      "commit",
      "pr",
      "release",
      "changelog",
      "ci",
      "cd",
      "deploy",
      "deployment",
      "pipeline",
      "devops",
    ],
    icon: "branch",
    tone: "amber",
  },
  {
    tokens: [
      "browser",
      "web",
      "http",
      "crawl",
      "scrape",
      "scraper",
      "fetch",
      "seo",
      "url",
      "dom",
      "html",
      "search",
      "website",
    ],
    icon: "globe",
    tone: "sky",
  },
  {
    tokens: [
      "terminal",
      "shell",
      "cli",
      "bash",
      "zsh",
      "ssh",
      "tmux",
      "pty",
      "script",
      "scripts",
      "ops",
      "sandbox",
      "sandboxes",
      "vm",
    ],
    icon: "term",
    tone: "jade",
  },
  {
    tokens: [
      "perf",
      "performance",
      "benchmark",
      "profile",
      "profiling",
      "optimize",
      "optimization",
      "latency",
      "memory",
      "cache",
      "speed",
      "fps",
    ],
    icon: "bolt",
    tone: "amber",
  },
  {
    tokens: [
      "chart",
      "charts",
      "data",
      "graph",
      "metrics",
      "telemetry",
      "analytics",
      "dashboard",
      "viz",
      "visualization",
      "diagram",
      "mermaid",
      "ml",
      "eval",
      "evals",
      "train",
      "training",
    ],
    icon: "diagram",
    tone: "indigo",
  },
  {
    tokens: [
      "audio",
      "voice",
      "speech",
      "tts",
      "stt",
      "sound",
      "music",
      "video",
      "media",
      "podcast",
      "record",
      "recording",
      "camera",
    ],
    icon: "volume",
    tone: "rose",
  },
  {
    tokens: [
      "doc",
      "docs",
      "documentation",
      "write",
      "writing",
      "prose",
      "blog",
      "copy",
      "translate",
      "i18n",
      "readme",
      "spec",
      "wiki",
      "notes",
      "knowledge",
      "summary",
      "article",
    ],
    icon: "article",
    tone: "sky",
  },
  {
    tokens: ["schedule", "cron", "plan", "plans", "calendar", "timer", "reminder", "alert", "notify", "notification"],
    icon: "calendarClock",
    tone: "amber",
  },
  {
    tokens: [
      "code",
      "refactor",
      "review",
      "debug",
      "debugger",
      "lint",
      "format",
      "api",
      "sdk",
      "module",
      "compiler",
      "ast",
      "protocol",
      "recovery",
    ],
    icon: "code",
    tone: "indigo",
  },
];

function tokenizeSemantic(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function deterministicLibraryTone(seed: string): LibraryIconTone {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return LIBRARY_TONES[(hash >>> 0) % LIBRARY_TONES.length] ?? "jade";
}

function matchSemanticTokens(text: string): { icon: IconName; tone: LibraryIconTone } | null {
  const tokens = tokenizeSemantic(text);
  if (tokens.length === 0) return null;
  const set = new Set(tokens);
  for (const rule of SEMANTIC_RULES) {
    if (rule.tokens.some((tok) => set.has(tok))) {
      return { icon: rule.icon, tone: rule.tone };
    }
  }
  return null;
}

/** Infers a domain-matched icon and OKLCH-compatible tone class for items without a known brand or remote icon. */
export function inferLibrarySemanticIcon(signals: {
  kind: LibraryItemIconKind;
  name?: string | null | undefined;
  title?: string | null | undefined;
  description?: string | null | undefined;
  domain?: string | null | undefined;
  tags?: readonly string[] | null | undefined;
  fallbackIcon?: IconName | undefined;
}): { icon: IconName; tone: LibraryIconTone } {
  const rawDomain = signals.domain?.trim().toLowerCase() ?? "";
  const domainMapped = rawDomain && !rawDomain.includes(".") ? SKILL_DOMAIN_SEMANTICS[rawDomain] : undefined;
  if (domainMapped) {
    return { icon: signals.fallbackIcon ?? domainMapped.icon, tone: domainMapped.tone };
  }

  // Prioritize primary identity (name, title, tags) before description so incidental description words do not hijack.
  const primaryText = [signals.name, signals.title, ...(signals.tags ?? [])].filter(Boolean).join(" ");
  const primaryHit = primaryText ? matchSemanticTokens(primaryText) : null;
  if (primaryHit) {
    return { icon: signals.fallbackIcon ?? primaryHit.icon, tone: primaryHit.tone };
  }

  if (signals.description) {
    const descHit = matchSemanticTokens(signals.description);
    if (descHit) {
      return { icon: signals.fallbackIcon ?? descHit.icon, tone: descHit.tone };
    }
  }

  const seed = signals.name || signals.title || signals.kind;
  switch (signals.kind) {
    case "skill":
      return { icon: signals.fallbackIcon ?? "sparkles", tone: deterministicLibraryTone(seed) };
    case "mcp":
      return { icon: signals.fallbackIcon ?? "server", tone: "sky" };
    case "plugin":
      return { icon: signals.fallbackIcon ?? "puzzle", tone: "violet" };
    case "instruction":
      return { icon: signals.fallbackIcon ?? "article", tone: "indigo" };
    case "hook":
      return { icon: signals.fallbackIcon ?? "bolt", tone: "amber" };
    case "profile":
      return { icon: signals.fallbackIcon ?? "agent", tone: "jade" };
    case "suite":
      return { icon: signals.fallbackIcon ?? "suites", tone: "violet" };
  }
}

export const LibraryItemIcon = memo(function LibraryItemIcon({
  kind,
  name,
  title,
  description,
  iconUrl,
  url,
  command,
  args,
  repo,
  homepage,
  domain,
  tags,
  pluginBundle,
  emoji,
  fallbackIcon,
  resourceId,
  size = 34,
  className = "",
}: LibraryItemIconProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const store = useContext(ShellContext)?.host ?? null;
  const hasHostSiteIcon = Boolean(store?.client.fetchSiteIcon);

  // 1. Explicit frontmatter emoji
  const resolvedEmoji = normalizeSingleEmoji(emoji);

  // 2. Curated crisp Brand SVG
  const brand = resolvedEmoji
    ? null
    : inferServiceBrand({
        name,
        title,
        url,
        command,
        args,
        repo,
        homepage,
        tags,
        pluginBundle,
      });

  // 3. Host-proxied real remote iconUrl or site domain favicon
  const safeIconUrl = !resolvedEmoji && !brand ? normalizeSafeHttpsIconUrl(iconUrl) : null;
  const siteDomain =
    !resolvedEmoji && !brand
      ? (extractSiteDomain(domain) ?? extractSiteDomain(url) ?? extractSiteDomain(homepage))
      : null;
  const wantsSiteIcon = Boolean(!resolvedEmoji && !brand && (safeIconUrl || siteDomain));
  const siteIcon = useSiteIcon(wantsSiteIcon ? { url: safeIconUrl, domain: siteDomain } : null, resourceId);

  const directFixtureIconUrl = !hasHostSiteIcon ? safeIconUrl : null;
  const siteImgUrl = siteIcon.url ?? directFixtureIconUrl;
  const showSiteImg = Boolean(wantsSiteIcon && siteImgUrl && failedUrl !== siteImgUrl);
  const waitingForSiteIcon = Boolean(wantsSiteIcon && hasHostSiteIcon && siteIcon.status === "loading");

  // 4. Host-proxied GitHub repo owner avatar
  const githubOwner =
    !resolvedEmoji && !brand && !showSiteImg && !waitingForSiteIcon
      ? (extractGitHubOwner(repo) ?? extractGitHubOwner(homepage) ?? extractGitHubOwner(url))
      : null;
  const gh = useGitHubAvatar(githubOwner, resourceId);
  const showGhAvatar = Boolean(githubOwner && gh.url && failedUrl !== gh.url);

  // 5. Semantic domain-tinted icon tile (also provides tone for emoji backdrop)
  const semantic = inferLibrarySemanticIcon({
    kind,
    name,
    title,
    description,
    domain,
    tags,
    fallbackIcon,
  });

  const innerImgSize = Math.max(16, Math.round(size * 0.6));
  const ghAvatarSize = Math.max(18, size - 6);

  if (resolvedEmoji) {
    return (
      <span
        className={`svc-brand-tile lib-item-icon is-emoji tone-${semantic.tone}${className ? ` ${className}` : ""}`}
        style={{ width: size, height: size }}
        data-source="emoji"
        data-tone={semantic.tone}
        data-kind={kind}
        aria-hidden="true"
      >
        <span className="lib-item-icon-emoji" style={{ fontSize: Math.round(size * 0.54), lineHeight: 1 }}>
          {resolvedEmoji}
        </span>
      </span>
    );
  }

  if (brand) {
    return (
      <span
        className={`svc-brand-tile lib-item-icon is-brand${className ? ` ${className}` : ""}`}
        style={{ width: size, height: size }}
        data-source="brand"
        data-brand={brand}
        data-kind={kind}
        aria-hidden="true"
      >
        <ServiceBrandSvg slug={brand} className="svc-brand-svg" />
      </span>
    );
  }

  if (showSiteImg && siteImgUrl) {
    return (
      <span
        className={`svc-brand-tile lib-item-icon is-brand is-site-img${className ? ` ${className}` : ""}`}
        style={{ width: size, height: size }}
        data-source="site"
        data-kind={kind}
        aria-hidden="true"
      >
        <img
          src={siteImgUrl}
          alt=""
          width={innerImgSize}
          height={innerImgSize}
          className="svc-brand-img lib-item-icon-img"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(siteImgUrl)}
        />
      </span>
    );
  }

  if (showGhAvatar && gh.url) {
    return (
      <span
        className={`svc-brand-tile lib-item-icon is-brand is-gh-avatar${className ? ` ${className}` : ""}`}
        style={{ width: size, height: size }}
        data-source="github"
        data-kind={kind}
        aria-hidden="true"
      >
        <img
          src={gh.url}
          alt=""
          width={ghAvatarSize}
          height={ghAvatarSize}
          className="lib-item-icon-gh"
          style={{
            width: ghAvatarSize,
            height: ghAvatarSize,
            borderRadius: "var(--radius-mark)",
            objectFit: "cover",
            border: "1px solid var(--hairline)",
            display: "block",
          }}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(gh.url)}
        />
      </span>
    );
  }

  return (
    <span
      className={`svc-brand-tile lib-item-icon is-semantic tone-${semantic.tone}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      data-source="semantic"
      data-tone={semantic.tone}
      data-kind={kind}
      aria-hidden="true"
    >
      <Icon name={semantic.icon} cls={size >= 40 ? "md" : "sm"} />
    </span>
  );
});
