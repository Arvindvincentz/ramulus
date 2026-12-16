// Private Computer Live Realtime credentials store with atomic 0o600 persistence,
// external env-file & environment resolution, strict key masking, and graceful standard_agent fallback.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ComputerLiveCredentialsStatus,
  ComputerLiveCredentialsUpdateRequest,
  ComputerLiveRunnerProvider,
} from "@ramulus/core";

export type EffectiveLiveRunnerProvider = "standard_agent" | "openai_realtime" | "gemini_live" | "open_vlm";
export type CredentialSource = "vault" | "env_file" | "env" | "none";

export interface LiveCredentialSlot {
  readonly slot: "primary" | "fallback";
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly realtimeUrl?: string | undefined;
}

export interface ResolvedLiveProviderCredentials {
  readonly requestedProvider: ComputerLiveRunnerProvider;
  readonly effectiveProvider: EffectiveLiveRunnerProvider;
  readonly degradedReason: string | null;
  readonly defaultModel: string | null;
  readonly slots: readonly LiveCredentialSlot[];
}

export interface ComputerLiveCredentialsStoreOptions {
  dataDir?: string | null | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  envFilePath?: string | null | undefined;
}

interface StoredLiveCredentials {
  preferredProvider?: ComputerLiveRunnerProvider;
  openaiPrimaryKey?: string;
  openaiFallbackKey?: string;
  openaiBaseUrl?: string;
  openaiRealtimeUrl?: string;
  geminiApiKey?: string;
  openVlmEndpointUrl?: string;
  openVlmApiKey?: string;
}

const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-realtime";
const DEFAULT_GEMINI_LIVE_MODEL = "gemini-2.5-flash-native-audio";
const DEFAULT_OPEN_VLM_MODEL = "qwen2.5-omni-7b";

const ENV_FILE_KEYS = new Set([
  "OPENAI_API_KEY",
  "OPENAI_API_KEY_FALLBACK",
  "OPENAI_BASE_URL",
  "OPENAI_REALTIME_URL",
  "OPENAI_FALLBACK_BASE_URL",
  "OPENAI_FALLBACK_REALTIME_URL",
  "GEMINI_API_KEY",
  "OPEN_VLM_ENDPOINT_URL",
  "OPEN_VLM_API_KEY",
  "RAMULUS_COMPUTER_LIVE_PROVIDER",
]);

function normalizeString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Masks an API key so raw secrets are never returned over HTTP/CLI/logs. */
export function maskSecretKey(raw: string | null | undefined): string | null {
  const trimmed = normalizeString(raw);
  if (!trimmed) return null;
  if (trimmed.length < 10) return "****";
  const tail = trimmed.slice(-4);
  if (trimmed.startsWith("sk-")) {
    return `sk-…${tail}`;
  }
  return `${trimmed.slice(0, 3)}…${tail}`;
}

/** Parses standard `KEY=VALUE` lines from an external credentials env file. */
export function parseLiveCredentialsEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!ENV_FILE_KEYS.has(key)) continue;
    let value = withoutExport.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (value.length > 0) {
      out[key] = value;
    }
  }
  return out;
}

