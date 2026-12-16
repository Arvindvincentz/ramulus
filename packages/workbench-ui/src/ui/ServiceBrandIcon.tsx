// Shared brand SVG + Host-proxied site icon fallback for MCP servers, Connectors, Library items, and Marketplace cards.
import "../styles/connectors.css";
import { useContext, useState } from "react";
import { BrandMark, Icon, type IconName } from "../icons.tsx";
import { useSiteIcon } from "../model/site-icon.ts";
import { ShellContext } from "../shell/context.ts";

export type ServiceBrandSlug =
  | "composio"
  | "gmail"
  | "google-calendar"
  | "google-drive"
  | "google-docs"
  | "google-sheets"
  | "slack"
  | "github"
  | "gitlab"
  | "notion"
  | "linear"
  | "jira"
  | "figma"
  | "sentry"
  | "postgres"
  | "supabase"
  | "neon"
  | "vercel"
  | "stripe"
  | "cloudflare"
  | "posthog"
  | "asana"
  | "discord"
  | "hubspot"
  | "outlook"
  | "twitter"
  | "exa"
  | "brave-search"
  | "tavily"
  | "firecrawl"
  | "context7"
  | "deepwiki"
  | "huggingface"
  | "redis"
  | "sqlite"
  | "clickhouse"
  | "browser"
  // AI & Ecosystem
  | "anthropic"
  | "openai"
  | "google"
  | "ramulus"
  | "mcp"
  // Infra / Cloud / Data
  | "aws"
  | "docker"
  | "kubernetes"
  | "terraform"
  | "datadog"
  | "mongodb"
  | "mysql"
  | "prisma"
  | "drizzle"
  | "snowflake"
  | "bigquery"
  | "shopify"
  | "airtable"
  | "twilio"
  | "resend"
  | "algolia"
  | "pinecone"
  | "qdrant"
  | "upstash"
  | "railway"
  | "netlify"
  | "npm"
  | "pypi"
  | "git"
  // Frontend / Lang / Docs / Tools
  | "react"
  | "nextjs"
  | "vue"
  | "svelte"
  | "tailwind"
  | "typescript"
  | "python"
  | "rust"
  | "swift"
  | "go"
  | "expo"
  | "obsidian"
  | "confluence"
  | "trello"
  | "miro"
  | "zoom"
  | "telegram"
  | "youtube"
  | "spotify"
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "markdown"
  // Expanded SaaS, Cloud, Search, China & Dev Ecosystems
  | "salesforce"
  | "zendesk"
  | "intercom"
  | "dropbox"
  | "onedrive"
  | "teams"
  | "whatsapp"
  | "calendly"
  | "reddit"
  | "linkedin"
  | "mailchimp"
  | "bitbucket"
  | "canva"
  | "grafana"
  | "duckdb"
  | "jina"
  | "feishu"
  | "amap"
  | "paypal"
  | "webflow"
  | "square"
  | "apple"
  | "playwright"
  | "chrome"
  | "shadcn"
  | "arxiv"
  | "semgrep"
  | "render"
  | "loom";

export interface ServiceBrandSignals {
  name?: string | null | undefined;
  title?: string | null | undefined;
  url?: string | null | undefined;
  command?: string | null | undefined;
  args?: readonly string[] | null | undefined;
  repo?: string | null | undefined;
  homepage?: string | null | undefined;
  tags?: readonly string[] | null | undefined;
  pluginBundle?: string | null | undefined;
}

type MatchContext = "primary" | "endpoint" | "args" | "repo_name" | "repo_owner" | "tag" | "command";

const GENERIC_RUNNER_COMMANDS = new Set([
  "npx",
  "npm",
  "pnpm",
  "pnpx",
  "yarn",
  "bun",
  "bunx",
  "node",
  "nodejs",
  "deno",
  "uv",
  "uvx",
  "python",
  "python3",
  "pip",
  "pipx",
  "docker",
  "podman",
  "sh",
  "bash",
  "zsh",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
  "env",
  "go",
  "cargo",
  "ruby",
  "java",
  "dotnet",
  "git",
  "ssh",
]);

const GENERIC_COLLECTION_REPOS = new Set([
  "skills",
  "agent-skills",
  "claude-skills",
  "codex-skills",
  "awesome-skills",
  "awesome-mcp",
  "awesome-mcp-servers",
  "servers",
  "plugins",
  "prompts",
  "rules",
  "marketplace",
  "dotfiles",
]);

const GENERIC_HOST_PLATFORMS = new Set([
  "github.com",
  "www.github.com",
  "raw.githubusercontent.com",
  "gist.github.com",
  "gitlab.com",
  "www.gitlab.com",
  "npmjs.com",
  "www.npmjs.com",
  "registry.npmjs.org",
  "pypi.org",
  "www.pypi.org",
  "skills.sh",
  "registry.modelcontextprotocol.io",
  "localhost",
  "127.0.0.1",
]);

const EXPLICIT_MCP_PRIMARY = new Set([
  "mcp",
  "mcp builder",
  "mcp router",
  "mcp inspector",
  "mcp cli",
  "mcp sdk",
  "mcp server",
  "model context protocol",
  "modelcontextprotocol",
]);

