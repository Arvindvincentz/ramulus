// MCP OAuth 2.1 + PKCE manager, multi-account Vault token storage, and authenticated local HTTP/SSE proxy.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { LibraryEntry, McpOAuthAccountSummary } from "@ramulus/core";
import {
  isLocale,
  type Locale,
  type LocalePreference,
  negotiateAcceptLanguage,
  resolveLocalePreference,
} from "@ramulus/i18n/runtime";
import type { SecretVault } from "../../security/vault.ts";
import { newId } from "../../util/ids.ts";
import type { CommandStore } from "../ports.ts";
import { loadLoginShellEnv } from "./mcp-health.ts";

interface OAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  resource?: string;
  challengeScope?: string;
}

interface PendingAuthFlow {
  state: string;
  entryId: string;
  entryName: string;
  serverUrl: string;
  resource?: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
  expiresAt: number;
  server: Server;
}

interface StoredOAuthRecord {
  id: string;
  label: string;
  email?: string | null;
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt: number | null;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  resource?: string;
  expired?: boolean;
}

export interface McpOAuthUpdateEvent {
  entryId: string;
  name: string;
  status: "connected" | "error" | "disconnected";
  accountLabel?: string | null;
  accountEmail?: string | null;
  error?: string | null;
}

const MCP_OAUTH_VAULT_NAMESPACE = "mcp-oauth";
const FLOW_TTL_MS = 10 * 60_000;
const OIDC_PREFERRED_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

// Only surface known transport codes. Error messages and discovery URLs can contain credentials.
function discoveryFailure(error: unknown): string {
  if (error instanceof SyntaxError) return "invalid JSON";
  if (error instanceof Error && error.name === "TimeoutError") return "ETIMEDOUT";
  const cause = error instanceof Error && error.cause ? error.cause : error;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
  switch (code) {
    case "ECONNRESET":
    case "ECONNREFUSED":
    case "ENOTFOUND":
    case "EAI_AGAIN":
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
    case "CERT_HAS_EXPIRED":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "SELF_SIGNED_CERT_IN_CHAIN":
      return code;
    default:
      return "network error";
  }
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function pkceChallenge(verifier: string): string {
  return base64Url(createHash("sha256").update(verifier, "utf8").digest());
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Parses RFC 9728 `resource_metadata` and optional `scope` attributes from a `WWW-Authenticate` header. */
export function parseWwwAuthenticateHeader(header: string | null | undefined): {
  resourceMetadata?: string;
  scope?: string;
} {
  if (!header) return {};
  const out: { resourceMetadata?: string; scope?: string } = {};
  const rmMatch = /\bresource_metadata\s*=\s*"([^"]+)"/i.exec(header);
  if (rmMatch?.[1]) out.resourceMetadata = rmMatch[1].trim();
  const scopeMatch = /\bscope\s*=\s*"([^"]+)"/i.exec(header);
  if (scopeMatch?.[1]) out.scope = scopeMatch[1].trim();
  return out;
}

/** Builds RFC 8414 path-inserted Authorization Server & OIDC discovery candidate URLs for an issuer URL. */
export function buildAuthServerMetadataCandidates(issuerRaw: string): string[] {
  const trimmed = issuerRaw.trim().replace(/\/+$/, "");
  const out: string[] = [];
  const push = (url: string) => {
    if (!out.includes(url)) out.push(url);
  };
  try {
    const parsed = new URL(trimmed);
    const origin = parsed.origin;
    const path = parsed.pathname.replace(/\/+$/, "");
    if (path && path !== "/") {
      // RFC 8414 §3: insert well-known segment between origin and issuer path (e.g. GitHub /login/oauth)
      push(`${origin}/.well-known/oauth-authorization-server${path}`);
      push(`${origin}/.well-known/openid-configuration${path}`);
      push(`${origin}${path}/.well-known/openid-configuration`);
      push(`${origin}${path}/.well-known/oauth-authorization-server`);
    }
    push(`${origin}/.well-known/oauth-authorization-server`);
    push(`${origin}/.well-known/openid-configuration`);
  } catch {
    push(`${trimmed}/.well-known/oauth-authorization-server`);
    push(`${trimmed}/.well-known/openid-configuration`);
  }
  return out;
}

/** Best-effort OIDC id_token JWT payload decoder for human-readable account email / display label. */
export function extractIdentityFromTokenResponse(tokenJson: Record<string, unknown>): {
  email: string | null;
  name: string | null;
} {
  const directEmail = typeof tokenJson.email === "string" && tokenJson.email.trim() ? tokenJson.email.trim() : null;
  const directName = typeof tokenJson.name === "string" && tokenJson.name.trim() ? tokenJson.name.trim() : null;
  const idToken = typeof tokenJson.id_token === "string" ? tokenJson.id_token : null;
  if (!idToken) return { email: directEmail, name: directName };
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) return { email: directEmail, name: directName };
  try {
    const b64 = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const decoded = JSON.parse(Buffer.from(`${b64}${pad}`, "base64").toString("utf8")) as Record<string, unknown>;
    const email =
      (typeof decoded.email === "string" && decoded.email.trim() ? decoded.email.trim() : null) ??
      (typeof decoded.preferred_username === "string" && decoded.preferred_username.includes("@")
        ? decoded.preferred_username.trim()
        : null) ??
      directEmail;
    const name =
      (typeof decoded.name === "string" && decoded.name.trim() ? decoded.name.trim() : null) ??
      (typeof decoded.preferred_username === "string" && decoded.preferred_username.trim()
        ? decoded.preferred_username.trim()
        : null) ??
      directName;
    return { email, name };
  } catch {
    return { email: directEmail, name: directName };
  }
}

