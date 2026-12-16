// Static assets copied from design/assets (brand, Agent logos, file-type icons). Resolved by the bundler.
import { binaryFilePreview, unscopeIdentifier } from "@ramulus/core";

const brand = {
  ramulus: new URL("./assets/brand/ramulus-mark.svg", import.meta.url).href,
};

export interface AgentLogo {
  src: string;
  mono?: boolean;
  ramulus?: boolean;
}

const AGENT_ASSETS = new Set([
  "agoragentic-acp",
  "amp-acp",
  "antigravity",
  "auggie",
  "autohand",
  "claude",
  "cline",
  "codebuddy-code",
  "codewhale",
  "codex",
  "copilot",
  "cortex-code",
  "corust-agent",
  "crow-cli",
  "cursor",
  "deepagents",
  "deepseek",
  "devin",
  "dimcode",
  "dirac",
  "factory-droid",
  "fast-agent",
  "gemini",
  "gjc",
  "glm-acp-agent",
  "goose",
  "grok",
  "hermes",
  "hoplite",
  "junie",
  "kilo",
  "kimi",
  "kiro",
  "minimax-code",
  "minion-code",
  "mistral-vibe",
  "nova",
  "omp",
  "opencode",
  "pi",
  "poolside",
  "qoder",
  "qwen-code",
  "sigit",
  "stakpak",
  "traecli",
  "vtcode",
]);

/** Monochrome (currentColor) agent SVGs that invert in dark appearance. */
const AGENT_MONO = new Set([
  "agoragentic-acp",
  "auggie",
  "autohand",
  "cline",
  "codewhale",
  "copilot",
  "corust-agent",
  "crow-cli",
  "cursor",
  "dimcode",
  "dirac",
  "factory-droid",
  "fast-agent",
  "gjc",
  "goose",
  "grok",
  "hermes",
  "hoplite",
  "kilo",
  "kimi",
  "kiro",
  "minion-code",
  "nova",
  "omp",
  "opencode",
  "qoder",
  "sigit",
  "stakpak",
  "vtcode",
]);

const AGENT_ALIASES: Record<string, string> = {
  agy: "antigravity",
  "agy-cli": "antigravity",
  amp: "amp-acp",
  anthropic: "claude",
  "claude-code": "claude",
  codebuddy: "codebuddy-code",
  cursor: "grok",
  "cursor-agent": "grok",
  droid: "factory-droid",
  kilocode: "kilo",
  mcode: "minimax-code",
  "deepseek-agent": "deepseek",
  "deepseek-harness": "deepseek",
  "gemini-cli": "gemini",
  "github-copilot": "copilot",
  "github-copilot-cli": "copilot",
  google: "gemini",
  "grok-build": "grok",
  "kimi-cli": "kimi",
  "kimi-code": "kimi",
  "kiro-cli": "kiro",
  "hermes-agent": "hermes",
  nous: "hermes",
  minimax: "minimax-code",
  mistral: "mistral-vibe",
  moonshot: "kimi",
  moonshotai: "kimi",
  "oh-my-pi": "omp",
  openai: "codex",
  "openai-codex": "codex",
  "pi-acp": "pi",
  "pi-agent": "pi",
  "pi-coding-agent": "pi",
  qodercli: "qoder",
  qwen: "qwen-code",
  dashscope: "qwen-code",
  aliyun: "qwen-code",
  bailian: "qwen-code",
  xai: "grok",
  zai: "glm-acp-agent",
  zhipu: "glm-acp-agent",
  bigmodel: "glm-acp-agent",
  glm: "glm-acp-agent",
  github: "copilot",
  "anthropic-compatible": "claude",
  "gemini-compatible": "gemini",
};

const PROVIDER_ASSETS = new Set([
  "azure",
  "fireworks",
  "groq",
  "lmstudio",
  "magpie",
  "ollama",
  "openrouter",
  "siliconflow",
  "together",
  "volcengine",
]);

const PROVIDER_MONO = new Set(["ollama", "openrouter"]);

const PROVIDER_ALIASES: Record<string, string> = {
  "azure-openai": "azure",
  "lm-studio": "lmstudio",
  siliconcloud: "siliconflow",
  ark: "volcengine",
  doubao: "volcengine",
};

function normalizeExecutorId(executor: string): string {
  return unscopeIdentifier(executor).trim().toLowerCase();
}

export function agentLogoAsset(executor: string): { name: string; mono?: boolean; ramulus?: boolean } | null {
  const id = normalizeExecutorId(executor);
  if (id === "ramulus" || id === "builtin") return { name: "ramulus", ramulus: true };
  const asset = AGENT_ALIASES[id] ?? id;
  if (!AGENT_ASSETS.has(asset)) return null;
  return AGENT_MONO.has(asset) ? { name: asset, mono: true } : { name: asset };
}

