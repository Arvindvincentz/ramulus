// Layer 2 Zero-Knowledge E2EE Cloud Sync Engine (PBKDF2-SHA256 + AES-256-GCM).
// The Cloud Control Plane NEVER receives the Sync Master Key, passphrase, or plaintext payloads.
// Supports monotonic incremental cursors, per-object CAS conflict resolution, and tombstone deletions.
import {
  ALL_CLOUD_SYNC_NAMESPACES,
  CLOUD_SYNC_ID_RE,
  CLOUD_SYNC_MAX_BATCH_BYTES,
  CLOUD_SYNC_MAX_ITEM_BYTES,
  CLOUD_SYNC_MAX_PUSH_ITEMS,
  type CloudShareKind,
  type CloudSyncEnvelope,
  type CloudSyncNamespace,
  type CloudSyncPushItem,
  type CloudSyncVaultMeta,
  cloudSyncEnvelopeAad,
  splitHostScope,
} from "@ramulus/core";
import type { CloudClient } from "./cloud-client.ts";

export const DEFAULT_SYNC_KDF_ITERATIONS = 310_000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SYNC_KEY_STORAGE_PREFIX = "ramulus.cloud.sync.key.v1:";
const SYNC_STATE_STORAGE_PREFIX = "ramulus.cloud.sync.state.v1:";
const SYNC_PUSH_BATCH_MAX_ITEMS = Math.min(40, CLOUD_SYNC_MAX_PUSH_ITEMS);
const SYNC_PUSH_BATCH_MAX_BYTES = Math.min(448 * 1024, CLOUD_SYNC_MAX_BATCH_BYTES);
const SYNC_NAMESPACE_SET = new Set<string>(ALL_CLOUD_SYNC_NAMESPACES);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

/** Generates a 24-character human-readable Crockford Base32 Recovery Key (120 bits of entropy). */
export function generateSyncRecoveryKey(): string {
  const bytes = randomBytes(24);
  const groups: string[] = [];
  for (let g = 0; g < 6; g++) {
    let chunk = "";
    for (let i = 0; i < 4; i++) {
      chunk += CROCKFORD[(bytes[g * 4 + i] ?? 0) & 31] ?? "0";
    }
    groups.push(chunk);
  }
  return groups.join("-");
}

export function generateSyncSalt(): string {
  return toB64Url(randomBytes(24));
}

export interface DerivedSyncKey {
  key: CryptoKey;
  rawKeyB64: string;
  keyCheck: string;
  kdfSalt: string;
  kdfIterations: number;
}

async function computeKeyCheck(rawKeyBytes: Uint8Array, kdfSalt: string): Promise<string> {
  const prefix = textEncoder.encode(`ramulus-sync-keycheck-v1:${kdfSalt}:`);
  const combined = new Uint8Array(prefix.byteLength + rawKeyBytes.byteLength);
  combined.set(prefix, 0);
  combined.set(rawKeyBytes, prefix.byteLength);
  const digest = await crypto.subtle.digest("SHA-256", combined);
  return toB64Url(new Uint8Array(digest));
}

/**
 * Derives a 256-bit AES-GCM Sync Master Key and deterministic `keyCheck` from a user passphrase
 * or Recovery Key using PBKDF2-SHA256. Never transmits raw key or passphrase to the server.
 */
export async function deriveSyncKeyMaterial(
  passphrase: string,
  kdfSalt: string,
  kdfIterations = DEFAULT_SYNC_KDF_ITERATIONS,
): Promise<DerivedSyncKey> {
  const normalized = passphrase.trim();
  if (normalized.length < 8) {
    throw new Error("Sync passphrase must be at least 8 characters");
  }
  const baseKey = await crypto.subtle.importKey("raw", textEncoder.encode(normalized), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: textEncoder.encode(`ramulus-sync-kdf-v1:${kdfSalt}`),
      iterations: kdfIterations,
    },
    baseKey,
    256,
  );
  const rawBytes = new Uint8Array(bits);
  const key = await crypto.subtle.importKey("raw", rawBytes, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const keyCheck = await computeKeyCheck(rawBytes, kdfSalt);
  return {
    key,
    rawKeyB64: toB64Url(rawBytes),
    keyCheck,
    kdfSalt,
    kdfIterations,
  };
}

export async function importCachedSyncKey(rawKeyB64: string): Promise<CryptoKey> {
  const rawBytes = fromB64Url(rawKeyB64);
  if (rawBytes.byteLength !== 32) {
    throw new Error("Invalid cached E2EE sync key length");
  }
  return crypto.subtle.importKey("raw", rawBytes, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function encryptSyncPayload(
  key: CryptoKey,
  accountId: string,
  namespace: CloudSyncNamespace,
  syncId: string,
  version: number,
  payload: unknown,
): Promise<{ ciphertext: string; iv: string }> {
  const iv = randomBytes(12);
  const aad = cloudSyncEnvelopeAad(accountId, namespace, syncId, version);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, plaintext);
  return {
    ciphertext: toB64Url(new Uint8Array(encrypted)),
    iv: toB64Url(iv),
  };
}

export async function decryptSyncPayload<T = unknown>(
  key: CryptoKey,
  accountId: string,
  envelope: Pick<CloudSyncEnvelope, "namespace" | "syncId" | "version" | "ciphertext" | "iv">,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    const iv = fromB64Url(envelope.iv);
    const ciphertext = fromB64Url(envelope.ciphertext);
    const aad = cloudSyncEnvelopeAad(accountId, envelope.namespace, envelope.syncId, envelope.version);
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, ciphertext);
    const parsed = JSON.parse(textDecoder.decode(new Uint8Array(decrypted))) as T;
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Decryption failed" };
  }
}

// ── Local Persistence (Per-Account Device-Scoped Cache) ──────────────────────

export interface StoredSyncKeyRecord {
  rawKeyB64: string;
  kdfSalt: string;
  kdfIterations: number;
  keyCheck: string;
  vaultVersion: number;
  unlockedAt: number;
}