interface OAuthCallbackCopy {
  cancelTitle: string;
  cancelSub: (name: string) => string;
  exchangeTitle: string;
  exchangeSub: (name: string) => string;
  connectedTitle: (name: string) => string;
  connectedEmailSub: (email: string) => string;
  connectedVaultSub: string;
  errorTitle: string;
  errorSub: string;
}

const OAUTH_CALLBACK_COPY: Record<Locale, OAuthCallbackCopy> = {
  en: {
    cancelTitle: "Authorization cancelled",
    cancelSub: (n) => `Could not complete sign-in for ${n}.`,
    exchangeTitle: "Token exchange failed",
    exchangeSub: (n) => `Sign-in for ${n} could not finish.`,
    connectedTitle: (n) => `Connected to ${n}`,
    connectedEmailSub: (e) => `Signed in as ${e}. You can close this tab and return to Ramulus.`,
    connectedVaultSub: "Credentials saved securely to Ramulus Vault. You can close this tab and return to Ramulus.",
    errorTitle: "Authorization error",
    errorSub: "Something went wrong while completing OAuth sign-in.",
  },
  "zh-CN": {
    cancelTitle: "授权已取消",
    cancelSub: (n) => `未能完成 ${n} 的授权登录。`,
    exchangeTitle: "令牌交换失败",
    exchangeSub: (n) => `未能完成 ${n} 的授权登录。`,
    connectedTitle: (n) => `已连接 ${n}`,
    connectedEmailSub: (e) => `已使用 ${e} 登录。现在可以关闭此标签页并返回 Ramulus。`,
    connectedVaultSub: "凭据已安全保存至 Ramulus 保险库。现在可以关闭此标签页并返回 Ramulus。",
    errorTitle: "授权出错",
    errorSub: "完成 OAuth 登录时发生错误。",
  },
  "zh-TW": {
    cancelTitle: "授權已取消",
    cancelSub: (n) => `未能完成 ${n} 的授權登入。`,
    exchangeTitle: "權杖交換失敗",
    exchangeSub: (n) => `未能完成 ${n} 的授權登入。`,
    connectedTitle: (n) => `已連線 ${n}`,
    connectedEmailSub: (e) => `已使用 ${e} 登入。現在可以關閉此分頁並返回 Ramulus。`,
    connectedVaultSub: "憑證已安全儲存至 Ramulus 保險庫。現在可以關閉此分頁並返回 Ramulus。",
    errorTitle: "授權發生錯誤",
    errorSub: "完成 OAuth 登入時發生錯誤。",
  },
  ja: {
    cancelTitle: "認可がキャンセルされました",
    cancelSub: (n) => `${n} へのサインインを完了できませんでした。`,
    exchangeTitle: "トークン交換に失敗しました",
    exchangeSub: (n) => `${n} のサインインを完了できませんでした。`,
    connectedTitle: (n) => `${n} に接続しました`,
    connectedEmailSub: (e) => `${e} としてサインインしました。このタブを閉じて Ramulus に戻れます。`,
    connectedVaultSub: "認証情報を Ramulus Vault に安全に保存しました。このタブを閉じて Ramulus に戻れます。",
    errorTitle: "認可エラー",
    errorSub: "OAuth サインインの完了中にエラーが発生しました。",
  },
  ko: {
    cancelTitle: "인증이 취소되었습니다",
    cancelSub: (n) => `${n} 로그인을 완료하지 못했습니다.`,
    exchangeTitle: "토큰 교환 실패",
    exchangeSub: (n) => `${n} 로그인을 마칠 수 없습니다.`,
    connectedTitle: (n) => `${n}에 연결되었습니다`,
    connectedEmailSub: (e) => `${e} 계정으로 로그인했습니다. 이 탭을 닫고 Ramulus로 돌아가세요.`,
    connectedVaultSub: "자격 증명이 Ramulus Vault에 안전하게 저장되었습니다. 이 탭을 닫고 Ramulus로 돌아가세요.",
    errorTitle: "인증 오류",
    errorSub: "OAuth 로그인을 완료하는 중 오류가 발생했습니다.",
  },
  es: {
    cancelTitle: "Autorización cancelada",
    cancelSub: (n) => `No se pudo completar el inicio de sesión para ${n}.`,
    exchangeTitle: "Error al intercambiar el token",
    exchangeSub: (n) => `No se pudo finalizar el inicio de sesión en ${n}.`,
    connectedTitle: (n) => `Conectado a ${n}`,
    connectedEmailSub: (e) => `Sesión iniciada como ${e}. Puedes cerrar esta pestaña y volver a Ramulus.`,
    connectedVaultSub:
      "Credenciales guardadas de forma segura en Ramulus Vault. Puedes cerrar esta pestaña y volver a Ramulus.",
    errorTitle: "Error de autorización",
    errorSub: "Ocurrió un error al completar el inicio de sesión OAuth.",
  },
  fr: {
    cancelTitle: "Autorisation annulée",
    cancelSub: (n) => `Impossible de terminer la connexion à ${n}.`,
    exchangeTitle: "Échec de l’échange de jeton",
    exchangeSub: (n) => `La connexion à ${n} n’a pas pu aboutir.`,
    connectedTitle: (n) => `Connecté à ${n}`,
    connectedEmailSub: (e) => `Connecté en tant que ${e}. Vous pouvez fermer cet onglet et revenir dans Ramulus.`,
    connectedVaultSub:
      "Identifiants enregistrés dans Ramulus Vault. Vous pouvez fermer cet onglet et revenir dans Ramulus.",
    errorTitle: "Erreur d’autorisation",
    errorSub: "Une erreur est survenue lors de la connexion OAuth.",
  },
  de: {
    cancelTitle: "Autorisierung abgebrochen",
    cancelSub: (n) => `Anmeldung für ${n} konnte nicht abgeschlossen werden.`,
    exchangeTitle: "Token-Austausch fehlgeschlagen",
    exchangeSub: (n) => `Anmeldung für ${n} konnte nicht beendet werden.`,
    connectedTitle: (n) => `Mit ${n} verbunden`,
    connectedEmailSub: (e) => `Angemeldet als ${e}. Du kannst diesen Tab schließen und zu Ramulus zurückkehren.`,
    connectedVaultSub:
      "Zugangsdaten sicher im Ramulus Vault gespeichert. Du kannst diesen Tab schließen und zu Ramulus zurückkehren.",
    errorTitle: "Autorisierungsfehler",
    errorSub: "Beim Abschließen der OAuth-Anmeldung ist ein Fehler aufgetreten.",
  },
  "pt-BR": {
    cancelTitle: "Autorização cancelada",
    cancelSub: (n) => `Não foi possível concluir o login em ${n}.`,
    exchangeTitle: "Falha na troca de token",
    exchangeSub: (n) => `O login em ${n} não pôde ser concluído.`,
    connectedTitle: (n) => `Conectado a ${n}`,
    connectedEmailSub: (e) => `Conectado como ${e}. Você já pode fechar esta aba e voltar ao Ramulus.`,
    connectedVaultSub:
      "Credenciais salvas com segurança no Ramulus Vault. Você já pode fechar esta aba e voltar ao Ramulus.",
    errorTitle: "Erro de autorização",
    errorSub: "Ocorreu um erro ao concluir o login OAuth.",
  },
  ru: {
    cancelTitle: "Авторизация отменена",
    cancelSub: (n) => `Не удалось завершить вход в ${n}.`,
    exchangeTitle: "Сбой обмена токена",
    exchangeSub: (n) => `Не удалось завершить вход в ${n}.`,
    connectedTitle: (n) => `Подключено к ${n}`,
    connectedEmailSub: (e) => `Вы вошли как ${e}. Можно закрыть эту вкладку и вернуться в Ramulus.`,
    connectedVaultSub: "Учётные данные сохранены в Ramulus Vault. Можно закрыть эту вкладку и вернуться в Ramulus.",
    errorTitle: "Ошибка авторизации",
    errorSub: "При завершении входа через OAuth произошла ошибка.",
  },
};

