// Comment-preserving YAML managed block editor for Goose `config.yaml` (`extensions:`)
// and Hermes Agent `config.yaml` (`mcp_servers:`).
import type { LibraryMcp } from "@ramulus/core";
import { configText, formatConfigText } from "./config-text.ts";

const RAMULUS_BEGIN = "  # ramulus:begin · managed by Ramulus Library";
const RAMULUS_END = "  # ramulus:end";

function yamlStr(value: string): string {
  return JSON.stringify(value);
}

function yamlKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
}

function collectRemoteHeaders(
  server: Extract<LibraryMcp, { transport: "http" | "sse" }>,
): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (const h of server.headers ?? []) {
    if (h.credentialId) continue;
    out.push({ name: h.name, value: h.value });
  }
  if (server.bearerTokenEnv && !out.some((h) => h.name.toLowerCase() === "authorization")) {
    out.push({ name: "Authorization", value: `Bearer \${${server.bearerTokenEnv}}` });
  }
  return out;
}

export function renderGooseExtensionEntry(
  name: string,
  server: LibraryMcp,
  options: { overrideUrl?: string } = {},
): string {
  const lines: string[] = [];
  lines.push(`  ${yamlKey(name)}:`);
  lines.push(`    enabled: true`);
  lines.push(`    name: ${yamlStr(name)}`);
  if (options.overrideUrl) {
    lines.push(`    type: streamable_http`);
    lines.push(`    uri: ${yamlStr(options.overrideUrl)}`);
  } else if (server.transport === "stdio") {
    lines.push(`    type: stdio`);
    lines.push(`    cmd: ${yamlStr(server.command)}`);
    lines.push(`    args: [${server.args.map(yamlStr).join(", ")}]`);
    if (server.env.length) {
      lines.push(`    envs:`);
      for (const e of server.env) {
        lines.push(`      ${yamlKey(e.name)}: ${yamlStr(`\${${e.variable}}`)}`);
      }
    }
  } else {
    lines.push(`    type: streamable_http`);
    lines.push(`    uri: ${yamlStr(server.url)}`);
    const headerEntries = collectRemoteHeaders(server);
    if (headerEntries.length) {
      lines.push(`    headers:`);
      for (const h of headerEntries) {
        lines.push(`      ${yamlKey(h.name)}: ${yamlStr(h.value)}`);
      }
    }
  }
  if (server.startupTimeoutSec) lines.push(`    timeout: ${server.startupTimeoutSec}`);
  return lines.join("\n");
}

export function renderHermesMcpEntry(name: string, server: LibraryMcp, options: { overrideUrl?: string } = {}): string {
  const lines: string[] = [`  ${yamlKey(name)}:`];
  if (options.overrideUrl) {
    lines.push(`    url: ${yamlStr(options.overrideUrl)}`);
  } else if (server.transport === "stdio") {
    lines.push(`    command: ${yamlStr(server.command)}`);
    if (server.args.length) {
      lines.push(`    args: [${server.args.map(yamlStr).join(", ")}]`);
    }
    if (server.env.length) {
      lines.push(`    env:`);
      for (const e of server.env) {
        lines.push(`      ${yamlKey(e.name)}: ${yamlStr(`\${${e.variable}}`)}`);
      }
    }
  } else {
    lines.push(`    url: ${yamlStr(server.url)}`);
    if (server.transport === "sse") {
      lines.push(`    transport: "sse"`);
    }
    const headerEntries = collectRemoteHeaders(server);
    if (headerEntries.length) {
      lines.push(`    headers:`);
      for (const h of headerEntries) {
        lines.push(`      ${yamlKey(h.name)}: ${yamlStr(h.value)}`);
      }
    }
  }
  if (server.startupTimeoutSec) {
    lines.push(`    timeout: ${server.startupTimeoutSec}`);
  }
  return lines.join("\n");
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return String(JSON.parse(trimmed));
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

function parseInlineYamlArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // Fall back to simple comma split for unquoted YAML items
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((part) => unquoteYamlScalar(part))
    .filter(Boolean);
}

