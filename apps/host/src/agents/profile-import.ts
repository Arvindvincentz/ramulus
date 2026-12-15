// Safe multi-account credential parser, previewer, anti-rollback guard, and importer
// for Codex (auth.json / RT), Claude Code (OAuth JSON / cswap / Vault-backed sk-ant-oat… setup-token),
// and Antigravity (agy Google OAuth JSON / local token / explicit macOS Keychain consent).
import { chmod, mkdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { runCommand } from "@ramulus/agents";
import type {
  AccountImportWarning,
  AgentProfile,
  ImportSupportedExecutor,
  ProfileImportFormat,
  ProfileImportPreviewRequest,
  ProfileImportPreviewResponse,
  ProfileImportRequest,
  ProfileImportResult,
  ProfileProbeResult,
} from "@ramulus/core";
import type { SecretVault } from "../security/vault.ts";
import type { Repo } from "../storage/repo.ts";
import type { ProfileDiscoveryService } from "./profile-discovery.ts";
import { PROFILE_OAUTH_VAULT_NAMESPACE, ProfileError, type ProfileService } from "./profiles.ts";

const CLAUDE_SETUP_TOKEN_RE = /^sk-ant-oat[0-9A-Za-z_-]{16,}$/;
const CODEX_BARE_RT_RE = /^rt_[0-9A-Za-z._-]{16,}$/;
const MAX_LOCAL_CRED_BYTES = 1024 * 1024;

export interface ParsedCredentialPayload {
  ok: boolean;
  executor: ImportSupportedExecutor;
  detectedFormat: ProfileImportFormat;
  suggestedName: string;
  email: string | null;
  displayName: string | null;
  orgOrWorkspace: string | null;
  plan: string | null;
  expiresAt: number | null;
  credentialTimestamp: number | null;
  hasRefreshToken: boolean;
  isSetupToken: boolean;
  credentialHint: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** Host-private normalized artifacts to write inside managed profile dir (never serialized over HTTP). */
  filesToWrite?: Array<{ relPath: string; content: string }>;
  /** Host-private setup-token secret to store encrypted inside Host SecretVault (never in envOverrides). */
  vaultSecret?: string;
}

export interface ProfileImportDeps {
  repo: Repo;
  profiles: ProfileService;
  vault: SecretVault;
  discovery: ProfileDiscoveryService;
  baseEnv?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  /** Optional test seam for explicit user-consented macOS Keychain read for `agy`. */
  readAgyKeychainSecret?: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string | null>;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function normalizeEpochMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return v < 1e12 ? Math.trunc(v * 1000) : Math.trunc(v);
  }
  if (typeof v === "string" && v.trim()) {
    const asNum = Number(v.trim());
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.trunc(asNum * 1000) : Math.trunc(asNum);
    }
    const parsed = Date.parse(v.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return null;
}

function maskHint(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length >= 16) {
    const prefix = trimmed.slice(0, Math.min(10, trimmed.length - 4));
    return `${prefix}…${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 6) return `••••${trimmed.slice(-4)}`;
  return "••••";
}

function decodeJwtClaims(token: string | null): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const normalized = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
    const json = Buffer.from(normalized + pad, "base64").toString("utf8");
    return asObj(JSON.parse(json));
  } catch {
    return null;
  }
}

function normalizePlanLabel(raw: string | null): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === "claude_pro" || lower === "pro") return "Pro";
  if (lower === "claude_max" || lower === "max") return "Max";
  if (lower === "claude_team" || lower === "team") return "Team";
  if (lower === "claude_enterprise" || lower === "enterprise") return "Enterprise";
  if (lower === "plus" || lower === "chatgpt_plus") return "Plus";
  if (lower === "free" || lower === "claude_free") return "Free";
  return raw;
}

function failParse(
  executor: ImportSupportedExecutor,
  detectedFormat: ProfileImportFormat,
  errorCode: string,
  errorMessage: string,
  extra: Partial<ParsedCredentialPayload> = {},
): ParsedCredentialPayload {
  return {
    ok: false,
    executor,
    detectedFormat,
    suggestedName: executor === "codex" ? "Codex" : executor === "claude" ? "Claude" : "Antigravity",
    email: null,
    displayName: null,
    orgOrWorkspace: null,
    plan: null,
    expiresAt: null,
    credentialTimestamp: null,
    hasRefreshToken: false,
    isSetupToken: false,
    credentialHint: null,
    errorCode,
    errorMessage,
    ...extra,
  };
}

export function extractCodexAuthMetadata(rawJson: string): {
  email: string | null;
  displayName: string | null;
  orgOrWorkspace: string | null;
  plan: string | null;
  expiresAt: number | null;
  credentialTimestamp: number | null;
  hasRefreshToken: boolean;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const root = asObj(parsed);
  if (!root) return null;
  const tokens = asObj(root.tokens) ?? root;
  const refreshToken = asStr(tokens.refresh_token) ?? asStr(tokens.refreshToken);
  const accessToken = asStr(tokens.access_token) ?? asStr(tokens.accessToken);
  const idToken = asStr(tokens.id_token) ?? asStr(tokens.idToken);
  const apiKey = asStr(root.OPENAI_API_KEY);
  if (!refreshToken && !accessToken && !idToken && !apiKey) return null;

  const idClaims = decodeJwtClaims(idToken);
  const accessClaims = decodeJwtClaims(accessToken);
  const authClaims =
    asObj(idClaims?.["https://api.openai.com/auth"]) ?? asObj(accessClaims?.["https://api.openai.com/auth"]);

  const email = asStr(root.email) ?? asStr(idClaims?.email) ?? asStr(accessClaims?.email);
  const displayName = asStr(root.name) ?? asStr(idClaims?.name) ?? email;
  const orgOrWorkspace =
    asStr(tokens.account_id) ?? asStr(authClaims?.chatgpt_account_id) ?? asStr(authClaims?.organization_id) ?? null;
  const plan = normalizePlanLabel(
    asStr(root.plan) ?? asStr(authClaims?.chatgpt_plan_type) ?? asStr(authClaims?.plan_type),
  );
  const jwtExp = normalizeEpochMs(accessClaims?.exp ?? idClaims?.exp);
  const explicitExp = normalizeEpochMs(root.expires_at ?? root.expiresAt ?? tokens.expires_at ?? tokens.expiresAt);
  const lastRefresh = normalizeEpochMs(root.last_refresh ?? root.lastRefresh);
  const expiresAt = explicitExp ?? jwtExp;
  const timestamps = [expiresAt, lastRefresh].filter((x): x is number => x !== null);
  const credentialTimestamp = timestamps.length > 0 ? Math.max(...timestamps) : null;

  return {
    email,
    displayName,
    orgOrWorkspace,
    plan,
    expiresAt,
    credentialTimestamp,
    hasRefreshToken: Boolean(refreshToken),
  };
}

export function parseCodexImportPayload(rawInput: string): ParsedCredentialPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return failParse("codex", "codex_auth_json", "empty_payload", "Provide Codex auth.json or a Refresh Token");
  }

  // Bare OpenAI refresh token (`rt_...` or `refresh_token=...`)
  const kvMatch = trimmed.match(/^(?:refresh_token\s*=\s*)?([^\s]+)$/i);
  const bareCandidate = kvMatch?.[1]?.trim() ?? "";
  if (!trimmed.startsWith("{") && CODEX_BARE_RT_RE.test(bareCandidate)) {
    const authDoc = {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        refresh_token: bareCandidate,
      },
      last_refresh: new Date().toISOString(),
    };
    return {
      ok: true,
      executor: "codex",
      detectedFormat: "codex_auth_json",
      suggestedName: "Codex (Imported RT)",
      email: null,
      displayName: null,
      orgOrWorkspace: null,
      plan: null,
      expiresAt: null,
      credentialTimestamp: null,
      hasRefreshToken: true,
      isSetupToken: false,
      credentialHint: maskHint(bareCandidate),
      errorCode: null,
      errorMessage: null,
      filesToWrite: [{ relPath: "auth.json", content: `${JSON.stringify(authDoc, null, 2)}\n` }],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return failParse(
      "codex",
      "codex_auth_json",
      "invalid_format",
      "Expected valid Codex auth.json JSON or a Refresh Token (rt_...)",
    );
  }
  const root = asObj(parsed);
  if (!root) {
    return failParse("codex", "codex_auth_json", "invalid_format", "Codex credential payload must be a JSON object");
  }
  const tokens = asObj(root.tokens) ?? root;
  const refreshToken = asStr(tokens.refresh_token) ?? asStr(tokens.refreshToken);
  const accessToken = asStr(tokens.access_token) ?? asStr(tokens.accessToken);
  const idToken = asStr(tokens.id_token) ?? asStr(tokens.idToken);
  const accountId = asStr(tokens.account_id) ?? asStr(tokens.accountId);

  if (!refreshToken) {
    return failParse(
      "codex",
      "codex_auth_json",
      "missing_refresh_token",
      "Codex credential must include refresh_token; short-lived access-token-only payloads are rejected",
      { hasRefreshToken: false },
    );
  }

  const normalizedDoc = {
    ...(typeof root.auth_mode === "string" ? { auth_mode: root.auth_mode } : { auth_mode: "chatgpt" }),
    OPENAI_API_KEY: null,
    tokens: {
      ...(idToken ? { id_token: idToken } : {}),
      ...(accessToken ? { access_token: accessToken } : {}),
      refresh_token: refreshToken,
      ...(accountId ? { account_id: accountId } : {}),
    },
    last_refresh: asStr(root.last_refresh) ?? asStr(root.lastRefresh) ?? new Date().toISOString(),
  };

  const meta = extractCodexAuthMetadata(JSON.stringify(normalizedDoc));
  const suggestedName = meta?.email
    ? `Codex (${meta.email.split("@")[0]})`.slice(0, 80)
    : accountId
      ? `Codex (${accountId.slice(0, 8)})`
      : "Codex (Imported)";

  return {
    ok: true,
    executor: "codex",
    detectedFormat: "codex_auth_json",
    suggestedName,
    email: meta?.email ?? null,
    displayName: meta?.displayName ?? meta?.email ?? null,
    orgOrWorkspace: meta?.orgOrWorkspace ?? accountId,
    plan: meta?.plan ?? null,
    expiresAt: meta?.expiresAt ?? null,
    credentialTimestamp: meta?.credentialTimestamp ?? null,
    hasRefreshToken: true,
    isSetupToken: false,
    credentialHint: maskHint(refreshToken),
    errorCode: null,
    errorMessage: null,
    filesToWrite: [{ relPath: "auth.json", content: `${JSON.stringify(normalizedDoc, null, 2)}\n` }],
  };
}

export function parseClaudeImportPayload(
  rawInput: string,
  formatHint: ProfileImportFormat = "auto",
): ParsedCredentialPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return failParse(
      "claude",
      "claude_oauth_json",
      "empty_payload",
      "Provide Claude OAuth JSON or sk-ant-oat… setup-token",
    );
  }

  // Bare `sk-ant-oat...` setup-token (1-year long-lived OAuth setup token, stored encrypted in Host SecretVault)
  const bareToken = trimmed
    .replace(/^CLAUDE_CODE_OAUTH_TOKEN\s*=\s*/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();
  if ((formatHint === "auto" || formatHint === "claude_setup_token") && CLAUDE_SETUP_TOKEN_RE.test(bareToken)) {
    return {
      ok: true,
      executor: "claude",
      detectedFormat: "claude_setup_token",
      suggestedName: "Claude (Setup Token)",
      email: null,
      displayName: "Claude Setup Token",
      orgOrWorkspace: null,
      plan: null,
      expiresAt: null,
      credentialTimestamp: null,
      hasRefreshToken: false,
      isSetupToken: true,
      credentialHint: maskHint(bareToken),
      errorCode: null,
      errorMessage: null,
      vaultSecret: bareToken,
    };
  }

  if (formatHint === "claude_setup_token") {
    return failParse(
      "claude",
      "claude_setup_token",
      "invalid_format",
      "Expected a Claude setup-token starting with sk-ant-oat",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return failParse(
      "claude",
      "claude_oauth_json",
      "invalid_format",
      "Expected valid Claude OAuth JSON (.credentials.json / cswap) or a sk-ant-oat… setup-token",
    );
  }
  const root = asObj(parsed);
  if (!root) {
    return failParse(
      "claude",
      "claude_oauth_json",
      "invalid_format",
      "Claude credential payload must be a JSON object",
    );
  }

  const oauth = asObj(root.claudeAiOauth) ?? asObj(root.oauth) ?? asObj(root.credentials) ?? root;
  const account = asObj(root.oauthAccount) ?? asObj(root.account);

  const setupTokenInJson = asStr(oauth.setupToken) ?? asStr(root.setupToken) ?? asStr(root.oauthToken);
  if (
    setupTokenInJson &&
    CLAUDE_SETUP_TOKEN_RE.test(setupTokenInJson) &&
    !asStr(oauth.refreshToken) &&
    !asStr(oauth.refresh_token)
  ) {
    const email = asStr(account?.emailAddress) ?? asStr(account?.email) ?? asStr(root.email);
    return {
      ok: true,
      executor: "claude",
      detectedFormat: "claude_setup_token",
      suggestedName: email ? `Claude (${email.split("@")[0]})`.slice(0, 80) : "Claude (Setup Token)",
      email,
      displayName: asStr(account?.displayName) ?? email ?? "Claude Setup Token",
      orgOrWorkspace: asStr(account?.organizationName) ?? asStr(root.orgName),
      plan: normalizePlanLabel(asStr(oauth.subscriptionType) ?? asStr(account?.subscriptionType) ?? asStr(root.plan)),
      expiresAt: normalizeEpochMs(oauth.expiresAt ?? root.expiresAt),
      credentialTimestamp: normalizeEpochMs(oauth.expiresAt ?? root.expiresAt),
      hasRefreshToken: false,
      isSetupToken: true,
      credentialHint: maskHint(setupTokenInJson),
      errorCode: null,
      errorMessage: null,
      vaultSecret: setupTokenInJson,
    };
  }

  const refreshToken = asStr(oauth.refreshToken) ?? asStr(oauth.refresh_token);
  const accessToken = asStr(oauth.accessToken) ?? asStr(oauth.access_token);
  if (!refreshToken) {
    return failParse(
      "claude",
      "claude_oauth_json",
      "missing_refresh_token",
      "Claude OAuth JSON must include refreshToken; short-lived access tokens without refreshToken are rejected (use sk-ant-oat… setup-token for long-lived tokens)",
      { hasRefreshToken: false },
    );
  }

  const expiresAt = normalizeEpochMs(oauth.expiresAt ?? oauth.expires_at ?? root.expiresAt ?? root.expires_at);
  const scopes = Array.isArray(oauth.scopes)
    ? oauth.scopes.filter((s): s is string => typeof s === "string")
    : ["user:inference", "user:profile"];
  const subscriptionType =
    asStr(oauth.subscriptionType) ?? asStr(account?.subscriptionType) ?? asStr(root.subscriptionType);
  const rateLimitTier = asStr(oauth.rateLimitTier) ?? asStr(root.rateLimitTier);

  const email = asStr(account?.emailAddress) ?? asStr(account?.email) ?? asStr(root.email);
  const displayName = asStr(account?.displayName) ?? asStr(account?.fullName) ?? email;
  const orgOrWorkspace = asStr(account?.organizationName) ?? asStr(root.orgName);
  const plan = normalizePlanLabel(subscriptionType ?? asStr(account?.organizationType) ?? asStr(root.plan));

  const credentialsFile = {
    claudeAiOauth: {
      ...(accessToken ? { accessToken } : {}),
      refreshToken,
      ...(expiresAt !== null ? { expiresAt } : {}),
      scopes,
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(rateLimitTier ? { rateLimitTier } : {}),
    },
  };

  const filesToWrite: Array<{ relPath: string; content: string }> = [
    { relPath: ".credentials.json", content: `${JSON.stringify(credentialsFile, null, 2)}\n` },
  ];

  // Store non-secret account display metadata in `<CLAUDE_CONFIG_DIR>/.claude.json` so probe reads email/plan cleanly.
  if (email || displayName || orgOrWorkspace || subscriptionType) {
    filesToWrite.push({
      relPath: ".claude.json",
      content: `${JSON.stringify(
        {
          oauthAccount: {
            ...(email ? { emailAddress: email } : {}),
            ...(displayName ? { displayName } : {}),
            ...(orgOrWorkspace ? { organizationName: orgOrWorkspace } : {}),
            ...(subscriptionType ? { subscriptionType } : {}),
          },
        },
        null,
        2,
      )}\n`,
    });
  }

  return {
    ok: true,
    executor: "claude",
    detectedFormat: "claude_oauth_json",
    suggestedName: email ? `Claude (${email.split("@")[0]})`.slice(0, 80) : "Claude (Imported)",
    email,
    displayName,
    orgOrWorkspace,
    plan,
    expiresAt,
    credentialTimestamp: expiresAt,
    hasRefreshToken: true,
    isSetupToken: false,
    credentialHint: maskHint(refreshToken),
    errorCode: null,
    errorMessage: null,
    filesToWrite,
  };
}

export function parseAgyImportPayload(
  rawInput: string,
  options: { allowOpaqueTokenBlob?: boolean } = {},
): ParsedCredentialPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return failParse("agy", "agy_oauth_json", "empty_payload", "Provide Antigravity Google OAuth JSON");
  }

  let parsed: unknown = null;
  let isJson = false;
  if (trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed);
      isJson = true;
    } catch {
      isJson = false;
    }
  }

  if (isJson) {
    const root = asObj(parsed);
    if (!root) {
      return failParse("agy", "agy_oauth_json", "invalid_format", "Antigravity OAuth payload must be a JSON object");
    }
    const tokenObj = asObj(root.token) ?? asObj(root.credentials) ?? root;
    const refreshToken = asStr(tokenObj.refresh_token) ?? asStr(tokenObj.refreshToken);
    if (!refreshToken) {
      return failParse(
        "agy",
        "agy_oauth_json",
        "missing_refresh_token",
        "Antigravity OAuth JSON must include refresh_token; access-token-only payloads are rejected",
        { hasRefreshToken: false },
      );
    }
    const idToken = asStr(tokenObj.id_token) ?? asStr(tokenObj.idToken);
    const idClaims = decodeJwtClaims(idToken);
    const email = asStr(root.email) ?? asStr(tokenObj.email) ?? asStr(idClaims?.email);
    const displayName = asStr(root.name) ?? asStr(idClaims?.name) ?? email;
    const expiresAt = normalizeEpochMs(
      tokenObj.expiry_date ?? tokenObj.expiry ?? tokenObj.expires_at ?? tokenObj.expiresAt,
    );
    const normalizedJson = `${JSON.stringify(root, null, 2)}\n`;
    const filesToWrite: Array<{ relPath: string; content: string }> = [
      { relPath: "antigravity-cli/antigravity-oauth-token", content: normalizedJson },
      { relPath: "oauth_creds.json", content: normalizedJson },
    ];
    return {
      ok: true,
      executor: "agy",
      detectedFormat: "agy_oauth_json",
      suggestedName: email ? `Antigravity (${email.split("@")[0]})`.slice(0, 80) : "Antigravity (Imported)",
      email,
      displayName,
      orgOrWorkspace: null,
      plan: null,
      expiresAt,
      credentialTimestamp: expiresAt,
      hasRefreshToken: true,
      isSetupToken: false,
      credentialHint: maskHint(refreshToken),
      errorCode: null,
      errorMessage: null,
      filesToWrite,
    };
  }

  if (options.allowOpaqueTokenBlob && trimmed.length >= 16) {
    return {
      ok: true,
      executor: "agy",
      detectedFormat: "agy_oauth_json",
      suggestedName: "Antigravity (Current)",
      email: null,
      displayName: "Antigravity Account",
      orgOrWorkspace: null,
      plan: null,
      expiresAt: null,
      credentialTimestamp: null,
      hasRefreshToken: true,
      isSetupToken: false,
      credentialHint: maskHint(trimmed),
      errorCode: null,
      errorMessage: null,
      filesToWrite: [{ relPath: "antigravity-cli/antigravity-oauth-token", content: trimmed }],
    };
  }

  return failParse(
    "agy",
    "agy_oauth_json",
    "invalid_format",
    "Expected valid Antigravity Google OAuth JSON containing refresh_token",
  );
}

export async function extractClaudeDirMetadata(
  dirReal: string,
  homeReal: string,
): Promise<{
  email: string | null;
  displayName: string | null;
  orgOrWorkspace: string | null;
  plan: string | null;
  expiresAt: number | null;
  credentialTimestamp: number | null;
  hasRefreshToken: boolean;
} | null> {
  const safeRead = async (name: string): Promise<string | null> => {
    try {
      const target = join(dirReal, name);
      const real = await realpath(target);
      const rel = relative(homeReal, real);
      if (rel.startsWith("..") || isAbsolute(rel)) return null;
      const st = await stat(real);
      if (!st.isFile() || st.size === 0 || st.size > MAX_LOCAL_CRED_BYTES) return null;
      return await readFile(real, "utf8");
    } catch {
      return null;
    }
  };

  const credRaw = (await safeRead(".credentials.json")) ?? (await safeRead("credentials.json"));
  const metaRaw = (await safeRead(".claude.json")) ?? (await safeRead("claude.json"));
  if (!credRaw && !metaRaw) return null;

  let email: string | null = null;
  let displayName: string | null = null;
  let orgOrWorkspace: string | null = null;
  let plan: string | null = null;
  let expiresAt: number | null = null;
  let hasRefreshToken = false;

  if (credRaw) {
    const parsed = parseClaudeImportPayload(credRaw, "claude_oauth_json");
    if (parsed.ok) {
      email = parsed.email;
      displayName = parsed.displayName;
      orgOrWorkspace = parsed.orgOrWorkspace;
      plan = parsed.plan;
      expiresAt = parsed.expiresAt;
      hasRefreshToken = parsed.hasRefreshToken;
    } else {
      // Directory might hold an expired or access-only credentials file; still inspect metadata.
      try {
        const obj = asObj(JSON.parse(credRaw));
        const oauth = asObj(obj?.claudeAiOauth) ?? obj;
        expiresAt = normalizeEpochMs(oauth?.expiresAt ?? oauth?.expires_at);
        hasRefreshToken = Boolean(asStr(oauth?.refreshToken) ?? asStr(oauth?.refresh_token));
        plan = normalizePlanLabel(asStr(oauth?.subscriptionType));
      } catch {
        // ignore
      }
    }
  }

  if (metaRaw) {
    try {
      const parsed = asObj(JSON.parse(metaRaw));
      const acct = asObj(parsed?.oauthAccount);
      if (acct) {
        email = email ?? asStr(acct.emailAddress) ?? asStr(acct.email);
        displayName = displayName ?? asStr(acct.displayName) ?? asStr(acct.fullName) ?? email;
        orgOrWorkspace = orgOrWorkspace ?? asStr(acct.organizationName);
        plan =
          plan ??
          normalizePlanLabel(asStr(acct.organizationType) ?? asStr(acct.seatTier) ?? asStr(acct.subscriptionType));
      }
    } catch {
      // ignore
    }
  }

  if (!credRaw && !email) return null;
  return {
    email,
    displayName: displayName ?? email,
    orgOrWorkspace,
    plan,
    expiresAt,
    credentialTimestamp: expiresAt,
    hasRefreshToken,
  };
}

async function readExistingProfileTimestamp(profile: AgentProfile): Promise<number | null> {
  const candidates: string[] = [];
  if (profile.executor === "codex") {
    candidates.push(join(profile.directory, "auth.json"));
  } else if (profile.executor === "claude") {
    candidates.push(join(profile.directory, ".credentials.json"), join(profile.directory, "credentials.json"));
  } else if (profile.executor === "agy") {
    candidates.push(
      join(profile.directory, "antigravity-cli", "antigravity-oauth-token"),
      join(profile.directory, "oauth_creds.json"),
    );
  }
  for (const file of candidates) {
    try {
      const raw = await readFile(file, "utf8");
      if (profile.executor === "codex") {
        const meta = extractCodexAuthMetadata(raw);
        if (meta?.credentialTimestamp !== null && meta?.credentialTimestamp !== undefined) {
          return meta.credentialTimestamp;
        }
      } else if (profile.executor === "claude") {
        const parsed = parseClaudeImportPayload(raw, "claude_oauth_json");
        if (parsed.credentialTimestamp !== null) return parsed.credentialTimestamp;
      } else if (profile.executor === "agy") {
        const parsed = parseAgyImportPayload(raw, { allowOpaqueTokenBlob: true });
        if (parsed.credentialTimestamp !== null) return parsed.credentialTimestamp;
      }
    } catch {
      // try next
    }
  }
  return profile.lastAccountSummary?.expiresAt ?? null;
}

async function defaultReadAgyKeychainSecret(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  try {
    const res = await runCommand(
      "/usr/bin/security",
      ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
      { env, timeoutMs: 15_000, ...(signal ? { signal } : {}) },
    );
    if (!res.ok) return null;
    const secret = res.stdout.trim();
    return secret.length > 0 ? secret : null;
  } catch {
    return null;
  }
}

function isWithinDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function writeManagedCredentialFiles(
  profileDir: string,
  files: readonly { relPath: string; content: string }[],
): Promise<Array<{ path: string; previousContent: string | null }>> {
  const root = resolve(profileDir);
  const backups: Array<{ path: string; previousContent: string | null }> = [];
  for (const file of files) {
    const target = resolve(root, ...file.relPath.split("/"));
    if (!isWithinDir(root, target)) {
      throw new ProfileError(400, "invalid_path", "Refused to write credential outside managed profile directory");
    }
    const previousContent = await readFile(target, "utf8").catch(() => null);
    backups.push({ path: target, previousContent });
    await mkdir(resolve(target, ".."), { recursive: true, mode: 0o700 });
    await writeFile(target, file.content, { encoding: "utf8", mode: 0o600 });
    await chmod(target, 0o600).catch(() => {});
  }
  return backups;
}

async function restoreCredentialFiles(
  backups: readonly { path: string; previousContent: string | null }[],
): Promise<void> {
  for (const item of backups) {
    try {
      if (item.previousContent === null) {
        await unlink(item.path);
      } else {
        await writeFile(item.path, item.previousContent, { encoding: "utf8", mode: 0o600 });
      }
    } catch {
      // best-effort rollback
    }
  }
}

export class ProfileImportService {
  readonly #repo: Repo;
  readonly #profiles: ProfileService;
  readonly #vault: SecretVault;
  readonly #discovery: ProfileDiscoveryService;
  readonly #getBaseEnv: () => NodeJS.ProcessEnv;
  readonly #readAgyKeychainSecret: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string | null>;

  constructor(deps: ProfileImportDeps) {
    this.#repo = deps.repo;
    this.#profiles = deps.profiles;
    this.#vault = deps.vault;
    this.#discovery = deps.discovery;
    const envOpt = deps.baseEnv;
    this.#getBaseEnv = typeof envOpt === "function" ? envOpt : () => envOpt ?? process.env;
    this.#readAgyKeychainSecret = deps.readAgyKeychainSecret ?? defaultReadAgyKeychainSecret;
  }

  private findMatchedProfile(
    executor: ImportSupportedExecutor,
    opts: {
      targetProfileId?: string | null | undefined;
      email?: string | null | undefined;
      canonicalDir?: string | null | undefined;
    },
  ): AgentProfile | null {
    if (opts.targetProfileId) {
      const explicit = this.#repo.agentProfile(opts.targetProfileId);
      if (explicit && explicit.executor === executor) return explicit;
      return null;
    }
    const profiles = this.#repo.agentProfiles(executor);
    if (opts.canonicalDir) {
      const target = resolve(opts.canonicalDir);
      const byDir = profiles.find((p) => resolve(p.directory) === target);
      if (byDir) return byDir;
    }
    const emailLower = opts.email?.trim().toLowerCase();
    if (emailLower) {
      return profiles.find((p) => p.lastAccountSummary?.email?.trim().toLowerCase() === emailLower) ?? null;
    }
    return null;
  }

  async preview(input: ProfileImportPreviewRequest, signal?: AbortSignal): Promise<ProfileImportPreviewResponse> {
    const now = Date.now();
    if (input.kind === "discovered") {
      const resolved = await this.#discovery.resolveCandidate(input.candidateId, signal);
      if (!resolved) {
        return {
          ok: false,
          executor: "codex",
          detectedFormat: "auto",
          suggestedName: "Imported Account",
          email: null,
          displayName: null,
          orgOrWorkspace: null,
          plan: null,
          expiresAt: null,
          hasRefreshToken: false,
          isSetupToken: false,
          credentialHint: null,
          matchedProfileId: null,
          matchedProfileName: null,
          isOlderThanExisting: false,
          warnings: [],
          errorCode: "candidate_not_found",
          errorMessage: "Discovered account candidate is no longer available; run discovery again",
        };
      }
      const { candidate } = resolved;
      const mode = input.mode ?? candidate.recommendedMode;
      const warnings = new Set<AccountImportWarning>(candidate.warnings);
      if (mode === "managed" && candidate.sourceKind === "external_dir") {
        warnings.add("single_use_rt_shared");
      }
      const matched = this.findMatchedProfile(candidate.executor, {
        targetProfileId: input.targetProfileId ?? candidate.alreadyManagedProfileId,
        email: candidate.email,
        canonicalDir: candidate.sourceKind === "external_dir" ? resolved.absPath : null,
      });
      let isOlderThanExisting = false;
      if (matched && candidate.expiresAt !== null) {
        const existingTs = await readExistingProfileTimestamp(matched);
        if (existingTs !== null && candidate.expiresAt < existingTs) {
          isOlderThanExisting = true;
          warnings.add("older_than_existing");
        }
      }
      const blockedByMissingRt = !candidate.hasRefreshToken && candidate.sourceKind !== "agy_current_keychain";
      return {
        ok: !blockedByMissingRt,
        executor: candidate.executor,
        detectedFormat:
          candidate.executor === "codex"
            ? "codex_auth_json"
            : candidate.executor === "claude"
              ? "claude_oauth_json"
              : "agy_oauth_json",
        suggestedName: candidate.suggestedName,
        email: candidate.email,
        displayName: candidate.displayName,
        orgOrWorkspace: candidate.orgOrWorkspace,
        plan: candidate.plan,
        expiresAt: candidate.expiresAt,
        hasRefreshToken: candidate.hasRefreshToken,
        isSetupToken: false,
        credentialHint: candidate.pathHint.slice(0, 64),
        matchedProfileId: matched?.id ?? null,
        matchedProfileName: matched?.name ?? null,
        isOlderThanExisting,
        warnings: [...warnings],
        errorCode: blockedByMissingRt ? "missing_refresh_token" : null,
        errorMessage: blockedByMissingRt ? "Discovered credential does not contain a refresh token" : null,
      };
    }

    const parsed = this.parsePayload(input.executor, input.rawPayload, input.format);
    const warnings = new Set<AccountImportWarning>();
    if (parsed.ok && !parsed.isSetupToken) {
      warnings.add("single_use_rt_shared");
    }
    if (!parsed.hasRefreshToken && !parsed.isSetupToken) {
      warnings.add("missing_refresh_token");
    }
    if (parsed.expiresAt !== null && parsed.expiresAt < now && !parsed.hasRefreshToken && !parsed.isSetupToken) {
      warnings.add("expired");
    }
    const matched = parsed.ok
      ? this.findMatchedProfile(input.executor, {
          targetProfileId: input.targetProfileId,
          email: parsed.email,
        })
      : null;

    let isOlderThanExisting = false;
    if (matched && parsed.credentialTimestamp !== null) {
      const existingTs = await readExistingProfileTimestamp(matched);
      if (existingTs !== null && parsed.credentialTimestamp < existingTs) {
        isOlderThanExisting = true;
        warnings.add("older_than_existing");
      }
    }

    return {
      ok: parsed.ok,
      executor: parsed.executor,
      detectedFormat: parsed.detectedFormat,
      suggestedName: parsed.suggestedName,
      email: parsed.email,
      displayName: parsed.displayName,
      orgOrWorkspace: parsed.orgOrWorkspace,
      plan: parsed.plan,
      expiresAt: parsed.expiresAt,
      hasRefreshToken: parsed.hasRefreshToken,
      isSetupToken: parsed.isSetupToken,
      credentialHint: parsed.credentialHint,
      matchedProfileId: matched?.id ?? null,
      matchedProfileName: matched?.name ?? null,
      isOlderThanExisting,
      warnings: [...warnings],
      errorCode: parsed.errorCode,
      errorMessage: parsed.errorMessage,
    };
  }

  private parsePayload(
    executor: ImportSupportedExecutor,
    rawPayload: string,
    format: ProfileImportFormat,
    opts: { allowOpaqueAgyBlob?: boolean | undefined } = {},
  ): ParsedCredentialPayload {
    if (executor === "codex") return parseCodexImportPayload(rawPayload);
    if (executor === "claude") return parseClaudeImportPayload(rawPayload, format);
    return parseAgyImportPayload(rawPayload, {
      ...(opts.allowOpaqueAgyBlob !== undefined ? { allowOpaqueTokenBlob: opts.allowOpaqueAgyBlob } : {}),
    });
  }

  async import(input: ProfileImportRequest, signal?: AbortSignal): Promise<ProfileImportResult> {
    if (input.kind === "discovered") {
      return this.#importDiscovered(input, signal);
    }
    return this.#importPayload(input, signal);
  }

  async #importDiscovered(
    input: Extract<ProfileImportRequest, { kind: "discovered" }>,
    signal?: AbortSignal,
  ): Promise<ProfileImportResult> {
    const resolved = await this.#discovery.resolveCandidate(input.candidateId, signal);
    if (!resolved) {
      throw new ProfileError(404, "candidate_not_found", "Discovered account candidate not found; scan again");
    }
    const { candidate, absPath, rawEntryJson } = resolved;
    const mode = input.mode ?? candidate.recommendedMode;
    const warnings = new Set<AccountImportWarning>(candidate.warnings);

    // Case 1: Mount standalone local directory as external (zero-copy, shares RT rotation, delete never touches disk).
    if (candidate.sourceKind === "external_dir" && mode === "external") {
      if (!absPath) {
        throw new ProfileError(400, "invalid_path", "External profile path is unavailable");
      }
      if (!candidate.hasRefreshToken) {
        throw new ProfileError(
          422,
          "missing_refresh_token",
          "Discovered directory has no refresh token; sign in again before mounting",
        );
      }
      const existing = this.findMatchedProfile(candidate.executor, {
        targetProfileId: input.targetProfileId,
        canonicalDir: absPath,
      });
      if (existing) {
        const probe = input.skipProbe
          ? { state: "unknown" as const, account: existing.lastAccountSummary }
          : await this.#probeSafely(existing.id, warnings, signal);
        return {
          profile: this.#repo.agentProfile(existing.id) ?? existing,
          probe,
          warnings: [...warnings],
          updatedExisting: true,
        };
      }

      const created = await this.#profiles.create(
        {
          mode: "external",
          executor: candidate.executor,
          name: (input.name ?? candidate.suggestedName).slice(0, 80),
          directory: absPath,
        },
        { emit: false },
      );
      const enriched: AgentProfile = {
        ...created,
        origin: "discovered",
        sourceHint: candidate.pathHint,
        updatedAt: Date.now(),
      };
      this.#repo.write(() => this.#repo.saveAgentProfile(enriched, { emit: false }));

      if (input.skipProbe) {
        this.#repo.emitProfilesUpdated();
        return {
          profile: enriched,
          probe: { state: "unknown", account: enriched.lastAccountSummary },
          warnings: [...warnings],
          updatedExisting: false,
        };
      }

      const probe = await this.#probeOrRollbackNew(enriched.id, warnings, signal);
      this.#repo.emitProfilesUpdated();
      return {
        profile: this.#repo.agentProfile(enriched.id) ?? enriched,
        probe,
        warnings: [...warnings],
        updatedExisting: false,
      };
    }

    // Case 2: Clone discovered directory / export / agy file / explicit agy Keychain into a Managed profile.
    let rawPayload: string | null = rawEntryJson ?? null;
    let allowOpaqueAgyBlob = false;

    if (candidate.sourceKind === "agy_current_keychain") {
      if (!input.allowKeychainRead) {
        throw new ProfileError(
          400,
          "keychain_consent_required",
          "Explicit user consent (allowKeychainRead: true) is required to import Antigravity login from macOS Keychain",
        );
      }
      rawPayload = await this.#readAgyKeychainSecret(this.#getBaseEnv(), signal);
      if (!rawPayload) {
        throw new ProfileError(
          404,
          "keychain_read_failed",
          "Could not read Antigravity credential from macOS Keychain (denied or missing)",
        );
      }
      allowOpaqueAgyBlob = true;
      warnings.delete("keychain_requires_consent");
      warnings.add("single_use_rt_shared");
    } else if (candidate.sourceKind === "agy_current_file") {
      allowOpaqueAgyBlob = true;
      warnings.add("single_use_rt_shared");
    } else if (candidate.sourceKind === "external_dir" && absPath) {
      warnings.add("single_use_rt_shared");
      if (candidate.executor === "codex") {
        rawPayload = await readFile(join(absPath, "auth.json"), "utf8").catch(() => null);
      } else if (candidate.executor === "claude") {
        rawPayload =
          (await readFile(join(absPath, ".credentials.json"), "utf8").catch(() => null)) ??
          (await readFile(join(absPath, "credentials.json"), "utf8").catch(() => null));
      }
    }

    if (!rawPayload) {
      throw new ProfileError(404, "credential_unreadable", "Could not read credential file for discovered candidate");
    }

    const parsed = this.parsePayload(candidate.executor, rawPayload, "auto", { allowOpaqueAgyBlob });
    if (!parsed.ok) {
      throw new ProfileError(
        422,
        parsed.errorCode ?? "invalid_credential",
        parsed.errorMessage ?? "Invalid credential",
      );
    }

    return this.#commitParsedIntoManagedProfile(parsed, {
      name: input.name ?? candidate.suggestedName,
      origin: "discovered",
      sourceHint: candidate.pathHint,
      targetProfileId: input.targetProfileId ?? null,
      forceOverwrite: input.forceOverwrite,
      cloneBaseConfig: input.cloneBaseConfig,
      skipProbe: input.skipProbe,
      warnings,
      signal,
    });
  }

  async #importPayload(
    input: Extract<ProfileImportRequest, { kind: "payload" }>,
    signal?: AbortSignal,
  ): Promise<ProfileImportResult> {
    const parsed = this.parsePayload(input.executor, input.rawPayload, input.format);
    if (!parsed.ok) {
      throw new ProfileError(
        422,
        parsed.errorCode ?? "invalid_credential",
        parsed.errorMessage ?? "Invalid credential",
      );
    }
    const warnings = new Set<AccountImportWarning>();
    if (!parsed.isSetupToken) warnings.add("single_use_rt_shared");
    const sourceHint = parsed.isSetupToken
      ? "setup-token"
      : parsed.detectedFormat === "codex_auth_json"
        ? "auth.json"
        : parsed.detectedFormat === "claude_oauth_json"
          ? "claude-oauth"
          : "google-oauth";

    return this.#commitParsedIntoManagedProfile(parsed, {
      name: input.name ?? parsed.suggestedName,
      origin: "imported",
      sourceHint,
      targetProfileId: input.targetProfileId ?? null,
      forceOverwrite: input.forceOverwrite,
      cloneBaseConfig: input.cloneBaseConfig,
      skipProbe: input.skipProbe,
      warnings,
      signal,
    });
  }

  async #commitParsedIntoManagedProfile(
    parsed: ParsedCredentialPayload,
    opts: {
      name: string;
      origin: "discovered" | "imported";
      sourceHint: string;
      targetProfileId: string | null;
      forceOverwrite: boolean;
      cloneBaseConfig: boolean;
      skipProbe: boolean;
      warnings: Set<AccountImportWarning>;
      signal?: AbortSignal | undefined;
    },
  ): Promise<ProfileImportResult> {
    let targetExisting: AgentProfile | null = null;
    if (opts.targetProfileId) {
      targetExisting = this.#repo.agentProfile(opts.targetProfileId);
      if (!targetExisting) {
        throw new ProfileError(404, "not_found", "Target isolated profile not found");
      }
      if (targetExisting.executor !== parsed.executor) {
        throw new ProfileError(400, "executor_mismatch", "Target profile belongs to a different executor");
      }
      if (targetExisting.mode !== "managed") {
        throw new ProfileError(
          400,
          "external_profile_readonly",
          "Cannot overwrite credentials inside an external mounted profile; import as a new managed profile instead",
        );
      }
      if (!opts.forceOverwrite && parsed.credentialTimestamp !== null) {
        const existingTs = await readExistingProfileTimestamp(targetExisting);
        if (existingTs !== null && parsed.credentialTimestamp < existingTs) {
          throw new ProfileError(
            409,
            "older_credential",
            "Incoming credential appears older than the profile's existing credential; pass forceOverwrite to override",
          );
        }
      }
    }

    const updatedExisting = Boolean(targetExisting);
    let profile: AgentProfile;
    let fileBackups: Array<{ path: string; previousContent: string | null }> = [];
    let previousVaultSecret: string | null = null;
    let previousProfileSnapshot: AgentProfile | null = null;

    if (targetExisting) {
      previousProfileSnapshot = targetExisting;
      previousVaultSecret = this.#vault.readInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, targetExisting.id);
      profile = targetExisting;
    } else {
      profile = await this.#profiles.create(
        {
          mode: "managed",
          executor: parsed.executor,
          name: opts.name.slice(0, 80),
          cloneBaseConfig: opts.cloneBaseConfig,
        },
        { emit: false },
      );
    }

    try {
      if (parsed.vaultSecret) {
        this.#vault.setInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id, parsed.vaultSecret);
      } else if (updatedExisting && previousVaultSecret !== null) {
        this.#vault.setInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id, null);
      }

      if (parsed.filesToWrite && parsed.filesToWrite.length > 0) {
        fileBackups = await writeManagedCredentialFiles(profile.directory, parsed.filesToWrite);
      }

      const nextProfile: AgentProfile = {
        ...profile,
        name: opts.name ? opts.name.slice(0, 80) : profile.name,
        origin: opts.origin,
        sourceHint: opts.sourceHint.slice(0, 256),
        vaultSecretBacked: Boolean(parsed.vaultSecret),
        authCredentialHint: parsed.credentialHint,
        updatedAt: Date.now(),
      };
      this.#repo.write(() => this.#repo.saveAgentProfile(nextProfile, { emit: false }));
      profile = nextProfile;
    } catch (err) {
      if (updatedExisting && previousProfileSnapshot) {
        await restoreCredentialFiles(fileBackups);
        this.#vault.setInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id, previousVaultSecret);
        this.#repo.write(() => this.#repo.saveAgentProfile(previousProfileSnapshot, { emit: false }));
      } else {
        await this.#profiles.remove(profile.id, { emit: false }).catch(() => {});
        await rm(profile.directory, { recursive: true, force: true }).catch(() => {});
      }
      throw err;
    }

    if (opts.skipProbe) {
      this.#repo.emitProfilesUpdated();
      return {
        profile,
        probe: { state: "unknown", account: profile.lastAccountSummary },
        warnings: [...opts.warnings],
        updatedExisting,
      };
    }

    try {
      const probe = await this.#profiles.probe(profile.id, opts.signal, { emit: false });
      if (probe.state === "unauthenticated") {
        // Definite rejection: roll back atomically so dead credentials never pollute profiles.
        if (updatedExisting && previousProfileSnapshot) {
          await restoreCredentialFiles(fileBackups);
          this.#vault.setInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id, previousVaultSecret);
          this.#repo.write(() => this.#repo.saveAgentProfile(previousProfileSnapshot, { emit: false }));
        } else {
          await this.#profiles.remove(profile.id, { emit: false }).catch(() => {});
        }
        throw new ProfileError(
          422,
          "credential_invalid",
          "Credential failed live verification (unauthenticated or revoked); changes were rolled back",
        );
      }
      if (probe.state === "unknown") {
        opts.warnings.add("verify_deferred");
      }
      this.#repo.emitProfilesUpdated();
      return {
        profile: this.#repo.agentProfile(profile.id) ?? profile,
        probe,
        warnings: [...opts.warnings],
        updatedExisting,
      };
    } catch (err) {
      if (err instanceof ProfileError) throw err;
      // Network/timeout error during probe: keep saved profile and signal deferred verification.
      opts.warnings.add("verify_deferred");
      this.#repo.emitProfilesUpdated();
      return {
        profile: this.#repo.agentProfile(profile.id) ?? profile,
        probe: { state: "unknown", account: profile.lastAccountSummary },
        warnings: [...opts.warnings],
        updatedExisting,
      };
    }
  }

  async #probeSafely(
    profileId: string,
    warnings: Set<AccountImportWarning>,
    signal?: AbortSignal,
  ): Promise<ProfileProbeResult> {
    try {
      const res = await this.#profiles.probe(profileId, signal);
      if (res.state === "unknown") warnings.add("verify_deferred");
      return res;
    } catch {
      warnings.add("verify_deferred");
      return { state: "unknown", account: this.#repo.agentProfile(profileId)?.lastAccountSummary ?? null };
    }
  }

  async #probeOrRollbackNew(
    profileId: string,
    warnings: Set<AccountImportWarning>,
    signal?: AbortSignal,
  ): Promise<ProfileProbeResult> {
    try {
      const res = await this.#profiles.probe(profileId, signal, { emit: false });
      if (res.state === "unauthenticated") {
        await this.#profiles.remove(profileId, { emit: false }).catch(() => {});
        throw new ProfileError(
          422,
          "credential_invalid",
          "Discovered account failed live verification (unauthenticated or revoked)",
        );
      }
      if (res.state === "unknown") warnings.add("verify_deferred");
      return res;
    } catch (err) {
      if (err instanceof ProfileError) throw err;
      warnings.add("verify_deferred");
      return { state: "unknown", account: this.#repo.agentProfile(profileId)?.lastAccountSummary ?? null };
    }
  }
}
