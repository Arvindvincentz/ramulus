// Secret-safe native MCP configuration parser shared by NativeSyncService and ProjectSyncService.
// Preserves transport, args, timeout, disabledTools, env-var references (${VAR} / {env:VAR} / env_vars),
// and safe/placeholder HTTP headers while never copying literal secret values into portable Library entries.
import { existsSync, readFileSync } from "node:fs";
import type { NativeMcpFormat } from "@ramulus/agents";
import type { LibraryMcp, LibraryMcpHeader } from "@ramulus/core";
import { extractCodexMcpSection, parseTomlStringValue } from "./toml-edit.ts";
import {
  extractGooseExtensionEntry,
  extractHermesMcpEntry,
  listGooseMcpExtensions,
  listHermesMcpServers,
} from "./yaml-edit.ts";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const SECRET_HEADER_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|.*(?:api[-_]?key|token|secret|password|auth).*)$/i;

function extractEnvPlaceholder(raw: string): string | null {
  const s = raw.trim();
  const m =
    /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(s) ??
    /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(s) ??
    /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(s);
  return m?.[1] ?? null;
}

function normalizeHeaderPlaceholder(raw: string): string {
  return raw
    .trim()
    .replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => `\${${name}}`)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\b/g, (_match, name: string) => `\${${name}}`);
}

function parseSafeEnvMap(raw: unknown): Array<{ name: string; variable: string }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const out: Array<{ name: string; variable: string }> = [];
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ENV_NAME_RE.test(k) || typeof v !== "string") continue;
    const variable = extractEnvPlaceholder(v);
    if (!variable || !ENV_NAME_RE.test(variable) || seen.has(k)) continue;
    seen.add(k);
    out.push({ name: k, variable });
    if (out.length >= 32) break;
  }
  return out;
}

function parseSafeHeaders(raw: unknown): { headers: LibraryMcpHeader[]; bearerTokenEnv: string | null } {
  const headers: LibraryMcpHeader[] = [];
  let bearerTokenEnv: string | null = null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { headers, bearerTokenEnv };

  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const name = k.trim();
    if (!HEADER_NAME_RE.test(name) || typeof v !== "string") continue;
    const normalized = normalizeHeaderPlaceholder(v);
    if (!normalized || normalized.length > 4096) continue;

    if (name.toLowerCase() === "authorization") {
      const bearerEnv = /^Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/i.exec(normalized);
      if (bearerEnv?.[1]) {
        bearerTokenEnv = bearerEnv[1];
        continue;
      }
      if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(normalized)) {
        headers.push({ name, value: normalized });
      }
      // Never copy raw literal Authorization credentials into portable Library entries.
      continue;
    }

    if (SECRET_HEADER_RE.test(name)) {
      if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(normalized)) {
        headers.push({ name, value: normalized });
      }
      continue;
    }

    headers.push({ name, value: normalized });
    if (headers.length >= 24) break;
  }
  return { headers, bearerTokenEnv };
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // Fallback for single-quoted TOML arrays
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(",")
      .map((p) => parseTomlStringValue(p) ?? p.trim())
      .filter(Boolean);
  }
  return [];
}

function parseTomlKey(raw: string): string {
  const trimmed = raw.trim();
  return parseTomlStringValue(trimmed) ?? trimmed;
}

function clampTimeout(raw: unknown): number | undefined {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.max(1, Math.min(600, Math.round(n)));
}

function cleanDisabledTools(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw
    .map((x) => (typeof x === "string" ? x.trim() : ""))
    .filter((x) => x.length > 0 && x.length <= 160)
    .slice(0, 256);
  return list.length > 0 ? list : undefined;
}