interface SectionRange {
  headerIdx: number;
  endIdx: number; // exclusive
}

function findSectionRange(lines: readonly string[], sectionKey: string): SectionRange | null {
  const headerRe = new RegExp(`^${sectionKey}\\s*:(?:\\s*\\{\\s*\\})?(?:\\s*(?:#.*)?)?$`);
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.length - line.trimStart().length === 0 && headerRe.test(line.trim())) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return null;
  let endIdx = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      endIdx = i;
      break;
    }
  }
  return { headerIdx, endIdx };
}

interface EntrySpan {
  headerIdx: number;
  sectionEnd: number;
  start: number;
  end: number; // exclusive (trailing blank lines trimmed)
  entryIndent: number;
}

function findEntrySpan(lines: readonly string[], sectionKey: string, entryName: string): EntrySpan | null {
  const range = findSectionRange(lines, sectionKey);
  if (!range) return null;
  let entryIndent = -1;
  for (let i = range.headerIdx + 1; i < range.endIdx; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (entryIndent === -1) entryIndent = indent;
    if (indent !== entryIndent) continue;
    const m = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:(.*)$/.exec(trimmed);
    if (!m?.[1]) continue;
    if (unquoteYamlScalar(m[1]) !== entryName) continue;
    let end = i + 1;
    while (end < range.endIdx) {
      const nextLine = lines[end] ?? "";
      const nextTrimmed = nextLine.trim();
      if (!nextTrimmed) {
        end++;
        continue;
      }
      const nextIndent = nextLine.length - nextLine.trimStart().length;
      if (nextIndent <= entryIndent) break;
      end++;
    }
    let contentEnd = end;
    while (contentEnd > i + 1 && !(lines[contentEnd - 1] ?? "").trim()) contentEnd--;
    return {
      headerIdx: range.headerIdx,
      sectionEnd: range.endIdx,
      start: i,
      end: contentEnd,
      entryIndent,
    };
  }
  return null;
}

function cleanupEmptySectionHeader(lines: string[], sectionKey: string): string[] {
  // First strip any empty managed marker pair left behind after removing entries.
  const withoutEmptyMarkers: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() === RAMULUS_BEGIN.trim()) {
      let j = i + 1;
      while (j < lines.length && !(lines[j] ?? "").trim()) j++;
      if (j < lines.length && (lines[j] ?? "").trim() === RAMULUS_END.trim()) {
        i = j;
        continue;
      }
    }
    withoutEmptyMarkers.push(lines[i] ?? "");
  }
  const range = findSectionRange(withoutEmptyMarkers, sectionKey);
  if (!range) return withoutEmptyMarkers;
  let hasChildContent = false;
  for (let i = range.headerIdx + 1; i < range.endIdx; i++) {
    const line = withoutEmptyMarkers[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (line.length - line.trimStart().length > 0) {
      hasChildContent = true;
      break;
    }
  }
  if (!hasChildContent) {
    withoutEmptyMarkers.splice(range.headerIdx, 1);
  }
  return withoutEmptyMarkers;
}

function extractYamlSectionEntry(yaml: string, sectionKey: string, entryName: string): string | null {
  const lines = configText(yaml).split("\n");
  const span = findEntrySpan(lines, sectionKey, entryName);
  if (!span) return null;
  return lines.slice(span.start, span.end).join("\n");
}

function isInsideYamlManagedBlock(yaml: string, sectionKey: string, entryName: string): boolean {
  const lines = configText(yaml).split("\n");
  const span = findEntrySpan(lines, sectionKey, entryName);
  if (!span) return false;
  let beginIdx = -1;
  let endIdx = -1;
  for (let i = span.headerIdx + 1; i < span.sectionEnd; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === RAMULUS_BEGIN.trim() && beginIdx < 0) beginIdx = i;
    else if (trimmed === RAMULUS_END.trim() && beginIdx >= 0) {
      endIdx = i;
      break;
    }
  }
  return beginIdx >= 0 && endIdx > beginIdx && span.start > beginIdx && span.start < endIdx;
}