function renderOAuthCallbackHtml(options: {
  locale: Locale;
  ok: boolean;
  title: string;
  subtitle: string;
  detail?: string;
}): string {
  const accent = options.ok ? "#16a34a" : "#dc2626";
  const iconSvg = options.ok
    ? `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`
    : `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4m0 4h.01"/></svg>`;
  const autoClose = options.ok ? `<script>setTimeout(function(){try{window.close();}catch(e){}},1600);</script>` : "";
  return `<!doctype html>
<html lang="${options.locale}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(options.title)} · Ramulus</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f6f7; --card: #ffffff; --text: #18181b; --sub: #52525b; --border: rgba(24,24,27,.09); }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #111113; --card: #1c1c20; --text: #f4f4f5; --sub: #a1a1aa; --border: rgba(255,255,255,.1); }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif; }
  .card { width: min(420px, 100%); background: var(--card); border: 1px solid var(--border); border-radius: 24px; padding: 28px 26px; text-align: center; box-shadow: 0 18px 48px rgba(0,0,0,.08); }
  .badge { width: 52px; height: 52px; margin: 0 auto 14px; border-radius: 50%; display: grid; place-items: center; background: color-mix(in srgb, ${accent} 13%, transparent); }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; letter-spacing: -.01em; }
  p { margin: 0; font-size: 14px; line-height: 1.5; color: var(--sub); }
  pre { margin: 14px 0 0; padding: 10px 12px; border-radius: 12px; background: rgba(127,127,127,.1); font-size: 12px; text-align: left; overflow-x: auto; white-space: pre-wrap; word-break: break-word; color: var(--sub); }
  .brand { margin-top: 18px; font-size: 12px; color: var(--sub); opacity: .75; }
</style>
</head>
<body>
  <main class="card">
    <div class="badge">${iconSvg}</div>
    <h1>${escapeHtml(options.title)}</h1>
    <p>${escapeHtml(options.subtitle)}</p>
    ${options.detail ? `<pre>${escapeHtml(options.detail)}</pre>` : ""}
    <div class="brand">Ramulus</div>
  </main>
  ${autoClose}
</body>
</html>`;
}

function filterToolsListMessage(msg: unknown, disabled: ReadonlySet<string>): { value: unknown; changed: boolean } {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return { value: msg, changed: false };
  const rec = msg as Record<string, unknown>;
  const result = rec.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return { value: msg, changed: false };
  const resultRec = result as Record<string, unknown>;
  if (!Array.isArray(resultRec.tools)) return { value: msg, changed: false };
  const nextTools = resultRec.tools.filter((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return true;
    const name = (tool as { name?: unknown }).name;
    return typeof name !== "string" || !disabled.has(name);
  });
  if (nextTools.length === resultRec.tools.length) return { value: msg, changed: false };
  return {
    value: { ...rec, result: { ...resultRec, tools: nextTools } },
    changed: true,
  };
}

