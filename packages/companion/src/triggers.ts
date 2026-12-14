// Pure triggers/<slug>.yaml parser/serializer, plaintext secret guard, structured filter predicate,
// and whitelist field extractor (browser-safe; zero node:* imports).
import { CompanionTriggerRule, type CompanionTriggerRuleInput } from "@ramulus/core";
import { scanMemorySecrets } from "./memory.ts";
import { sanitizeCompanionSlug, utf8ByteLength } from "./workspace-files.ts";

const ALLOWED_CREDENTIAL_REF_KEYS = new Set(["secretCredentialId", "outboundWebhookCredentialId", "credentialId"]);

const SECRET_KEY_SNAKE_RE =
  /(?:^|[_-])(?:secret|token|password|passwd|pwd|private[_-]?key|api[_-]?key|signing[_-]?key|access[_-]?key|hmac|bearer)(?:$|[_-])/i;
const SECRET_KEY_CAMEL_RE = /(?:Secret|Token|Password|Passwd|PrivateKey|ApiKey|SigningKey|AccessKey)$/;

function isDisallowedSecretKey(key: string): boolean {
  const clean = key.trim();
  if (!clean || ALLOWED_CREDENTIAL_REF_KEYS.has(clean)) return false;
  return SECRET_KEY_SNAKE_RE.test(clean) || SECRET_KEY_CAMEL_RE.test(clean);
}

function hasNonEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === "string") return val.trim().length > 0;
  if (typeof val === "number" || typeof val === "boolean") return true;
  if (Array.isArray(val)) return val.some(hasNonEmptyValue);
  if (typeof val === "object") {
    return Object.values(val as Record<string, unknown>).some(hasNonEmptyValue);
  }
  return false;
}

function findSecretKeyInNode(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findSecretKeyInNode(item);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (isDisallowedSecretKey(key) && hasNonEmptyValue(value)) {
      return key;
    }
    const nested = findSecretKeyInNode(value);
    if (nested) return nested;
  }
  return null;
}