function readYamlSectionNames(yaml: string, sectionKey: string): string[] {
  const lines = configText(yaml).split("\n");
  const range = findSectionRange(lines, sectionKey);
  if (!range) return [];
  const names: string[] = [];
  let entryIndent = -1;
  for (let i = range.headerIdx + 1; i < range.endIdx; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (entryIndent === -1) entryIndent = indent;
    if (indent !== entryIndent) continue;
    const m = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:(.*)$/.exec(trimmed);
    if (m?.[1]) names.push(unquoteYamlScalar(m[1]));
  }
  return names;
}

function removeYamlSectionEntry(yaml: string, sectionKey: string, entryName: string): string {
  const normalized = configText(yaml);
  const lines = normalized.split("\n");
  const span = findEntrySpan(lines, sectionKey, entryName);
  if (!span) return yaml;
  const remaining = [...lines.slice(0, span.start), ...lines.slice(span.end)];
  const cleanedLines = cleanupEmptySectionHeader(remaining, sectionKey);
  const clean = cleanedLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return clean ? formatConfigText(yaml, `${clean}\n`) : "";
}

function mergeYamlSection(existing: string | null, sectionKey: string, renderedEntries: string): string | null {
  const normalized = configText(existing ?? "");
  const startIdx = normalized.indexOf(RAMULUS_BEGIN);
  let base = normalized;
  if (startIdx >= 0) {
    const endIdx = normalized.indexOf(RAMULUS_END, startIdx + RAMULUS_BEGIN.length);
    if (endIdx >= 0) {
      const before = normalized.slice(0, startIdx).replace(/\n+$/, "");
      const after = normalized.slice(endIdx + RAMULUS_END.length).replace(/^\n+/, "");
      base = [before, after].filter(Boolean).join("\n");
    }
  }
  if (!renderedEntries.trim()) {
    if (base === normalized) return existing;
    const cleanedLines = cleanupEmptySectionHeader(base.split("\n"), sectionKey);
    const clean = cleanedLines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return clean ? formatConfigText(existing, `${clean}\n`) : null;
  }
  const block = `${RAMULUS_BEGIN}\n${renderedEntries}\n${RAMULUS_END}`;
  const sectionHeaderRe = new RegExp(`^(${sectionKey}\\s*:)(?:\\s*\\{\\s*\\})?(.*)$`, "m");
  if (sectionHeaderRe.test(base)) {
    const updated = base.replace(sectionHeaderRe, (_, key, tail) => `${key}${tail}\n${block}`);
    return formatConfigText(existing, `${updated.trim()}\n`);
  }
  const trimmed = base.trim();
  return formatConfigText(
    existing,
    trimmed ? `${trimmed}\n\n${sectionKey}:\n${block}\n` : `${sectionKey}:\n${block}\n`,
  );
}

function insertOutsideManagedBlock(yaml: string | null, sectionKey: string, snippet: string): string {
  const normalized = configText(yaml ?? "").trim();
  if (!normalized) return formatConfigText(yaml, `${sectionKey}:\n${snippet}\n`);
  const endIdx = normalized.indexOf(RAMULUS_END);
  if (endIdx >= 0) {
    const pos = endIdx + RAMULUS_END.length;
    return formatConfigText(yaml, `${normalized.slice(0, pos)}\n${snippet}${normalized.slice(pos)}\n`);
  }
  const sectionHeaderRe = new RegExp(`^(${sectionKey}\\s*:)(?:\\s*\\{\\s*\\})?(.*)$`, "m");
  if (sectionHeaderRe.test(normalized)) {
    const updated = normalized.replace(sectionHeaderRe, (_, key, tail) => `${key}${tail}\n${snippet}`);
    return formatConfigText(yaml, `${updated.trim()}\n`);
  }
  return formatConfigText(yaml, `${normalized}\n\n${sectionKey}:\n${snippet}\n`);
}

export function mergeGooseConfigYaml(existing: string | null, renderedEntries: string): string | null {
  return mergeYamlSection(existing, "extensions", renderedEntries);
}