function filterToolsListPayload(payload: unknown, disabled: ReadonlySet<string>): { value: unknown; changed: boolean } {
  if (Array.isArray(payload)) {
    let changed = false;
    const mapped = payload.map((item) => {
      const res = filterToolsListMessage(item, disabled);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? mapped : payload, changed };
  }
  return filterToolsListMessage(payload, disabled);
}

function blockedToolCallResponse(id: unknown, toolName: string, serverName: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code: -32602,
      message: `Tool "${toolName}" on "${serverName}" is disabled in Library.`,
    },
  };
}

function isBlockedToolCall(msg: unknown, disabled: ReadonlySet<string>): { id: unknown; toolName: string } | null {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return null;
  const rec = msg as Record<string, unknown>;
  if (rec.method !== "tools/call") return null;
  const params = rec.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const toolName = (params as { name?: unknown }).name;
  if (typeof toolName !== "string" || !disabled.has(toolName)) return null;
  return { id: rec.id ?? null, toolName };
}

function filterSseToolsStream(
  body: ReadableStream<Uint8Array>,
  disabled: ReadonlySet<string>,
  trailingFrames: readonly Record<string, unknown>[],
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder("utf-8");
  const encoder = new TextEncoder();
  let buffered = "";

  const transformLine = (line: string): string => {
    const trimmed = line.trimEnd();
    if (!trimmed.startsWith("data:")) return line;
    const eol = line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
    const payloadRaw = trimmed.slice("data:".length).trim();
    if (!payloadRaw || payloadRaw === "[DONE]") return line;
    try {
      const parsed = JSON.parse(payloadRaw) as unknown;
      const filtered = filterToolsListPayload(parsed, disabled);
      if (!filtered.changed) return line;
      return `data: ${JSON.stringify(filtered.value)}${eol}`;
    } catch {
      return line;
    }
  };

  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffered += decoder.decode(chunk, { stream: true });
        let nl = buffered.indexOf("\n");
        while (nl >= 0) {
          const line = buffered.slice(0, nl + 1);
          buffered = buffered.slice(nl + 1);
          controller.enqueue(encoder.encode(transformLine(line)));
          nl = buffered.indexOf("\n");
        }
      },
      flush(controller) {
        buffered += decoder.decode();
        if (buffered) {
          controller.enqueue(encoder.encode(transformLine(buffered)));
          buffered = "";
        }
        for (const frame of trailingFrames) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        }
      },
    }),
  );
}

export class McpOAuthService {
  readonly #repo: CommandStore;
  readonly #vault: SecretVault;
  readonly #now: () => number;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #fetch: typeof fetch;
  readonly #getHostLocale: () => LocalePreference | null | undefined;
  readonly #flows = new Map<string, PendingAuthFlow>();
  readonly #listeners = new Set<(event: McpOAuthUpdateEvent) => void>();

