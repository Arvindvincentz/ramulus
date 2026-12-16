// Unified Guided Auth Wizard (.dlg.wiz) supporting all 4 channels:
// Protocol OAuth, Protocol/CLI Device Code, API Key / Gateway (with Vault save & verify), and Allowlisted Auth PTY.
import { type AgentAuthClient, type HostClient, HostRequestError } from "@ramulus/client";
import "./agent-store.css";
import {
  type AuthInputField,
  type AuthMethodDescriptor,
  type AuthSessionView,
  type DiscoveredLocalService,
  type ExecutorInfo,
  getProviderCatalogEntry,
  getProviderLinks,
  type HostCredential,
  isExecutorCompatibleWithProvider,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { type T, useT } from "../../i18n.tsx";
import { Icon, type IconName, ProviderLogo } from "../../icons.tsx";
import type { PlatformKind } from "../../platform.ts";
import { copyClientText, openExternalUrl } from "../../platform-io.ts";
import type { ShellApi } from "../../shell/api.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import {
  WizardDone,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { ImportCredentialWizardBody, isImportSupportedExecutor } from "../accounts/ProfileImportWizards.tsx";
import { StepUpInlinePanel } from "../host/StepUpInlinePanel.tsx";
import { AuthPtyView } from "./AuthPtyView.tsx";
import { useWebStepUpStatus } from "./use-step-up.ts";

function isRemoteClientOrigin(platformKind: PlatformKind): boolean {
  if (platformKind === "mobile") return true;
  if (typeof window !== "undefined" && window.location?.hostname) {
    const hostname = window.location.hostname;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return true;
  }
  return false;
}

export interface OpenAuthWizardOptions {
  executor: ExecutorInfo;
  hostKey?: string;
  profileId?: string | null;
  remoteHost?: boolean;
  onSuccess?: () => void;
  donePrimaryLabel?: string;
  onDonePrimary?: () => void;
}

function methodIcon(channel: AuthMethodDescriptor["channel"]): IconName {
  switch (channel) {
    case "protocol_oauth":
    case "acp_authenticate":
      return "globe";
    case "protocol_device_code":
    case "cli_device_code":
      return "sparkles";
    case "api_key":
      return "key";
    case "auth_pty":
      return "term";
    default:
      return "user";
  }
}

const KNOWN_METHOD_I18N_IDS = new Set([
  "chatgpt_oauth",
  "chatgpt_device_code",
  "claudeai_oauth",
  "console_oauth",
  "sso_oauth",
  "copilot_device_code",
  "copilot_web",
  "pi_device_code",
  "devin_manual_token",
  "grok_oauth",
  "grok_device_code",
  "kiro_device_code",
  "hermes_portal",
  "api_key",
  "api_key_anthropic",
  "api_key_openai",
  "api_key_gemini",
  "auth_pty",
  "acp_authenticate",
  "oauth-personal",
  "oauth-business",
  "vertex-ai",
  "agent-platform",
  "gateway",
]);

const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const ENTERPRISE_METHOD_RE = /(?:business|enterprise|vertex|platform|sso|console|manual_token)/i;

function safeUrlHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw.replace(/^https?:\/\//i, "").split("/")[0] || raw;
  }
}