export function validateTriggerYamlSecrets(
  yamlText: string,
  preParsedMap?: Record<string, unknown>,
): { ok: true } | { ok: false; code: "secret_rejected"; reason: string } {
  const scan = scanMemorySecrets(yamlText);
  if (!scan.ok) return { ok: false, code: "secret_rejected", reason: scan.reason };

  // 1. Walk parsed YAML + inline JSON structure so nested/JSON-embedded secret keys are caught.
  const parsedMap = preParsedMap ?? parseSimpleYamlMap(yamlText);
  const treeHit = findSecretKeyInNode(parsedMap);
  if (treeHit) {
    return {
      ok: false,
      code: "secret_rejected",
      reason: `triggers/*.yaml must not contain plaintext "${treeHit}"; store secrets in Host Vault and reference secretCredentialId.`,
    };
  }

  // 2. Fallback line-level guard for raw YAML lines that may fail structured nesting.
  for (const rawLine of yamlText.replace(/\r\n/g, "\n").split("\n")) {
    const line = stripYamlLineComment(rawLine).trim();
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line
      .slice(0, colonIdx)
      .trim()
      .replace(/^["']|["']$/g, "");
    const value = line.slice(colonIdx + 1).trim();
    if (isDisallowedSecretKey(key) && value && value !== "null" && !value.startsWith("cred_")) {
      return {
        ok: false,
        code: "secret_rejected",
        reason: `triggers/*.yaml must not contain plaintext "${key}"; store secrets in Host Vault and reference secretCredentialId.`,
      };
    }
  }
  return { ok: true };
}

function formatYamlScalar(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  if (typeof val === "string") return JSON.stringify(val);
  return JSON.stringify(val);
}

function renderYamlBlock(obj: Record<string, unknown>, indent = 0): string[] {
  const pad = " ".repeat(indent);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}${key}: []`);
      } else if (value.every((v) => typeof v !== "object" || v === null)) {
        lines.push(`${pad}${key}: [${value.map(formatYamlScalar).join(", ")}]`);
      } else {
        lines.push(`${pad}${key}: ${JSON.stringify(value)}`);
      }
    } else if (value && typeof value === "object") {
      lines.push(`${pad}${key}:`);
      lines.push(...renderYamlBlock(value as Record<string, unknown>, indent + 2));
    } else {
      lines.push(`${pad}${key}: ${formatYamlScalar(value)}`);
    }
  }
  return lines;
}

export function renderTriggerYaml(
  rule: Pick<
    CompanionTriggerRule,
    | "slug"
    | "title"
    | "enabled"
    | "source"
    | "filter"
    | "fields"
    | "debounceMs"
    | "coalesceWindowSec"
    | "cooldownSec"
    | "overlap"
    | "quietHoursPolicy"
    | "untrustedSource"
    | "grantCap"
    | "notificationMode"
    | "instructionBrief"
  >,
): string {
  const doc: Record<string, unknown> = {
    slug: rule.slug,
    title: rule.title,
    enabled: rule.enabled,
    source: rule.source,
    ...(rule.filter && Object.keys(rule.filter).length > 0 ? { filter: rule.filter } : {}),
    fields: rule.fields,
    debounceMs: rule.debounceMs,
    coalesceWindowSec: rule.coalesceWindowSec,
    cooldownSec: rule.cooldownSec,
    overlap: rule.overlap,
    quietHoursPolicy: rule.quietHoursPolicy,
    untrustedSource: rule.untrustedSource,
    grantCap: rule.grantCap,
    notificationMode: rule.notificationMode,
    ...(rule.instructionBrief ? { instructionBrief: rule.instructionBrief } : {}),
  };
  return `${renderYamlBlock(doc).join("\n")}\n`;
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function stripYamlLineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseSimpleYamlMap(yamlText: string): Record<string, unknown> {
  const lines = yamlText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((raw) => {
      const stripped = stripYamlLineComment(raw);
      if (!stripped.trim()) return null;
      const indent = stripped.length - stripped.trimStart().length;
      return { indent, text: stripped.trimStart() };
    })
    .filter((l): l is { indent: number; text: string } => l !== null);

  function parseAt(start: number, minIndent: number): { value: Record<string, unknown>; next: number } {
    const out: Record<string, unknown> = {};
    let i = start;
    while (i < lines.length) {
      const line = lines[i];
      if (!line || line.indent < minIndent) break;
      const colonIdx = line.text.indexOf(":");
      if (colonIdx <= 0) {
        i += 1;
        continue;
      }
      const key = line.text
        .slice(0, colonIdx)
        .trim()
        .replace(/^["']|["']$/g, "");
      const rest = line.text.slice(colonIdx + 1).trim();
      if (rest === "") {
        const next = lines[i + 1];
        if (next && next.indent > line.indent) {
          if (next.text.startsWith("- ")) {
            const arr: unknown[] = [];
            let j = i + 1;
            while (j < lines.length && (lines[j]?.indent ?? -1) >= next.indent && lines[j]?.text.startsWith("- ")) {
              arr.push(parseScalar(lines[j]?.text.slice(2) ?? ""));
              j += 1;
            }
            out[key] = arr;
            i = j;
          } else {
            const sub = parseAt(i + 1, next.indent);
            out[key] = sub.value;
            i = sub.next;
          }
        } else {
          out[key] = null;
          i += 1;
        }
      } else {
        out[key] = parseScalar(rest);
        i += 1;
      }
    }
    return { value: out, next: i };
  }

  return parseAt(0, 0).value;
}

export type ParseTriggerYamlResult =
  | { ok: true; rule: CompanionTriggerRule }
  | { ok: false; code: "secret_rejected" | "invalid_trigger_yaml"; reason: string };

export function parseTriggerYaml(
  yamlText: string,
  defaults: {
    triggerId?: string;
    companionId?: string;
    slug?: string;
    updatedAt?: number;
  } = {},
): ParseTriggerYamlResult {
  const raw = parseSimpleYamlMap(yamlText);
  const secretCheck = validateTriggerYamlSecrets(yamlText, raw);
  if (!secretCheck.ok) return secretCheck;
  const slug = sanitizeCompanionSlug(typeof raw.slug === "string" ? raw.slug : (defaults.slug ?? "trigger"), "trigger");
  const candidate = {
    triggerId: typeof raw.triggerId === "string" ? raw.triggerId : (defaults.triggerId ?? `trg_${slug}`),
    companionId: typeof raw.companionId === "string" ? raw.companionId : (defaults.companionId ?? "companion_default"),
    slug,
    title: typeof raw.title === "string" ? raw.title : slug,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    health: raw.enabled === false ? "disabled" : "ready",
    healthReason: null,
    source: raw.source,
    ...(raw.filter && typeof raw.filter === "object" && !Array.isArray(raw.filter)
      ? { filter: raw.filter as Record<string, unknown> }
      : {}),
    fields: Array.isArray(raw.fields) ? raw.fields : [],
    debounceMs: raw.debounceMs,
    coalesceWindowSec: raw.coalesceWindowSec,
    cooldownSec: raw.cooldownSec,
    overlap: raw.overlap,
    quietHoursPolicy: raw.quietHoursPolicy,
    untrustedSource: raw.untrustedSource,
    grantCap: raw.grantCap,
    notificationMode: raw.notificationMode,
    instructionBrief: raw.instructionBrief,
    yamlRelPath: `triggers/${slug}.yaml`,
    nextRunAt: null,
    updatedAt: defaults.updatedAt ?? 0,
  };

  const parsed = CompanionTriggerRule.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      code: "invalid_trigger_yaml",
      reason: parsed.error.issues.map((iss) => `${iss.path.join(".")}: ${iss.message}`).join("; "),
    };
  }
  return { ok: true, rule: parsed.data };
}

export function buildTriggerRuleFromInput(input: {
  triggerId: string;
  companionId: string;
  data: CompanionTriggerRuleInput;
  now?: number;
}): CompanionTriggerRule {
  const slug = sanitizeCompanionSlug(input.data.slug ?? input.data.title, "trigger");
  return CompanionTriggerRule.parse({
    triggerId: input.triggerId,
    companionId: input.companionId,
    slug,
    title: input.data.title,
    enabled: input.data.enabled,
    health: input.data.enabled ? "ready" : "disabled",
    healthReason: null,
    source: input.data.source,
    ...(input.data.filter ? { filter: input.data.filter } : {}),
    fields: input.data.fields,
    debounceMs: input.data.debounceMs,
    coalesceWindowSec: input.data.coalesceWindowSec,
    cooldownSec: input.data.cooldownSec,
    overlap: input.data.overlap,
    quietHoursPolicy: input.data.quietHoursPolicy,
    untrustedSource: input.data.untrustedSource,
    grantCap: input.data.grantCap,
    notificationMode: input.data.notificationMode,
    instructionBrief: input.data.instructionBrief,
    yamlRelPath: `triggers/${slug}.yaml`,
    nextRunAt: null,
    updatedAt: input.now ?? Date.now(),
  });
}

// ── Filter Predicate & Whitelist Field Extraction ─────────────────────────────

export function readDotPath(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const seg of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

function matchesCondition(actual: unknown, expected: unknown): boolean {
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    const ops = expected as Record<string, unknown>;
    if ("$eq" in ops && actual !== ops.$eq) return false;
    if ("$ne" in ops && actual === ops.$ne) return false;
    if ("$in" in ops) {
      if (!Array.isArray(ops.$in) || !ops.$in.includes(actual)) return false;
    }
    if ("$nin" in ops) {
      if (Array.isArray(ops.$nin) && ops.$nin.includes(actual)) return false;
    }
    if ("$exists" in ops) {
      const exists = actual !== undefined && actual !== null;
      if (Boolean(ops.$exists) !== exists) return false;
    }
    if ("$contains" in ops) {
      const needle = String(ops.$contains);
      if (typeof actual === "string") {
        if (!actual.includes(needle)) return false;
      } else if (Array.isArray(actual)) {
        if (!actual.includes(ops.$contains)) return false;
      } else {
        return false;
      }
    }
    if ("$prefix" in ops) {
      if (typeof actual !== "string" || !actual.startsWith(String(ops.$prefix))) return false;
    }
    return true;
  }
  return actual === expected;
}

export function evaluateTriggerFilter(
  filter: Record<string, unknown> | undefined,
  payload: Record<string, unknown>,
): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [key, expected] of Object.entries(filter)) {
    if (key === "$and" && Array.isArray(expected)) {
      if (
        !expected.every(
          (sub) =>
            typeof sub === "object" && sub !== null && evaluateTriggerFilter(sub as Record<string, unknown>, payload),
        )
      ) {
        return false;
      }
      continue;
    }
    if (key === "$or" && Array.isArray(expected)) {
      if (
        !expected.some(
          (sub) =>
            typeof sub === "object" && sub !== null && evaluateTriggerFilter(sub as Record<string, unknown>, payload),
        )
      ) {
        return false;
      }
      continue;
    }
    const actual = readDotPath(payload, key);
    if (!matchesCondition(actual, expected)) return false;
  }
  return true;
}

function sanitizeExtractedValue(val: unknown, maxBytes: number): unknown {
  if (val === null || typeof val === "boolean" || typeof val === "number") return val;
  if (typeof val === "string") {
    if (utf8ByteLength(val) <= maxBytes) return val;
    return `${val.slice(0, Math.max(32, Math.floor(maxBytes / 2)))}…`;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 16).map((item) => sanitizeExtractedValue(item, Math.min(256, maxBytes)));
  }
  if (typeof val === "object") {
    const serialized = JSON.stringify(val);
    if (utf8ByteLength(serialized) <= maxBytes) return val;
    return serialized.slice(0, Math.max(64, Math.floor(maxBytes / 2)));
  }
  return String(val);
}

/**
 * Extracts only declared `fields` (supports dot paths) into a flat sanitized payload,
 * stripping untrusted arbitrary webhook/event body keys to reduce Prompt Injection surface.
 */
export function extractWhitelistedFields(
  payload: Record<string, unknown>,
  fields: readonly string[],
  maxValueBytes = 1024,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const cleanField = field.trim();
    if (!cleanField) continue;
    const val = readDotPath(payload, cleanField);
    if (val !== undefined) {
      out[cleanField] = sanitizeExtractedValue(val, maxValueBytes);
    }
  }
  return out;
}