function tokenize(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// Localized brand name matchers (never rendered as UI prose).
const BRAND_NAME_FEISHU_ZH = "\u98de\u4e66"; // 飞书
const BRAND_NAME_AMAP_ZH = "\u9ad8\u5fb7"; // 高德

function matchBrandInText(raw: string, ctx: MatchContext, looseNormalize = false): ServiceBrandSlug | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tokens = tokenize(trimmed);
  if (tokens.length === 0) {
    if (trimmed.includes(BRAND_NAME_FEISHU_ZH)) return "feishu";
    if (trimmed.includes(BRAND_NAME_AMAP_ZH)) return "amap";
    return null;
  }
  const set = new Set(tokens);
  const joined = tokens.join(" ");
  const padded = ` ${joined} `;
  const has = (...words: string[]) => words.some((w) => set.has(w));
  const hasPhrase = (...phrases: string[]) => phrases.some((p) => padded.includes(` ${p} `));
  const allowShortOrLang = ctx !== "repo_owner";

  // 1. Ramulus & Composio
  if (has("ramulus")) return "ramulus";
  if (has("composio")) return "composio";

  // 2. Specific Google Workspace / Cloud / Media / Browser products BEFORE generic `google`
  if (has("gmail", "googlemail")) return "gmail";
  if (
    has("googlecalendar", "gcalendar", "gcal") ||
    hasPhrase("google calendar") ||
    (looseNormalize && has("calendar"))
  ) {
    return "google-calendar";
  }
  if (has("googledrive", "gdrive") || hasPhrase("google drive") || (looseNormalize && has("drive"))) {
    return "google-drive";
  }
  if (has("googledocs", "gdocs") || hasPhrase("google docs")) return "google-docs";
  if (has("googlesheets", "gsheets") || hasPhrase("google sheets") || (looseNormalize && has("sheets"))) {
    return "google-sheets";
  }
  if (has("bigquery") || hasPhrase("big query")) return "bigquery";
  if (has("youtube") || hasPhrase("youtu be")) return "youtube";
  if (has("chrome", "chromedriver") || hasPhrase("chrome devtools", "google chrome")) return "chrome";

  // 3. Specific frameworks / VCS BEFORE generic parents (`nextjs` before `vercel`/`react`, `github`/`gitlab`/`bitbucket` before `git`)
  if (has("nextjs") || hasPhrase("next js")) return "nextjs";
  if (has("expo")) return "expo";
  if (has("github", "githubcopilot", "octocat")) return "github";
  if (has("gitlab")) return "gitlab";
  if (has("bitbucket")) return "bitbucket";

  // 4. AI ecosystems
  if (has("anthropic", "anthropics", "claude", "claudecode")) return "anthropic";
  if (has("openai", "codex", "chatgpt")) return "openai";
  if (has("google", "gemini", "gcp", "googlecloud", "googlecloudplatform", "googleapis")) return "google";

  // 5. SaaS, Productivity, Design, Communication, Search, Commerce
  if (has("slack")) return "slack";
  if (has("notion", "notionhq")) return "notion";
  if (has("linear") && !has("algebra", "regression")) return "linear";
  if (has("confluence")) return "confluence";
  if (has("trello")) return "trello";
  if (has("jira") || (has("atlassian") && !has("confluence", "trello", "bitbucket"))) return "jira";
  if (has("figma")) return "figma";
  if (has("canva")) return "canva";
  if (has("webflow")) return "webflow";
  if (has("miro")) return "miro";
  if (has("shadcn", "shadcnui") || hasPhrase("shadcn ui")) return "shadcn";
  if (has("sentry", "getsentry")) return "sentry";
  if (has("grafana")) return "grafana";
  if (has("semgrep")) return "semgrep";
  if (has("supabase")) return "supabase";
  if (has("neon", "neondb", "neondatabase")) return "neon";
  if (has("vercel")) return "vercel";
  if (has("netlify")) return "netlify";
  if (has("railway")) return "railway";
  if (
    has("rendercom") ||
    hasPhrase("render com", "render mcp", "render cloud", "render deploy", "render api") ||
    (ctx === "primary" && joined === "render") ||
    (ctx === "endpoint" && has("render") && has("com")) ||
    (looseNormalize && has("render"))
  ) {
    return "render";
  }
  if (has("stripe")) return "stripe";
  if (has("paypal")) return "paypal";
  if (
    has("squareup") ||
    hasPhrase("square mcp", "square api", "square payments", "square pos", "square commerce") ||
    (ctx === "primary" && joined === "square") ||
    (looseNormalize && has("square"))
  ) {
    return "square";
  }
  if (has("shopify")) return "shopify";
  if (has("cloudflare")) return "cloudflare";
  if (has("posthog")) return "posthog";
  if (has("datadog", "ddog")) return "datadog";
  if (has("asana")) return "asana";
  if (has("discord")) return "discord";
  if (has("telegram")) return "telegram";
  if (has("whatsapp") || hasPhrase("whats app")) return "whatsapp";
  if (has("zoom") && !hasPhrase("zoom in", "zoom out", "zoom pan", "viewport zoom")) return "zoom";
  if (has("loomhq") || (allowShortOrLang && has("loom"))) return "loom";
  if (has("calendly")) return "calendly";
  if (has("salesforce", "sfdc")) return "salesforce";
  if (has("zendesk")) return "zendesk";
  if (has("intercom")) return "intercom";
  if (has("hubspot")) return "hubspot";
  if (has("mailchimp")) return "mailchimp";
  if (has("airtable")) return "airtable";
  if (has("dropbox")) return "dropbox";
  if (has("onedrive") || hasPhrase("one drive")) return "onedrive";
  if (
    has("msteams", "microsoftteams") ||
    hasPhrase("microsoft teams", "ms teams", "teams mcp", "teams connector", "teams bot") ||
    (ctx === "primary" && joined === "teams") ||
    (ctx === "endpoint" && has("teams") && has("microsoft", "live", "office")) ||
    (looseNormalize && has("teams"))
  ) {
    return "teams";
  }
  if (has("twilio")) return "twilio";
  if (has("resend")) return "resend";
  if (has("outlook", "microsoft365", "office365")) return "outlook";
  if (has("reddit")) return "reddit";
  if (has("linkedin")) return "linkedin";
  if (has("apple")) return "apple";
  if (has("feishu", "lark", "larksuite", "feishubot") || trimmed.includes(BRAND_NAME_FEISHU_ZH)) return "feishu";
  if (has("amap", "gaode", "autonavi") || trimmed.includes(BRAND_NAME_AMAP_ZH)) return "amap";
  if (
    has("twitter", "xcom") ||
    (ctx === "primary" && (joined === "x" || hasPhrase("x api", "x mcp", "x twitter"))) ||
    (ctx === "endpoint" && (trimmed.toLowerCase() === "x.com" || hasPhrase("x com")))
  ) {
    return "twitter";
  }
  if (has("exa")) return "exa";
  if (has("brave", "bravesearch")) return "brave-search";
  if (has("tavily")) return "tavily";
  if (has("firecrawl")) return "firecrawl";
  if (has("jina", "jinaai")) return "jina";
  if (has("arxiv")) return "arxiv";
  if (has("context7")) return "context7";
  if (has("deepwiki")) return "deepwiki";
  if (has("huggingface") || (has("hugging") && has("face")) || (looseNormalize && has("hugging"))) {
    return "huggingface";
  }
  if (has("algolia")) return "algolia";
  if (has("pinecone")) return "pinecone";
  if (has("qdrant")) return "qdrant";
  if (has("upstash")) return "upstash";
  if (has("obsidian", "obsidianmd")) return "obsidian";
  if (has("spotify")) return "spotify";

  // 6. Databases & Data Infra
  if (has("snowflake")) return "snowflake";
  if (has("duckdb") || hasPhrase("duck db")) return "duckdb";
  if (has("postgres", "postgresql", "pgvector", "psql")) return "postgres";
  if (has("mysql", "mariadb")) return "mysql";
  if (has("mongodb", "mongo", "mongoose")) return "mongodb";
  if (has("prisma")) return "prisma";
  if (has("drizzle")) return "drizzle";
  if (has("redis", "valkey")) return "redis";
  if (has("sqlite", "sqlite3", "libsql", "turso")) return "sqlite";
  if (has("clickhouse")) return "clickhouse";

  // 7. Cloud / DevOps / Package Registries
  if (has("aws", "awslabs", "amazonaws", "bedrock", "dynamodb")) return "aws";
  if (has("docker", "dockerfile", "dockerhub") && ctx !== "command") return "docker";
  if (has("kubernetes", "k8s", "kubectl", "helm")) return "kubernetes";
  if (has("terraform", "opentofu", "hashicorp")) return "terraform";
  if (allowShortOrLang && has("npm", "npmjs") && ctx !== "command" && ctx !== "args") return "npm";
  if (allowShortOrLang && has("pypi")) return "pypi";

  // 8. Frontend / Languages / Formats / Tools (strict word-boundary tokens)
  if (allowShortOrLang) {
    if (has("playwright")) return "playwright";
    if (has("react", "reactjs", "reactnative")) return "react";
    if (has("vue", "vuejs", "nuxt", "nuxtjs")) return "vue";
    if (has("svelte", "sveltekit")) return "svelte";
    if (has("tailwind", "tailwindcss")) return "tailwind";
    if (has("typescript", "tsconfig")) return "typescript";
    if (has("python", "python3", "pytest", "pydantic", "fastapi", "django", "flask") && ctx !== "command") {
      return "python";
    }
    if (has("rust", "rustlang", "cargo", "crates")) return "rust";
    if (has("swift", "swiftui", "xcode", "swiftpm")) return "swift";
    if (
      has("golang") ||
      (has("go") &&
        (ctx === "primary" || ctx === "tag" || ctx === "repo_name") &&
        !hasPhrase("go to", "go back", "go forward", "go live", "on the go"))
    ) {
      return "go";
    }
    if (has("pdf", "pdfjs", "pypdf")) return "pdf";
    if (has("docx")) return "docx";
    if (has("xlsx", "excel")) return "xlsx";
    if (has("pptx", "powerpoint")) return "pptx";
    if (has("markdown", "mdx")) return "markdown";
    if (has("git") && ctx !== "command" && ctx !== "endpoint") return "git";
    if (has("sql")) return "postgres";
    if (has("browser", "puppeteer", "chromium", "selenium")) return "browser";
  }

  // 9. Explicit MCP-focused tools only (never hijack arbitrary `*-mcp` servers that belong to another site/org)
  if (ctx === "primary" && EXPLICIT_MCP_PRIMARY.has(joined)) {
    return "mcp";
  }

  return null;
}

function extractUrlBrandInput(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (GENERIC_HOST_PLATFORMS.has(host)) {
      // Do not match github.com / npmjs.com / pypi.org as brands merely from hosting URLs.
      const path = parsed.pathname.replace(/\.git$/i, "");
      if (
        host === "github.com" ||
        host.endsWith(".github.com") ||
        host === "gitlab.com" ||
        host.endsWith(".gitlab.com")
      ) {
        const parts = path.split("/").filter(Boolean);
        return parts[1] ?? null;
      }
      return null;
    }
    // Inspect non-platform host and path, stripping trailing .git
    return `${host} ${parsed.pathname.replace(/\.git$/i, "")}`;
  } catch {
    return null;
  }
}