export interface LocalSyncState {
  cursor: number;
  vaultVersion: number;
  /** Last known remote version keyed by `${namespace}:${syncId}`. */
  versions: Record<string, number>;
  /** Last synced payload digest keyed by `${namespace}:${syncId}` so unchanged records never re-push. */
  digests: Record<string, string>;
  /** Tombstone timestamps (`deletedAt`) for locally deleted items keyed by `${namespace}:${syncId}`. */
  tombstones: Record<string, number>;
  enabledNamespaces: Record<CloudSyncNamespace, boolean>;
  lastSyncedAt: number | null;
  lastError: string | null;
}

export function defaultEnabledNamespaces(): Record<CloudSyncNamespace, boolean> {
  return {
    preferences: true,
    library: true,
    host_aliases: true,
    companion_personas: true,
    prompt_templates: true,
    workspace_blueprints: true,
  };
}

export function createEmptyLocalSyncState(): LocalSyncState {
  return {
    cursor: 0,
    vaultVersion: 0,
    versions: {},
    digests: {},
    tombstones: {},
    enabledNamespaces: defaultEnabledNamespaces(),
    lastSyncedAt: null,
    lastError: null,
  };
}

export function syncRecordKey(namespace: CloudSyncNamespace, syncId: string): string {
  return `${namespace}:${syncId}`;
}

function fnv1a64Hex(input: string, seed: bigint): string {
  let h = seed;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const bytes = textEncoder.encode(input);
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i] ?? 0);
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, "0");
}

function syncIdHashHex(canonical: string): string {
  // Two independent 64-bit FNV-1a passes -> 24 hex chars (96 bits), synchronous & deterministic across runtimes.
  const a = fnv1a64Hex(canonical, 0xcbf29ce484222325n);
  const b = fnv1a64Hex(`\0${canonical}`, 0x84222325cbf29ce4n);
  return `${a}${b.slice(0, 8)}`;
}

function tryDecodeHostIdFromSourceKey(sourceKey: string): string | null {
  try {
    const decoded = decodeURIComponent(sourceKey);
    const parsed = JSON.parse(decoded) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].trim()) {
      return parsed[0].trim();
    }
  } catch {
    // Non-JSON source key (e.g. fixture or custom prefix)
  }
  return null;
}

/**
 * Extracts stable Host and resource IDs from a possibly HostDirectory-scoped identifier.
 * Drops transient `dataEpoch` and device-specific `grantId` so the same entity on a Host produces
 * identical sync identity across Desktop, Web, and paired Mobile clients.
 */
export function parseCloudSyncEntityId(
  id: string,
  fallbackHostId?: string | null,
): { prefix: string | null; hostId: string | null; rawId: string } {
  const trimmed = id.trim();
  const { sourceKey, rawId } = splitHostScope(trimmed);
  if (!sourceKey) {
    return { prefix: null, hostId: fallbackHostId?.trim() || null, rawId };
  }
  const directHostId = tryDecodeHostIdFromSourceKey(sourceKey);
  if (directHostId) {
    return { prefix: null, hostId: directHostId, rawId };
  }
  const colonIdx = sourceKey.indexOf(":");
  if (colonIdx > 0) {
    const maybePrefix = sourceKey.slice(0, colonIdx).trim();
    const restSource = sourceKey.slice(colonIdx + 1);
    const nestedHostId = tryDecodeHostIdFromSourceKey(restSource);
    if (nestedHostId) {
      return { prefix: maybePrefix || null, hostId: nestedHostId, rawId };
    }
    if (/^[A-Za-z0-9_.-]{1,32}$/.test(maybePrefix) && restSource.trim()) {
      return { prefix: maybePrefix, hostId: restSource.trim(), rawId };
    }
  }
  return { prefix: null, hostId: sourceKey.trim() || fallbackHostId?.trim() || null, rawId };
}

/**
 * Normalizes any local or `HostDirectory`-scoped identifier into a deterministic Cloud Sync `syncId`
 * guaranteed to satisfy `CLOUD_SYNC_ID_RE` (`/^[A-Za-z0-9_.:-]{1,128}$/`).
 * Already-valid plain IDs (such as `"global"`, `"aliases"`, or `"<hostId>:<rawId>"`) pass through unchanged.
 */
export function normalizeCloudSyncId(
  raw: string,
  options?: { prefix?: string | null; hostId?: string | null },
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const parsed = parseCloudSyncEntityId(trimmed, options?.hostId);
  const rawId = parsed.rawId.trim();
  if (!rawId) return null;

  const prefix = options?.prefix?.trim() || parsed.prefix || null;
  const hostId = parsed.hostId?.trim() || null;

  const parts: string[] = [];
  if (prefix) parts.push(prefix);
  if (hostId) parts.push(hostId);
  parts.push(rawId);

  const candidate = parts.join(":");
  if (CLOUD_SYNC_ID_RE.test(candidate)) {
    return candidate;
  }

  const hash = syncIdHashHex(candidate);
  let safeHead = candidate.replace(/[^A-Za-z0-9_.:-]+/g, "_");
  while (safeHead.startsWith("_")) safeHead = safeHead.slice(1);
  while (safeHead.endsWith("_")) safeHead = safeHead.slice(0, -1);
  safeHead = safeHead.slice(0, 100);
  return `${safeHead ? `${safeHead}_` : "id_"}${hash}`;
}

function isValidLocalSyncRecordKey(recordKey: string): boolean {
  const sep = recordKey.indexOf(":");
  if (sep <= 0) return false;
  const ns = recordKey.slice(0, sep);
  const syncId = recordKey.slice(sep + 1);
  return SYNC_NAMESPACE_SET.has(ns) && CLOUD_SYNC_ID_RE.test(syncId);
}