export function agentLogo(executor: string): AgentLogo | null {
  const asset = agentLogoAsset(executor);
  if (!asset) return null;
  if (asset.ramulus) return { src: brand.ramulus, ramulus: true };
  const src = new URL(`./assets/agents/${asset.name}.svg`, import.meta.url).href;
  return asset.mono ? { src, mono: true } : { src };
}

export function providerLogo(provider: string | null | undefined): AgentLogo | null {
  if (!provider) return null;
  const id = normalizeExecutorId(provider);
  const directProvider = PROVIDER_ALIASES[id] ?? id;
  if (PROVIDER_ASSETS.has(directProvider)) {
    const src = new URL(`./assets/providers/${directProvider}.svg`, import.meta.url).href;
    return PROVIDER_MONO.has(directProvider) ? { src, mono: true } : { src };
  }
  return agentLogo(id);
}

const FICON_EXACT: Record<string, string> = {
  "readme.md": "readme",
  "package.json": "nodejs",
  "package-lock.json": "nodejs",
  "pnpm-lock.yaml": "pnpm",
  "pnpm-workspace.yaml": "pnpm",
  ".gitignore": "git",
  ".gitattributes": "git",
  ".gitmodules": "git",
  "tsconfig.json": "tsconfig",
  "jsconfig.json": "tsconfig",
  "go.mod": "go-mod",
  "go.sum": "go-mod",
  dockerfile: "docker",
  makefile: "makefile",
  "skill.md": "robot",
  "suite.md": "architecture",
  "profile.md": "certificate",
  license: "license",
  "license.md": "license",
  "license.txt": "license",
  ".env": "settings",
  ".editorconfig": "settings",
  ".npmrc": "settings",
  ".nvmrc": "settings",
  "biome.json": "settings",
  "biome.jsonc": "settings",
};

const FICON_EXT: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "react_ts",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "react",
  py: "python",
  rs: "rust",
  go: "go",
  sh: "console",
  bash: "console",
  zsh: "console",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  java: "java",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  html: "html",
  htm: "html",
  css: "css",
  scss: "sass",
  sass: "sass",
  json: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  csv: "table",
  tsv: "table",
  sql: "database",
  txt: "document",
  pdf: "pdf",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  svg: "svg",
  zip: "zip",
  mp3: "audio",
  mp4: "video",
  lock: "lock",
  wasm: "webassembly",
  wat: "webassembly",
  hex: "hex",
};

const FICON_AVAILABLE = new Set([
  "architecture",
  "audio",
  "c",
  "certificate",
  "console",
  "cpp",
  "css",
  "database",
  "docker",
  "document",
  "file",
  "git",
  "go",
  "go-mod",
  "hex",
  "html",
  "image",
  "java",
  "javascript",
  "json",
  "license",
  "lock",
  "makefile",
  "markdown",
  "nodejs",
  "pdf",
  "pnpm",
  "powershell",
  "python",
  "react",
  "react_ts",
  "readme",
  "robot",
  "rust",
  "sass",
  "settings",
  "svg",
  "table",
  "toml",
  "tsconfig",
  "typescript",
  "typescript-def",
  "video",
  "webassembly",
  "yaml",
  "zip",
]);

const FICON_LIGHT: Record<string, string> = {
  pnpm: "pnpm_light",
  toml: "toml_light",
};

function fileIconId(name: string): string {
  const n = name.toLowerCase();
  const base = n.split("/").pop() ?? n;
  if (base.endsWith(".d.ts") || base.endsWith(".d.mts") || base.endsWith(".d.cts")) return "typescript-def";
  if (base.startsWith(".env.")) return "settings";
  const format = binaryFilePreview(base)?.kind;
  const previewIcon = format === "xlsx" ? "table" : format === "docx" || format === "pptx" ? "document" : format;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  const id = FICON_EXACT[base] ?? (ext ? FICON_EXT[ext] : undefined) ?? previewIcon ?? "file";
  return FICON_AVAILABLE.has(id) ? id : "file";
}

export function fileIcon(name: string): string {
  const safe = fileIconId(name);
  return new URL(`./assets/file-icons/${safe}.svg`, import.meta.url).href;
}

export function fileIconSources(name: string): { dark: string; light?: string } {
  const safe = fileIconId(name);
  const dark = new URL(`./assets/file-icons/${safe}.svg`, import.meta.url).href;
  const lightId = FICON_LIGHT[safe];
  return lightId ? { dark, light: new URL(`./assets/file-icons/${lightId}.svg`, import.meta.url).href } : { dark };
}