export function extractGooseExtensionEntry(yaml: string, serverName: string): string | null {
  return extractYamlSectionEntry(yaml, "extensions", serverName);
}

export function isInsideGooseManagedBlock(yaml: string, serverName: string): boolean {
  return isInsideYamlManagedBlock(yaml, "extensions", serverName);
}

export function removeGooseMcpYaml(yaml: string, serverName: string): string {
  return removeYamlSectionEntry(yaml, "extensions", serverName);
}

export function insertGooseManualEntry(yaml: string | null, snippet: string): string {
  return insertOutsideManagedBlock(yaml, "extensions", snippet);
}

export function mergeHermesMcpYaml(existing: string | null, renderedEntries: string): string | null {
  return mergeYamlSection(existing, "mcp_servers", renderedEntries);
}

export function extractHermesMcpEntry(yaml: string, serverName: string): string | null {
  return extractYamlSectionEntry(yaml, "mcp_servers", serverName);
}

export function isInsideHermesManagedBlock(yaml: string, serverName: string): boolean {
  return isInsideYamlManagedBlock(yaml, "mcp_servers", serverName);
}

export function readHermesMcpNames(yaml: string): string[] {
  return readYamlSectionNames(yaml, "mcp_servers");
}

export function removeHermesMcpYaml(yaml: string, serverName: string): string {
  return removeYamlSectionEntry(yaml, "mcp_servers", serverName);
}

export function insertHermesManualEntry(yaml: string | null, snippet: string): string {
  return insertOutsideManagedBlock(yaml, "mcp_servers", snippet);
}

export interface GooseExtensionSummary {
  name: string;
  transport: "stdio" | "http" | "sse";
  summary: string;
  command?: string;
  args?: string[];
  url?: string;
  timeout?: number;
}

export type HermesMcpSummary = GooseExtensionSummary;

/** Read-only parser for MCP entries under `extensions:` in Goose `config.yaml` (secrets excluded). */
export function listGooseMcpExtensions(yaml: string): GooseExtensionSummary[] {
  const lines = configText(yaml).split("\n");
  const out: GooseExtensionSummary[] = [];
  let inExtensions = false;
  let extIndent = -1;
  let curName: string | null = null;
  let curIndent = -1;
  let fieldIndent = -1;
  let inArgsList = false;
  let cur: {
    type?: string;
    cmd?: string;
    args: string[];
    uri?: string;
    timeout?: number;
    enabled?: boolean;
  } | null = null;

  const flush = () => {
    if (!curName || !cur) return;
    if (cur.enabled === false) return;
    const type = (cur.type ?? "").toLowerCase();
    if ((type === "streamable_http" || type === "sse" || type === "http" || (!type && cur.uri)) && cur.uri) {
      const transport: "http" | "sse" = type === "sse" ? "sse" : "http";
      out.push({
        name: curName,
        transport,
        summary: cur.uri,
        url: cur.uri,
        ...(cur.timeout ? { timeout: cur.timeout } : {}),
      });
    } else if ((type === "stdio" || (!type && cur.cmd)) && cur.cmd) {
      out.push({
        name: curName,
        transport: "stdio",
        summary: [cur.cmd, ...cur.args].join(" ").trim(),
        command: cur.cmd,
        args: cur.args,
        ...(cur.timeout ? { timeout: cur.timeout } : {}),
      });
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    if (!inExtensions) {
      if (indent === 0 && /^extensions\s*:/.test(trimmed)) {
        inExtensions = true;
        extIndent = indent;
      }
      continue;
    }

    if (indent <= extIndent) {
      flush();
      curName = null;
      cur = null;
      inExtensions = false;
      continue;
    }

    if (curIndent === -1 || indent === curIndent) {
      const keyMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*$/.exec(trimmed);
      if (keyMatch?.[1]) {
        flush();
        curIndent = indent;
        fieldIndent = -1;
        curName = unquoteYamlScalar(keyMatch[1]);
        cur = { args: [] };
        inArgsList = false;
        continue;
      }
    }

    if (!cur || curIndent === -1 || indent <= curIndent) continue;

    if (inArgsList && trimmed.startsWith("- ")) {
      cur.args.push(unquoteYamlScalar(trimmed.slice(2)));
      continue;
    }
    inArgsList = false;

    if (fieldIndent === -1) fieldIndent = indent;
    if (indent !== fieldIndent) continue;

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv?.[1]) continue;
    const key = kv[1];
    const val = (kv[2] ?? "").trim();
    if (key === "type") cur.type = unquoteYamlScalar(val);
    else if (key === "cmd") cur.cmd = unquoteYamlScalar(val);
    else if (key === "uri") cur.uri = unquoteYamlScalar(val);
    else if (key === "enabled") cur.enabled = val.toLowerCase() !== "false";
    else if (key === "timeout") {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) cur.timeout = Math.round(n);
    } else if (key === "args") {
      if (val.startsWith("[")) cur.args = parseInlineYamlArray(val);
      else if (!val) inArgsList = true;
    }
  }
  flush();
  return out;
}