function parseRepoParts(rawRepo: string): { owner: string | null; repoName: string | null } {
  const trimmed = rawRepo.trim().replace(/\.git$/i, "");
  if (!trimmed) return { owner: null, repoName: null };

  // Strip full URL or host prefix (github.com/owner/repo, git@github.com:owner/repo, etc.)
  let clean = trimmed;
  if (/^(?:https?|ssh|git):\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      const parts = parsed.pathname.split("/").filter(Boolean);
      return { owner: parts[0] ?? null, repoName: parts[1] ?? null };
    } catch {
      return { owner: null, repoName: null };
    }
  }
  const scp = /^[^@\s/:]+@[^:\s/]+:([^/\s?#]+)(?:\/([^/\s?#]+))?/.exec(clean);
  if (scp) {
    return { owner: scp[1] ?? null, repoName: scp[2] ?? null };
  }
  clean = clean.replace(/^(?:www\.)?(?:github|gitlab)\.com\//i, "").replace(/^github:/i, "");
  // Strip @ref / #ref / :subpath
  clean = clean.split(/[@#:]/, 1)[0] ?? clean;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length >= 2) {
    return { owner: parts[0]?.replace(/^@/, "") ?? null, repoName: parts[1] ?? null };
  }
  return { owner: null, repoName: parts[0] ?? null };
}

export function normalizeServiceBrand(raw?: string | null): ServiceBrandSlug | null {
  if (!raw) return null;
  return matchBrandInText(raw, "primary", true);
}

// Distribution & runtime channel tags that describe packaging, not service brand identity.
const CHANNEL_BRAND_TAGS = new Set([
  "npm",
  "github",
  "pypi",
  "docker",
  "python",
  "node",
  "nodejs",
  "typescript",
  "javascript",
  "stdio",
  "http",
  "sse",
  "remote",
  "local",
  "cli",
  "json",
  "mcp",
  "mcp-server",
]);

/**
 * Infers a curated ServiceBrandSlug from multi-field item signals in priority order:
 * primary (`name`, `title`) -> endpoints (`url`, `homepage`) -> invocation (`args`, `command`)
 * -> bundle & tags (`pluginBundle`, `tags`) -> repository (`repo`).
 * Uses strict word-boundary token matching to avoid false positives (e.g. `go` inside `google`/`mongo`).
 */
export function inferServiceBrand(signals: ServiceBrandSignals): ServiceBrandSlug | null {
  // 1. Primary identity: name & title
  if (signals.name) {
    const hit = matchBrandInText(signals.name, "primary");
    if (hit) return hit;
  }
  if (signals.title) {
    const hit = matchBrandInText(signals.title, "primary");
    if (hit) return hit;
  }

  // 2. Endpoint URL & homepage (ignoring generic code hosts like github.com / npmjs.com)
  for (const rawUrl of [signals.url, signals.homepage]) {
    if (!rawUrl) continue;
    const candidate = extractUrlBrandInput(rawUrl);
    if (!candidate) continue;
    const hit = matchBrandInText(candidate, "endpoint");
    if (hit) return hit;
  }

  // 3. MCP stdio args (e.g. `@supabase/mcp-server-supabase`, `ghcr.io/github/github-mcp-server`)
  if (signals.args?.length) {
    for (const arg of signals.args) {
      const trimmed = arg.trim();
      if (!trimmed || trimmed.startsWith("-")) continue;
      // Strip container registry / git shorthand prefixes so `github:owner/repo` doesn't falsely match `"github"`.
      const normalized = trimmed
        .replace(/^(?:ghcr\.io|docker\.io|gcr\.io|quay\.io|mcr\.microsoft\.com)\//i, "")
        .replace(/^(?:git\+)?https?:\/\/(?:www\.)?github\.com\//i, "")
        .replace(/^github:/i, "");
      if (GENERIC_RUNNER_COMMANDS.has(normalized.toLowerCase())) continue;
      const hit = matchBrandInText(normalized, "args");
      if (hit) return hit;
    }
  }

  // 4. Non-generic executable command (e.g. `linear-mcp`, `supabase-mcp`, skipping `npx`/`uvx`/`docker`/`node`)
  if (signals.command) {
    const bin = signals.command.trim().split(/[\\/]/).pop()?.toLowerCase() ?? "";
    if (bin && !GENERIC_RUNNER_COMMANDS.has(bin)) {
      const hit = matchBrandInText(bin, "command");
      if (hit) return hit;
    }
  }

  // 5. Plugin bundle & tags
  if (signals.pluginBundle) {
    const hit = matchBrandInText(signals.pluginBundle, "tag");
    if (hit) return hit;
  }
  if (signals.tags?.length) {
    for (const tag of signals.tags) {
      if (!tag) continue;
      if (CHANNEL_BRAND_TAGS.has(tag.trim().toLowerCase())) continue;
      const hit = matchBrandInText(tag, "tag");
      if (hit) return hit;
    }
  }

  // 6. Repository (check repo name first; only check owner when repo isn't a multi-topic skills collection)
  if (signals.repo) {
    const { owner, repoName } = parseRepoParts(signals.repo);
    if (repoName) {
      const hit = matchBrandInText(repoName, "repo_name");
      if (hit) return hit;
    }
    if (owner && (!repoName || !GENERIC_COLLECTION_REPOS.has(repoName.toLowerCase()))) {
      const hit = matchBrandInText(owner, "repo_owner");
      if (hit) return hit;
    }
  }

  return null;
}

export function ServiceBrandSvg({ slug, className = "svc-brand-svg" }: { slug: ServiceBrandSlug; className?: string }) {
  switch (slug) {
    case "ramulus":
      return <BrandMark className={className} />;
    case "composio":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="3" width="8" height="8" rx="2.6" fill="var(--brand-accent)" />
          <rect x="13" y="3" width="8" height="8" rx="4" fill="#5e6ad2" fillOpacity="0.88" />
          <rect x="3" y="13" width="8" height="8" rx="4" fill="#2eb67d" fillOpacity="0.88" />
          <rect x="13" y="13" width="8" height="8" rx="2.6" fill="#f59e0b" fillOpacity="0.9" />
          <circle cx="12" cy="12" r="2.2" fill="var(--raised, #fff)" />
        </svg>
      );
    case "anthropic":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M9.6 5.2 4.4 18.8h2.8l1.1-3h4.3l1.1 3h2.8L11.3 5.2H9.6Zm-.5 8.1 1.3-3.8 1.3 3.8H9.1Z"
            fill="#d97757"
          />
          <path d="M13.6 5.2 18.8 18.8h2.7L16.3 5.2h-2.7Z" fill="#d97757" fillOpacity="0.85" />
        </svg>
      );
    case "openai":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3.6a4.2 4.2 0 0 1 3.9 2.6 4.2 4.2 0 0 1 3.7 5.5 4.2 4.2 0 0 1-2.5 5.9 4.2 4.2 0 0 1-6.5 1.8 4.2 4.2 0 0 1-5.8-2.8 4.2 4.2 0 0 1 1.6-6.5A4.2 4.2 0 0 1 12 3.6Z" />
          <path d="M12 8.8 14.8 10.4v3.2L12 15.2l-2.8-1.6v-3.2L12 8.8Z" />
          <path d="M12 8.8V4.2M14.8 10.4l3.9-2.2M14.8 13.6l3.9 2.2M12 15.2v4.6M9.2 13.6l-3.9 2.2M9.2 10.4 5.3 8.2" />
        </svg>
      );
    case "google":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M20.2 12.2c0-.6-.1-1.2-.2-1.7H12v3.3h4.6a3.9 3.9 0 0 1-1.7 2.6v2.2h2.8a8.2 8.2 0 0 0 2.5-6.4Z"
            fill="#4285f4"
          />
          <path
            d="M12 20.6c2.3 0 4.2-.8 5.7-2l-2.8-2.2a5.2 5.2 0 0 1-7.7-2.7H4.3V16a8.6 8.6 0 0 0 7.7 4.6Z"
            fill="#34a853"
          />
          <path d="M7.2 13.7a5.1 5.1 0 0 1 0-3.4V8H4.3a8.6 8.6 0 0 0 0 7.9l2.9-2.2Z" fill="#fbbc04" />
          <path
            d="M12 6.8a4.7 4.7 0 0 1 3.3 1.3l2.5-2.5A8.3 8.3 0 0 0 12 3.4 8.6 8.6 0 0 0 4.3 8l2.9 2.3A5.1 5.1 0 0 1 12 6.8Z"
            fill="#ea4335"
          />
        </svg>
      );
    case "mcp":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M4.2 13.5 11 6.7a2.8 2.8 0 0 1 4 4L9.2 16.5" />
          <path d="M7.2 16.5 14 9.7a2.8 2.8 0 0 1 4 4l-5.8 5.8" />
          <path d="m14.8 16.8 3 3" />
        </svg>
      );
    case "gmail":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M4 7.5v9.8A1.7 1.7 0 0 0 5.7 19h1.8V11.2L4 7.5Z" fill="#4285f4" />
          <path d="M20 7.5v9.8a1.7 1.7 0 0 1-1.7 1.7h-1.8V11.2L20 7.5Z" fill="#34a853" />
          <path d="M16.5 11.2V6.3L12 9.7 7.5 6.3v4.9L12 14.5l4.5-3.3Z" fill="#ea4335" />
          <path d="M4 7.5a2 2 0 0 1 3.2-1.6l.3.4v4.9L4 7.5Z" fill="#c5221f" />
          <path d="M20 7.5a2 2 0 0 0-3.2-1.6l-.3.4v4.9L20 7.5Z" fill="#fbbc04" />
        </svg>
      );
    case "google-calendar":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="4.5" width="17" height="16" rx="3.5" stroke="#4285f4" strokeWidth="1.8" />
          <path d="M3.5 9h17" stroke="#4285f4" strokeWidth="1.6" />
          <path d="M8 3.2v2.6M16 3.2v2.6" stroke="#34a853" strokeWidth="1.8" strokeLinecap="round" />
          <text
            x="12"
            y="16.5"
            textAnchor="middle"
            fontSize="7.2"
            fontWeight="700"
            fill="currentColor"
            fontFamily="var(--font-sans)"
          >
            31
          </text>
        </svg>
      );
    case "google-drive":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M9 4.5h6l5.2 9h-6L9 4.5Z" fill="#fbbc04" fillOpacity="0.92" />
          <path d="M3.8 13.5 9 4.5l3 5.2-5.2 9-3-5.2Z" fill="#34a853" fillOpacity="0.92" />
          <path d="M6.8 18.7h10.4l3-5.2H9.8l-3 5.2Z" fill="#4285f4" fillOpacity="0.92" />
        </svg>
      );
    case "google-docs":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M6 3.5h8.2L19 8.3v11.2A1.5 1.5 0 0 1 17.5 21h-11A1.5 1.5 0 0 1 5 19.5v-14.5A1.5 1.5 0 0 1 6.5 3.5Z"
            fill="#4285f4"
            fillOpacity="0.16"
            stroke="#4285f4"
            strokeWidth="1.7"
          />
          <path d="M8.5 11.5h7M8.5 14.5h7M8.5 17.5h4.5" stroke="#4285f4" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "google-sheets":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect
            x="4.5"
            y="3.5"
            width="15"
            height="17"
            rx="2.4"
            fill="#34a853"
            fillOpacity="0.16"
            stroke="#34a853"
            strokeWidth="1.7"
          />
          <path d="M4.5 9.5h15M4.5 14.5h15M10.5 9.5v11" stroke="#34a853" strokeWidth="1.6" />
        </svg>
      );
    case "slack":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          strokeWidth="2.3"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M9.5 4.5v5a1.5 1.5 0 0 1-3 0v-5a1.5 1.5 0 0 1 3 0ZM4.5 9.5h2" stroke="#36c5f0" />
          <path d="M19.5 9.5h-5a1.5 1.5 0 0 1 0-3h5a1.5 1.5 0 0 1 0 3ZM14.5 4.5v2" stroke="#2eb67d" />
          <path d="M14.5 19.5v-5a1.5 1.5 0 0 1 3 0v5a1.5 1.5 0 0 1-3 0ZM19.5 14.5h-2" stroke="#ecb22e" />
          <path d="M4.5 14.5h5a1.5 1.5 0 0 1 0 3h-5a1.5 1.5 0 0 1 0-3ZM9.5 19.5v-2" stroke="#e01e5a" />
        </svg>
      );
    case "github":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2C6.48 2 2 6.58 2 12.24c0 4.52 2.86 8.36 6.84 9.71.5.09.68-.22.68-.49 0-.24-.01-.88-.01-1.73-2.78.62-3.37-1.38-3.37-1.38-.46-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.62.07-.62 1 .07 1.53 1.06 1.53 1.06.89 1.56 2.34 1.11 2.91.85.09-.66.35-1.11.63-1.37-2.22-.26-4.55-1.14-4.55-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05A9.3 9.3 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9 0 1.37-.01 2.47-.01 2.81 0 .27.18.59.69.49A10.22 10.22 0 0 0 22 12.24C22 6.58 17.52 2 12 2Z" />
        </svg>
      );
    case "gitlab":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 20.2 3.5 14l2.3-9.2 2.7 6.8h7l2.7-6.8 2.3 9.2L12 20.2Z" fill="#fc6d26" fillOpacity="0.9" />
          <path d="M12 20.2 8.5 11.6h7L12 20.2Z" fill="#e24329" />
        </svg>
      );
    case "notion":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5.5 5.2 15.8 4l3.2 2.2v12.4L8.2 20 5 17.6V5.2Z" />
          <path d="M9.5 16.5V9.2l4.8 6.8V8.8" />
        </svg>
      );
    case "linear":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" stroke="#5e6ad2" strokeWidth="2" />
          <path
            d="M5.2 14.8 9.2 18.8M4.3 11.4l8.3 8.3M6.3 7.7l10 10"
            stroke="#5e6ad2"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      );
    case "jira":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12.2 3.5 20 11.3a1 1 0 0 1 0 1.4l-7.8 7.8-3.6-3.6 4.9-4.9-4.9-4.9 3.6-3.6Z" fill="#2684ff" />
          <path d="M8.6 7.1 4 11.7a.9.9 0 0 0 0 1.2l4.6 4.6 3.2-3.2-2.6-2.6 2.6-2.6-3.2-2Z" fill="#0052cc" />
        </svg>
      );
    case "figma":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M8.5 3.5H12v5H8.5a2.5 2.5 0 0 1 0-5Z" fill="#f24e1e" />
          <path d="M12 3.5h3.5a2.5 2.5 0 0 1 0 5H12v-5Z" fill="#ff7262" />
          <path d="M8.5 8.5H12v5H8.5a2.5 2.5 0 0 1 0-5Z" fill="#a259ff" />
          <circle cx="14.5" cy="11" r="2.5" fill="#1abcfe" />
          <path d="M8.5 13.5H12V16a2.5 2.5 0 1 1-3.5-2.5Z" fill="#0acf83" />
        </svg>
      );
    case "sentry":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#6c5fc7"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 4.5 4.5 17.5h3.2a6.4 6.4 0 0 1 4.3-5.2" />
          <path d="M12 4.5 19.5 17.5h-4.6a8.6 8.6 0 0 0-5.4-7.2" />
          <circle cx="12" cy="17.5" r="1.3" fill="#6c5fc7" stroke="none" />
        </svg>
      );
    case "supabase":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M13.2 3.2 5.4 13.6h6.4l-.8 7.2 7.8-10.4h-6.4l.8-7.2Z"
            fill="#3ecf8e"
            stroke="#249361"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "neon":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="4" stroke="#00e599" strokeWidth="2" />
          <path d="M9 15.5V8.5l6 7V8.5" stroke="#00c484" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "vercel":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 4.2 20.6 19H3.4L12 4.2Z" />
        </svg>
      );
    case "stripe":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" fill="#635bff" />
          <path
            d="M14.8 9.4c-.7-.4-1.5-.6-2.3-.6-1.2 0-1.9.5-1.9 1.2 0 1.8 4.6 1.2 4.6 4.4 0 2-1.5 3.1-3.8 3.1-1.2 0-2.3-.3-3.1-.8l.5-1.9c.8.5 1.7.8 2.6.8 1.1 0 1.8-.4 1.8-1.1 0-1.7-4.6-1.2-4.6-4.4 0-1.9 1.5-3.1 3.7-3.1 1 0 2 .2 2.9.7l-.4 1.7Z"
            fill="#fff"
          />
        </svg>
      );
    case "cloudflare":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M7.2 17.5h10.2a3.3 3.3 0 0 0 .5-6.5A4.8 4.8 0 0 0 8.8 9a3.8 3.8 0 0 0-1.6 8.5Z"
            fill="#f38020"
            fillOpacity="0.9"
          />
          <path d="M15.8 17.5h3.2a2.2 2.2 0 0 0 .2-4.3 3.2 3.2 0 0 0-3.4 4.3Z" fill="#faae40" />
        </svg>
      );
    case "posthog":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="13" width="3.5" height="6.5" rx="1.2" fill="#1d4aff" />
          <rect x="10.2" y="9" width="3.5" height="10.5" rx="1.2" fill="#f54e00" />
          <rect x="16.4" y="5" width="3.5" height="14.5" rx="1.2" fill="#f9bd2b" />
        </svg>
      );
    case "asana":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="7.5" r="3.4" fill="#f06a6a" />
          <circle cx="7.4" cy="15.5" r="3.4" fill="#f06a6a" />
          <circle cx="16.6" cy="15.5" r="3.4" fill="#f06a6a" />
        </svg>
      );
    case "discord":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M18.6 6.2a14 14 0 0 0-3.5-1.1l-.5 1a12.5 12.5 0 0 0-5.2 0l-.5-1A14 14 0 0 0 5.4 6.2C3.3 9.4 2.7 12.6 3 15.7a14.2 14.2 0 0 0 4.3 2.2l.9-1.4c-.5-.2-1-.4-1.5-.7l.4-.3a10 10 0 0 0 9.8 0l.4.3c-.5.3-1 .5-1.5.7l.9 1.4a14.2 14.2 0 0 0 4.3-2.2c.4-3.6-.6-6.7-2.4-9.5Z"
            fill="#5865f2"
          />
          <circle cx="9.2" cy="12.5" r="1.4" fill="#fff" />
          <circle cx="14.8" cy="12.5" r="1.4" fill="#fff" />
        </svg>
      );
    case "hubspot":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#ff7a59"
          strokeWidth="1.9"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <circle cx="14" cy="12" r="3.5" />
          <circle cx="14" cy="5" r="1.5" fill="#ff7a59" stroke="none" />
          <circle cx="6.5" cy="16.5" r="2" fill="#ff7a59" stroke="none" />
          <circle cx="19" cy="17.5" r="1.5" fill="#ff7a59" stroke="none" />
          <path d="M14 6.5v2M11 14l-3.2 1.8M16.5 14.5 18 16.5" />
        </svg>
      );
    case "outlook":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect
            x="3.5"
            y="5.5"
            width="17"
            height="13"
            rx="2.6"
            fill="#0078d4"
            fillOpacity="0.16"
            stroke="#0078d4"
            strokeWidth="1.8"
          />
          <path
            d="M4.2 7.2 12 12.8l7.8-5.6"
            stroke="#0078d4"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "twitter":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M17.5 4.2h2.7l-5.9 6.7 6.9 9h-5.4l-4.2-5.5-4.9 5.5H4l6.3-7.2L3.6 4.2h5.5l3.8 5 4.6-5Zm-.9 14.1h1.5L8.2 5.7H6.6l10 12.6Z" />
        </svg>
      );
    case "postgres":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#336791"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <ellipse cx="12" cy="6.5" rx="6.5" ry="2.6" />
          <path d="M5.5 6.5v11c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6v-11" />
          <path d="M5.5 12c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6" />
        </svg>
      );
    case "sqlite":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#0284c7"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <ellipse cx="12" cy="6.5" rx="6.5" ry="2.5" fill="#0284c7" fillOpacity="0.16" />
          <path d="M5.5 6.5v11c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-11" />
          <path d="M9.5 12.5 12 15l3.5-4" />
        </svg>
      );
    case "redis":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 4.2 20 8l-8 3.8L4 8l8-3.8Z" fill="#dc382d" />
          <path
            d="m4 12.2 8 3.8 8-3.8"
            stroke="#dc382d"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="m4 16.2 8 3.8 8-3.8"
            stroke="#dc382d"
            strokeOpacity="0.72"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "clickhouse":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="4.5" width="2.5" height="15" rx="1" fill="#ef4444" />
          <rect x="8.5" y="4.5" width="2.5" height="15" rx="1" fill="#f59e0b" />
          <rect x="13" y="4.5" width="2.5" height="15" rx="1" fill="#f59e0b" />
          <rect x="17.5" y="9.5" width="2.5" height="5" rx="1" fill="#f59e0b" />
        </svg>
      );
    case "mongodb":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3.2c2.9 3.4 4.8 6.5 4.8 9.8 0 3.1-1.8 5.2-4.8 6.8-3-1.6-4.8-3.7-4.8-6.8 0-3.3 1.9-6.4 4.8-9.8Z"
            fill="#10aa50"
            fillOpacity="0.9"
          />
          <path d="M12 6.5v14.3" stroke="#0b6b32" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case "mysql":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <ellipse cx="12" cy="6.5" rx="6.5" ry="2.5" stroke="#00758f" strokeWidth="1.8" />
          <path d="M5.5 6.5v11c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-11" stroke="#00758f" strokeWidth="1.8" />
          <path d="M5.5 12c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5" stroke="#f29111" strokeWidth="1.9" />
        </svg>
      );
    case "prisma":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M11.4 3.5 4.5 16.5l5.1 4 9.9-2.8L11.4 3.5Z" />
          <path d="M11.4 3.5 9.6 20.5" stroke="#2d9cdb" />
        </svg>
      );
    case "drizzle":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#65a30d"
          strokeWidth="2.4"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M6.5 14.5 10 8.5M10.5 16.5 14 10.5M14.5 13.5 17.5 8.5M7 18.5l2-3.2" />
        </svg>
      );
    case "snowflake":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#29b5e8"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9" />
          <path d="M9.8 5.2 12 7.2l2.2-2M9.8 18.8 12 16.8l2.2 2M5.5 10.8 7.8 9.6 7 7M18.5 13.2l-2.3 1.2.8 2.6" />
        </svg>
      );
    case "bigquery":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="11" cy="11" r="7" stroke="#4285f4" strokeWidth="1.9" />
          <path d="m16.2 16.2 3.8 3.8" stroke="#4285f4" strokeWidth="2.1" strokeLinecap="round" />
          <rect x="7.8" y="11" width="1.8" height="3.5" rx="0.6" fill="#4285f4" />
          <rect x="10.4" y="8.2" width="1.8" height="6.3" rx="0.6" fill="#34a853" />
          <rect x="13" y="9.8" width="1.8" height="4.7" rx="0.6" fill="#4285f4" />
        </svg>
      );
    case "aws":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 4.2 18 7.4v5.2l-6 3.2-6-3.2V7.4L12 4.2Z"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path d="M12 10.6v5.2M6 7.4l6 3.2 6-3.2" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.65" />
          <path d="M5 17.6c3.8 2.6 10.2 2.6 14 0" stroke="#ff9900" strokeWidth="2" strokeLinecap="round" />
          <path
            d="m17.3 16.8 2.2.4-.7 2.1"
            stroke="#ff9900"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "docker":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="6" y="9" width="2.8" height="2.6" rx="0.5" fill="#2496ed" />
          <rect x="9.6" y="9" width="2.8" height="2.6" rx="0.5" fill="#2496ed" />
          <rect x="13.2" y="9" width="2.8" height="2.6" rx="0.5" fill="#2496ed" />
          <rect x="9.6" y="5.7" width="2.8" height="2.6" rx="0.5" fill="#2496ed" />
          <rect x="13.2" y="5.7" width="2.8" height="2.6" rx="0.5" fill="#2496ed" />
          <path
            d="M3.5 13.2h14.4c1.3 0 2.3-.5 2.9-1.4.4.8.4 1.9-.2 2.8-1 1.7-3.4 3.9-7.6 3.9-5.5 0-9.5-2.1-9.5-5.3Z"
            fill="#2496ed"
            fillOpacity="0.92"
          />
        </svg>
      );
    case "kubernetes":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#326ce5"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="7.2" />
          <circle cx="12" cy="12" r="2.2" fill="#326ce5" stroke="none" />
          <path d="M12 2.8v6.8M12 14.4v6.8M4.6 7.8l5.3 3M14.1 13.2l5.3 3M19.4 7.8l-5.3 3M9.9 13.2l-5.3 3" />
        </svg>
      );
    case "terraform":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M4.2 4.5 9.2 7.4v5.5L4.2 10V4.5Z" fill="#7b42bc" />
          <path d="M10.1 7.9 15.1 10.8v5.5l-5-2.9V7.9Z" fill="#7b42bc" />
          <path d="M10.1 14.5 15.1 17.4v3.4l-5-2.9v-3.4Z" fill="#5c4ee5" />
          <path d="M19.8 8.2 15.9 10.5v5.5l3.9-2.3V8.2Z" fill="#5c4ee5" fillOpacity="0.88" />
        </svg>
      );
    case "datadog":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" fill="#632ca6" />
          <path
            d="M6.8 13.2h2.4l1.5-4.4 2.3 6.8 1.7-3.4h2.5"
            stroke="#fff"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "shopify":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6.2 7.8 17.8 7.8l1.2 11.4a1.6 1.6 0 0 1-1.6 1.8H6.6A1.6 1.6 0 0 1 5 19.2L6.2 7.8Z" fill="#7ab55c" />
          <path d="M9.2 7.8V6.3a2.8 2.8 0 0 1 5.6 0v1.5" stroke="#5e8e3e" strokeWidth="1.8" strokeLinecap="round" />
          <path
            d="M13.8 11.4c-.6-.4-1.4-.5-2-.2-.7.3-.8 1.2-.1 1.6l1.4.7c.9.5.9 1.8-.1 2.2-.8.3-1.8.2-2.6-.3"
            stroke="#fff"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      );
    case "airtable":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 4 4.5 7.4 12 10.8l7.5-3.4L12 4Z" fill="#fcb400" />
          <path d="M12.8 12.1v7.5l7.2-3.4V8.8l-7.2 3.3Z" fill="#18bfff" />
          <path d="M11.2 12.1 4 8.8v7.4l7.2 3.4v-7.5Z" fill="#f82b60" />
        </svg>
      );
    case "twilio":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.2" stroke="#f22f46" strokeWidth="2.1" />
          <circle cx="9.6" cy="9.6" r="1.45" fill="#f22f46" />
          <circle cx="14.4" cy="9.6" r="1.45" fill="#f22f46" />
          <circle cx="9.6" cy="14.4" r="1.45" fill="#f22f46" />
          <circle cx="14.4" cy="14.4" r="1.45" fill="#f22f46" />
        </svg>
      );
    case "resend":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M7.5 18.5v-13h5.2a3.6 3.6 0 0 1 0 7.2H7.5" />
          <path d="m12.8 12.7 4.2 5.8" />
        </svg>
      );
    case "algolia":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12.5" r="7.5" stroke="#2563eb" strokeWidth="2" />
          <path d="M10 3.2h4M12 12.5l3.2-3.2" stroke="#2563eb" strokeWidth="2" strokeLinecap="round" />
          <circle cx="12" cy="12.5" r="1.5" fill="#2563eb" />
        </svg>
      );
    case "pinecone":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#0d9488"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3.5 18.5 12 12 20.5 5.5 12 12 3.5Z" fill="#14b8a6" fillOpacity="0.16" />
          <path d="M8.5 8.5 15.5 15.5M15.5 8.5 8.5 15.5" />
        </svg>
      );
    case "qdrant":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3.5 19.2 7.6v8.8L12 20.5l-7.2-4.1V7.6L12 3.5Z"
            fill="#dc244c"
            fillOpacity="0.18"
            stroke="#dc244c"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="2.7" stroke="#dc244c" strokeWidth="1.9" />
          <path d="m14.2 14.2 3.4 3.4" stroke="#dc244c" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
    case "upstash":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#10b981"
          strokeWidth="2.1"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M5 17.5a7 7 0 0 1 14 0" />
          <path d="M8.5 17.5a3.5 3.5 0 0 1 7 0" />
          <path d="M12 6.5v3.5" />
        </svg>
      );
    case "railway":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.4" stroke="currentColor" strokeWidth="1.8" />
          <path
            d="M7 13.2h10.2c0-2.5-1.8-4.2-4.4-4.2H8.8"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <path d="M6.5 16h11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case "netlify":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect
            x="12"
            y="3.2"
            width="12.4"
            height="12.4"
            rx="2.4"
            transform="rotate(45 12 3.2)"
            fill="#00c7b7"
            fillOpacity="0.2"
            stroke="#00a89b"
            strokeWidth="1.8"
          />
          <path d="M8 12h8M12 8v8" stroke="#00a89b" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case "npm":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="3.4" fill="#cb3837" />
          <path d="M7.5 16.8V7.2h9v9.6h-2.5V9.7h-2v7.1H7.5Z" fill="#fff" />
        </svg>
      );
    case "pypi":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3.8 19 7.6 12 11.4 5 7.6 12 3.8Z" fill="#ffd343" />
          <path d="M5 7.6v8.2l7 4.2v-8.6L5 7.6Z" fill="#3775a9" />
          <path d="M19 7.6v8.2l-7 4.2v-8.6l7-3.8Z" fill="#2b5b84" />
        </svg>
      );
    case "git":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="12" y="3" width="12.7" height="12.7" rx="2.6" transform="rotate(45 12 3)" fill="#f05032" />
          <path d="M9.6 7.4 14.4 12.2M12 9.8v4.8" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" />
          <circle cx="12" cy="9.8" r="1.35" fill="#fff" />
          <circle cx="12" cy="15.2" r="1.35" fill="#fff" />
          <circle cx="15" cy="12.6" r="1.35" fill="#fff" />
        </svg>
      );
    case "react":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#06b6d4"
          strokeWidth="1.55"
          aria-hidden="true"
        >
          <ellipse cx="12" cy="12" rx="8.6" ry="3.4" />
          <ellipse cx="12" cy="12" rx="8.6" ry="3.4" transform="rotate(60 12 12)" />
          <ellipse cx="12" cy="12" rx="8.6" ry="3.4" transform="rotate(120 12 12)" />
          <circle cx="12" cy="12" r="1.65" fill="#06b6d4" stroke="none" />
        </svg>
      );
    case "nextjs":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.6" stroke="currentColor" strokeWidth="1.8" />
          <path
            d="M8.8 16.2V8.2l7.6 9.8M15.2 8.2v5.2"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "vue":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3.5 5.2h3.8L12 13.6l4.7-8.4h3.8L12 19.6 3.5 5.2Z" fill="#42b883" />
          <path d="M7.3 5.2h2.8L12 8.8l1.9-3.6h2.8L12 13.6 7.3 5.2Z" fill="#1f6f54" />
        </svg>
      );
    case "svelte":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M16.8 6.4c-1.4-2-4.2-2.5-6.2-1.2L7 7.5c-1.8 1.2-2.4 3.6-1.3 5.4.4.6.9 1.1 1.5 1.4-.5 1.4-.2 3 .8 4.2 1.5 1.9 4.2 2.3 6.2 1l3.6-2.3c1.8-1.2 2.4-3.6 1.3-5.4-.4-.6-.9-1.1-1.5-1.4.5-1.4.2-3-.8-4Z"
            stroke="#ff3e00"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path d="M9.6 11.2 14.4 8.4M9.6 15.6l4.8-2.8" stroke="#ff3e00" strokeWidth="1.9" strokeLinecap="round" />
        </svg>
      );
    case "tailwind":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M7.2 10.6c.7-2.6 2.3-3.9 4.8-3.9 2.9 0 3.7 2.1 5.1 2.5 1.1.3 2.1-.1 2.9-1.3-.7 2.6-2.3 3.9-4.8 3.9-2.9 0-3.7-2.1-5.1-2.5-1.1-.3-2.1.1-2.9 1.3Z"
            fill="#38bdf8"
          />
          <path
            d="M4 15.8c.7-2.6 2.3-3.9 4.8-3.9 2.9 0 3.7 2.1 5.1 2.5 1.1.3 2.1-.1 2.9-1.3-.7 2.6-2.3 3.9-4.8 3.9-2.9 0-3.7-2.1-5.1-2.5-1.1-.3-2.1.1-2.9 1.3Z"
            fill="#0ea5e9"
          />
        </svg>
      );
    case "typescript":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="3.4" fill="#3178c6" />
          <path d="M6.8 11.4h5.4M9.5 11.4v6.2" stroke="#fff" strokeWidth="1.9" strokeLinecap="round" />
          <path
            d="M17.2 12.1c-.5-.4-1.2-.7-1.9-.7-1 0-1.7.5-1.7 1.3 0 1.7 3.8 1.1 3.8 3.3 0 1-.9 1.7-2.1 1.7-.9 0-1.7-.3-2.2-.8"
            stroke="#fff"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      );
    case "python":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M11.9 3.6c-2.6 0-4.2.9-4.2 2.9v2.3h4.3v.9H6.4C4.7 9.7 3.6 10.9 3.6 13s1 3.3 2.7 3.3h1.6v-2.1c0-1.7 1.2-3 3-3h4.1c1.3 0 2.3-1 2.3-2.3V6.5c0-2-1.7-2.9-5.4-2.9Z"
            fill="#3776ab"
          />
          <path
            d="M12.1 20.4c2.6 0 4.2-.9 4.2-2.9v-2.3H12v-.9h5.6c1.7 0 2.8-1.2 2.8-3.3s-1-3.3-2.7-3.3h-1.6v2.1c0 1.7-1.2 3-3 3H9c-1.3 0-2.3 1-2.3 2.3v2.4c0 2 1.7 2.9 5.4 2.9Z"
            fill="#f5b82e"
          />
          <circle cx="9.8" cy="6.2" r="0.9" fill="#fff" />
          <circle cx="14.2" cy="17.8" r="0.9" fill="#fff" />
        </svg>
      );
    case "rust":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="6.8" />
          <path d="M12 3.2v2M12 18.8v2M3.2 12h2M18.8 12h2M5.8 5.8l1.4 1.4M16.8 16.8l1.4 1.4M18.2 5.8l-1.4 1.4M7.2 16.8l-1.4 1.4" />
          <path d="M9.5 15.2V8.8h3.1a2 2 0 0 1 0 4H9.5m2.7 0 2.4 2.4" />
        </svg>
      );
    case "swift":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M19.8 16.5c-.9-2.8-2.3-5.7-4.8-8.3-.7-.7-1.3-1.2-2-1.7 1.3 2 1.9 4.2 1.5 6.3-2.2-1.2-4.6-2.8-6.6-4.8 1.2 2 2.9 4 4.7 5.5-2.1-.7-4.1-1.9-5.8-3.4 1.4 2.4 3.5 4.4 6 5.5-2.3.5-4.8.1-7-1 2.2 2.4 5.5 3.6 8.8 3.2 1.7-.2 3.3-.9 4.6-2 .5.5.8 1 .8 1.5.5-1 .3-2.3-.2-2.8Z"
            fill="#f05138"
          />
        </svg>
      );
    case "go":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#00add8"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.5 9.5h3.2M2.8 12.2h3.4M4 14.9h2.8" />
          <path d="M13 9.2a3.2 3.2 0 1 0 0 5.6h.5V12h-2" />
          <ellipse cx="18.2" cy="12" rx="2.6" ry="3.2" />
        </svg>
      );
    case "expo":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M4.5 18.2 10.7 6.8a1.5 1.5 0 0 1 2.6 0l6.2 11.4" />
          <path d="M8.5 18.2 12 12l3.5 6.2" strokeOpacity="0.45" />
        </svg>
      );
    case "obsidian":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12.6 3.2 6.2 8.8l2 9.4 6.2 2.6 4.4-5.4-1.4-8.8-4.8-3.4Z" fill="#7c3aed" />
          <path d="M12.6 3.2 10 12.4l4.4 8.4 4.4-5.4-1.4-8.8-4.8-3.4Z" fill="#a78bfa" fillOpacity="0.65" />
          <path d="M6.2 8.8 10 12.4l-1.8 5.8-2-9.4Z" fill="#5b21b6" fillOpacity="0.8" />
        </svg>
      );
    case "confluence":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M4.8 15.6c2.6-4.2 5.4-4.7 10.6-2.2l3.8 1.8c.5.2.7.8.4 1.3l-1.5 2.4c-.3.5-.9.6-1.4.4l-3.6-1.7c-3.1-1.5-4.3-1.1-5.8 1.2l-1.6-1.1c-.6-.4-1.2-1.4-.9-2.1Z"
            fill="#2684ff"
          />
          <path
            d="M19.2 8.4c-2.6 4.2-5.4 4.7-10.6 2.2L4.8 8.8a1 1 0 0 1-.4-1.3l1.5-2.4c.3-.5.9-.6 1.4-.4l3.6 1.7c3.1 1.5 4.3 1.1 5.8-1.2l1.6 1.1c.6.4 1.2 1.4.9 2.1Z"
            fill="#0052cc"
          />
        </svg>
      );
    case "trello":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="3.4" fill="#0079bf" />
          <rect x="6.5" y="6.5" width="4.5" height="10.5" rx="1.2" fill="#fff" />
          <rect x="13" y="6.5" width="4.5" height="6.8" rx="1.2" fill="#fff" />
        </svg>
      );
    case "miro":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="3.8" fill="#ffd02f" />
          <path
            d="M7 17.5V9.2l2.5 2.6V8.5l2.8 3V7.5l2.7 3.3V7l2 3.2v7.3h-2.1v-5.6l-1.9 5.6h-2v-5.8l-1.9 5.8H7Z"
            fill="#1f2937"
          />
        </svg>
      );
    case "zoom":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="5.5" width="18" height="13" rx="4" fill="#2d8cff" />
          <rect x="6.2" y="9" width="7.8" height="6" rx="1.5" fill="#fff" />
          <path d="m14.8 11 3-2v6l-3-2v-2Z" fill="#fff" />
        </svg>
      );
    case "telegram":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill="#26a5e4" />
          <path
            d="m16.8 7.8-2 9.2c-.1.6-.6.8-1.1.5l-2.9-2.1-1.4 1.3c-.2.2-.3.3-.7.3l.2-3 5.5-5c.2-.2 0-.3-.3-.2l-6.8 4.3-2.9-.9c-.6-.2-.6-.6.1-.9l11.4-4.4c.5-.2 1 .1.9.9Z"
            fill="#fff"
          />
        </svg>
      );
    case "youtube":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="2.8" y="5.5" width="18.4" height="13" rx="3.8" fill="#ef4444" />
          <path d="M10.2 9.2 15.6 12l-5.4 2.8V9.2Z" fill="#fff" />
        </svg>
      );
    case "spotify":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.8" fill="#1db954" />
          <path
            d="M7.6 9.8c2.9-.8 6.4-.5 9.1.9M8.4 12.8c2.4-.6 5.2-.4 7.4.8M9.2 15.6c1.9-.4 4-.2 5.7.6"
            stroke="#fff"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
        </svg>
      );
    case "pdf":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M6.5 3.5h7.3L18.5 8.2v11.3A1.5 1.5 0 0 1 17 21H7a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 7 3.5Z"
            fill="#dc2626"
            fillOpacity="0.16"
            stroke="#dc2626"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path d="M13.5 3.8v4.7h4.7" stroke="#dc2626" strokeWidth="1.6" strokeLinejoin="round" />
          <path
            d="M8.8 15.8c1.1-2.2 2.2-4.4 2.8-6.3.4 2.1 1.6 4.1 3.7 5.2-2.2-.2-4.6.3-6.5 1.1Z"
            stroke="#dc2626"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "docx":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M6.5 3.5h7.3L18.5 8.2v11.3A1.5 1.5 0 0 1 17 21H7a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 7 3.5Z"
            fill="#2563eb"
            fillOpacity="0.16"
            stroke="#2563eb"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path d="M13.5 3.8v4.7h4.7" stroke="#2563eb" strokeWidth="1.6" strokeLinejoin="round" />
          <path
            d="M8.2 12.2 9.5 17l1.5-3.4L12.5 17l1.3-4.8"
            stroke="#2563eb"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "xlsx":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M6.5 3.5h7.3L18.5 8.2v11.3A1.5 1.5 0 0 1 17 21H7a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 7 3.5Z"
            fill="#16a34a"
            fillOpacity="0.16"
            stroke="#16a34a"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path d="M13.5 3.8v4.7h4.7" stroke="#16a34a" strokeWidth="1.6" strokeLinejoin="round" />
          <path d="M8.5 12h7M8.5 15.5h7M12 10.5v7" stroke="#16a34a" strokeWidth="1.55" strokeLinecap="round" />
        </svg>
      );
    case "pptx":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M6.5 3.5h7.3L18.5 8.2v11.3A1.5 1.5 0 0 1 17 21H7a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 7 3.5Z"
            fill="#ea580c"
            fillOpacity="0.16"
            stroke="#ea580c"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path d="M13.5 3.8v4.7h4.7" stroke="#ea580c" strokeWidth="1.6" strokeLinejoin="round" />
          <circle cx="11.8" cy="14.4" r="3" stroke="#ea580c" strokeWidth="1.6" />
          <path d="M11.8 11.4v3h3" stroke="#ea580c" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "markdown":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="5.5" width="18" height="13" rx="2.8" />
          <path d="M6.5 15V9l2.4 3 2.4-3v6M16.2 9.2v5.4m0 0-1.8-1.8m1.8 1.8 1.8-1.8" />
        </svg>
      );
    case "exa":
    case "brave-search":
    case "tavily":
    case "firecrawl": {
      const col = slug === "firecrawl" ? "#f97316" : slug === "brave-search" ? "#fb542b" : "#4f46e5";
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke={col}
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4 4" />
          <path d="M11 8v6M8 11h6" strokeOpacity="0.65" />
        </svg>
      );
    }
    case "context7":
    case "deepwiki":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="4" y="4" width="16" height="16" rx="4" />
          <path d="M8.5 9h7l-4.2 6.8" />
        </svg>
      );
    case "huggingface":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" fill="#ffd21e" fillOpacity="0.25" stroke="#d97706" strokeWidth="1.7" />
          <circle cx="9.2" cy="10.2" r="1.2" fill="#92400e" />
          <circle cx="14.8" cy="10.2" r="1.2" fill="#92400e" />
          <path d="M8.5 14a4.2 4.2 0 0 0 7 0" stroke="#92400e" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "browser":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="8.5" />
          <path d="M3.8 12h16.4M12 3.5a13 13 0 0 1 0 17M12 3.5a13 13 0 0 0 0 17" />
        </svg>
      );
    case "salesforce":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M8.6 18.2h8.6a3.6 3.6 0 0 0 .5-7.1A4.7 4.7 0 0 0 9.4 8a3.8 3.8 0 0 0-5.4 3.4c0 .4.1.9.2 1.3a3.3 3.3 0 0 0 4.4 5.5Z"
            fill="#00a1e0"
          />
          <path
            d="M8.4 13.8c1-.9 2.3-.9 3.2 0 .9.8 2.2.8 3.2-.1"
            stroke="#fff"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeOpacity="0.88"
          />
        </svg>
      );
    case "zendesk":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M11 6.2H3.8a3.6 3.6 0 0 0 7.2 0Z" />
          <path d="M3.8 17.8 11 9.8v8H3.8Z" />
          <path d="M13 6.2h7.2L13 14.2v-8Z" />
          <path d="M13 17.8h7.2a3.6 3.6 0 0 0-7.2 0Z" />
        </svg>
      );
    case "intercom":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="4.4" fill="#1f8ded" />
          <path
            d="M7.6 8.2v4.8M10.5 7.4v6.2M13.5 7.4v6.2M16.4 8.2v4.8"
            stroke="#fff"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path d="M7.6 15.6c2.6 1.8 6.2 1.8 8.8 0" stroke="#fff" strokeWidth="1.65" strokeLinecap="round" />
        </svg>
      );
    case "dropbox":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M7.7 4.2 3.2 7.2l4.5 3 4.3-3-4.3-3Z" fill="#0061ff" />
          <path d="m16.3 4.2-4.3 3 4.3 3 4.5-3-4.5-3Z" fill="#0061ff" />
          <path d="M3.2 13.2 7.7 16.2l4.3-3-4.3-3-4.5 3Z" fill="#0061ff" />
          <path d="m16.3 10.2-4.3 3 4.3 3 4.5-3-4.5-3Z" fill="#0061ff" />
          <path d="m7.7 17.4 4.3 2.8 4.3-2.8-4.3-2.8-4.3 2.8Z" fill="#0061ff" fillOpacity="0.86" />
        </svg>
      );
    case "onedrive":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M9.6 8.2a4.6 4.6 0 0 1 8.4 2.2l-3.2 1.4-5.2-3.6Z" fill="#0364b8" />
          <path d="M6.4 17.4h11.3a3.3 3.3 0 0 0 .5-6.5 4.4 4.4 0 0 0-8.2-1.2 3.8 3.8 0 0 0-3.6 7.7Z" fill="#0078d4" />
          <path d="M10.4 17.4h7.3a3.3 3.3 0 0 0 .8-6.4l-8.1 6.4Z" fill="#28a8ea" />
        </svg>
      );
    case "teams":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="17.2" cy="7.5" r="2.2" fill="#7b83eb" />
          <path d="M14.2 11h5.3a1.5 1.5 0 0 1 1.5 1.5V16a3 3 0 0 1-3 3h-3.8v-8Z" fill="#7b83eb" fillOpacity="0.92" />
          <rect x="3" y="6.2" width="12.2" height="12.2" rx="3" fill="#5059c9" />
          <path d="M6.6 9.8h5M9.1 9.8v5.4" stroke="#fff" strokeWidth="1.9" strokeLinecap="round" />
        </svg>
      );
    case "whatsapp":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3.5a8.4 8.4 0 0 0-7.3 12.6L3.6 20.4l4.5-1.1A8.4 8.4 0 1 0 12 3.5Z" fill="#25d366" />
          <path
            d="M9.2 8.2c.3-.3.8-.3 1.1.1l1 1.4c.2.3.2.8-.1 1.1l-.6.6c.5 1.1 1.4 2 2.5 2.5l.6-.6c.3-.3.8-.3 1.1-.1l1.4 1c.4.3.4.8.1 1.1l-.7.7c-.7.7-1.8.9-2.8.5-2.4-1-4.3-2.9-5.3-5.3-.4-1-.2-2.1.5-2.8l.7-.7Z"
            fill="#fff"
          />
        </svg>
      );
    case "calendly":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M17.8 8.2A7.5 7.5 0 1 0 17.8 15.8" stroke="#006bff" strokeWidth="2.6" strokeLinecap="round" />
          <circle cx="12.2" cy="12" r="3" stroke="#38bdf8" strokeWidth="1.9" />
          <circle cx="17.8" cy="12" r="1.4" fill="#006bff" />
        </svg>
      );
    case "reddit":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.8" fill="#ff4500" />
          <path
            d="M12.2 9.4 13.4 6l2.8.7"
            stroke="#fff"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="16.9" cy="6.9" r="1.1" fill="#fff" />
          <circle cx="7.4" cy="12.1" r="1.5" fill="#fff" />
          <circle cx="16.6" cy="12.1" r="1.5" fill="#fff" />
          <ellipse cx="12" cy="13.4" rx="5.1" ry="3.7" fill="#fff" />
          <circle cx="10.2" cy="12.9" r="0.95" fill="#ff4500" />
          <circle cx="13.8" cy="12.9" r="0.95" fill="#ff4500" />
          <path d="M10.1 15.1c1.1.8 2.7.8 3.8 0" stroke="#ff4500" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
      );
    case "linkedin":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="3.8" fill="#0a66c2" />
          <circle cx="8.1" cy="8.2" r="1.25" fill="#fff" />
          <path d="M8.1 11v5.8" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
          <path
            d="M11.6 16.8V11m0 2a2.4 2.4 0 0 1 4.6.9v2.9"
            stroke="#fff"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "mailchimp":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="4.6" fill="#ffe01b" />
          <circle cx="9.6" cy="10.6" r="1.15" fill="#241c15" />
          <path d="M13.5 10.6h2.2" stroke="#241c15" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M8.2 14c1.3 1.9 5.5 2.1 7.6-.2" stroke="#241c15" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case "bitbucket":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M4.2 5.2a.8.8 0 0 0-.8.9l2.2 12.6a1.1 1.1 0 0 0 1.1.9h10.6a1 1 0 0 0 1-.9l2.3-12.6a.8.8 0 0 0-.8-.9H4.2Zm9.9 9.6H9.9l-.9-4.7h6l-.9 4.7Z"
            fill="#2684ff"
          />
          <path d="M18.9 10.1h-4.1l-.7 4.7H9.9l-2.8 4.8h10.2a1 1 0 0 0 1-.9l.6-8.6Z" fill="#0052cc" />
        </svg>
      );
    case "canva":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.8" fill="#00c4cc" />
          <path
            d="M12 3.2A8.8 8.8 0 0 1 20.8 12"
            stroke="#7d2ae8"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeOpacity="0.65"
          />
          <path
            d="M15.3 9.2c-.8-1-2.2-1.5-3.6-1.1-2.2.6-3.6 3.1-3 5.4.5 2 2.4 3 4.3 2.5 1.1-.3 1.9-.9 2.4-1.7"
            stroke="#fff"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      );
    case "grafana":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12.2 3.6c1.8 1.5 2.4 3.4 1.8 5.2 1.9-.4 3.8.5 4.9 2.2 1.3 2 1 4.9-.8 6.8-1.9 2-5.1 2.7-8 1.6-3.1-1.1-5-4.3-4.6-7.6.4-3 2.7-5.5 5.6-6.2-.2-.8.3-1.5 1.1-2Z"
            fill="#f46800"
          />
          <path d="M12.3 9.2a3.3 3.3 0 1 0 2.9 4.9" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="12.4" cy="12.6" r="1.4" fill="#ff9830" />
        </svg>
      );
    case "duckdb":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.8" fill="#facc15" />
          <circle cx="9.8" cy="12" r="3.4" fill="#18181b" />
          <rect x="14.2" y="10.4" width="4.4" height="3.2" rx="1.6" fill="#18181b" />
        </svg>
      );
    case "jina":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="7.4" cy="15.4" r="3.1" fill="#eb6161" />
          <path d="M14.2 6.4v8.8a3.4 3.4 0 0 1-3.4 3.4" stroke="#009191" strokeWidth="3.2" strokeLinecap="round" />
          <circle cx="18.2" cy="8.2" r="2.2" fill="#f5b82e" />
        </svg>
      );
    case "feishu":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M4.6 6.2 14.8 4l-3.4 6.2L4.6 6.2Z" fill="#00d6b9" />
          <path d="M4.6 6.2 11.4 10.2 19.6 7.8 11.8 19.8 4.6 6.2Z" fill="#3370ff" />
          <path d="M11.4 10.2 19.6 7.8 13.8 13.8l-2.4-3.6Z" fill="#1456f0" />
        </svg>
      );
    case "amap":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3.2c-4.3 0-7.6 3.3-7.6 7.4 0 5.1 7.6 10.6 7.6 10.6s7.6-5.5 7.6-10.6c0-4.1-3.3-7.4-7.6-7.4Z"
            fill="#2563eb"
          />
          <path d="m12 6.8 3.6 7.5-3.6-1.8-3.6 1.8L12 6.8Z" fill="#fff" />
          <path d="m12 6.8 3.6 7.5-3.6-1.8V6.8Z" fill="#38bdf8" fillOpacity="0.45" />
        </svg>
      );
    case "paypal":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M7.6 18.8 9.4 6.4h4.7c2.4 0 3.9 1.2 3.5 3.6-.4 2.5-2.2 3.8-4.7 3.8h-2l-.8 5H7.6Z" fill="#0070ba" />
          <path
            d="M10.4 20.2 11.9 10h3.9c2 0 3.3 1 3 3-.3 2.1-1.9 3.2-4 3.2h-1.6l-.6 4h-2.2Z"
            fill="#00a1e4"
            fillOpacity="0.92"
          />
        </svg>
      );
    case "webflow":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M20.4 6.8 15.8 17.6h-3.6l1.7-5.6-3.7 5.6H6.7L3.6 6.8h3.5l1.6 6.5 3.9-6.5h3.2l-1.3 5.8 3.3-5.8h2.6Z"
            fill="#146ef5"
          />
        </svg>
      );
    case "square":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.8" y="3.8" width="16.4" height="16.4" rx="4" stroke="currentColor" strokeWidth="2.1" />
          <rect x="9" y="9" width="6" height="6" rx="1.4" fill="currentColor" />
        </svg>
      );
    case "apple":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M14.6 3.2c.1 1.2-.4 2.4-1.2 3.2-.8.8-1.9 1.3-3 1.2-.1-1.2.4-2.4 1.2-3.2.8-.8 1.9-1.3 3-1.2Z" />
          <path d="M12 9.2c-1.5-.7-3.5-.8-4.8.2-2.4 1.8-2.3 5.8-.4 8.8.9 1.5 2.1 2.9 3.5 2.9.9 0 1.3-.7 2.1-.7s1.3.7 2.2.7c1.4 0 2.6-1.5 3.5-3 .5-.8.9-1.6 1.1-2.3-2.2-.8-2.4-3.9-.3-5.1-1.1-1.5-2.8-2.3-4.3-2.1-1.1.1-1.8.6-2.6.6Z" />
        </svg>
      );
    case "playwright":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3.6 7.4c2.4-1.4 5.6-1.4 8 0l-.8 6.4a4.2 4.2 0 0 1-6.4 0L3.6 7.4Z" fill="#2ead33" />
          <circle cx="6.2" cy="10.2" r="0.8" fill="#fff" />
          <circle cx="9.1" cy="10.2" r="0.8" fill="#fff" />
          <path d="M6.4 12.6c.8.6 1.7.6 2.5 0" stroke="#fff" strokeWidth="1.2" strokeLinecap="round" />
          <path d="M11.6 8.4c2.8-1.5 6.4-1.5 9.2 0l-1 7.4a4.8 4.8 0 0 1-7.2 0l-1-7.4Z" fill="#e25444" />
          <circle cx="14.5" cy="11.6" r="0.9" fill="#fff" />
          <circle cx="17.9" cy="11.6" r="0.9" fill="#fff" />
          <path d="M14.6 14.3c1 .9 2.3.9 3.3 0" stroke="#fff" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
    case "chrome":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3.2A8.8 8.8 0 0 1 19.6 7.6H12a4.4 4.4 0 0 0-3.8 2.2L5.1 5.9A8.8 8.8 0 0 1 12 3.2Z"
            fill="#ea4335"
          />
          <path d="M5.1 5.9 8.2 9.8a4.4 4.4 0 0 0 3.8 6.6l-3.1 4.1A8.8 8.8 0 0 1 5.1 5.9Z" fill="#34a853" />
          <path
            d="M19.6 7.6A8.8 8.8 0 0 1 8.9 20.5l3.1-4.1a4.4 4.4 0 0 0 4.4-4.4 4.4 4.4 0 0 0-1.1-2.9l4.3-1.5Z"
            fill="#fbbc04"
          />
          <circle cx="12" cy="12" r="4.1" fill="var(--raised, #fff)" />
          <circle cx="12" cy="12" r="3" fill="#4285f4" />
        </svg>
      );
    case "shadcn":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M18.2 5.8 5.8 18.2" />
          <path d="M18.5 12.2 12.2 18.5" />
        </svg>
      );
    case "arxiv":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="m6.4 5.2 11.2 13.6" stroke="#b91c1c" strokeWidth="2.5" strokeLinecap="round" />
          <path d="m17.6 5.2-11.2 13.6" stroke="#ef4444" strokeWidth="2.1" strokeLinecap="round" />
          <path d="m9.5 12 5 0" stroke="#f87171" strokeWidth="1.6" strokeLinecap="round" strokeOpacity="0.65" />
        </svg>
      );
    case "semgrep":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="none" stroke="#00a67d" strokeWidth="2" aria-hidden="true">
          <circle cx="7.4" cy="12" r="3.6" />
          <circle cx="12" cy="12" r="3.6" stroke="#2ecda7" />
          <circle cx="16.6" cy="12" r="3.6" />
        </svg>
      );
    case "render":
      return (
        <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12.2 4A8 8 0 0 0 4 12v8h6.2v-5.8a2.2 2.2 0 0 1 2.2-2.2H18A6 6 0 0 0 12.2 4Z" />
          <circle cx="16.4" cy="16.4" r="3.2" fillOpacity="0.45" />
        </svg>
      );
    case "loom":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#625df5"
          strokeWidth="2.2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M12 3.8v4.4M12 15.8v4.4M3.8 12h4.4M15.8 12h4.4M6.2 6.2l3.1 3.1M14.7 14.7l3.1 3.1M17.8 6.2l-3.1 3.1M9.3 14.7l-3.1 3.1" />
          <circle cx="12" cy="12" r="2.2" fill="#625df5" stroke="none" />
        </svg>
      );
  }
}

