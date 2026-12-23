// Comment-preserving TOML editor scoped specifically to `[mcp_servers.<name>]` sections in Codex & Grok Build config.toml.
import type { LibraryMcp } from "@ramulus/core";
import { configText, formatConfigText } from "./config-text.ts";

export function parseTomlStringValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function tomlVal(value: string | number | boolean | readonly string[]): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
}

function parseTableHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[") || trimmed.startsWith("[[")) return null;
  const close = trimmed.indexOf("]");
  if (close < 0) return null;
  return trimmed.slice(1, close).trim();
}

function matchesServerSection(header: string, serverName: string): boolean {
  const barePrefix = `mcp_servers.${serverName}`;
  const quotedPrefix = `mcp_servers.${JSON.stringify(serverName)}`;
  return (
    header === barePrefix ||
    header.startsWith(`${barePrefix}.`) ||
    header === quotedPrefix ||
    header.startsWith(`${quotedPrefix}.`)
  );
}

/** Extracts the raw TOML snippet for `[mcp_servers.<name>]` (including sub-tables like `.env`) if present. */
export function extractCodexMcpSection(toml: string, serverName: string): string | null {
  const lines = configText(toml).split("\n");
  const out: string[] = [];
  let inTarget = false;
  for (const line of lines) {
    const header = parseTableHeader(line);
    if (header !== null) {
      inTarget = matchesServerSection(header, serverName);
    }
    if (inTarget) out.push(line);
  }
  const text = out.join("\n").trim();
  return text || null;
}

/** Lists all server names present under `[mcp_servers.<name>]` in Codex config.toml (read-only inventory). */
export function listCodexMcpServers(
  toml: string,
): Array<{ name: string; transport: "stdio" | "http"; summary: string }> {
  const lines = configText(toml).split("\n");
  const byName = new Map<string, { command?: string; url?: string }>();
  let current: string | null = null;
  for (const line of lines) {
    const header = parseTableHeader(line);
    if (header !== null) {
      const m = /^mcp_servers\.("([^"]+)"|([A-Za-z0-9_-]+))$/.exec(header);
      if (m) {
        current = m[2] ?? m[3] ?? null;
        if (current && !byName.has(current)) byName.set(current, {});
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const kv = /^\s*(command|url)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')/.exec(line);
    if (kv && kv[2] !== undefined) {
      const rec = byName.get(current);
      if (!rec) continue;
      const value = parseTomlStringValue(kv[2]);
      if (value === null) continue;
      if (kv[1] === "command") rec.command = value;
      if (kv[1] === "url") rec.url = value;
    }
  }
  const out: Array<{ name: string; transport: "stdio" | "http"; summary: string }> = [];
  for (const [name, rec] of byName) {
    if (rec.url) out.push({ name, transport: "http", summary: rec.url });
    else out.push({ name, transport: "stdio", summary: rec.command ?? "stdio" });
  }
  return out;
}

export function renderCodexMcpSection(
  serverName: string,
  server: LibraryMcp,
  options: { overrideUrl?: string; overrideBearerEnv?: string } = {},
): string {
  const sectionKey = `mcp_servers.${tomlKey(serverName)}`;
  const lines: string[] = [`[${sectionKey}]`];

  if (options.overrideUrl) {
    lines.push(`url = ${tomlVal(options.overrideUrl)}`);
    if (options.overrideBearerEnv) {
      lines.push(`bearer_token_env_var = ${tomlVal(options.overrideBearerEnv)}`);
    }
    if (server.startupTimeoutSec) lines.push(`startup_timeout_sec = ${tomlVal(server.startupTimeoutSec)}`);
    if (server.disabledTools?.length) lines.push(`disabled_tools = ${tomlVal(server.disabledTools)}`);
    return lines.join("\n");
  }

  if (server.transport === "stdio") {
    lines.push(`command = ${tomlVal(server.command)}`);
    if (server.args.length) lines.push(`args = ${tomlVal(server.args)}`);
    if (server.startupTimeoutSec) lines.push(`startup_timeout_sec = ${tomlVal(server.startupTimeoutSec)}`);
    if (server.disabledTools?.length) lines.push(`disabled_tools = ${tomlVal(server.disabledTools)}`);
    if (server.env.length) {
      lines.push(`[${sectionKey}.env]`);
      for (const e of server.env) {
        lines.push(`${tomlKey(e.name)} = ${tomlVal(`\${${e.variable}}`)}`);
      }
    }
    return lines.join("\n");
  }

  lines.push(`url = ${tomlVal(server.url)}`);
  let effectiveBearerEnv = server.bearerTokenEnv ?? null;
  const literalHeaders: Array<{ name: string; value: string }> = [];
  const envHeaders: Array<{ name: string; varName: string }> = [];

  for (const h of server.headers ?? []) {
    if (h.credentialId) continue;
    const pureEnv = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(h.value);
    if (pureEnv?.[1]) {
      envHeaders.push({ name: h.name, varName: pureEnv[1] });
      continue;
    }
    const bearerEnv =
      h.name.toLowerCase() === "authorization"
        ? /^Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/i.exec(h.value.trim())
        : null;
    if (bearerEnv?.[1]) {
      if (!effectiveBearerEnv) {
        effectiveBearerEnv = bearerEnv[1];
        continue;
      }
      if (effectiveBearerEnv === bearerEnv[1]) continue;
    }
    // Literal or mixed-placeholder header (e.g., `X-Custom: prefix-${VAR}`): preserve in `http_headers` instead of dropping.
    literalHeaders.push({ name: h.name, value: h.value });
  }

  if (effectiveBearerEnv) {
    lines.push(`bearer_token_env_var = ${tomlVal(effectiveBearerEnv)}`);
  }
  if (server.startupTimeoutSec) lines.push(`startup_timeout_sec = ${tomlVal(server.startupTimeoutSec)}`);
  if (server.disabledTools?.length) lines.push(`disabled_tools = ${tomlVal(server.disabledTools)}`);
  if (literalHeaders.length) {
    lines.push(`[${sectionKey}.http_headers]`);
    for (const h of literalHeaders) lines.push(`${tomlKey(h.name)} = ${tomlVal(h.value)}`);
  }
  if (envHeaders.length) {
    lines.push(`[${sectionKey}.env_http_headers]`);
    for (const h of envHeaders) {
      lines.push(`${tomlKey(h.name)} = ${tomlVal(h.varName)}`);
    }
  }
  return lines.join("\n");
}

export function renderGrokMcpSection(
  serverName: string,
  server: LibraryMcp,
  options: { overrideUrl?: string; overrideBearerEnv?: string } = {},
): string {
  const sectionKey = `mcp_servers.${tomlKey(serverName)}`;
  const lines: string[] = [`[${sectionKey}]`];

  if (options.overrideUrl) {
    lines.push(`url = ${tomlVal(options.overrideUrl)}`);
    if (server.startupTimeoutSec) lines.push(`startup_timeout_sec = ${tomlVal(server.startupTimeoutSec)}`);
    if (options.overrideBearerEnv) {
      lines.push(`[${sectionKey}.headers]`);
      lines.push(`Authorization = ${tomlVal(`Bearer \${${options.overrideBearerEnv}}`)}`);
    }
    return lines.join("\n");
  }

  if (server.transport === "stdio") {
    lines.push(`command = ${tomlVal(server.command)}`);
    if (server.args.length) lines.push(`args = ${tomlVal(server.args)}`);
    if (server.startupTimeoutSec) lines.push(`startup_timeout_sec = ${tomlVal(server.startupTimeoutSec)}`);
    if (server.env.length) {
      lines.push(`[${sectionKey}.env]`);
      for (const e of server.env) {
        lines.push(`${tomlKey(e.name)} = ${tomlVal(`\${${e.variable}}`)}`);
      }
    }
    return lines.join("\n");
  }

  lines.push(`url = ${tomlVal(server.url)}`);
  if (server.startupTimeoutSec) lines.push(`startup_timeout_sec = ${tomlVal(server.startupTimeoutSec)}`);
  const headerEntries: Array<{ name: string; value: string }> = [];
  for (const h of server.headers ?? []) {
    if (h.credentialId) continue;
    headerEntries.push({ name: h.name, value: h.value });
  }
  if (server.bearerTokenEnv && !headerEntries.some((h) => h.name.toLowerCase() === "authorization")) {
    headerEntries.push({ name: "Authorization", value: `Bearer \${${server.bearerTokenEnv}}` });
  }
  if (headerEntries.length) {
    lines.push(`[${sectionKey}.headers]`);
    for (const h of headerEntries) {
      lines.push(`${tomlKey(h.name)} = ${tomlVal(h.value)}`);
    }
  }
  return lines.join("\n");
}

/** Removes `[mcp_servers.<name>]` (and sub-tables) from a TOML string while preserving all other sections and comments. */
export function removeCodexMcpSection(toml: string, serverName: string): string {
  const lines = configText(toml).split("\n");
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const header = parseTableHeader(line);
    if (header !== null) {
      skipping = matchesServerSection(header, serverName);
    }
    if (!skipping) kept.push(line);
  }
  const clean = kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return clean ? formatConfigText(toml, `${clean}\n`) : "";
}

/** Replaces or appends `[mcp_servers.<name>]` cleanly without altering unrelated TOML content. */
export function upsertCodexMcpSection(toml: string, serverName: string, renderedSection: string): string {
  const without = configText(removeCodexMcpSection(toml, serverName)).trim();
  const next = without ? `${without}\n\n${renderedSection.trim()}\n` : `${renderedSection.trim()}\n`;
  return formatConfigText(toml, next);
}