/** Read-only parser for MCP entries under `mcp_servers:` in Hermes `config.yaml` (secrets excluded). */
export function listHermesMcpServers(yaml: string): HermesMcpSummary[] {
  const lines = configText(yaml).split("\n");
  const out: HermesMcpSummary[] = [];
  let inServers = false;
  let rootIndent = -1;
  let curName: string | null = null;
  let curIndent = -1;
  let fieldIndent = -1;
  let inArgsList = false;
  let cur: {
    transport?: string;
    command?: string;
    args: string[];
    url?: string;
    timeout?: number;
    enabled?: boolean;
  } | null = null;

  const flush = () => {
    if (!curName || !cur) return;
    if (cur.enabled === false) return;
    if (cur.url) {
      const t = (cur.transport ?? "").toLowerCase();
      const transport: "http" | "sse" = t === "sse" ? "sse" : "http";
      out.push({
        name: curName,
        transport,
        summary: cur.url,
        url: cur.url,
        ...(cur.timeout ? { timeout: cur.timeout } : {}),
      });
    } else if (cur.command) {
      out.push({
        name: curName,
        transport: "stdio",
        summary: [cur.command, ...cur.args].join(" ").trim(),
        command: cur.command,
        args: cur.args,
        ...(cur.timeout ? { timeout: cur.timeout } : {}),
      });
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    if (!inServers) {
      if (indent === 0 && /^mcp_servers\s*:/.test(trimmed)) {
        inServers = true;
        rootIndent = indent;
      }
      continue;
    }

    if (indent <= rootIndent) {
      flush();
      curName = null;
      cur = null;
      inServers = false;
      continue;
    }

    if (curIndent === -1 || indent === curIndent) {
      const keyMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*$/.exec(trimmed);
      if (keyMatch?.[1]) {
        flush();
        curIndent = indent;
        fieldIndent = -1;
        curName = unquoteYamlScalar(keyMatch[1]);
        cur = { args: [] };
        inArgsList = false;
        continue;
      }
    }

    if (!cur || curIndent === -1 || indent <= curIndent) continue;

    if (inArgsList && trimmed.startsWith("- ")) {
      cur.args.push(unquoteYamlScalar(trimmed.slice(2)));
      continue;
    }
    inArgsList = false;

    if (fieldIndent === -1) fieldIndent = indent;
    if (indent !== fieldIndent) continue;

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv?.[1]) continue;
    const key = kv[1];
    const val = (kv[2] ?? "").trim();
    if (key === "transport" || key === "type") cur.transport = unquoteYamlScalar(val);
    else if (key === "command") cur.command = unquoteYamlScalar(val);
    else if (key === "url") cur.url = unquoteYamlScalar(val);
    else if (key === "enabled") cur.enabled = val.toLowerCase() !== "false";
    else if (key === "timeout" || key === "connect_timeout") {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0 && cur.timeout === undefined) cur.timeout = Math.round(n);
    } else if (key === "args") {
      if (val.startsWith("[")) cur.args = parseInlineYamlArray(val);
      else if (!val) inArgsList = true;
    }
  }
  flush();
  return out;
}
