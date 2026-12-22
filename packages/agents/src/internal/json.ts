// Small helpers for reading untyped protocol frames defensively, plus credential redaction.

export type JsonObject = { [key: string]: unknown };

export function obj(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseLine(line: string): JsonObject | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
  } catch {
    return null;
  }
}

/** Best-effort text from a content value: string, `{text}`, or an array of text blocks. */
export function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join("\n");
  const o = obj(value);
  if (typeof o.text === "string") return o.text;
  if (o.content !== undefined) return contentText(o.content);
  return "";
}

type SecretProvider = () => Iterable<string>;
const secretProviders = new Set<SecretProvider>();

const AUTH_HEADER_RE = /\b(Bearer|Basic|Ramulus-Host|Ramulus-Device|Ramulus-Agent)\s+[A-Za-z0-9._~+/-]+=*/giu;
const KNOWN_TOKEN_RE =
  /\b(sk-ant-[A-Za-z0-9_-]{10,}|sk-proj-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gu;
const KEY_VALUE_SECRET_RE = /\b([A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD)[A-Z0-9_]*)\s*[:=]\s*\S+/gu;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

let providerEpoch = 0;
let cachedDynamicEpoch = -1;
let cachedDynamicRefs: unknown[] | null = null;
let cachedDynamicRe: RegExp | null = null;

/** Register a dynamic secret provider (e.g. Host SecretVault) so active secret values are always redacted. */
export function registerSecretRedactor(provider: SecretProvider): () => void {
  secretProviders.add(provider);
  providerEpoch++;
  return () => {
    secretProviders.delete(provider);
    providerEpoch++;
  };
}

function resolveDynamicSecretsRegex(): RegExp | null {
  if (secretProviders.size === 0) return null;
  const results: Iterable<string>[] = [];
  const prevRefs = cachedDynamicRefs;
  let allSameRef =
    cachedDynamicEpoch === providerEpoch && prevRefs !== null && prevRefs.length === secretProviders.size;
  let idx = 0;
  for (const provider of secretProviders) {
    const iter = provider();
    results.push(iter);
    if (allSameRef && (!Array.isArray(iter) || prevRefs?.[idx] !== iter)) {
      allSameRef = false;
    }
    idx++;
  }
  if (allSameRef) return cachedDynamicRe;

  const unique = new Set<string>();
  for (const iter of results) {
    for (const secret of iter) {
      if (secret.length >= 12) unique.add(secret);
    }
  }
  const sorted = [...unique].sort((a, b) => b.length - a.length);
  const re = sorted.length > 0 ? new RegExp(sorted.map((s) => s.replace(REGEX_META_RE, "\\$&")).join("|"), "g") : null;
  if (results.every((r) => Array.isArray(r))) {
    cachedDynamicEpoch = providerEpoch;
    cachedDynamicRefs = results;
    cachedDynamicRe = re;
  } else {
    cachedDynamicEpoch = -1;
    cachedDynamicRefs = null;
    cachedDynamicRe = null;
  }
  return re;
}

/** Strip common credential shapes and any registered active Vault secret values from text. */
export function redact(value: string): string {
  if (!value) return value;
  return redactDynamicSecrets(maskCredentials(value).replace(KEY_VALUE_SECRET_RE, "$1=[REDACTED]"));
}

/** Approval text masks assignments separately so shell operators survive redaction. */
export function redactCredentials(value: string): string {
  return redactDynamicSecrets(maskCredentials(value));
}

function maskCredentials(value: string): string {
  return value.replace(AUTH_HEADER_RE, "$1 [REDACTED]").replace(KNOWN_TOKEN_RE, "[REDACTED]");
}

function redactDynamicSecrets(out: string): string {
  const dynamicRe = resolveDynamicSecretsRegex();
  if (dynamicRe) {
    out = out.replace(dynamicRe, "[REDACTED]");
  }
  return out;
}