export function loadStoredSyncKey(accountId: string): StoredSyncKeyRecord | null {
  try {
    const raw = globalThis.localStorage?.getItem(`${SYNC_KEY_STORAGE_PREFIX}${accountId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSyncKeyRecord>;
    if (
      typeof parsed.rawKeyB64 === "string" &&
      typeof parsed.kdfSalt === "string" &&
      typeof parsed.keyCheck === "string" &&
      typeof parsed.vaultVersion === "number"
    ) {
      return {
        rawKeyB64: parsed.rawKeyB64,
        kdfSalt: parsed.kdfSalt,
        kdfIterations: typeof parsed.kdfIterations === "number" ? parsed.kdfIterations : DEFAULT_SYNC_KDF_ITERATIONS,
        keyCheck: parsed.keyCheck,
        vaultVersion: parsed.vaultVersion,
        unlockedAt: typeof parsed.unlockedAt === "number" ? parsed.unlockedAt : Date.now(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredSyncKey(accountId: string, record: StoredSyncKeyRecord | null): void {
  try {
    const k = `${SYNC_KEY_STORAGE_PREFIX}${accountId}`;
    if (!record) globalThis.localStorage?.removeItem(k);
    else globalThis.localStorage?.setItem(k, JSON.stringify(record));
  } catch {
    // Ignore private/restricted storage
  }
}

export function loadLocalSyncState(accountId: string): LocalSyncState {
  try {
    const raw = globalThis.localStorage?.getItem(`${SYNC_STATE_STORAGE_PREFIX}${accountId}`);
    if (!raw) return createEmptyLocalSyncState();
    const parsed = JSON.parse(raw) as Partial<LocalSyncState>;
    const defaults = createEmptyLocalSyncState();
    const versions: Record<string, number> = {};
    if (parsed.versions && typeof parsed.versions === "object") {
      for (const [k, v] of Object.entries(parsed.versions)) {
        if (isValidLocalSyncRecordKey(k) && typeof v === "number" && Number.isFinite(v) && v >= 0) {
          versions[k] = Math.trunc(v);
        }
      }
    }
    const digests: Record<string, string> = {};
    if (parsed.digests && typeof parsed.digests === "object") {
      for (const [k, v] of Object.entries(parsed.digests)) {
        if (isValidLocalSyncRecordKey(k) && typeof v === "string") {
          digests[k] = v;
        }
      }
    }
    const tombstones: Record<string, number> = {};
    if (parsed.tombstones && typeof parsed.tombstones === "object") {
      for (const [k, v] of Object.entries(parsed.tombstones)) {
        if (isValidLocalSyncRecordKey(k) && typeof v === "number" && Number.isFinite(v) && v > 0) {
          tombstones[k] = Math.trunc(v);
        }
      }
    }
    const enabledNamespaces = defaults.enabledNamespaces;
    for (const namespace of ALL_CLOUD_SYNC_NAMESPACES) {
      const enabled = parsed.enabledNamespaces?.[namespace];
      if (typeof enabled === "boolean") enabledNamespaces[namespace] = enabled;
    }
    const result: LocalSyncState = {
      cursor:
        typeof parsed.cursor === "number" && Number.isFinite(parsed.cursor) && parsed.cursor >= 0
          ? Math.trunc(parsed.cursor)
          : 0,
      vaultVersion:
        typeof parsed.vaultVersion === "number" && Number.isFinite(parsed.vaultVersion) && parsed.vaultVersion >= 0
          ? Math.trunc(parsed.vaultVersion)
          : 0,
      versions,
      digests,
      tombstones,
      enabledNamespaces,
      lastSyncedAt: typeof parsed.lastSyncedAt === "number" ? parsed.lastSyncedAt : null,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : null,
    };
    if (raw.includes('"drafts"') || raw.includes('"drafts:')) saveLocalSyncState(accountId, result);
    return result;
  } catch {
    return createEmptyLocalSyncState();
  }
}

export function saveLocalSyncState(accountId: string, state: LocalSyncState | null): void {
  try {
    const k = `${SYNC_STATE_STORAGE_PREFIX}${accountId}`;
    if (!state) globalThis.localStorage?.removeItem(k);
    else globalThis.localStorage?.setItem(k, JSON.stringify(state));
  } catch {
    // Ignore storage failures
  }
}

// ── Portable Asset Sanitizers (Privacy Boundary) ─────────────────────────────

const SECRET_KEY_RE = /(?:secret|token|password|apikey|api_key|authorization|cookie|private_?key|credential)/i;
const LOCAL_PATH_KEY_RE =
  /^(?:path|dir|root|cwd|binaryPath|filePath|localPath|sourcePath|localOverride|linkedDir|linkedFile|homeOrigin)$/i;
const ENV_PLACEHOLDER_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const PORTABLE_LIBRARY_KINDS = new Set(["skill", "instruction", "profile", "suite", "mcp"]);
const MAX_PORTABLE_LIBRARY_CONTENT_CHARS = 64_000;

function sanitizeObjectDeep(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeObjectDeep(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k) || LOCAL_PATH_KEY_RE.test(k)) continue;
    out[k] = sanitizeObjectDeep(v, depth + 1);
  }
  return out;
}

function sanitizePortableMcpServer(server: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...server };
  // Never sync per-account static header credential profiles.
  delete copy.headerAccounts;
  delete copy.activeHeaderAccountId;
  if (Array.isArray(copy.headers)) {
    copy.headers = copy.headers
      .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === "object" && !Array.isArray(h)))
      .map((h) => {
        const name = typeof h.name === "string" ? h.name : "";
        const val = typeof h.value === "string" ? h.value.trim() : "";
        // Keep only env-var placeholders (`${VAR}`); strip any literal header secrets.
        return { name, value: ENV_PLACEHOLDER_RE.test(val) ? val : "" };
      })
      .filter((h) => h.name);
  }
  return sanitizeObjectDeep(copy) as Record<string, unknown>;
}

/**
 * Strips machine-local paths, `localOverride`, `localOnly` entries, and any credential-looking fields
 * from a Workspace Library entry (supporting both canonical Host `LibraryEntry` with nested `.resource`
 * and legacy flat portable objects) before encrypting it for Layer 2 E2EE Cloud Sync.
 */
export function extractPortableLibraryRecord(entry: Record<string, unknown>): Record<string, unknown> | null {
  if (entry.localOnly === true) return null;
  const rawEntryId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null;
  if (!rawEntryId) return null;
  const id = parseCloudSyncEntityId(rawEntryId).rawId.trim();
  if (!id) return null;

  const resource =
    entry.resource && typeof entry.resource === "object" && !Array.isArray(entry.resource)
      ? (entry.resource as Record<string, unknown>)
      : null;

  if (resource && typeof resource.kind === "string") {
    const kind = resource.kind;
    if (!PORTABLE_LIBRARY_KINDS.has(kind)) return null;

    let config: unknown;
    if (kind === "mcp") {
      if (resource.server && typeof resource.server === "object" && !Array.isArray(resource.server)) {
        config = sanitizePortableMcpServer(resource.server as Record<string, unknown>);
      }
    } else if (kind === "suite") {
      config = sanitizeObjectDeep({
        orchestration: resource.orchestration,
        requiresProfiles: resource.requiresProfiles,
        requiresSkills: resource.requiresSkills,
        category: resource.category,
        whenToUse: resource.whenToUse,
      });
    } else if (kind === "profile") {
      config = sanitizeObjectDeep({
        archetype: resource.archetype,
        access: resource.access,
        model: resource.model,
        effort: resource.effort,
        optionalLibrarySkills: resource.optionalLibrarySkills,
        optionalLibraryMcp: resource.optionalLibraryMcp,
        category: resource.category,
        whenToUse: resource.whenToUse,
      });
    } else if (kind === "instruction") {
      config = sanitizeObjectDeep({
        order: resource.order,
        setId: resource.setId,
      });
    } else if (kind === "skill") {
      config = sanitizeObjectDeep({
        version: resource.version,
        domain: resource.domain,
        argumentHint: resource.argumentHint,
      });
    }

    const rawContent =
      typeof resource.text === "string" ? resource.text.slice(0, MAX_PORTABLE_LIBRARY_CONTENT_CHARS) : undefined;
    const tags = Array.isArray(entry.tags)
      ? entry.tags
      : typeof entry.group === "string" && entry.group.trim()
        ? [entry.group.trim()]
        : [];
    const updatedAt =
      typeof entry.updatedAt === "number" ? entry.updatedAt : typeof entry.createdAt === "number" ? entry.createdAt : 0;

    return sanitizeObjectDeep({
      id,
      kind,
      name: typeof resource.name === "string" && resource.name.trim() ? resource.name.trim() : id,
      description:
        typeof resource.description === "string"
          ? resource.description
          : typeof entry.note === "string"
            ? entry.note
            : "",
      content: rawContent,
      tags,
      config,
      updatedAt,
    }) as Record<string, unknown>;
  }

  const kind = typeof entry.kind === "string" ? entry.kind : null;
  if (!kind || !PORTABLE_LIBRARY_KINDS.has(kind)) return null;
  const flatContent = entry.content ?? entry.body;
  return sanitizeObjectDeep({
    id,
    kind,
    name: entry.name ?? id,
    description: entry.description ?? "",
    content: typeof flatContent === "string" ? flatContent.slice(0, MAX_PORTABLE_LIBRARY_CONTENT_CHARS) : flatContent,
    tags: Array.isArray(entry.tags) ? entry.tags : [],
    config: entry.config ?? undefined,
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
  }) as Record<string, unknown>;
}

/**
 * Extracts only portable Companion identity & visual customization (SOUL / Look Studio) — never conversation history.
 */
export function extractPortableCompanionPersona(companion: Record<string, unknown>): Record<string, unknown> | null {
  const rawCompanionId = typeof companion.id === "string" && companion.id.trim() ? companion.id.trim() : null;
  if (!rawCompanionId) return null;
  const id = parseCloudSyncEntityId(rawCompanionId).rawId.trim();
  if (!id) return null;
  return sanitizeObjectDeep({
    id,
    name: companion.name ?? "Companion",
    soul: companion.soul ?? undefined,
    look: companion.look ?? undefined,
    persona: companion.persona ?? undefined,
    voice: companion.voice ?? undefined,
    updatedAt: typeof companion.updatedAt === "number" ? companion.updatedAt : 0,
  }) as Record<string, unknown>;
}

/**
 * Extracts portable swap-machine workspace & schedule blueprints (strips absolute local filesystem paths & secrets).
 */
export function extractPortableWorkspaceBlueprint(input: {
  id: string;
  name: string;
  remoteUrl?: string | null;
  defaultBranch?: string | null;
  schedules?: Array<{ id?: string; name?: string; cron?: string; prompt?: string; enabled?: boolean }>;
  updatedAt?: number;
}): Record<string, unknown> | null {
  const id = parseCloudSyncEntityId(input.id.trim()).rawId.trim();
  if (!id) return null;
  return sanitizeObjectDeep({
    id,
    name: input.name.trim().slice(0, 120) || id,
    remoteUrl: input.remoteUrl?.trim() || null,
    defaultBranch: input.defaultBranch?.trim() || null,
    schedules: (input.schedules ?? []).slice(0, 20).map((s) => ({
      id: s.id ? parseCloudSyncEntityId(s.id).rawId : "",
      name: s.name ?? "",
      cron: s.cron ?? "",
      prompt: typeof s.prompt === "string" ? s.prompt.slice(0, 2000) : "",
      enabled: Boolean(s.enabled),
    })),
    updatedAt: input.updatedAt ?? 0,
  }) as Record<string, unknown>;
}

// ── Zero-Knowledge ECDH P-256 Vault Key Handoff ──────────────────────────────

export async function createHandoffKeyPair(): Promise<{ publicJwk: string; privateKey: CryptoKey }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    publicJwk: JSON.stringify({ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, y: pubJwk.y }),
    privateKey: pair.privateKey,
  };
}

export async function sealSyncKeyForHandoff(
  initiatorPubJwkJson: string,
  storedKey: StoredSyncKeyRecord,
): Promise<string> {
  const peerPub = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(initiatorPubJwkJson) as JsonWebKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const sharedAes = await crypto.subtle.deriveKey(
    { name: "ECDH", public: peerPub },
    ephemeral.privateKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = randomBytes(12);
  const aad = textEncoder.encode("ramulus-vault-handoff-v1");
  const plaintext = textEncoder.encode(JSON.stringify(storedKey));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, sharedAes, plaintext),
  );
  const epub = await crypto.subtle.exportKey("jwk", ephemeral.publicKey);
  return JSON.stringify({
    v: 1,
    epub: { kty: epub.kty, crv: epub.crv, x: epub.x, y: epub.y },
    iv: toB64Url(iv),
    ct: toB64Url(ct),
  });
}

export async function openSealedSyncKeyHandoff(
  initiatorPrivateKey: CryptoKey,
  sealedPayloadJson: string,
): Promise<StoredSyncKeyRecord> {
  const parsed = JSON.parse(sealedPayloadJson) as { v?: number; epub?: JsonWebKey; iv?: string; ct?: string };
  if (parsed.v !== 1 || !parsed.epub || !parsed.iv || !parsed.ct) {
    throw new Error("Malformed vault handoff envelope");
  }
  const senderPub = await crypto.subtle.importKey("jwk", parsed.epub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const sharedAes = await crypto.subtle.deriveKey(
    { name: "ECDH", public: senderPub },
    initiatorPrivateKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const aad = textEncoder.encode("ramulus-vault-handoff-v1");
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64Url(parsed.iv), additionalData: aad },
    sharedAes,
    fromB64Url(parsed.ct),
  );
  const record = JSON.parse(textDecoder.decode(plainBuf)) as Partial<StoredSyncKeyRecord>;
  if (
    typeof record.rawKeyB64 !== "string" ||
    typeof record.kdfSalt !== "string" ||
    typeof record.keyCheck !== "string" ||
    typeof record.vaultVersion !== "number"
  ) {
    throw new Error("Decrypted vault handoff payload is incomplete");
  }
  return {
    rawKeyB64: record.rawKeyB64,
    kdfSalt: record.kdfSalt,
    kdfIterations: typeof record.kdfIterations === "number" ? record.kdfIterations : DEFAULT_SYNC_KDF_ITERATIONS,
    keyCheck: record.keyCheck,
    vaultVersion: record.vaultVersion,
    unlockedAt: Date.now(),
  };
}

// ── Zero-Knowledge Encrypted Share Snapshots (`#k=<key>`) ────────────────────

export interface EncryptedShareDocument {
  v: 1;
  kind: CloudShareKind;
  title: string;
  content: string;
  subtitle?: string;
  createdAt: number;
}

export async function encryptShareSnapshot(doc: Omit<EncryptedShareDocument, "v" | "createdAt">): Promise<{
  ciphertext: string;
  iv: string;
  fragmentKey: string;
}> {
  const rawKey = randomBytes(32);
  const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
  const iv = randomBytes(12);
  const payload: EncryptedShareDocument = {
    v: 1,
    kind: doc.kind,
    title: doc.title.trim().slice(0, 160) || "Ramulus Snapshot",
    content: doc.content,
    ...(doc.subtitle ? { subtitle: doc.subtitle.trim().slice(0, 200) } : {}),
    createdAt: Date.now(),
  };
  const aad = textEncoder.encode(`ramulus-share-v1:${doc.kind}`);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      textEncoder.encode(JSON.stringify(payload)),
    ),
  );
  return {
    ciphertext: toB64Url(ct),
    iv: toB64Url(iv),
    fragmentKey: toB64Url(rawKey),
  };
}

export async function decryptShareSnapshot(
  kind: CloudShareKind,
  ciphertext: string,
  iv: string,
  fragmentKey: string,
): Promise<EncryptedShareDocument> {
  const rawKey = fromB64Url(fragmentKey.trim());
  if (rawKey.byteLength !== 32) throw new Error("Invalid share decryption key");
  const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["decrypt"]);
  const aad = textEncoder.encode(`ramulus-share-v1:${kind}`);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64Url(iv), additionalData: aad },
    key,
    fromB64Url(ciphertext),
  );
  const parsed = JSON.parse(textDecoder.decode(plainBuf)) as Partial<EncryptedShareDocument>;
  if (parsed.v !== 1 || typeof parsed.content !== "string") {
    throw new Error("Decrypted share snapshot is malformed");
  }
  return {
    v: 1,
    kind: parsed.kind ?? kind,
    title: typeof parsed.title === "string" ? parsed.title : "Ramulus Snapshot",
    content: parsed.content,
    ...(typeof parsed.subtitle === "string" ? { subtitle: parsed.subtitle } : {}),
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
  };
}