/** Converts an HTTP(S) OpenAI-compatible base URL into its matching Realtime WebSocket URL. */
export function deriveOpenAiRealtimeUrl(baseUrl: string | undefined): string | undefined {
  const normalized = normalizeString(baseUrl);
  if (!normalized) return undefined;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol === "http:") parsed.protocol = "ws:";
    else if (parsed.protocol === "https:") parsed.protocol = "wss:";
    else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
    const path = parsed.pathname.replace(/\/+$/, "");
    if (!path.endsWith("/realtime")) {
      parsed.pathname = `${path}/realtime`;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

interface ResolvedValue {
  value: string | undefined;
  source: CredentialSource;
}

function pickFirst(
  vaultVal: string | undefined,
  envFileVal: string | undefined,
  envVal: string | undefined,
): ResolvedValue {
  if (vaultVal) return { value: vaultVal, source: "vault" };
  if (envFileVal) return { value: envFileVal, source: "env_file" };
  if (envVal) return { value: envVal, source: "env" };
  return { value: undefined, source: "none" };
}

export class ComputerLiveCredentialsStore {
  readonly filePath: string | null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitEnvFilePath: string | null | undefined;
  private stored: StoredLiveCredentials = {};
  private loadedFromDisk = false;

  constructor(options: ComputerLiveCredentialsStoreOptions = {}) {
    const cleanDataDir = normalizeString(options.dataDir);
    this.filePath = cleanDataDir ? join(cleanDataDir, "computer-live-credentials.json") : null;
    this.env = options.env ?? process.env;
    this.explicitEnvFilePath = options.envFilePath;
    this.loadStoredFromDisk();
  }

  private loadStoredFromDisk(): void {
    if (!this.filePath || this.loadedFromDisk) return;
    this.loadedFromDisk = true;
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const next: StoredLiveCredentials = {};
      const preferred = ComputerLiveRunnerProvider.safeParse(raw.preferredProvider);
      if (preferred.success) next.preferredProvider = preferred.data;
      const stringFields = [
        "openaiPrimaryKey",
        "openaiFallbackKey",
        "openaiBaseUrl",
        "openaiRealtimeUrl",
        "geminiApiKey",
        "openVlmEndpointUrl",
        "openVlmApiKey",
      ] as const;
      for (const field of stringFields) {
        const val = normalizeString(raw[field]);
        if (val) next[field] = val;
      }
      this.stored = next;
    } catch {
      // Malformed private credentials file must never crash Host startup.
      this.stored = {};
    }
  }

  private persistStoredToDisk(): void {
    if (!this.filePath) return;
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
    const payload = `${JSON.stringify(this.stored, null, 2)}\n`;
    try {
      writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Windows / restricted FS fallback
      }
      renameSync(tmpPath, this.filePath);
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Windows / restricted FS fallback
      }
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }

  private readExternalEnvFile(): Record<string, string> {
    const path =
      this.explicitEnvFilePath !== undefined
        ? normalizeString(this.explicitEnvFilePath)
        : normalizeString(this.env.RAMULUS_COMPUTER_LIVE_ENV_FILE);
    if (!path || !existsSync(path)) return {};
    try {
      return parseLiveCredentialsEnvFile(readFileSync(path, "utf8"));
    } catch {
      return {};
    }
  }

  private resolveAll() {
    this.loadStoredFromDisk();
    const envFile = this.readExternalEnvFile();
    const env = this.env;
    const s = this.stored;

    const preferredFromEnvFile = ComputerLiveRunnerProvider.safeParse(envFile.RAMULUS_COMPUTER_LIVE_PROVIDER);
    const preferredFromEnv = ComputerLiveRunnerProvider.safeParse(env.RAMULUS_COMPUTER_LIVE_PROVIDER);
    const preferredProvider: ComputerLiveRunnerProvider =
      s.preferredProvider ??
      (preferredFromEnvFile.success ? preferredFromEnvFile.data : undefined) ??
      (preferredFromEnv.success ? preferredFromEnv.data : undefined) ??
      "auto";

    const openaiPrimary = pickFirst(
      s.openaiPrimaryKey,
      normalizeString(envFile.OPENAI_API_KEY),
      normalizeString(env.OPENAI_API_KEY),
    );
    const openaiFallback = pickFirst(
      s.openaiFallbackKey,
      normalizeString(envFile.OPENAI_API_KEY_FALLBACK),
      normalizeString(env.OPENAI_API_KEY_FALLBACK),
    );
    const openaiBaseUrl = pickFirst(
      s.openaiBaseUrl,
      normalizeString(envFile.OPENAI_BASE_URL),
      normalizeString(env.OPENAI_BASE_URL),
    );
    const openaiRealtimeUrl = pickFirst(
      s.openaiRealtimeUrl,
      normalizeString(envFile.OPENAI_REALTIME_URL),
      normalizeString(env.OPENAI_REALTIME_URL),
    );
    const openaiFallbackBaseUrl = pickFirst(
      undefined,
      normalizeString(envFile.OPENAI_FALLBACK_BASE_URL),
      normalizeString(env.OPENAI_FALLBACK_BASE_URL),
    );
    const openaiFallbackRealtimeUrl = pickFirst(
      undefined,
      normalizeString(envFile.OPENAI_FALLBACK_REALTIME_URL),
      normalizeString(env.OPENAI_FALLBACK_REALTIME_URL),
    );

    const geminiPrimary = pickFirst(
      s.geminiApiKey,
      normalizeString(envFile.GEMINI_API_KEY),
      normalizeString(env.GEMINI_API_KEY),
    );

    const openVlmEndpointUrl = pickFirst(
      s.openVlmEndpointUrl,
      normalizeString(envFile.OPEN_VLM_ENDPOINT_URL),
      normalizeString(env.OPEN_VLM_ENDPOINT_URL),
    );
    const openVlmApiKey = pickFirst(
      s.openVlmApiKey,
      normalizeString(envFile.OPEN_VLM_API_KEY),
      normalizeString(env.OPEN_VLM_API_KEY),
    );

    const openaiSource: CredentialSource =
      openaiPrimary.source !== "none" ? openaiPrimary.source : openaiFallback.source;

    return {
      preferredProvider,
      openaiPrimary,
      openaiFallback,
      openaiBaseUrl,
      openaiRealtimeUrl,
      openaiFallbackBaseUrl,
      openaiFallbackRealtimeUrl,
      openaiSource,
      geminiPrimary,
      openVlmEndpointUrl,
      openVlmApiKey,
    };
  }

  /** Returns strictly masked status suitable for Host API / Workbench / CLI (zero raw keys). */
  getStatus(): ComputerLiveCredentialsStatus {
    const r = this.resolveAll();
    return {
      preferredProvider: r.preferredProvider,
      standardFallbackReady: true,
      openai: {
        configured: Boolean(r.openaiPrimary.value || r.openaiFallback.value),
        primaryMasked: maskSecretKey(r.openaiPrimary.value),
        fallbackConfigured: Boolean(r.openaiFallback.value),
        fallbackMasked: maskSecretKey(r.openaiFallback.value),
        baseUrl: r.openaiBaseUrl.value ?? null,
        realtimeUrl: r.openaiRealtimeUrl.value ?? null,
        source: r.openaiSource,
      },
      gemini: {
        configured: Boolean(r.geminiPrimary.value),
        primaryMasked: maskSecretKey(r.geminiPrimary.value),
        source: r.geminiPrimary.source,
      },
      openVlm: {
        configured: Boolean(r.openVlmEndpointUrl.value),
        endpointUrl: r.openVlmEndpointUrl.value ?? null,
      },
    };
  }

  /** Atomically updates `<dataDir>/computer-live-credentials.json` (0o600). Empty string or null clears a key. */
  update(patch: ComputerLiveCredentialsUpdateRequest): ComputerLiveCredentialsStatus {
    const parsed = ComputerLiveCredentialsUpdateRequest.parse(patch);
    this.loadStoredFromDisk();

    if (parsed.preferredProvider !== undefined) {
      this.stored.preferredProvider = parsed.preferredProvider;
    }

    const applyStringPatch = <
      K extends
        | "openaiPrimaryKey"
        | "openaiFallbackKey"
        | "openaiBaseUrl"
        | "openaiRealtimeUrl"
        | "geminiApiKey"
        | "openVlmEndpointUrl"
        | "openVlmApiKey",
    >(
      key: K,
      value: string | null | undefined,
    ) => {
      if (value === undefined) return;
      const trimmed = normalizeString(value);
      if (!trimmed) {
        delete this.stored[key];
      } else {
        this.stored[key] = trimmed;
      }
    };

    applyStringPatch("openaiPrimaryKey", parsed.openaiPrimaryKey);
    applyStringPatch("openaiFallbackKey", parsed.openaiFallbackKey);
    applyStringPatch("openaiBaseUrl", parsed.openaiBaseUrl);
    applyStringPatch("openaiRealtimeUrl", parsed.openaiRealtimeUrl);
    applyStringPatch("geminiApiKey", parsed.geminiApiKey);
    applyStringPatch("openVlmEndpointUrl", parsed.openVlmEndpointUrl);
    applyStringPatch("openVlmApiKey", parsed.openVlmApiKey);

    this.persistStoredToDisk();
    return this.getStatus();
  }

  /**
   * Resolves the effective Live Runner provider and ordered primary/fallback credential slots.
   * Gracefully degrades to `standard_agent` whenever no realtime credentials are configured.
   */
  resolveProviderCredentials(
    preferred?: ComputerLiveRunnerProvider,
    overrides?: { endpointUrl?: string | undefined },
  ): ResolvedLiveProviderCredentials {
    const r = this.resolveAll();
    const requestedProvider: ComputerLiveRunnerProvider = preferred ?? r.preferredProvider ?? "auto";

    if (requestedProvider === "standard_agent") {
      return {
        requestedProvider,
        effectiveProvider: "standard_agent",
        degradedReason: null,
        defaultModel: null,
        slots: [],
      };
    }

    const buildOpenAiSlots = (): LiveCredentialSlot[] => {
      const slots: LiveCredentialSlot[] = [];
      const primaryRealtimeUrl = r.openaiRealtimeUrl.value ?? deriveOpenAiRealtimeUrl(r.openaiBaseUrl.value);
      const fallbackRealtimeUrl =
        r.openaiFallbackRealtimeUrl.value ??
        deriveOpenAiRealtimeUrl(r.openaiFallbackBaseUrl.value) ??
        primaryRealtimeUrl;

      if (r.openaiPrimary.value) {
        slots.push({
          slot: "primary",
          apiKey: r.openaiPrimary.value,
          ...(r.openaiBaseUrl.value ? { baseUrl: r.openaiBaseUrl.value } : {}),
          ...(primaryRealtimeUrl ? { realtimeUrl: primaryRealtimeUrl } : {}),
        });
      }
      if (r.openaiFallback.value) {
        slots.push({
          slot: "fallback",
          apiKey: r.openaiFallback.value,
          ...(r.openaiFallbackBaseUrl.value
            ? { baseUrl: r.openaiFallbackBaseUrl.value }
            : r.openaiBaseUrl.value
              ? { baseUrl: r.openaiBaseUrl.value }
              : {}),
          ...(fallbackRealtimeUrl ? { realtimeUrl: fallbackRealtimeUrl } : {}),
        });
      }
      return slots;
    };

    const buildGeminiSlots = (): LiveCredentialSlot[] => {
      if (!r.geminiPrimary.value) return [];
      return [{ slot: "primary", apiKey: r.geminiPrimary.value }];
    };

    const buildOpenVlmSlots = (): LiveCredentialSlot[] => {
      const endpointUrl = normalizeString(overrides?.endpointUrl) ?? r.openVlmEndpointUrl.value;
      if (!endpointUrl) return [];
      return [
        {
          slot: "primary",
          realtimeUrl: endpointUrl,
          ...(r.openVlmApiKey.value ? { apiKey: r.openVlmApiKey.value } : {}),
        },
      ];
    };

    if (requestedProvider === "auto") {
      const openaiSlots = buildOpenAiSlots();
      if (openaiSlots.length > 0) {
        return {
          requestedProvider,
          effectiveProvider: "openai_realtime",
          degradedReason: null,
          defaultModel: DEFAULT_OPENAI_REALTIME_MODEL,
          slots: openaiSlots,
        };
      }
      const geminiSlots = buildGeminiSlots();
      if (geminiSlots.length > 0) {
        return {
          requestedProvider,
          effectiveProvider: "gemini_live",
          degradedReason: null,
          defaultModel: DEFAULT_GEMINI_LIVE_MODEL,
          slots: geminiSlots,
        };
      }
      const openVlmSlots = buildOpenVlmSlots();
      if (openVlmSlots.length > 0) {
        return {
          requestedProvider,
          effectiveProvider: "open_vlm",
          degradedReason: null,
          defaultModel: DEFAULT_OPEN_VLM_MODEL,
          slots: openVlmSlots,
        };
      }
      return {
        requestedProvider,
        effectiveProvider: "standard_agent",
        degradedReason: "no_realtime_api_key_using_standard_mode",
        defaultModel: null,
        slots: [],
      };
    }

    if (requestedProvider === "openai_realtime") {
      const slots = buildOpenAiSlots();
      if (slots.length > 0) {
        return {
          requestedProvider,
          effectiveProvider: "openai_realtime",
          degradedReason: null,
          defaultModel: DEFAULT_OPENAI_REALTIME_MODEL,
          slots,
        };
      }
      return {
        requestedProvider,
        effectiveProvider: "standard_agent",
        degradedReason: "openai_realtime_api_key_missing_using_standard_mode",
        defaultModel: null,
        slots: [],
      };
    }

    if (requestedProvider === "gemini_live") {
      const slots = buildGeminiSlots();
      if (slots.length > 0) {
        return {
          requestedProvider,
          effectiveProvider: "gemini_live",
          degradedReason: null,
          defaultModel: DEFAULT_GEMINI_LIVE_MODEL,
          slots,
        };
      }
      return {
        requestedProvider,
        effectiveProvider: "standard_agent",
        degradedReason: "gemini_live_api_key_missing_using_standard_mode",
        defaultModel: null,
        slots: [],
      };
    }

    const openVlmSlots = buildOpenVlmSlots();
    if (openVlmSlots.length > 0) {
      return {
        requestedProvider,
        effectiveProvider: "open_vlm",
        degradedReason: null,
        defaultModel: DEFAULT_OPEN_VLM_MODEL,
        slots: openVlmSlots,
      };
    }
    return {
      requestedProvider,
      effectiveProvider: "standard_agent",
      degradedReason: "open_vlm_endpoint_missing_using_standard_mode",
      defaultModel: null,
      slots: [],
    };
  }
}