function parseCodexTomlMcp(toml: string, name: string): LibraryMcp | null {
  const section = extractCodexMcpSection(toml, name);
  if (!section) return null;

  let currentSub: "root" | "env" | "http_headers" | "env_http_headers" | "headers" | "other" = "root";
  let url: string | null = null;
  let command: string | null = null;
  let args: string[] = [];
  let bearerTokenEnv: string | null = null;
  let startupTimeoutSec: number | undefined;
  let disabledTools: string[] | undefined;
  const envRaw: Record<string, string> = {};
  const envVarsList: string[] = [];
  const rawHeaders: Record<string, string> = {};

  for (const line of section.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[") && !trimmed.startsWith("[[")) {
      const close = trimmed.indexOf("]");
      if (close > 0) {
        const header = trimmed.slice(1, close).trim();
        if (header.endsWith(".env")) currentSub = "env";
        else if (header.endsWith(".http_headers")) currentSub = "http_headers";
        else if (header.endsWith(".env_http_headers")) currentSub = "env_http_headers";
        else if (header.endsWith(".headers")) currentSub = "headers";
        else if (/^mcp_servers\.(?:"[^"]+"|[A-Za-z0-9_-]+)$/.test(header)) currentSub = "root";
        else currentSub = "other";
      }
      continue;
    }

    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = parseTomlKey(trimmed.slice(0, eq));
    const valRaw = trimmed.slice(eq + 1).trim();

    if (currentSub === "root") {
      if (key === "url") url = parseTomlStringValue(valRaw);
      else if (key === "command") command = parseTomlStringValue(valRaw);
      else if (key === "args") args = parseTomlStringArray(valRaw);
      else if (key === "bearer_token_env_var") {
        const v = parseTomlStringValue(valRaw);
        if (v && ENV_NAME_RE.test(v)) bearerTokenEnv = v;
      } else if (key === "startup_timeout_sec") {
        startupTimeoutSec = clampTimeout(valRaw);
      } else if (key === "disabled_tools") {
        disabledTools = cleanDisabledTools(parseTomlStringArray(valRaw));
      } else if (key === "env_vars") {
        for (const v of parseTomlStringArray(valRaw)) {
          if (ENV_NAME_RE.test(v)) envVarsList.push(v);
        }
      }
    } else if (currentSub === "env") {
      const val = parseTomlStringValue(valRaw);
      if (val !== null) envRaw[key] = val;
    } else if (currentSub === "env_http_headers") {
      const varName = parseTomlStringValue(valRaw);
      if (varName && ENV_NAME_RE.test(varName)) {
        rawHeaders[key] = `\${${varName}}`;
      }
    } else if (currentSub === "http_headers" || currentSub === "headers") {
      const val = parseTomlStringValue(valRaw);
      if (val !== null) rawHeaders[key] = val;
    }
  }

  if (url) {
    const parsedHeaders = parseSafeHeaders(rawHeaders);
    const effectiveBearer = bearerTokenEnv ?? parsedHeaders.bearerTokenEnv;
    return {
      transport: "http",
      url,
      bearerTokenEnv: effectiveBearer,
      ...(parsedHeaders.headers.length ? { headers: parsedHeaders.headers } : {}),
      ...(startupTimeoutSec ? { startupTimeoutSec } : {}),
      ...(disabledTools ? { disabledTools } : {}),
    };
  }
  if (command) {
    const env = parseSafeEnvMap(envRaw);
    const seen = new Set(env.map((e) => e.name));
    for (const v of envVarsList) {
      if (!seen.has(v) && env.length < 32) {
        seen.add(v);
        env.push({ name: v, variable: v });
      }
    }
    return {
      transport: "stdio",
      command,
      args,
      env,
      ...(startupTimeoutSec ? { startupTimeoutSec } : {}),
      ...(disabledTools ? { disabledTools } : {}),
    };
  }
  return null;
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

function parseYamlNestedBlock(entryYaml: string, blockNames: readonly string[]): Record<string, string> {
  const lines = entryYaml.replaceAll("\r\n", "\n").split("\n");
  const out: Record<string, string> = {};
  let activeIndent = -1;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (activeIndent >= 0) {
      if (indent <= activeIndent) {
        activeIndent = -1;
      } else {
        const kv = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*(.+)$/.exec(trimmed);
        if (kv?.[1] && kv[2] !== undefined) {
          out[unquoteYaml(kv[1])] = unquoteYaml(kv[2]);
        }
        continue;
      }
    }
    const header = /^([A-Za-z0-9_-]+)\s*:\s*$/.exec(trimmed);
    if (header?.[1] && blockNames.includes(header[1])) {
      activeIndent = indent;
    }
  }
  return out;
}

function parseYamlMcp(format: "goose-yaml" | "hermes-yaml", raw: string, name: string): LibraryMcp | null {
  const entries = format === "hermes-yaml" ? listHermesMcpServers(raw) : listGooseMcpExtensions(raw);
  const match = entries.find((ext) => ext.name === name);
  if (!match) return null;
  const snippet = format === "hermes-yaml" ? extractHermesMcpEntry(raw, name) : extractGooseExtensionEntry(raw, name);
  const timeout = clampTimeout(match.timeout);

  if (match.transport === "stdio" && match.command) {
    const env = snippet ? parseSafeEnvMap(parseYamlNestedBlock(snippet, ["env", "envs"])) : [];
    return {
      transport: "stdio",
      command: match.command,
      args: match.args ?? [],
      env,
      ...(timeout ? { startupTimeoutSec: timeout } : {}),
    };
  }
  if (match.url) {
    const parsedHeaders = snippet
      ? parseSafeHeaders(parseYamlNestedBlock(snippet, ["headers"]))
      : { headers: [], bearerTokenEnv: null };
    return {
      transport: match.transport === "sse" ? "sse" : "http",
      url: match.url,
      bearerTokenEnv: parsedHeaders.bearerTokenEnv,
      ...(parsedHeaders.headers.length ? { headers: parsedHeaders.headers } : {}),
      ...(timeout ? { startupTimeoutSec: timeout } : {}),
    };
  }
  return null;
}

function parseJsonMcp(format: NativeMcpFormat, obj: Record<string, unknown> | null, name: string): LibraryMcp | null {
  if (!obj) return null;
  const primaryKey = format === "opencode" ? "mcp" : "mcpServers";
  const container = (obj[primaryKey] ?? obj.mcpServers ?? obj.mcp) as Record<string, unknown> | undefined;
  const rawDef = container?.[name];
  if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) return null;
  const def = rawDef as Record<string, unknown>;
  const startupTimeoutSec = clampTimeout(def.startupTimeoutSec ?? def.startup_timeout_sec ?? def.timeout);
  const disabledTools = cleanDisabledTools(def.disabledTools ?? def.excludeTools);

  const url =
    typeof def.url === "string"
      ? def.url
      : typeof def.httpUrl === "string"
        ? def.httpUrl
        : typeof def.serverUrl === "string"
          ? def.serverUrl
          : null;
  if (url) {
    const parsedHeaders = parseSafeHeaders(def.headers);
    const explicitBearer =
      typeof def.bearerTokenEnv === "string" && ENV_NAME_RE.test(def.bearerTokenEnv) ? def.bearerTokenEnv : null;
    return {
      transport: def.type === "sse" ? "sse" : "http",
      url,
      bearerTokenEnv: explicitBearer ?? parsedHeaders.bearerTokenEnv,
      ...(parsedHeaders.headers.length ? { headers: parsedHeaders.headers } : {}),
      ...(startupTimeoutSec ? { startupTimeoutSec } : {}),
      ...(disabledTools ? { disabledTools } : {}),
    };
  }

  const env = parseSafeEnvMap(format === "opencode" ? (def.environment ?? def.env) : (def.env ?? def.environment));
  if (Array.isArray(def.command) && def.command.length > 0) {
    return {
      transport: "stdio",
      command: String(def.command[0]),
      args: def.command.slice(1).map(String),
      env,
      ...(startupTimeoutSec ? { startupTimeoutSec } : {}),
      ...(disabledTools ? { disabledTools } : {}),
    };
  }
  if (typeof def.command === "string" && def.command.trim()) {
    return {
      transport: "stdio",
      command: def.command,
      args: Array.isArray(def.args) ? def.args.map(String) : [],
      env,
      ...(startupTimeoutSec ? { startupTimeoutSec } : {}),
      ...(disabledTools ? { disabledTools } : {}),
    };
  }
  return null;
}

export function parseMcpFromNativeFile(filePath: string, format: NativeMcpFormat, name: string): LibraryMcp | null {
  if (!existsSync(filePath)) return null;
  if (format === "codex-toml" || format === "grok-toml") {
    return parseCodexTomlMcp(readFileSync(filePath, "utf8"), name);
  }
  if (format === "goose-yaml" || format === "hermes-yaml") {
    return parseYamlMcp(format, readFileSync(filePath, "utf8"), name);
  }
  try {
    const raw = readFileSync(filePath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parseJsonMcp(format, parsed as Record<string, unknown>, name);
  } catch {
    return null;
  }
}