/** Generates a 100% offline printable Emergency Kit HTML card (never transmitted to any server). */
export function buildEmergencyKitHtml(params: {
  accountEmail: string;
  recoveryKey: string;
  vaultVersion?: number;
  createdAt?: number;
}): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const dateStr = new Date(params.createdAt ?? Date.now()).toISOString().slice(0, 10);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Ramulus E2EE Emergency Kit</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f6f7f4; color: #17201c; padding: 36px 20px; }
  .card { max-width: 620px; margin: 0 auto; background: #fff; border: 1.5px solid #d9e2dc; border-radius: 24px; padding: 32px; box-shadow: 0 12px 32px rgba(23,32,28,0.06); }
  .brand { font-size: 13px; font-weight: 700; letter-spacing: 0.04em; color: #1f5d47; text-transform: uppercase; }
  h1 { margin: 8px 0 6px; font-size: 24px; }
  .sub { margin: 0 0 22px; color: #54625b; font-size: 14px; line-height: 1.55; }
  .box { background: #f2f6f3; border: 1.5px dashed #1f5d47; border-radius: 16px; padding: 18px 20px; margin: 18px 0; }
  .lbl { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #476156; margin-bottom: 6px; }
  .key { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 20px; font-weight: 700; letter-spacing: 0.1em; color: #0f261d; word-break: break-all; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 18px; font-size: 13px; }
  .meta div { background: #fafbf9; border: 1px solid #e4eae6; border-radius: 12px; padding: 10px 12px; }
  .note { margin-top: 20px; font-size: 12px; color: #64716b; line-height: 1.6; border-top: 1px solid #e7ece9; padding-top: 14px; }
  @media print { body { background: #fff; padding: 0; } .card { box-shadow: none; } }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">Ramulus · Zero-Knowledge E2EE Sync</div>
    <h1>Sync Vault Emergency Kit</h1>
    <p class="sub">Keep this card in a password manager or safe place. Ramulus Cloud never receives your Recovery Key or passphrase — if you lose access to all unlocked devices, this key is the only way to decrypt your synced vault.</p>
    <div class="box">
      <div class="lbl">24-Character Recovery Key</div>
      <div class="key">${esc(params.recoveryKey)}</div>
    </div>
    <div class="meta">
      <div><div class="lbl">Ramulus Account</div><strong>${esc(params.accountEmail)}</strong></div>
      <div><div class="lbl">Generated / Vault</div><strong>${esc(dateStr)} · v${params.vaultVersion ?? 1}</strong></div>
    </div>
    <p class="note">Derivation: PBKDF2-SHA256 (310,000 rounds) + AES-256-GCM with per-record AAD. Generated 100% locally in your browser; never uploaded.</p>
    <p class="note" style="margin-top:10px;border-top:0;padding-top:0;">Web Workbench: <a href="https://ramulus.app" style="color:#1f5d47;">ramulus.app</a> · Website &amp; Docs: <a href="https://ramulus.dev/docs/" style="color:#1f5d47;">ramulus.dev/docs</a> · Security: <a href="https://ramulus.dev/security/" style="color:#1f5d47;">ramulus.dev/security</a></p>
  </div>
</body>
</html>`;
}

// ── Bidirectional Incremental E2EE Sync Cycle ────────────────────────────────

export interface LocalSyncRecordInput {
  namespace: CloudSyncNamespace;
  syncId: string;
  payload: Record<string, unknown> | null;
  /** Set non-null to push a tombstone soft-delete that prevents resurrection on offline devices. */
  deletedAt: number | null;
  updatedAt: number;
}

export interface RunE2eeSyncOptions {
  cloud: CloudClient;
  accessToken: string;
  accountId: string;
  key: CryptoKey;
  vaultMeta: CloudSyncVaultMeta;
  state: LocalSyncState;
  /** Collects current local records across enabled namespaces to compare & push if changed. */
  collectLocalRecords: (
    enabledNamespaces: readonly CloudSyncNamespace[],
  ) => Promise<LocalSyncRecordInput[]> | LocalSyncRecordInput[];
  /** Applies a decrypted remote record locally. */
  applyRemoteRecord: (
    namespace: CloudSyncNamespace,
    syncId: string,
    payload: Record<string, unknown>,
    meta: { version: number; updatedAt: number },
  ) => Promise<void> | void;
  /** Applies a remote tombstone deletion locally (prevents resurrecting deleted items). */
  applyRemoteTombstone: (namespace: CloudSyncNamespace, syncId: string, deletedAt: number) => Promise<void> | void;
  /** Optional conflict resolver when CAS push returns 409; defaults to newer-`updatedAt` field merge. */
  resolveConflict?: (
    namespace: CloudSyncNamespace,
    syncId: string,
    localPayload: Record<string, unknown> | null,
    remotePayload: Record<string, unknown> | null,
    localDeletedAt: number | null,
    remoteDeletedAt: number | null,
  ) => { payload: Record<string, unknown> | null; deletedAt: number | null };
  signal?: AbortSignal;
}

export interface RunE2eeSyncResult {
  state: LocalSyncState;
  pulled: number;
  pushed: number;
  mergedConflicts: number;
  decryptFailures: number;
  skippedOversized?: number;
  vaultConfigured?: boolean;
}

function chunkPushEntries<T extends { item: CloudSyncPushItem }>(entries: readonly T[]): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const entry of entries) {
    const size = entry.item.ciphertext.length;
    if (
      current.length > 0 &&
      (current.length >= SYNC_PUSH_BATCH_MAX_ITEMS || currentBytes + size > SYNC_PUSH_BATCH_MAX_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

const VOLATILE_DIGEST_KEYS = new Set(["updatedAt", "exportedAt"]);

function canonicalizeForDigest(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForDigest(item, depth + 1));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src).sort()) {
    if (VOLATILE_DIGEST_KEYS.has(key)) continue;
    const item = src[key];
    if (item !== undefined) {
      out[key] = canonicalizeForDigest(item, depth + 1);
    }
  }
  return out;
}

async function digestPayload(payload: unknown, deletedAt: number | null): Promise<string> {
  const bytes = textEncoder.encode(JSON.stringify({ payload: canonicalizeForDigest(payload), deletedAt }));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return toB64Url(new Uint8Array(hash)).slice(0, 22);
}

function defaultResolveConflict(
  localPayload: Record<string, unknown> | null,
  remotePayload: Record<string, unknown> | null,
  localDeletedAt: number | null,
  remoteDeletedAt: number | null,
): { payload: Record<string, unknown> | null; deletedAt: number | null } {
  // Tombstone wins if newer than the opposing edit
  const localTs = localDeletedAt ?? (typeof localPayload?.updatedAt === "number" ? localPayload.updatedAt : 0);
  const remoteTs = remoteDeletedAt ?? (typeof remotePayload?.updatedAt === "number" ? remotePayload.updatedAt : 0);
  if (localDeletedAt && (!remotePayload || localDeletedAt >= remoteTs)) {
    return { payload: null, deletedAt: localDeletedAt };
  }
  if (remoteDeletedAt && (!localPayload || remoteDeletedAt >= localTs)) {
    return { payload: null, deletedAt: remoteDeletedAt };
  }
  if (!localPayload) return { payload: remotePayload, deletedAt: null };
  if (!remotePayload) return { payload: localPayload, deletedAt: null };
  // Shallow field-level merge where newer top-level timestamp takes precedence on colliding keys
  return {
    payload: localTs >= remoteTs ? { ...remotePayload, ...localPayload } : { ...localPayload, ...remotePayload },
    deletedAt: null,
  };
}

/**
 * Executes one full bidirectional E2EE sync cycle:
 * 1. Pull incremental deltas since `state.cursor` and decrypt with strict AAD verification.
 * 2. Collect local records across enabled namespaces, encrypt changed items / tombstones, and push with CAS `baseVersion`.
 * 3. Automatically resolve any per-item `409` conflicts via decrypt + merge + 1 clean retry.
 */
export async function runE2eeSyncCycle(options: RunE2eeSyncOptions): Promise<RunE2eeSyncResult> {
  const nextState: LocalSyncState = {
    ...options.state,
    versions: { ...options.state.versions },
    digests: { ...options.state.digests },
    tombstones: { ...options.state.tombstones },
    enabledNamespaces: { ...options.state.enabledNamespaces },
  };

  // Reset local cursor if the cloud vault was rotated to a new vaultVersion.
  if (nextState.vaultVersion < options.vaultMeta.vaultVersion) {
    nextState.cursor = 0;
    nextState.vaultVersion = options.vaultMeta.vaultVersion;
    nextState.versions = {};
    nextState.digests = {};
    nextState.tombstones = {};
  }

  const enabledList = ALL_CLOUD_SYNC_NAMESPACES.filter((ns) => nextState.enabledNamespaces[ns] !== false);
  const enabledSet = new Set<CloudSyncNamespace>(enabledList);

  let pulled = 0;
  let pushed = 0;
  let mergedConflicts = 0;
  let decryptFailures = 0;
  let skippedOversized = 0;

  // Compare local edits with the last acknowledged digest before applying a newer remote
  // version. Leave dirty keys at their old CAS base for the normal conflict resolver.
  let localBeforePull: Map<string, LocalSyncRecordInput> | undefined;
  // ── Phase 1: Incremental Pull ──
  for (let page = 0; page < 20; page++) {
    const res = await options.cloud.pullSync(
      options.accessToken,
      { since: nextState.cursor, limit: 100 },
      options.signal,
    );
    if (res.vault !== undefined) {
      if (res.vault === null) {
        return {
          state: nextState,
          pulled: 0,
          pushed: 0,
          mergedConflicts: 0,
          decryptFailures: 0,
          vaultConfigured: false,
        };
      }
      if (res.vault.keyCheck !== options.vaultMeta.keyCheck) {
        throw new Error("Cloud E2EE sync key was rotated on another device; please unlock again");
      }
      if (res.vault.vaultVersion !== nextState.vaultVersion) {
        // A remote clear may retain the same key. Never repopulate it from stale local data.
        throw new Error("Cloud sync vault was reset on another device. Please unlock again.");
      }
    }
    for (const env of res.records) {
      const rKey = syncRecordKey(env.namespace, env.syncId);
      if (!enabledSet.has(env.namespace)) continue;
      // A pull may contain our own writes following an intervening remote commit.
      // Do not overwrite local edits made since the previous cycle.
      if (nextState.versions[rKey] === env.version && nextState.digests[rKey]) continue;

      const dec = await decryptSyncPayload<Record<string, unknown> | null>(options.key, options.accountId, env);
      if (!dec.ok) {
        decryptFailures += 1;
        continue;
      }
      if (nextState.digests[rKey]) {
        if (!localBeforePull) {
          localBeforePull = new Map();
          for (const local of await options.collectLocalRecords(enabledList)) {
            const id = normalizeCloudSyncId(local.syncId);
            if (!id) continue;
            const key = syncRecordKey(local.namespace, id);
            if ((localBeforePull.get(key)?.updatedAt ?? -Infinity) <= local.updatedAt) localBeforePull.set(key, local);
          }
        }
        const local = localBeforePull.get(rKey);
        if (local && (await digestPayload(local.payload, local.deletedAt)) !== nextState.digests[rKey]) continue;
      }
      nextState.versions[rKey] = env.version;
      pulled += 1;
      if (env.deletedAt !== null) {
        nextState.tombstones[rKey] = env.deletedAt;
        nextState.digests[rKey] = await digestPayload(null, env.deletedAt);
        await options.applyRemoteTombstone(env.namespace, env.syncId, env.deletedAt);
      } else if (dec.value && typeof dec.value === "object") {
        delete nextState.tombstones[rKey];
        nextState.digests[rKey] = await digestPayload(dec.value, null);
        await options.applyRemoteRecord(env.namespace, env.syncId, dec.value, {
          version: env.version,
          updatedAt: env.updatedAt,
        });
      }
    }
    if (decryptFailures > 0) {
      return { state: nextState, pulled, pushed, mergedConflicts, decryptFailures };
    }
    if (res.hasMore && res.cursor <= nextState.cursor) throw new Error("Cloud sync page did not advance");
    nextState.cursor = Math.max(nextState.cursor, res.cursor);
    if (!res.hasMore) break;
    // Resume on the next scheduled cycle before collecting or uploading local changes.
    if (page === 19) return { state: nextState, pulled, pushed, mergedConflicts, decryptFailures };
  }

  // ── Phase 2: Encrypt & Push Local Deltas / Tombstones ──
  const rawLocalRecords = enabledList.length > 0 ? await options.collectLocalRecords(enabledList) : [];
  // Normalize & deduplicate local records by (namespace, syncId) so wire invariants always hold.
  const dedupedLocal = new Map<string, LocalSyncRecordInput>();
  for (const rec of rawLocalRecords) {
    if (!enabledSet.has(rec.namespace)) continue;
    const normalizedSyncId = normalizeCloudSyncId(rec.syncId);
    if (!normalizedSyncId) continue;
    const normalizedDeletedAt =
      typeof rec.deletedAt === "number" && Number.isFinite(rec.deletedAt) && rec.deletedAt > 0
        ? Math.trunc(rec.deletedAt)
        : null;
    const normalized: LocalSyncRecordInput = {
      ...rec,
      syncId: normalizedSyncId,
      deletedAt: normalizedDeletedAt,
      updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
    };
    const rKey = syncRecordKey(normalized.namespace, normalized.syncId);
    const existing = dedupedLocal.get(rKey);
    if (!existing || normalized.updatedAt >= existing.updatedAt) {
      dedupedLocal.set(rKey, normalized);
    }
  }

  const toPush: Array<{
    input: LocalSyncRecordInput;
    digest: string;
    item: CloudSyncPushItem;
  }> = [];

  for (const [rKey, rec] of dedupedLocal) {
    // Respect newer remote tombstone unless local record is explicitly newer
    const knownTombstone = nextState.tombstones[rKey];
    if (knownTombstone && rec.deletedAt === null && rec.updatedAt <= knownTombstone) {
      continue;
    }
    const d = await digestPayload(rec.payload, rec.deletedAt);
    if (nextState.digests[rKey] === d) continue;

    const rawVer = nextState.versions[rKey];
    const baseVersion = typeof rawVer === "number" && Number.isFinite(rawVer) && rawVer >= 0 ? Math.trunc(rawVer) : 0;
    const nextVersion = baseVersion + 1;
    const encrypted = await encryptSyncPayload(
      options.key,
      options.accountId,
      rec.namespace,
      rec.syncId,
      nextVersion,
      rec.deletedAt !== null ? { tombstoned: true, deletedAt: rec.deletedAt } : rec.payload,
    );
    if (encrypted.ciphertext.length > CLOUD_SYNC_MAX_ITEM_BYTES) {
      skippedOversized += 1;
      continue;
    }
    toPush.push({
      input: rec,
      digest: d,
      item: {
        namespace: rec.namespace,
        syncId: rec.syncId,
        baseVersion,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        deletedAt: rec.deletedAt,
      },
    });
  }

  if (toPush.length > 0) {
    // Batch respecting both server item count (<=40 < 50) and cumulative ciphertext bytes (<=448 KiB < 512 KiB).
    for (const slice of chunkPushEntries(toPush)) {
      const pushRes = await options.cloud.pushSync(
        options.accessToken,
        slice.map((s) => s.item),
        options.signal,
        nextState.vaultVersion,
      );
      // The server's write cursor may span changes that have never been pulled.
      for (const accepted of pushRes.accepted) {
        if (accepted.cursor === nextState.cursor + 1) nextState.cursor++;
      }
      const inputByKey = new Map(slice.map((s) => [syncRecordKey(s.input.namespace, s.input.syncId), s]));

      for (const acc of pushRes.accepted) {
        const rKey = syncRecordKey(acc.namespace, acc.syncId);
        const entry = inputByKey.get(rKey);
        nextState.versions[rKey] = acc.version;
        if (entry) {
          nextState.digests[rKey] = entry.digest;
          if (entry.input.deletedAt !== null) nextState.tombstones[rKey] = entry.input.deletedAt;
          else delete nextState.tombstones[rKey];
        }
        pushed += 1;
      }

      // ── Phase 3: Per-Object CAS Conflict Merge & Single Retry ──
      if (pushRes.conflicts.length > 0) {
        const retryBatch: Array<{
          namespace: CloudSyncNamespace;
          syncId: string;
          mergedPayload: Record<string, unknown> | null;
          mergedDeletedAt: number | null;
          digest: string;
          item: CloudSyncPushItem;
        }> = [];

        for (const conflict of pushRes.conflicts) {
          const rKey = syncRecordKey(conflict.namespace, conflict.syncId);
          const localEntry = inputByKey.get(rKey);
          const decRemote = await decryptSyncPayload<Record<string, unknown> | null>(
            options.key,
            options.accountId,
            conflict.remote,
          );
          if (!decRemote.ok) {
            decryptFailures += 1;
            continue;
          }
          const remotePayload = conflict.remote.deletedAt !== null ? null : decRemote.value;
          const resolver = options.resolveConflict;
          const merged = resolver
            ? resolver(
                conflict.namespace,
                conflict.syncId,
                localEntry?.input.payload ?? null,
                remotePayload,
                localEntry?.input.deletedAt ?? null,
                conflict.remote.deletedAt,
              )
            : defaultResolveConflict(
                localEntry?.input.payload ?? null,
                remotePayload,
                localEntry?.input.deletedAt ?? null,
                conflict.remote.deletedAt,
              );

          const nextVersion = conflict.remote.version + 1;
          const mergedDeletedAt =
            typeof merged.deletedAt === "number" && Number.isFinite(merged.deletedAt) && merged.deletedAt > 0
              ? Math.trunc(merged.deletedAt)
              : null;
          const encMerged = await encryptSyncPayload(
            options.key,
            options.accountId,
            conflict.namespace,
            conflict.syncId,
            nextVersion,
            mergedDeletedAt !== null ? { tombstoned: true, deletedAt: mergedDeletedAt } : merged.payload,
          );
          if (encMerged.ciphertext.length > CLOUD_SYNC_MAX_ITEM_BYTES) {
            skippedOversized += 1;
            continue;
          }
          const mergedDigest = await digestPayload(merged.payload, mergedDeletedAt);
          retryBatch.push({
            namespace: conflict.namespace,
            syncId: conflict.syncId,
            mergedPayload: merged.payload,
            mergedDeletedAt,
            digest: mergedDigest,
            item: {
              namespace: conflict.namespace,
              syncId: conflict.syncId,
              baseVersion: conflict.remote.version,
              ciphertext: encMerged.ciphertext,
              iv: encMerged.iv,
              deletedAt: mergedDeletedAt,
            },
          });
        }

        if (retryBatch.length > 0) {
          for (const retrySlice of chunkPushEntries(retryBatch)) {
            const retryRes = await options.cloud.pushSync(
              options.accessToken,
              retrySlice.map((r) => r.item),
              options.signal,
              nextState.vaultVersion,
            );
            for (const accepted of retryRes.accepted) {
              if (accepted.cursor === nextState.cursor + 1) nextState.cursor++;
            }
            const retryMap = new Map(retrySlice.map((r) => [syncRecordKey(r.namespace, r.syncId), r]));
            for (const acc of retryRes.accepted) {
              const rKey = syncRecordKey(acc.namespace, acc.syncId);
              const item = retryMap.get(rKey);
              nextState.versions[rKey] = acc.version;
              if (item) {
                nextState.digests[rKey] = item.digest;
                if (item.mergedDeletedAt !== null) {
                  nextState.tombstones[rKey] = item.mergedDeletedAt;
                  await options.applyRemoteTombstone(acc.namespace, acc.syncId, item.mergedDeletedAt);
                } else if (item.mergedPayload) {
                  delete nextState.tombstones[rKey];
                  await options.applyRemoteRecord(acc.namespace, acc.syncId, item.mergedPayload, {
                    version: acc.version,
                    updatedAt: acc.updatedAt,
                  });
                }
              }
              mergedConflicts += 1;
              pushed += 1;
            }
          }
        }
      }
    }
  }

  nextState.lastSyncedAt = Date.now();
  nextState.lastError = null;
  return {
    state: nextState,
    pulled,
    pushed,
    mergedConflicts,
    decryptFailures,
    ...(skippedOversized > 0 ? { skippedOversized } : {}),
  };
}