function normalizeGatewayUrlKey(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

function methodPriorityScore(m: AuthMethodDescriptor, effectiveRemote: boolean): number {
  const isEnterprise = ENTERPRISE_METHOD_RE.test(m.id);
  const isDevice = m.channel === "protocol_device_code" || m.channel === "cli_device_code";
  if (effectiveRemote) {
    if (m.recommendedForRemote) return 100;
    if (m.channel === "api_key") return 88;
    if (isDevice) return 82;
    if (m.remoteCompatible && !isEnterprise) return 60;
    if (m.remoteCompatible) return 40;
    return 10;
  }
  if (m.recommendedForLocal) return 100;
  if (m.channel === "protocol_oauth") return 90;
  if (m.channel === "api_key") return 82;
  if (isDevice) return 72;
  if (m.channel === "auth_pty" && !isEnterprise) return 64;
  if (!isEnterprise) return 48;
  return 24;
}

function localizeAuthMethod(
  method: AuthMethodDescriptor,
  executor: ExecutorInfo,
  t: T,
): { title: string; description: string | undefined } {
  if (method.id === "magpie_gateway") return { title: "Magpie", description: t("auth.magpieLocal") };
  if (
    method.id === "api_key" &&
    executor.auth?.methods.some((m) => m.id === "magpie_gateway") &&
    !method.fields.some((f) => f.key === "baseUrl")
  ) {
    return {
      title: method.provider === "factory" ? `Factory ${t("auth.field.apiKey")}` : t("auth.field.apiKey"),
      description: t("accounts.vaultSecretNote"),
    };
  }
  if (method.id === "minimax-code-login" || method.id === "minimax-code-login-global")
    return {
      title: method.id === "minimax-code-login" ? t("auth.miniMaxCN") : t("auth.miniMaxGlobal"),
      description: t("auth.method.auth_pty.desc"),
    };
  if (KNOWN_METHOD_I18N_IDS.has(method.id)) {
    const titleBase = t(`auth.method.${method.id}.label` as Parameters<T>[0]);
    const descBase = t(`auth.method.${method.id}.desc` as Parameters<T>[0]);
    if (method.id === "auth_pty" && executor.auth?.manualCommand) {
      return {
        title: `${titleBase} (${executor.auth.manualCommand})`,
        description: descBase,
      };
    }
    return { title: titleBase, description: descBase };
  }
  if (method.channel === "acp_authenticate") {
    return {
      title: method.label || t("auth.method.acp_authenticate.label"),
      description: method.description ?? t("auth.method.acp_authenticate.desc"),
    };
  }
  if (method.channel === "auth_pty") {
    return {
      title: method.label || t("auth.method.auth_pty.label"),
      description: method.description ?? t("auth.method.auth_pty.desc"),
    };
  }
  return {
    title: method.label,
    description: method.description ?? undefined,
  };
}

function localizedFieldLabel(field: AuthInputField, t: T): string {
  if (field.key === "factoryApiKey") return `Factory ${t("auth.field.apiKey")} (${t("auth.field.optional")})`;
  const knownKeys = new Set(["apiKey", "baseUrl", "provider", "email", "host", "region"]);
  if (knownKeys.has(field.key)) {
    const base = t(`auth.field.${field.key}` as Parameters<T>[0]);
    return field.required ? base : `${base} (${t("auth.field.optional")})`;
  }
  return field.label;
}

function fallbackMethods(executor: ExecutorInfo, t: T): AuthMethodDescriptor[] {
  if (executor.auth?.methods.length) return executor.auth.methods;
  return [
    {
      id: "auth_pty",
      label: t("auth.fallback.ptyLabel"),
      description: t("auth.fallback.ptyDesc"),
      provider: null,
      channel: "auth_pty",
      remoteCompatible: true,
      recommendedForLocal: true,
      recommendedForRemote: false,
      fields: [],
    },
    {
      id: "api_key",
      label: t("auth.fallback.apiKeyLabel"),
      description: t("auth.fallback.apiKeyDesc"),
      provider: null,
      channel: "api_key",
      remoteCompatible: true,
      recommendedForLocal: false,
      recommendedForRemote: true,
      fields: [
        { key: "apiKey", label: t("auth.field.apiKey"), kind: "secret", required: true, placeholder: "sk-..." },
        { key: "baseUrl", label: t("auth.field.baseUrl"), kind: "url", required: false, placeholder: "https://..." },
      ],
    },
  ];
}

function effectiveApiKeyFields(method: AuthMethodDescriptor | undefined, t: T): AuthInputField[] {
  if (method?.fields.length) return method.fields;
  return [
    { key: "apiKey", label: t("auth.field.apiKey"), kind: "secret", required: true, placeholder: "sk-..." },
    {
      key: "baseUrl",
      label: t("auth.field.baseUrlOptional"),
      kind: "url",
      required: false,
      placeholder: "https://...",
    },
  ];
}

function initFieldValues(method: AuthMethodDescriptor | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  if (!method) return values;
  for (const field of method.fields) {
    if (field.defaultValue !== undefined) {
      values[field.key] = field.defaultValue;
    } else if (field.kind === "select" && field.options?.[0]) {
      values[field.key] = field.options[0].value;
    } else {
      values[field.key] = "";
    }
  }
  return values;
}

function formatDeviceCode(code: string): string {
  const clean = code.trim();
  if (clean.includes("-") || clean.includes(" ")) return clean;
  if (clean.length === 8) return `${clean.slice(0, 4)} · ${clean.slice(4)}`;
  return clean;
}

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function DeviceCodeCountdown({ expiresAt, createdAt }: { expiresAt: number; createdAt: number }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const remaining = Math.max(0, expiresAt - now);
  const total = Math.max(1, expiresAt - createdAt);
  const pct = Math.min(100, Math.max(0, (remaining / total) * 100));
  const expired = remaining <= 0;
  return (
    <div className={`auth-code-countdown${expired ? " is-expired" : pct <= 20 ? " is-low" : ""}`}>
      <div className="auth-code-bar">
        <div className="auth-code-bar-fill" style={{ width: `${pct}%` }} />
      </div>
      <small>
        {expired ? t("auth.deviceCodeExpired") : t("auth.deviceCodeExpires", { time: formatCountdown(remaining) })}
      </small>
    </div>
  );
}

const activeAuthWizards = new WeakMap<ShellApi["overlays"], Set<string>>();

export function openAuthWizard(api: ShellApi, options: OpenAuthWizardOptions): void {
  const hostKey = options.hostKey ?? "local";
  const client = api.host.directory?.clientForHost?.(hostKey) ?? api.host.client;
  const authClient = client.agentAuth;
  if (!authClient) {
    api.overlays.toast(api.t("auth.unsupported"), { kind: "err" });
    return;
  }
  const source = api.host.getState().hostSources?.find((s) => s.key === hostKey);
  const remoteHost = options.remoteHost ?? Boolean(source && !source.local);
  const effectiveRemote = remoteHost || isRemoteClientOrigin(api.platform.kind);
  const rawExecutorId = api.host.directory?.unscopeExecutorId?.(options.executor.id).executor ?? options.executor.id;
  const wizardKey = `${hostKey}:${rawExecutorId}:${options.profileId ?? ""}`;
  let openSet = activeAuthWizards.get(api.overlays);
  if (!openSet) {
    openSet = new Set();
    activeAuthWizards.set(api.overlays, openSet);
  }
  if (openSet.has(wizardKey)) return;
  openSet.add(wizardKey);
  const setActive = (active: boolean) => {
    if (active) openSet.add(wizardKey);
    else openSet.delete(wizardKey);
  };

  api.overlays.dialog(
    (close) => (
      <AuthWizardBody
        api={api}
        client={client}
        authClient={authClient}
        hostKey={hostKey}
        executor={options.executor}
        rawExecutorId={rawExecutorId}
        profileId={options.profileId ?? null}
        remoteHost={effectiveRemote}
        onSuccess={options.onSuccess}
        donePrimaryLabel={options.donePrimaryLabel}
        onDonePrimary={options.onDonePrimary}
        onActiveChange={setActive}
        close={() => {
          setActive(false);
          close();
        }}
      />
    ),
    {
      title: api.t("auth.wizardTitle", { name: options.executor.name }),
      cls: "wiz auth-wiz",
      sticky: true,
    },
  );
}

function AuthFieldsRenderer({
  fields,
  values,
  onChange,
  secretVisible,
  onToggleSecret,
  effectiveRemote,
  activeProvider,
  onOpenExternal,
}: {
  fields: readonly AuthInputField[];
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
  secretVisible: Record<string, boolean>;
  onToggleSecret: (key: string) => void;
  effectiveRemote: boolean;
  activeProvider?: string | null;
  onOpenExternal?: (url: string) => void;
}) {
  const t = useT();
  const providerLinks = getProviderLinks(activeProvider);
  const providerName = getProviderCatalogEntry(activeProvider)?.name ?? activeProvider ?? "";
  return (
    <>
      {fields.map((field) => {
        const inputId = `auth-field-${field.key}`;
        const label = localizedFieldLabel(field, t);
        const val = values[field.key] ?? "";
        if (field.kind === "select" && field.options?.length) {
          return (
            <div className="field" key={field.key}>
              <span className="field-l">{label}</span>
              <fieldset className="ag-cats auth-field-pills" aria-label={label}>
                {field.options.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className="ag-cat auth-prov-pill"
                    aria-pressed={val === opt.value}
                    onClick={() => onChange(field.key, opt.value)}
                  >
                    {field.key === "provider" ? (
                      <span className="acct-preset-logo is-xs" aria-hidden="true">
                        <ProviderLogo provider={opt.value} />
                      </span>
                    ) : null}
                    <span>{opt.label}</span>
                  </button>
                ))}
              </fieldset>
            </div>
          );
        }
        if (field.kind === "secret") {
          const shown = Boolean(secretVisible[field.key]);
          return (
            <div className="field" key={field.key}>
              <div className="acct-field-head">
                <label htmlFor={inputId}>{label}</label>
                {providerLinks.apiKeyUrl && onOpenExternal ? (
                  <div className="acct-official-links">
                    <button
                      type="button"
                      className="acct-ext-link"
                      onClick={() => {
                        if (providerLinks.apiKeyUrl) onOpenExternal(providerLinks.apiKeyUrl);
                      }}
                    >
                      <span>
                        {providerName
                          ? t("accounts.getApiKeyLink", { name: providerName.split(" ")[0] ?? providerName })
                          : t("auth.getKeyCta")}
                      </span>
                      <Icon name="externalLink" cls="xs" />
                    </button>
                    {providerLinks.billingUrl ? (
                      <button
                        type="button"
                        className="acct-ext-link"
                        onClick={() => {
                          if (providerLinks.billingUrl) onOpenExternal(providerLinks.billingUrl);
                        }}
                      >
                        <span>{t("accounts.openBillingLink")}</span>
                        <Icon name="externalLink" cls="xs" />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div className="auth-secret-wrap">
                <input
                  id={inputId}
                  type={shown ? "text" : "password"}
                  className="input mono"
                  autoComplete="off"
                  value={val}
                  placeholder={field.placeholder ?? "sk-..."}
                  onChange={(e) => onChange(field.key, e.target.value)}
                />
                <button
                  type="button"
                  className="ibtn sm auth-secret-eye"
                  aria-pressed={shown}
                  aria-label={t(shown ? "auth.hideSecret" : "auth.showSecret")}
                  data-tip={t(shown ? "auth.hideSecret" : "auth.showSecret")}
                  onClick={() => onToggleSecret(field.key)}
                >
                  <Icon name={shown ? "unlock" : "read"} cls="sm" />
                </button>
              </div>
            </div>
          );
        }
        return (
          <div className="field" key={field.key}>
            <label htmlFor={inputId}>{label}</label>
            <input
              id={inputId}
              type={field.kind === "url" ? "url" : "text"}
              className={`input${field.kind === "url" ? " mono" : ""}`}
              value={val}
              placeholder={
                field.placeholder ??
                (field.kind === "url" && effectiveRemote ? t("ob.accounts.hostAddressPlaceholder") : "")
              }
              onChange={(e) => onChange(field.key, e.target.value)}
            />
          </div>
        );
      })}
    </>
  );
}

function AuthWizardBody({
  api,
  client,
  authClient,
  hostKey,
  executor,
  rawExecutorId,
  profileId,
  remoteHost,
  onSuccess,
  donePrimaryLabel,
  onDonePrimary,
  onActiveChange,
  close,
}: {
  api: ShellApi;
  client: HostClient;
  authClient: AgentAuthClient;
  hostKey: string;
  executor: ExecutorInfo;
  rawExecutorId: string;
  profileId: string | null;
  remoteHost: boolean;
  onSuccess?: (() => void) | undefined;
  donePrimaryLabel?: string | undefined;
  onDonePrimary?: (() => void) | undefined;
  onActiveChange: (active: boolean) => void;
  close: () => void;
}) {
  const t = useT();
  const effectiveRemote = remoteHost || isRemoteClientOrigin(api.platform.kind);
  const stepUp = useWebStepUpStatus(client, api.platform.kind, true);
  const [stepUpGateTriggered, setStepUpGateTriggered] = useState(false);

  const methods = useMemo(() => {
    let raw = fallbackMethods(executor, t);
    // Isolated profiles hold native sign-in directories; only Codex supports native profile-local API keys.
    if (profileId && rawExecutorId !== "codex") {
      const filtered = raw.filter((m) => m.channel !== "api_key");
      if (filtered.length > 0) raw = filtered;
    }
    return [...raw].sort((a, b) => methodPriorityScore(b, effectiveRemote) - methodPriorityScore(a, effectiveRemote));
  }, [executor, effectiveRemote, profileId, rawExecutorId, t]);

  const primaryMethods = useMemo(() => (methods.length > 3 ? methods.slice(0, 3) : methods), [methods]);
  const secondaryMethods = useMemo(() => (methods.length > 3 ? methods.slice(3) : []), [methods]);

  const [methodId, setMethodId] = useState<string>(methods[0]?.id ?? "api_key");
  const selectedMethod = methods.find((m) => m.id === methodId) ?? methods[0];
  const offersMagpie = methods.some((m) => m.id === "magpie_gateway");
  const compatibleVaultCreds = useMemo<HostCredential[]>(() => {
    if (profileId) return [];
    const rootState = api.host.getState();
    const hostState = api.host.directory?.hostState?.(hostKey) ?? rootState;
    const creds = hostState.vaultCredentials ?? rootState.vaultCredentials ?? [];
    const seen = new Set<string>();
    const useMagpie = offersMagpie && selectedMethod?.id === "magpie_gateway";
    return creds
      .filter(
        (c) =>
          c.verifyStatus !== "invalid" &&
          isExecutorCompatibleWithProvider(rawExecutorId, c.provider, c.kind) &&
          (!offersMagpie ||
            (useMagpie
              ? c.provider === "magpie" &&
                !c.headerNames.length &&
                LOOPBACK_URL_RE.test(c.baseUrl ?? "") &&
                (c.gatewayAuth !== "api_key" || rawExecutorId === "kilo") &&
                (c.gatewayAuth !== "agent_key" || rawExecutorId === "factory-droid")
              : c.provider !== "magpie")),
      )
      .sort((a, b) => {
        const score = (c: HostCredential) =>
          (c.kind === "custom_gateway" ? 4 : 2) +
          (c.verifyStatus === "ok" ? 2 : 0) +
          (useMagpie && c.label === `${executor.name} (magpie)` ? 4 : 0) +
          (useMagpie && c.usedBy.some((ref) => ref.kind === "executor" && ref.id === rawExecutorId) ? 8 : 0);
        return score(b) - score(a);
      })
      .filter((cred) => {
        if (!useMagpie || cred.gatewayAuth !== "anonymous") return true;
        // Keep named profiles selectable even when two accounts use the same loopback address.
        if (!cred.label.endsWith(" (magpie)") && cred.label !== getProviderCatalogEntry("magpie")?.name) return true;
        const url = normalizeGatewayUrlKey(cred.baseUrl);
        if (seen.has(url)) return false;
        seen.add(url);
        return true;
      })
      .slice(0, 6);
  }, [api.host, hostKey, profileId, rawExecutorId, offersMagpie, selectedMethod?.id, executor.name]);

  const [localServices, setLocalServices] = useState<DiscoveredLocalService[]>([]);
  const localServicesLoadedRef = useRef(false);

  const deviceCodeMethod = useMemo(
    () => methods.find((m) => m.channel === "protocol_device_code" || m.channel === "cli_device_code") ?? null,
    [methods],
  );
  const singleMethod = methods.length === 1;
  const singleMethodNeedsInput = singleMethod && Boolean(methods[0]?.fields.some((f) => f.required));
  const [step, setStep] = useState<0 | 1 | 2>(() => (singleMethod && !singleMethodNeedsInput ? 1 : 0));
  const [importMode, setImportMode] = useState(false);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() => initFieldValues(methods[0]));
  const [secretVisible, setSecretVisible] = useState<Record<string, boolean>>({});
  const [vaultLabel, setVaultLabel] = useState(`${executor.name} API Key`);
  const [vaultLabelTouched, setVaultLabelTouched] = useState(false);
  const [saveToVault, setSaveToVault] = useState(true);
  const [allowSaveUnverified, setAllowSaveUnverified] = useState(false);
  const [showCliDeviceTerminal, setShowCliDeviceTerminal] = useState(false);
  const autoStartedRef = useRef(false);

  const selectMethod = useCallback(
    (next: AuthMethodDescriptor) => {
      setMethodId(next.id);
      setFieldValues(initFieldValues(next));
      setSecretVisible({});
      setError(null);
      setAllowSaveUnverified(false);
      setVaultLabelTouched(false);
      setVaultLabel(next.provider ? `${executor.name} (${next.provider})` : `${executor.name} API Key`);
    },
    [executor.name],
  );

  // Active auth session state
  const [session, setSession] = useState<AuthSessionView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gatewayErrorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) gatewayErrorRef.current?.scrollIntoView?.({ block: "center" });
  }, [error]);
  const [relayUrl, setRelayUrl] = useState("");
  const [relayBusy, setRelayBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionRef = useRef<AuthSessionView | null>(null);
  sessionRef.current = session;
  const succeededNotified = useRef(false);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  const needsStepUp =
    api.platform.kind === "web" && (stepUpGateTriggered || (stepUp.status !== null && !stepUp.elevated));

  const handleSessionUpdate = useCallback(
    (next: AuthSessionView) => {
      setSession(next);
      if (next.state === "succeeded") {
        setStep(2);
        if (!succeededNotified.current) {
          succeededNotified.current = true;
          onSuccessRef.current?.();
        }
      } else if (next.state === "failed" || next.state === "expired") {
        setError(next.error ?? t("auth.incompleteRetry"));
      }
    },
    [t],
  );

  const sessionId = session?.id ?? null;
  const sessionChannel = session?.channel ?? null;
  const isTerminalState = Boolean(session && ["succeeded", "failed", "cancelled", "expired"].includes(session.state));

  // Subscribe to SSE state changes for non-PTY sessions (and cli_device_code while terminal drawer is closed).
  useEffect(() => {
    if (!sessionId || sessionChannel === "auth_pty" || isTerminalState) return;
    if (sessionChannel === "cli_device_code" && showCliDeviceTerminal) return;
    const ctrl = new AbortController();
    void (async () => {
      try {
        for await (const ev of authClient.events(sessionId, ctrl.signal)) {
          if (ctrl.signal.aborted) break;
          if (ev.type === "auth.state") handleSessionUpdate(ev.session);
        }
      } catch {
        // stream ended
      }
    })();
    return () => ctrl.abort();
  }, [authClient, sessionId, sessionChannel, isTerminalState, showCliDeviceTerminal, handleSessionUpdate]);

  useEffect(() => {
    mountedRef.current = true;
    onActiveChange(true);
    return () => {
      mountedRef.current = false;
      onActiveChange(false);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      const live = sessionRef.current;
      if (live && !["succeeded", "failed", "cancelled", "expired"].includes(live.state)) {
        void authClient.cancel(live.id).catch(() => {});
      }
    };
  }, [authClient, onActiveChange]);

  const openExternal = useCallback(
    (url: string) => {
      openExternalUrl(url, api.platform);
    },
    [api.platform],
  );

  const collectInputs = useCallback((vals: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(vals)) {
      const trimmed = v.trim();
      if (trimmed) out[k] = trimmed;
    }
    return out;
  }, []);

  const startMethod = useCallback(
    async (targetMethod: AuthMethodDescriptor | undefined, overrideValues?: Record<string, string>) => {
      if (!targetMethod || startingRef.current) return;
      setError(null);
      setAllowSaveUnverified(false);
      if (targetMethod.channel === "api_key") {
        setStep(1);
        return;
      }
      startingRef.current = true;
      setBusy(true);
      setShowCliDeviceTerminal(false);
      const inputs = collectInputs(overrideValues ?? fieldValues);
      try {
        const created = await authClient.start({
          executor: rawExecutorId,
          methodId: targetMethod.id,
          profileId,
          provider: inputs.provider ?? targetMethod.provider ?? null,
          inputs,
          clientContext: {
            platform: api.platform.kind === "desktop" ? "desktop" : api.platform.kind === "mobile" ? "mobile" : "web",
            remoteHost: effectiveRemote,
          },
        });
        if (!mountedRef.current) {
          if (!["succeeded", "failed", "cancelled", "expired"].includes(created.state)) {
            void authClient.cancel(created.id).catch(() => {});
          }
          return;
        }
        handleSessionUpdate(created);
        if (created.state !== "succeeded") setStep(1);
        if (created.browserUrl && !effectiveRemote) {
          openExternal(created.browserUrl);
        }
      } catch (err) {
        if (err instanceof HostRequestError && (err.status === 403 || err.code === "operator_required")) {
          if (api.platform.kind === "web") {
            setStepUpGateTriggered(true);
          }
        }
        if (mountedRef.current) setError(formatUserError(err, t));
      } finally {
        startingRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    },
    [
      api.platform,
      authClient,
      collectInputs,
      effectiveRemote,
      fieldValues,
      handleSessionUpdate,
      openExternal,
      profileId,
      rawExecutorId,
      t,
    ],
  );

  const startSelectedMethod = useCallback(() => startMethod(selectedMethod), [selectedMethod, startMethod]);

  const cancelLiveSession = useCallback(async () => {
    const live = sessionRef.current;
    if (live && !["succeeded", "failed", "cancelled", "expired"].includes(live.state)) {
      await authClient.cancel(live.id).catch(() => {});
    }
  }, [authClient]);

  const returnToChoose = useCallback(async () => {
    if (startingRef.current) return;
    await cancelLiveSession();
    if (!mountedRef.current) return;
    setSession(null);
    setError(null);
    setAllowSaveUnverified(false);
    setShowCliDeviceTerminal(false);
    setStep(0);
  }, [cancelLiveSession]);

  const retryMethod = useCallback(async () => {
    if (startingRef.current || !selectedMethod) return;
    await cancelLiveSession();
    if (!mountedRef.current) return;
    setSession(null);
    setError(null);
    await startMethod(selectedMethod);
  }, [cancelLiveSession, selectedMethod, startMethod]);

  const switchToDeviceCode = useCallback(async () => {
    if (!deviceCodeMethod || startingRef.current) return;
    await cancelLiveSession();
    if (!mountedRef.current) return;
    setSession(null);
    selectMethod(deviceCodeMethod);
    await startMethod(deviceCodeMethod, initFieldValues(deviceCodeMethod));
  }, [cancelLiveSession, deviceCodeMethod, selectMethod, startMethod]);

  // Auto-start immediately when there is only a single zero-input non-API-key login method.
  useEffect(() => {
    if (
      !singleMethod ||
      singleMethodNeedsInput ||
      autoStartedRef.current ||
      !selectedMethod ||
      selectedMethod.channel === "api_key" ||
      needsStepUp
    ) {
      return;
    }
    autoStartedRef.current = true;
    void startSelectedMethod();
  }, [needsStepUp, selectedMethod, singleMethod, singleMethodNeedsInput, startSelectedMethod]);

  const apiKeyFields = useMemo(() => effectiveApiKeyFields(selectedMethod, t), [selectedMethod, t]);
  const isLoopbackBaseUrl = LOOPBACK_URL_RE.test(fieldValues.baseUrl?.trim() ?? "");
  const apiKeyCanSubmit = useMemo(() => {
    if (selectedMethod?.id === "magpie_gateway" && !isLoopbackBaseUrl) return false;
    const hasKeyOrUrl = Boolean(fieldValues.apiKey?.trim() || fieldValues.baseUrl?.trim());
    if (!hasKeyOrUrl) return false;
    for (const f of apiKeyFields) {
      if (f.key === "apiKey" && isLoopbackBaseUrl) continue;
      if (f.required && !fieldValues[f.key]?.trim()) return false;
    }
    return true;
  }, [apiKeyFields, fieldValues, isLoopbackBaseUrl, selectedMethod?.id]);

  // Discover running local gateways (Magpie / Ollama / LM Studio / configured loopback relays)
  // once when entering Step 1 for API Key / Gateway setup.
  useEffect(() => {
    if (step !== 1 || selectedMethod?.channel !== "api_key" || profileId || localServicesLoadedRef.current) return;
    if (!client.vault?.status) return;
    localServicesLoadedRef.current = true;
    void client.vault
      .status()
      .then((st) => {
        if (mountedRef.current && Array.isArray(st.localServices)) {
          setLocalServices(st.localServices.filter((s) => s.healthy));
        }
      })
      .catch(() => {});
  }, [client.vault, profileId, selectedMethod?.channel, step]);

  const unlinkedLocalServices = useMemo(() => {
    const savedUrls = new Set(compatibleVaultCreds.map((c) => normalizeGatewayUrlKey(c.baseUrl)).filter(Boolean));
    return localServices.filter(
      (svc) =>
        (!offersMagpie ||
          (selectedMethod?.id === "magpie_gateway" &&
            svc.kind === "magpie" &&
            (!svc.requiresAuth || rawExecutorId === "kilo"))) &&
        !savedUrls.has(normalizeGatewayUrlKey(svc.baseUrl)),
    );
  }, [compatibleVaultCreds, localServices, offersMagpie, selectedMethod?.id, rawExecutorId]);

  const bindExistingCredential = useCallback(
    async (cred: HostCredential) => {
      if (startingRef.current || !client.bindings) return;
      startingRef.current = true;
      setBusy(true);
      setError(null);
      try {
        let verifiedModels: number | null = null;
        if (selectedMethod?.id === "magpie_gateway" && client.vault?.verify) {
          const verified = await client.vault.verify(cred.id);
          if (!verified.ok || !verified.models.length) {
            if (mountedRef.current) setError(t("auth.magpieUnavailable"));
            return;
          }
          verifiedModels = verified.models.length;
          if (!mountedRef.current) return;
        }
        await client.bindings.upsert({
          executor: rawExecutorId,
          scope: { kind: "executor_default" },
          target: { kind: "host_credential", credentialId: cred.id },
        });
        if (!mountedRef.current) return;
        api.overlays.toast(t("auth.gatewayQuickBound", { label: cred.label }), { kind: "ok" });
        const now = Date.now();
        handleSessionUpdate({
          id: `bind-${cred.id}`,
          executor: rawExecutorId,
          profileId: null,
          methodId: selectedMethod?.id ?? "api_key",
          channel: "api_key",
          state: "succeeded",
          browserUrl: null,
          deviceCode: null,
          detectedAssist: null,
          account: {
            id: cred.id,
            provider: cred.provider,
            source: "host_vault",
            authKind: cred.kind === "custom_gateway" ? "custom_gateway" : "api_key",
            status: "active",
            email: null,
            displayName: cred.label,
            orgOrWorkspace: null,
            plan: null,
            endpoint: cred.baseUrl,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
          modelCount: verifiedModels,
          warning: null,
          error: null,
          createdAt: now,
          updatedAt: now,
        });
      } catch (err) {
        if (mountedRef.current) setError(formatUserError(err, t));
      } finally {
        startingRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    },
    [api.overlays, client.bindings, client.vault, handleSessionUpdate, rawExecutorId, selectedMethod?.id, t],
  );

  const prefillLocalService = useCallback(
    (svc: DiscoveredLocalService) => {
      const providerField = apiKeyFields.find((f) => f.key === "provider" && f.options?.length);
      const preferredProvider =
        providerField?.options?.find((o) => o.value === "openai")?.value ??
        providerField?.options?.find((o) => o.value === "anthropic")?.value ??
        providerField?.options?.[0]?.value ??
        fieldValues.provider ??
        selectedMethod?.provider ??
        "openai";
      setFieldValues((prev) => ({
        ...prev,
        ...(providerField ? { provider: preferredProvider } : {}),
        baseUrl: svc.baseUrl,
      }));
      setVaultLabel(svc.name);
      setVaultLabelTouched(true);
      setAllowSaveUnverified(false);
      setError(null);
      api.overlays.toast(t("auth.gatewayQuickFilled", { label: svc.name }), { kind: "info" });
    },
    [api.overlays, apiKeyFields, fieldValues.provider, selectedMethod?.provider, t],
  );

  const showVaultSaveToggle =
    selectedMethod?.channel === "api_key" && rawExecutorId === "codex" && !fieldValues.baseUrl?.trim();

  const submitApiKey = async (verify: boolean) => {
    if (startingRef.current || !apiKeyCanSubmit) return;
    startingRef.current = true;
    setBusy(true);
    setError(null);
    const inputs = collectInputs(fieldValues);
    const resolvedProvider = inputs.provider ?? selectedMethod?.provider ?? null;
    try {
      const created = await authClient.start({
        executor: rawExecutorId,
        methodId: selectedMethod?.id ?? "api_key",
        profileId,
        provider: resolvedProvider,
        inputs,
        saveToVault: showVaultSaveToggle ? saveToVault : true,
        vaultLabel: vaultLabel.trim() || `${executor.name}${resolvedProvider ? ` (${resolvedProvider})` : ""}`,
        verify,
        clientContext: {
          platform: api.platform.kind === "desktop" ? "desktop" : api.platform.kind === "mobile" ? "mobile" : "web",
          remoteHost: effectiveRemote,
        },
      });
      if (!mountedRef.current) return;
      setAllowSaveUnverified(false);
      handleSessionUpdate(created);
    } catch (err) {
      if (err instanceof HostRequestError && (err.status === 403 || err.code === "operator_required")) {
        if (api.platform.kind === "web") setStepUpGateTriggered(true);
      }
      if (mountedRef.current) {
        const badGateway =
          selectedMethod?.id === "magpie_gateway" &&
          err instanceof HostRequestError &&
          err.code === "invalid_credentials";
        setError(badGateway ? t("auth.magpieUnavailable") : formatUserError(err, t));
        if (verify && !badGateway) setAllowSaveUnverified(true);
      }
    } finally {
      startingRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const submitRelay = async () => {
    if (!session || !relayUrl.trim() || relayBusy) return;
    setRelayBusy(true);
    setError(null);
    try {
      await authClient.callbackRelay(session.id, relayUrl.trim());
      setRelayUrl("");
      api.overlays.toast(t("auth.relaySuccess"), { kind: "ok" });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setRelayBusy(false);
    }
  };

  const cancelAndClose = () => {
    void cancelLiveSession();
    close();
  };

  const steps =
    singleMethod && !singleMethodNeedsInput
      ? [
          {
            id: "execute",
            label: selectedMethod?.channel === "api_key" ? t("auth.stepCredential") : t("auth.stepAuthorize"),
          },
          { id: "done", label: t("auth.stepDone") },
        ]
      : [
          { id: "choose", label: t("auth.stepChoose") },
          {
            id: "execute",
            label: selectedMethod?.channel === "api_key" ? t("auth.stepCredential") : t("auth.stepAuthorize"),
          },
          { id: "done", label: t("auth.stepDone") },
        ];
  const railCurrent = singleMethod && !singleMethodNeedsInput ? Math.max(0, step - 1) : step;
  const nonApiStep0Fields = selectedMethod && selectedMethod.channel !== "api_key" ? selectedMethod.fields : [];
  const step0CanProceed = nonApiStep0Fields.every((f) => !f.required || Boolean(fieldValues[f.key]?.trim()));

  const selectedMethodLocalized = selectedMethod
    ? localizeAuthMethod(selectedMethod, executor, t)
    : { title: executor.name, description: undefined };

  const needsFactorySignIn =
    rawExecutorId === "factory-droid" &&
    (session?.requiresLogin ||
      (session?.account?.provider === "magpie" && executor.readiness.status === "needs-login"));
  const isFailedOrExpired = session?.state === "failed" || session?.state === "expired";
  const supportsImport = Boolean(client.profiles && isImportSupportedExecutor(rawExecutorId));

  if (importMode && client.profiles && isImportSupportedExecutor(rawExecutorId)) {
    const rootState = api.host.getState();
    const hostState = api.host.directory?.hostState?.(hostKey) ?? rootState;
    const existingProfiles = hostState.agentProfiles ?? rootState.agentProfiles ?? [];
    return (
      <div className="wiz-shell">
        <ImportCredentialWizardBody
          profilesClient={client.profiles}
          existingProfiles={existingProfiles}
          initialExecutor={rawExecutorId}
          initialTargetProfileId={profileId}
          onImported={() => {
            onSuccess?.();
          }}
          close={() => {
            setImportMode(false);
            close();
          }}
        />
      </div>
    );
  }

  return (
    <div className="wiz-shell">
      <WizardRail
        steps={steps}
        current={railCurrent}
        disabled={busy || step === 2}
        onSelect={(idx) => {
          if (!singleMethod && idx === 0 && step === 1) {
            void returnToChoose();
          }
        }}
      />

      {needsStepUp ? (
        <>
          <WizardStep stepKey="stepup">
            <StepUpInlinePanel
              client={client}
              title={t("auth.stepUpRequiredTitle")}
              description={t("auth.stepUpRequiredDesc")}
              onUnlocked={() => {
                setStepUpGateTriggered(false);
                setError(null);
              }}
            />
          </WizardStep>
          <WizardFooter onCancel={cancelAndClose} cancelLabel={t("common.cancel")} />
        </>
      ) : step === 0 ? (
        <>
          <WizardStep stepKey="choose">
            <WizardHead
              title={t("auth.chooseMethod")}
              sub={effectiveRemote ? t("auth.chooseMethodDescRemote") : t("auth.chooseMethodDesc")}
            />
            <WizardOptionGroup mode="radio" label={t("auth.chooseMethod")}>
              {primaryMethods.map((m, idx) => {
                const loc = localizeAuthMethod(m, executor, t);
                return (
                  <WizardOptionCard
                    key={m.id}
                    icon={methodIcon(m.channel)}
                    title={loc.title}
                    description={loc.description}
                    badge={idx === 0 ? t("auth.recommended") : undefined}
                    meta={effectiveRemote && !m.remoteCompatible ? t("auth.localOnly") : undefined}
                    selected={methodId === m.id}
                    onSelect={() => selectMethod(m)}
                  />
                );
              })}
              {supportsImport ? (
                <WizardOptionCard
                  key="credential_import"
                  icon="key"
                  title={t("auth.method.credential_import.label")}
                  description={t("auth.method.credential_import.desc")}
                  selected={false}
                  onSelect={() => setImportMode(true)}
                />
              ) : null}
            </WizardOptionGroup>
            {secondaryMethods.length > 0 ? (
              <Disclosure
                variant="pill"
                className="auth-more-methods"
                summary={t("auth.moreMethods", { n: secondaryMethods.length })}
                open={secondaryMethods.some((m) => m.id === methodId) ? true : undefined}
              >
                <WizardOptionGroup mode="radio" label={t("auth.moreMethods", { n: secondaryMethods.length })}>
                  {secondaryMethods.map((m) => {
                    const loc = localizeAuthMethod(m, executor, t);
                    return (
                      <WizardOptionCard
                        key={m.id}
                        icon={methodIcon(m.channel)}
                        title={loc.title}
                        description={loc.description}
                        meta={effectiveRemote && !m.remoteCompatible ? t("auth.localOnly") : undefined}
                        selected={methodId === m.id}
                        onSelect={() => selectMethod(m)}
                      />
                    );
                  })}
                </WizardOptionGroup>
              </Disclosure>
            ) : null}
            {nonApiStep0Fields.length > 0 ? (
              <div className="auth-inline-fields">
                <AuthFieldsRenderer
                  fields={nonApiStep0Fields}
                  values={fieldValues}
                  onChange={(k, v) => setFieldValues((prev) => ({ ...prev, [k]: v }))}
                  secretVisible={secretVisible}
                  onToggleSecret={(k) => setSecretVisible((prev) => ({ ...prev, [k]: !prev[k] }))}
                  effectiveRemote={effectiveRemote}
                />
              </div>
            ) : null}
            {error ? (
              <div className="notice err" role="alert">
                <Icon name="info" cls="sm" />
                <span>{error}</span>
              </div>
            ) : null}
          </WizardStep>
          <WizardFooter
            onCancel={cancelAndClose}
            primaryType="button"
            primaryLabel={t("auth.continue")}
            primaryDisabled={busy || !step0CanProceed}
            onPrimary={() => void startSelectedMethod()}
          />
        </>
      ) : step === 1 ? (
        <WizardStep stepKey="execute">
          {selectedMethod?.channel === "api_key" && !session ? (
            <>
              <WizardHead
                title={selectedMethodLocalized.title}
                sub={selectedMethod.id === "magpie_gateway" ? t("auth.magpieLocal") : t("accounts.vaultSecretNote")}
              />
              {!profileId && (compatibleVaultCreds.length > 0 || unlinkedLocalServices.length > 0) ? (
                <div className="auth-gw-quick">
                  <div className="auth-gw-quick-head">
                    <Icon name="sparkles" cls="xs" />
                    <span>{t("auth.gatewayQuickTitle")}</span>
                  </div>
                  <div className="auth-gw-chips">
                    {compatibleVaultCreds.map((cred) => {
                      const host = safeUrlHost(cred.baseUrl);
                      return (
                        <button
                          key={cred.id}
                          type="button"
                          className="auth-gw-chip is-vault"
                          title={host ? `${cred.label} · ${host}` : cred.label}
                          disabled={busy || !client.bindings}
                          onClick={() => void bindExistingCredential(cred)}
                        >
                          <span className="auth-gw-chip-main">
                            <b>{cred.label}</b>
                            {host ? <small className="mono">{host}</small> : null}
                          </span>
                          <span className="auth-gw-chip-tag">{t("auth.gatewayQuickVaultTag")}</span>
                        </button>
                      );
                    })}
                    {unlinkedLocalServices.map((svc) => {
                      const host = safeUrlHost(svc.baseUrl);
                      return (
                        <button
                          key={svc.id}
                          type="button"
                          className="auth-gw-chip is-local"
                          title={host ? `${svc.name} · ${host}` : svc.name}
                          disabled={busy}
                          onClick={() => prefillLocalService(svc)}
                        >
                          <span className="auth-gw-chip-main">
                            <b>{svc.name}</b>
                            {host ? <small className="mono">{host}</small> : null}
                          </span>
                          <span className="auth-gw-chip-tag is-live">{t("auth.gatewayQuickLocalTag")}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
              {error ? (
                <div className="notice err" role="alert" ref={gatewayErrorRef}>
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
              <AuthFieldsRenderer
                fields={apiKeyFields}
                values={fieldValues}
                onChange={(k, v) => {
                  setFieldValues((prev) => ({ ...prev, [k]: v }));
                  if (k === "provider" && !vaultLabelTouched && v) {
                    setVaultLabel(`${executor.name} (${v})`);
                  }
                  if (error) setError(null);
                  if (allowSaveUnverified) setAllowSaveUnverified(false);
                }}
                secretVisible={secretVisible}
                onToggleSecret={(k) => setSecretVisible((prev) => ({ ...prev, [k]: !prev[k] }))}
                effectiveRemote={effectiveRemote}
                activeProvider={
                  selectedMethod.id === "magpie_gateway" && rawExecutorId === "factory-droid"
                    ? "factory"
                    : fieldValues.provider || selectedMethod.provider || rawExecutorId
                }
                onOpenExternal={openExternal}
              />
              {showVaultSaveToggle ? (
                <WizardToggleList>
                  <WizardToggleRow
                    icon="key"
                    title={t("auth.saveToVault")}
                    checked={saveToVault}
                    onChange={setSaveToVault}
                  />
                </WizardToggleList>
              ) : null}
              {!showVaultSaveToggle || saveToVault ? (
                <div className="field">
                  <label htmlFor="auth-vault-label">{t("accounts.vaultLabel")}</label>
                  <input
                    id="auth-vault-label"
                    className="input"
                    value={vaultLabel}
                    onChange={(e) => {
                      setVaultLabelTouched(true);
                      setVaultLabel(e.target.value);
                    }}
                  />
                </div>
              ) : null}
              {allowSaveUnverified ? (
                <div className="auth-alt-action">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy || !apiKeyCanSubmit}
                    onClick={() => void submitApiKey(false)}
                  >
                    {t("auth.saveAnyway")}
                  </button>
                </div>
              ) : null}
              <WizardFooter
                onBack={singleMethod ? undefined : () => void returnToChoose()}
                onCancel={cancelAndClose}
                primaryType="button"
                primaryLabel={
                  busy
                    ? t("auth.testingAndSaving")
                    : showVaultSaveToggle && !saveToVault
                      ? t("auth.saveAndConnectDirect")
                      : t("auth.saveAndConnect")
                }
                primaryDisabled={busy || !apiKeyCanSubmit}
                onPrimary={() => void submitApiKey(!showVaultSaveToggle || saveToVault)}
              />
            </>
          ) : session?.state === "verifying" ? (
            <>
              <WizardHead title={t("auth.verifyingTitle")} sub={t("auth.verifyingDesc")} />
              <div className="auth-wait-box">
                <div className="auth-wait-ring" aria-hidden="true" />
              </div>
              <WizardFooter onCancel={cancelAndClose} cancelLabel={t("common.cancel")} />
            </>
          ) : isFailedOrExpired ? (
            <>
              <WizardHead
                title={session?.state === "expired" ? t("auth.expiredTitle") : t("auth.failedTitle")}
                sub={selectedMethodLocalized.title}
              />
              <div className="auth-wait-box is-failed">
                <span className="auth-status-ic is-err" aria-hidden="true">
                  <Icon name="info" cls="md" />
                </span>
                <p className="auth-fail-msg">{error ?? session?.error ?? t("auth.incompleteRetry")}</p>
                <div className="auth-fail-acts">
                  <button type="button" className="btn sm primary" disabled={busy} onClick={() => void retryMethod()}>
                    <Icon name="reload" cls="xs" />
                    {t("auth.retry")}
                  </button>
                  {!singleMethod ? (
                    <button type="button" className="btn sm" disabled={busy} onClick={() => void returnToChoose()}>
                      {t("auth.switchMethod")}
                    </button>
                  ) : null}
                  {executor.manifest?.docsUrl ? (
                    <button
                      type="button"
                      className="btn sm ghost"
                      onClick={() => {
                        if (executor.manifest?.docsUrl) openExternal(executor.manifest.docsUrl);
                      }}
                    >
                      <span>{t("auth.officialDocsLink")}</span>
                      <Icon name="externalLink" cls="xs" />
                    </button>
                  ) : null}
                </div>
              </div>
              <WizardFooter onCancel={cancelAndClose} cancelLabel={t("common.close")} />
            </>
          ) : session?.channel === "cli_device_code" ? (
            <>
              {session.deviceCode ? (
                <>
                  <WizardHead title={t("auth.deviceCodeTitle")} sub={session.deviceCode.verificationUrl} />
                  <div className="auth-code-hero">
                    <div className="auth-code-value">{formatDeviceCode(session.deviceCode.userCode)}</div>
                    {session.deviceCode.expiresAt ? (
                      <DeviceCodeCountdown expiresAt={session.deviceCode.expiresAt} createdAt={session.createdAt} />
                    ) : null}
                    <button
                      type="button"
                      className="btn primary"
                      onClick={async () => {
                        const dc = session.deviceCode;
                        if (!dc) return;
                        const ok = await copyClientText(dc.userCode, api.platform);
                        if (ok) {
                          setCopied(true);
                          if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
                          copyTimerRef.current = setTimeout(() => {
                            copyTimerRef.current = null;
                            setCopied(false);
                          }, 1800);
                        }
                        openExternal(dc.verificationUrl);
                      }}
                    >
                      <Icon name={copied ? "check" : "externalLink"} cls="sm" />
                      {copied ? t("auth.deviceCodeCopied") : t("auth.deviceCodeCopyOpen")}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <WizardHead title={t("auth.deviceCodeFetchingTitle")} sub={t("auth.deviceCodeFetchingDesc")} />
                  <div className="auth-wait-box">
                    <div className="auth-wait-ring" aria-hidden="true" />
                  </div>
                </>
              )}
              <div className="auth-term-toggle">
                <button type="button" className="btn xs ghost" onClick={() => setShowCliDeviceTerminal((v) => !v)}>
                  <Icon name="term" cls="xs" />
                  {showCliDeviceTerminal ? t("auth.hideTerminal") : t("auth.showTerminal")}
                </button>
              </div>
              {showCliDeviceTerminal ? (
                <AuthPtyView
                  authClient={authClient}
                  session={session}
                  remoteHost={effectiveRemote}
                  commandLabel={executor.auth?.manualCommand ?? null}
                  onSessionUpdate={handleSessionUpdate}
                />
              ) : null}
              {error ? (
                <div className="notice err" role="alert">
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
              <WizardFooter
                onBack={singleMethod ? undefined : () => void returnToChoose()}
                onCancel={cancelAndClose}
                cancelLabel={t("common.cancel")}
              />
            </>
          ) : session?.state === "awaiting_device_code" && session.deviceCode ? (
            <>
              <WizardHead title={t("auth.deviceCodeTitle")} sub={session.deviceCode.verificationUrl} />
              <div className="auth-code-hero">
                <div className="auth-code-value">{formatDeviceCode(session.deviceCode.userCode)}</div>
                {session.deviceCode.expiresAt ? (
                  <DeviceCodeCountdown expiresAt={session.deviceCode.expiresAt} createdAt={session.createdAt} />
                ) : null}
                <button
                  type="button"
                  className="btn primary"
                  onClick={async () => {
                    const dc = session.deviceCode;
                    if (!dc) return;
                    const ok = await copyClientText(dc.userCode, api.platform);
                    if (ok) {
                      setCopied(true);
                      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
                      copyTimerRef.current = setTimeout(() => {
                        copyTimerRef.current = null;
                        setCopied(false);
                      }, 1800);
                    }
                    openExternal(dc.verificationUrl);
                  }}
                >
                  <Icon name={copied ? "check" : "externalLink"} cls="sm" />
                  {copied ? t("auth.deviceCodeCopied") : t("auth.deviceCodeCopyOpen")}
                </button>
              </div>
              {error ? (
                <div className="notice err" role="alert">
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
              <WizardFooter
                onBack={singleMethod ? undefined : () => void returnToChoose()}
                onCancel={cancelAndClose}
                cancelLabel={t("common.cancel")}
              />
            </>
          ) : session?.channel === "auth_pty" ? (
            <>
              <WizardHead title={selectedMethodLocalized.title} sub={t("auth.ptyHint")} />
              <AuthPtyView
                authClient={authClient}
                session={session}
                remoteHost={effectiveRemote}
                commandLabel={executor.auth?.manualCommand ?? null}
                onSessionUpdate={handleSessionUpdate}
              />
              {error ? (
                <div className="notice err" role="alert">
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
              <WizardFooter
                onBack={singleMethod ? undefined : () => void returnToChoose()}
                onCancel={cancelAndClose}
                cancelLabel={t("common.cancel")}
              />
            </>
          ) : session?.channel === "acp_authenticate" && !session.browserUrl ? (
            <>
              <WizardHead title={t("auth.acpWaitingTitle")} sub={t("auth.acpWaitingDesc")} />
              <div className="auth-wait-box">
                <div className="auth-wait-ring" aria-hidden="true" />
              </div>
              {error ? (
                <div className="notice err" role="alert">
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
              <WizardFooter
                onBack={singleMethod ? undefined : () => void returnToChoose()}
                onCancel={cancelAndClose}
                cancelLabel={t("common.cancel")}
              />
            </>
          ) : (
            <>
              <WizardHead
                title={t("auth.browserWaitingTitle")}
                sub={effectiveRemote ? t("auth.browserWaitingRemoteDesc") : t("auth.browserWaitingDesc")}
              />
              {effectiveRemote ? (
                <div className="notice att" role="status">
                  <Icon name="info" cls="sm" />
                  <span>{t("auth.remote.loopbackWarning")}</span>
                </div>
              ) : null}
              <div className="auth-wait-box">
                <div className="auth-wait-ring" aria-hidden="true" />
                {session?.browserUrl ? (
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={() => {
                      if (session.browserUrl) openExternal(session.browserUrl);
                    }}
                  >
                    <Icon name="externalLink" cls="xs" />
                    {effectiveRemote ? t("auth.openBrowser") : t("auth.openBrowserAgain")}
                  </button>
                ) : null}
                {effectiveRemote && deviceCodeMethod ? (
                  <button type="button" className="btn sm" disabled={busy} onClick={() => void switchToDeviceCode()}>
                    <Icon name="sparkles" cls="xs" />
                    {t("auth.remote.useDeviceCode")}
                  </button>
                ) : null}
              </div>
              {session && (effectiveRemote || session.detectedAssist?.expectsLoopbackCallback) ? (
                <div className="auth-relay-box">
                  <b>{t("auth.relayTitle")}</b>
                  <p>{t("auth.relayDesc")}</p>
                  <div className="auth-relay-row">
                    <input
                      className="input mono"
                      value={relayUrl}
                      placeholder={t("auth.relayPlaceholder")}
                      onChange={(e) => setRelayUrl(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={!relayUrl.trim() || relayBusy}
                      onClick={() => void submitRelay()}
                    >
                      {t("auth.relaySubmit")}
                    </button>
                  </div>
                </div>
              ) : null}
              {error ? (
                <div className="notice err" role="alert">
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
              <WizardFooter
                onBack={singleMethod ? undefined : () => void returnToChoose()}
                onCancel={cancelAndClose}
                cancelLabel={t("common.cancel")}
              />
            </>
          )}
        </WizardStep>
      ) : (
        <>
          <WizardStep stepKey="done">
            <WizardDone
              icon={needsFactorySignIn ? "info" : "check"}
              title={
                session?.methodId === "magpie_gateway"
                  ? t("auth.magpieSaved")
                  : needsFactorySignIn
                    ? t("composer.exec.needsLogin")
                    : t("auth.doneTitle", { name: executor.name })
              }
              sub={
                needsFactorySignIn ? (
                  <>
                    {session?.modelCount ? (
                      <>
                        {t("agents.store.modelsCatalogToggle", { n: session.modelCount })}
                        <br />
                      </>
                    ) : null}
                    {t("agents.droidNeedsLogin")}
                  </>
                ) : session?.account?.displayName || session?.account?.email ? (
                  `${session.account.displayName ?? session.account.email}${session.modelCount ? ` · ${t("auth.doneModelsCount", { n: session.modelCount })}` : ""}`
                ) : session?.modelCount ? (
                  t("auth.doneModelsCount", { n: session.modelCount })
                ) : (
                  t("auth.doneDesc")
                )
              }
            />
            {session?.warning && !needsFactorySignIn ? (
              <div className="notice att" role="status">
                <Icon name="info" cls="sm" />
                <span>{t("auth.doneWarning", { detail: session.warning })}</span>
              </div>
            ) : null}
          </WizardStep>
          <WizardFooter
            onCancel={close}
            cancelLabel={t("common.close")}
            primaryType="button"
            primaryLabel={
              needsFactorySignIn ? t("agents.store.pill.signIn") : (donePrimaryLabel ?? t("auth.startChat"))
            }
            onPrimary={() => {
              if (needsFactorySignIn) {
                const native = methods.find((m) => m.id === "auth_pty");
                if (native) selectMethod(native);
                void returnToChoose();
                return;
              }
              close();
              if (onDonePrimary) {
                onDonePrimary();
              } else {
                api.ui.getState().set(() => ({ settings: null }));
              }
            }}
          />
        </>
      )}
    </div>
  );
}