/** Brand tile icon with priority: curated SVG -> Host-proxied site icon (`iconUrl`/`domain`) -> direct `iconUrl` (fixture fallback) -> fallback monochrome Icon. */
export function ServiceBrandIcon({
  name,
  iconUrl,
  domain,
  resourceId,
  fallbackIcon = "server",
  size = 38,
  className = "",
}: {
  name?: string | null | undefined;
  iconUrl?: string | null | undefined;
  domain?: string | null | undefined;
  resourceId?: string | undefined;
  fallbackIcon?: IconName;
  size?: number;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const store = useContext(ShellContext)?.host ?? null;
  const hasHostSiteIcon = Boolean(store?.client.fetchSiteIcon);

  const domainHomepage = domain ? (/^https?:\/\//i.test(domain) ? domain : `https://${domain}`) : null;
  const slug = normalizeServiceBrand(name) ?? (domainHomepage ? inferServiceBrand({ homepage: domainHomepage }) : null);
  const needsSiteIcon = !slug && Boolean(iconUrl || domain);
  const siteIcon = useSiteIcon(needsSiteIcon ? { url: iconUrl, domain } : null, resourceId);

  const safeDirectIconUrl = !hasHostSiteIcon && iconUrl && /^https:\/\//i.test(iconUrl.trim()) ? iconUrl.trim() : null;
  const imgSrc = siteIcon.url ?? safeDirectIconUrl;
  const showImg = Boolean(!slug && imgSrc && failedSrc !== imgSrc);
  const svgSize = Math.max(16, Math.round(size * 0.56));

  return (
    <span
      className={`svc-brand-tile${slug ? " is-brand" : ""}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {slug ? (
        <ServiceBrandSvg slug={slug} className="svc-brand-svg" />
      ) : showImg && imgSrc ? (
        <img
          src={imgSrc}
          alt=""
          width={svgSize}
          height={svgSize}
          className="svc-brand-img"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailedSrc(imgSrc)}
        />
      ) : (
        <Icon name={fallbackIcon} cls={size >= 40 ? "md" : "sm"} />
      )}
    </span>
  );
}