  constructor(
    repo: CommandStore,
    vault: SecretVault,
    now: () => number = () => Date.now(),
    env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv),
    getHostLocale?: () => LocalePreference | null | undefined,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.#repo = repo;
    this.#fetch = fetchImpl;
    this.#vault = vault;
    this.#now = now;
    this.#getEnv = typeof env === "function" ? env : () => env ?? process.env;
    this.#getHostLocale = getHostLocale ?? (() => null);
  }

  #resolveCallbackLocale(acceptLanguage?: string): Locale {
    const hostPref = this.#getHostLocale();
    if (isLocale(hostPref)) return hostPref;
    const osFallback = resolveLocalePreference("system", undefined, "en");
    return negotiateAcceptLanguage(acceptLanguage, osFallback);
  }

  onAuthUpdate(listener: (event: McpOAuthUpdateEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emitAuthUpdate(event: McpOAuthUpdateEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // non-fatal listener error
      }
    }
  }

  private loadAccounts(entryId: string): {
    activeId: string | null;
    accounts: StoredOAuthRecord[];
  } {
    const raw = this.#vault.readInternalSecret(MCP_OAUTH_VAULT_NAMESPACE, entryId);
    if (!raw) return { activeId: null, accounts: [] };
    try {
      const parsed = JSON.parse(raw) as { activeId?: string | null; accounts?: StoredOAuthRecord[] };
      const accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
      return { activeId: parsed.activeId ?? accounts[0]?.id ?? null, accounts };
    } catch {
      return { activeId: null, accounts: [] };
    }
  }

  private saveAccounts(entryId: string, activeId: string | null, accounts: StoredOAuthRecord[]): void {
    if (accounts.length === 0) {
      this.#vault.setInternalSecret(MCP_OAUTH_VAULT_NAMESPACE, entryId, null);
      return;
    }
    this.#vault.setInternalSecret(
      MCP_OAUTH_VAULT_NAMESPACE,
      entryId,
      JSON.stringify({ activeId: activeId ?? accounts[0]?.id ?? null, accounts }),
    );
  }

  listAccounts(entryId: string): McpOAuthAccountSummary[] {
    const { activeId, accounts } = this.loadAccounts(entryId);
    const now = this.#now();
    return accounts.map((a) => ({
      id: a.id,
      label: a.label,
      ...(a.email ? { email: a.email } : {}),
      expiresAt: a.expiresAt,
      active: a.id === activeId,
      expired: Boolean(a.expired || (a.expiresAt !== null && a.expiresAt <= now && !a.refreshToken)),
    }));
  }

  useAccount(entryId: string, accountId: string): McpOAuthAccountSummary[] {
    const { accounts } = this.loadAccounts(entryId);
    if (!accounts.some((a) => a.id === accountId)) throw new Error("OAuth account not found");
    this.saveAccounts(entryId, accountId, accounts);
    return this.listAccounts(entryId);
  }

  removeAccount(entryId: string, accountId: string): McpOAuthAccountSummary[] {
    const { activeId, accounts } = this.loadAccounts(entryId);
    const next = accounts.filter((a) => a.id !== accountId);
    const nextActive = activeId === accountId ? (next[0]?.id ?? null) : activeId;
    this.saveAccounts(entryId, nextActive, next);
    if (next.length === 0) {
      const entry = this.#repo.libraryEntry(entryId);
      if (entry && entry.resource.kind === "mcp") {
        this.#emitAuthUpdate({ entryId, name: entry.resource.name, status: "disconnected" });
      }
    }
    return this.listAccounts(entryId);
  }

  clearAccounts(entryId: string): void {
    this.saveAccounts(entryId, null, []);
    const entry = this.#repo.libraryEntry(entryId);
    if (entry && entry.resource.kind === "mcp") {
      this.#emitAuthUpdate({ entryId, name: entry.resource.name, status: "disconnected" });
    }
  }

  /** Returns active OAuth access token for an MCP server, refreshing if near expiry. */
  async getAccessToken(entryId: string, forceRefresh = false): Promise<string | null> {
    const { activeId, accounts } = this.loadAccounts(entryId);
    const acct = accounts.find((a) => a.id === activeId) ?? accounts[0];
    if (!acct) return null;
    const now = this.#now();
    const needsRefresh = forceRefresh || (acct.expiresAt !== null && acct.expiresAt - now < 60_000);
    if (!needsRefresh) return acct.accessToken;
    if (!acct.refreshToken) {
      acct.expired = true;
      this.saveAccounts(entryId, activeId, accounts);
      return null;
    }
    try {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: acct.refreshToken,
        client_id: acct.clientId,
        ...(acct.clientSecret ? { client_secret: acct.clientSecret } : {}),
        ...(acct.resource ? { resource: acct.resource } : {}),
      });
      const res = await this.#fetch(acct.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || typeof json.error === "string" || typeof json.access_token !== "string") {
        acct.expired = true;
        this.saveAccounts(entryId, activeId, accounts);
        return null;
      }
      acct.accessToken = json.access_token;
      if (typeof json.refresh_token === "string") acct.refreshToken = json.refresh_token;
      acct.expiresAt = typeof json.expires_in === "number" ? now + json.expires_in * 1000 : null;
      acct.expired = false;
      this.saveAccounts(entryId, activeId, accounts);
      return acct.accessToken;
    } catch {
      return acct.accessToken;
    }
  }

  async discoverMetadata(serverUrl: string): Promise<OAuthMetadata> {
    const parsedUrl = new URL(serverUrl);
    const origin = parsedUrl.origin;
    const rawPathname = parsedUrl.pathname;
    const pathname = rawPathname.replace(/\/+$/, "");
    let authServerOrigin = origin;
    let resourceUri: string | undefined;
    let prmScopes: string[] | undefined;
    let challengeScope: string | undefined;

    // 0. Optional WWW-Authenticate challenge probe (RFC 9728 resource_metadata & scope hints)
    const prmCandidates: string[] = [];
    const pushPrm = (u: string) => {
      if (u && !prmCandidates.includes(u)) prmCandidates.push(u);
    };
    try {
      const probe = await this.#fetch(serverUrl, {
        method: "GET",
        headers: { Accept: "application/json, text/event-stream" },
        signal: AbortSignal.timeout(5_000),
      });
      if (probe.status === 401 || probe.status === 403) {
        const parsedChallenge = parseWwwAuthenticateHeader(probe.headers.get("www-authenticate"));
        if (parsedChallenge.resourceMetadata) pushPrm(parsedChallenge.resourceMetadata);
        if (parsedChallenge.scope) challengeScope = parsedChallenge.scope;
      }
      await probe.body?.cancel().catch(() => undefined);
    } catch {
      // ignore probe failure; fall through to standard well-known candidates
    }

    // 1. RFC 9728 Protected Resource Metadata (challenge URL -> path-scoped -> root)
    if (rawPathname && rawPathname !== "/") {
      pushPrm(`${origin}/.well-known/oauth-protected-resource${rawPathname}`);
    }
    if (pathname) {
      pushPrm(`${origin}/.well-known/oauth-protected-resource${pathname}`);
    }
    pushPrm(`${origin}/.well-known/oauth-protected-resource`);

    for (const prmUrl of prmCandidates) {
      try {
        const prm = await this.#fetch(prmUrl, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        });
        if (prm.ok) {
          const data = (await prm.json()) as {
            resource?: string;
            authorization_servers?: string[];
            scopes_supported?: string[];
          };
          if (typeof data.resource === "string" && data.resource.trim()) {
            resourceUri = data.resource.trim();
          }
          if (Array.isArray(data.scopes_supported) && data.scopes_supported.length > 0) {
            prmScopes = data.scopes_supported.map(String);
          }
          if (Array.isArray(data.authorization_servers) && data.authorization_servers[0]) {
            authServerOrigin = data.authorization_servers[0].replace(/\/+$/, "");
            break;
          }
        }
      } catch {
        // try next
      }
    }

    // 2. RFC 8414 Authorization Server Metadata (path-inserted first, then OIDC & root fallbacks)
    const asCandidates = buildAuthServerMetadataCandidates(authServerOrigin);
    const failures = new Set<string>();
    for (const candidateUrl of asCandidates) {
      try {
        const res = await this.#fetch(candidateUrl, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          failures.add(`HTTP ${res.status}`);
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        const meta = (await res.json()) as Record<string, unknown>;
        if (typeof meta?.authorization_endpoint === "string" && typeof meta.token_endpoint === "string") {
          const scopesSupported = Array.isArray(meta.scopes_supported) ? meta.scopes_supported.map(String) : prmScopes;
          return {
            authorizationEndpoint: meta.authorization_endpoint,
            tokenEndpoint: meta.token_endpoint,
            ...(typeof meta.registration_endpoint === "string"
              ? { registrationEndpoint: meta.registration_endpoint }
              : {}),
            ...(scopesSupported?.length ? { scopesSupported } : {}),
            ...(resourceUri ? { resource: resourceUri } : {}),
            ...(challengeScope ? { challengeScope } : {}),
          };
        }
        failures.add("missing OAuth endpoints");
      } catch (error) {
        failures.add(discoveryFailure(error));
      }
    }
    throw new Error(`Unable to discover OAuth metadata for ${origin} (${[...failures].join(", ")})`);
  }

  /** Starts an OAuth 2.1 + PKCE sign-in flow and opens a loopback callback listener. */
  async startSignIn(
    entry: LibraryEntry,
    label?: string,
  ): Promise<{ authUrl: string; state: string; expiresAt: number; redirectUri: string }> {
    if (entry.resource.kind !== "mcp" || entry.resource.server.transport === "stdio") {
      throw new Error("Only HTTP/SSE MCP servers support OAuth sign-in");
    }
    const server = entry.resource.server;
    const oauthCfg = server.oauth;
    const meta = await this.discoverMetadata(server.url);

    // Start local loopback callback listener
    const callbackPort = oauthCfg?.callbackPort ?? 0;
    const callbackHost = oauthCfg?.mode === "app" ? "localhost" : "127.0.0.1";
    const httpServer = createServer();
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(callbackPort, "127.0.0.1", () => resolve());
    });
    httpServer.on("error", (err) => {
      console.warn("[mcp-oauth] callback server error:", err);
    });
    const addr = httpServer.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : callbackPort;
    const redirectUri = `http://${callbackHost}:${actualPort}/callback`;

    let clientId = oauthCfg?.clientId ?? "";
    let clientSecret: string | undefined;
    try {
      if (oauthCfg?.mode === "app" && clientId) {
        if (oauthCfg.clientSecretCredentialId) {
          const rec = this.#vault.readSecrets(oauthCfg.clientSecretCredentialId);
          clientSecret = rec?.secrets.clientSecret ?? rec?.secrets.apiKey ?? Object.values(rec?.secrets ?? {})[0];
        }
      } else {
        if (!meta.registrationEndpoint) {
          throw new Error(
            "Server does not support Dynamic Client Registration (DCR); configure a pre-registered OAuth app Client ID",
          );
        }
        const regRes = await this.#fetch(meta.registrationEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            client_name: "Ramulus",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!regRes.ok) {
          throw new Error(
            `OAuth dynamic client registration was rejected (HTTP ${regRes.status}); configure a pre-registered OAuth app instead`,
          );
        }
        const regJson = (await regRes.json()) as { client_id?: string; client_secret?: string };
        if (!regJson.client_id) {
          throw new Error("OAuth registration response is missing client_id");
        }
        clientId = regJson.client_id;
        clientSecret = regJson.client_secret;
      }
    } catch (error) {
      httpServer.close();
      throw error;
    }

    const state = base64Url(randomBytes(24));
    const codeVerifier = base64Url(randomBytes(32));
    const expiresAt = this.#now() + FLOW_TTL_MS;
    const resourceParam = meta.resource;

    const authUrlObj = new URL(meta.authorizationEndpoint);
    authUrlObj.searchParams.set("response_type", "code");
    authUrlObj.searchParams.set("client_id", clientId);
    authUrlObj.searchParams.set("redirect_uri", redirectUri);
    authUrlObj.searchParams.set("state", state);
    authUrlObj.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
    authUrlObj.searchParams.set("code_challenge_method", "S256");
    if (resourceParam) {
      authUrlObj.searchParams.set("resource", resourceParam);
    }
    if (oauthCfg?.scopes?.length) {
      authUrlObj.searchParams.set("scope", oauthCfg.scopes.join(" "));
    } else if (meta.challengeScope) {
      authUrlObj.searchParams.set("scope", meta.challengeScope);
    } else if (meta.scopesSupported?.length) {
      const supportedSet = new Set(meta.scopesSupported);
      const oidcMatch = OIDC_PREFERRED_SCOPES.filter((s) => supportedSet.has(s));
      if (oidcMatch.length > 0) {
        authUrlObj.searchParams.set("scope", oidcMatch.join(" "));
      }
    }

    const flow: PendingAuthFlow = {
      state,
      entryId: entry.id,
      entryName: entry.resource.name,
      serverUrl: server.url,
      ...(resourceParam ? { resource: resourceParam } : {}),
      tokenEndpoint: meta.tokenEndpoint,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      redirectUri,
      codeVerifier,
      expiresAt,
      server: httpServer,
    };
    this.#flows.set(state, flow);

    const expireTimer = setTimeout(() => {
      if (this.#flows.delete(state)) httpServer.close();
    }, FLOW_TTL_MS);
    expireTimer.unref();

    httpServer.on("request", async (req, res) => {
      const acceptLang =
        typeof req.headers["accept-language"] === "string" ? req.headers["accept-language"] : undefined;
      const locale = this.#resolveCallbackLocale(acceptLang);
      const copy = OAUTH_CALLBACK_COPY[locale] ?? OAUTH_CALLBACK_COPY.en;
      try {
        const reqUrl = new URL(req.url ?? "/", redirectUri);
        if (reqUrl.pathname !== "/callback") {
          res.writeHead(404).end("Not found");
          return;
        }
        const gotState = reqUrl.searchParams.get("state");
        const code = reqUrl.searchParams.get("code");
        const error = reqUrl.searchParams.get("error");
        const errorDesc = reqUrl.searchParams.get("error_description");
        if (gotState !== state) {
          res.writeHead(400).end("Invalid state");
          return;
        }
        if (error) {
          const errMsg = errorDesc ? `${error}: ${errorDesc}` : error;
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(
            renderOAuthCallbackHtml({
              locale,
              ok: false,
              title: copy.cancelTitle,
              subtitle: copy.cancelSub(entry.resource.name),
              detail: errMsg,
            }),
          );
          clearTimeout(expireTimer);
          this.#flows.delete(state);
          httpServer.close();
          this.#emitAuthUpdate({ entryId: entry.id, name: entry.resource.name, status: "error", error: errMsg });
          return;
        }
        if (!code) {
          res.writeHead(400).end("Invalid state or code");
          return;
        }
        clearTimeout(expireTimer);
        this.#flows.delete(state);

        const tokenBody = new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: codeVerifier,
          ...(clientSecret ? { client_secret: clientSecret } : {}),
          ...(resourceParam ? { resource: resourceParam } : {}),
        });
        const tokenRes = await this.#fetch(meta.tokenEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: tokenBody,
          signal: AbortSignal.timeout(15_000),
        });
        const tokenJson = (await tokenRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (!tokenRes.ok || typeof tokenJson.error === "string" || typeof tokenJson.access_token !== "string") {
          const detail = String(tokenJson.error_description ?? tokenJson.error ?? tokenRes.status);
          res.writeHead(502, { "Content-Type": "text/html; charset=utf-8" }).end(
            renderOAuthCallbackHtml({
              locale,
              ok: false,
              title: copy.exchangeTitle,
              subtitle: copy.exchangeSub(entry.resource.name),
              detail,
            }),
          );
          httpServer.close();
          this.#emitAuthUpdate({ entryId: entry.id, name: entry.resource.name, status: "error", error: detail });
          return;
        }

        const now = this.#now();
        const acctId = newId("moa");
        const identity = extractIdentityFromTokenResponse(tokenJson);
        const resolvedLabel =
          label?.trim() || identity.email || identity.name || `${entry.resource.name} #${randomUUID().slice(0, 4)}`;
        const acct: StoredOAuthRecord = {
          id: acctId,
          label: resolvedLabel,
          ...(identity.email ? { email: identity.email } : {}),
          accessToken: tokenJson.access_token,
          ...(typeof tokenJson.refresh_token === "string" ? { refreshToken: tokenJson.refresh_token } : {}),
          tokenType: typeof tokenJson.token_type === "string" ? tokenJson.token_type : "Bearer",
          expiresAt: typeof tokenJson.expires_in === "number" ? now + tokenJson.expires_in * 1000 : null,
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          tokenEndpoint: meta.tokenEndpoint,
          ...(resourceParam ? { resource: resourceParam } : {}),
          expired: false,
        };
        const { accounts } = this.loadAccounts(entry.id);
        const deduped = identity.email ? accounts.filter((a) => a.email !== identity.email) : accounts;
        this.saveAccounts(entry.id, acctId, [...deduped, acct]);

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
          renderOAuthCallbackHtml({
            locale,
            ok: true,
            title: copy.connectedTitle(entry.resource.name),
            subtitle: identity.email ? copy.connectedEmailSub(identity.email) : copy.connectedVaultSub,
          }),
        );
        httpServer.close();
        this.#emitAuthUpdate({
          entryId: entry.id,
          name: entry.resource.name,
          status: "connected",
          accountLabel: resolvedLabel,
          accountEmail: identity.email,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" }).end(
          renderOAuthCallbackHtml({
            locale,
            ok: false,
            title: copy.errorTitle,
            subtitle: copy.errorSub,
            detail: msg,
          }),
        );
        httpServer.close();
        this.#emitAuthUpdate({ entryId: entry.id, name: entry.resource.name, status: "error", error: msg });
      }
    });

    return { authUrl: authUrlObj.toString(), state, expiresAt, redirectUri };
  }

  /** Proxies an authenticated Streamable HTTP / SSE request to the upstream MCP server using its active OAuth token. */
  async proxyRequest(entryId: string, req: Request, envOverride?: NodeJS.ProcessEnv): Promise<Response> {
    const entry = this.#repo.libraryEntry(entryId);
    if (!entry || entry.resource.kind !== "mcp" || entry.resource.server.transport === "stdio") {
      return new Response(JSON.stringify({ error: "MCP server not found or not HTTP/SSE" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    const server = entry.resource.server;
    const disabledSet = new Set(server.disabledTools ?? []);

    const reqBodyBuf = req.method === "GET" || req.method === "HEAD" ? undefined : await req.clone().arrayBuffer();
    let forwardBody: BodyInit | undefined = reqBodyBuf;
    let shouldFilterJsonResponse = false;
    const blockedBatchResponses: Record<string, unknown>[] = [];

    if (disabledSet.size > 0 && req.method === "POST" && reqBodyBuf && reqBodyBuf.byteLength > 0) {
      try {
        const parsed = JSON.parse(new TextDecoder("utf-8").decode(reqBodyBuf)) as unknown;
        if (Array.isArray(parsed)) {
          const allowed: unknown[] = [];
          for (const item of parsed) {
            const blocked = isBlockedToolCall(item, disabledSet);
            if (blocked) {
              blockedBatchResponses.push(blockedToolCallResponse(blocked.id, blocked.toolName, entry.resource.name));
            } else {
              if (
                item &&
                typeof item === "object" &&
                !Array.isArray(item) &&
                (item as { method?: unknown }).method === "tools/list"
              ) {
                shouldFilterJsonResponse = true;
              }
              allowed.push(item);
            }
          }
          if (blockedBatchResponses.length > 0 && allowed.length === 0) {
            return new Response(JSON.stringify(blockedBatchResponses), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (blockedBatchResponses.length > 0) {
            forwardBody = JSON.stringify(allowed);
          }
        } else {
          const blocked = isBlockedToolCall(parsed, disabledSet);
          if (blocked) {
            return new Response(
              JSON.stringify(blockedToolCallResponse(blocked.id, blocked.toolName, entry.resource.name)),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            );
          }
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            (parsed as { method?: unknown }).method === "tools/list"
          ) {
            shouldFilterJsonResponse = true;
          }
        }
      } catch {
        // Non-JSON payload; pass through verbatim
      }
    }

    const baseEnv = envOverride ?? this.#getEnv();
    const shellEnv = baseEnv === process.env ? await loadLoginShellEnv(baseEnv) : {};
    const resolvedEnv: NodeJS.ProcessEnv = { ...shellEnv, ...baseEnv };

    const activeAcct = server.activeHeaderAccountId
      ? server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId)
      : undefined;
    const effectiveHeaders = activeAcct && activeAcct.headers.length > 0 ? activeAcct.headers : (server.headers ?? []);
    const effectiveBearerEnv =
      activeAcct && activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv;
    const effectiveBearerCredId =
      activeAcct && activeAcct.bearerCredentialId !== undefined
        ? activeAcct.bearerCredentialId
        : server.bearerCredentialId;

    const configuredHeaders: Record<string, string> = {};
    for (const h of effectiveHeaders) {
      if (h.credentialId) {
        const rec = this.#vault.readSecrets(h.credentialId);
        const field = h.credentialField ?? "apiKey";
        const val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
        if (val) configuredHeaders[h.name] = val;
      } else {
        configuredHeaders[h.name] = h.value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => {
          return resolvedEnv[k] ?? "";
        });
      }
    }
    const hasExplicitAuth = Object.keys(configuredHeaders).some((k) => k.toLowerCase() === "authorization");

    const forward = async (token: string | null) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(configuredHeaders)) {
        if (v) headers.set(k, v);
      }
      for (const h of ["content-type", "accept", "mcp-session-id", "last-event-id"]) {
        const v = req.headers.get(h);
        if (v) headers.set(h, v);
      }
      if (token) {
        headers.set("Authorization", `Bearer ${token}`);
      } else if (!hasExplicitAuth) {
        if (effectiveBearerCredId) {
          const rec = this.#vault.readSecrets(effectiveBearerCredId);
          const val = rec?.secrets.bearerToken ?? rec?.secrets.apiKey ?? Object.values(rec?.secrets ?? {})[0];
          if (val) headers.set("Authorization", `Bearer ${val}`);
        } else if (effectiveBearerEnv) {
          const val = resolvedEnv[effectiveBearerEnv];
          if (val) headers.set("Authorization", `Bearer ${val}`);
        }
      }
      return this.#fetch(server.url, {
        method: req.method,
        headers,
        ...(forwardBody ? { body: forwardBody } : {}),
        signal: AbortSignal.timeout((server.startupTimeoutSec ?? 60) * 1000),
      });
    };

    const token = await this.getAccessToken(entryId, false);
    let upstream = await forward(token);
    if (upstream.status === 401 && token) {
      const refreshed = await this.getAccessToken(entryId, true);
      if (refreshed) upstream = await forward(refreshed);
    }
    const outHeaders = new Headers();
    for (const h of ["content-type", "mcp-session-id", "cache-control"]) {
      const v = upstream.headers.get(h);
      if (v) outHeaders.set(h, v);
    }

    if (disabledSet.size > 0) {
      const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream") && upstream.body) {
        return new Response(filterSseToolsStream(upstream.body, disabledSet, blockedBatchResponses), {
          status: upstream.status,
          headers: outHeaders,
        });
      }
      if (
        (shouldFilterJsonResponse || blockedBatchResponses.length > 0) &&
        (contentType.includes("application/json") || contentType === "")
      ) {
        const rawText = await upstream.text();
        try {
          const parsed = JSON.parse(rawText) as unknown;
          const filtered = filterToolsListPayload(parsed, disabledSet);
          if (blockedBatchResponses.length > 0) {
            const combined = Array.isArray(filtered.value)
              ? [...filtered.value, ...blockedBatchResponses]
              : [filtered.value, ...blockedBatchResponses];
            return new Response(JSON.stringify(combined), { status: upstream.status, headers: outHeaders });
          }
          return new Response(filtered.changed ? JSON.stringify(filtered.value) : rawText, {
            status: upstream.status,
            headers: outHeaders,
          });
        } catch {
          return new Response(rawText, { status: upstream.status, headers: outHeaders });
        }
      }
    }

    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  }

  closeAll(): void {
    for (const flow of this.#flows.values()) {
      flow.server.close();
    }
    this.#flows.clear();
  }
}
