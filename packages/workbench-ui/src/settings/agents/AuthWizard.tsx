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
import { sourceDisplayName } from "../../host/use-connection-state.ts";
import { type T, useT } from "../../i18n.tsx";
import { ExecLogo, Icon, type IconName, ProviderLogo } from "../../icons.tsx";
import type { PlatformKind } from "../../platform.ts";
import { openExternalUrl } from "../../platform-io.ts";
import type { ShellApi } from "../../shell/api.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";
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
import { AuthDeviceCode } from "./AuthDeviceCode.tsx";
import { AuthCallbackRelay, AuthPtyView } from "./AuthPtyView.tsx";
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
  profileName?: string | undefined;
  profileMode?: "managed" | "external" | undefined;
  remoteHost?: boolean;
  onSuccess?: () => void;
  donePrimaryLabel?: string;
  onDonePrimary?: () => void;
}

function methodIcon({ channel, id }: AuthMethodDescriptor): IconName {
  if (id === "claudeai_oauth") return "user";
  if (id === "console_oauth") return "globe";
  if (id === "sso_oauth") return "shield";
  if (id === "magpie_gateway") return "server";
  switch (channel) {
    case "protocol_oauth":
    case "acp_authenticate":
      return "globe";
    case "protocol_device_code":
    case "cli_device_code":
      return "phone";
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
    if (!m.remoteCompatible) return 10;
    if (m.recommendedForRemote) return 100;
    if (m.channel === "api_key") return 88;
    if (isDevice) return 82;
    return isEnterprise ? 40 : 60;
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
        profileName={options.profileName}
        profileMode={options.profileMode}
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

function authEnded(session: AuthSessionView) {
  return ["succeeded", "failed", "cancelled", "expired"].includes(session.state);
}

function AuthProgress({
  executor,
  icon,
  title,
  sub,
}: {
  executor: string;
  icon?: string | null | undefined;
  title: string;
  sub?: string | undefined;
}) {
  return (
    <div className="auth-progress" role="status">
      <span className="auth-mark is-busy" aria-hidden="true">
        <ExecLogo executor={executor} icon={icon} />
      </span>
      <WizardHead title={title} sub={sub} />
    </div>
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
  profileName,
  profileMode,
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
  profileName?: string | undefined;
  profileMode?: "managed" | "external" | undefined;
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
    if (profileId && rawExecutorId === "codex") {
      raw = raw.map((m) =>
        m.channel === "api_key" ? { ...m, fields: effectiveApiKeyFields(m, t).filter((f) => f.key !== "baseUrl") } : m,
      );
    } else if (profileId) {
      raw = raw.filter((m) => m.channel !== "api_key");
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

  const target = api.host.getState().hostSources?.find((source) => source.key === hostKey);
  const hostState = api.host.directory?.hostState?.(hostKey) ?? (hostKey === "local" ? api.host.getState() : undefined);
  const hostLabel = sourceDisplayName(target) || (target?.host ?? hostState?.host)?.name;
  const profile = profileId ? hostState?.agentProfiles?.find((p) => p.id === profileId) : null;
  const supportsImport = Boolean(
    client.profiles &&
      isImportSupportedExecutor(rawExecutorId) &&
      (!profileId || (profileMode ?? profile?.mode) === "managed"),
  );
  const skipChoice =
    !profileId &&
    singleMethod &&
    ((!supportsImport && selectedMethod?.channel === "api_key") || !selectedMethod?.fields.length);
  const profileLabel = profileName ?? profile?.name ?? profileId;
  const [step, setStep] = useState<0 | 1 | 2>(() => (skipChoice ? 1 : 0));
  const [importMode, setImportMode] = useState(false);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() => initFieldValues(methods[0]));
  const [secretVisible, setSecretVisible] = useState<Record<string, boolean>>({});
  const [vaultLabel, setVaultLabel] = useState(`${executor.name} API Key`);
  const [vaultLabelTouched, setVaultLabelTouched] = useState(false);
  const [saveToVault, setSaveToVault] = useState(!profileId);
  const [allowSaveUnverified, setAllowSaveUnverified] = useState(false);
  const [showCliDeviceTerminal, setShowCliDeviceTerminal] = useState(false);
  const autoStartedRef = useRef(false);

  const selectMethod = useCallback(
    (next: AuthMethodDescriptor) => {
      if (methodId === next.id) return;
      setMethodId(next.id);
      setFieldValues(initFieldValues(next));
      setSecretVisible({});
      setError(null);
      setAllowSaveUnverified(false);
      setVaultLabelTouched(false);
      setVaultLabel(next.provider ? `${executor.name} (${next.provider})` : `${executor.name} API Key`);
    },
    [executor.name, methodId],
  );

  // Active auth session state
  const [session, setSession] = useState<AuthSessionView | null>(null);
  const [busy, setBusy] = useState(false);
  const showBusy = useDelayedPending(busy);
  const [error, setError] = useState<string | null>(null);
  const [interruptedSession, setInterruptedSession] = useState<string | null>(null);
  const gatewayErrorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) gatewayErrorRef.current?.scrollIntoView?.({ block: "center" });
  }, [error]);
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
      setInterruptedSession(null);
      if (next.state === "succeeded") {
        setStep(2);
        if (!succeededNotified.current) {
          succeededNotified.current = true;
          onSuccessRef.current?.();
        }
      } else if (authEnded(next)) {
        setError(
          next.profileId && next.requiresLogin
            ? t("accounts.profileMissing")
            : next.error === "Could not verify the isolated profile after sign-in."
              ? t("accounts.profileUnconfirmed")
              : next.error,
        );
      }
    },
    [t],
  );

  const sessionId = session?.id ?? null;
  const sessionChannel = session?.channel ?? null;
  const isTerminalState = Boolean(session && authEnded(session));
  const terminalVisible =
    !needsStepUp &&
    session?.state !== "verifying" &&
    (sessionChannel === "auth_pty" || (sessionChannel === "cli_device_code" && showCliDeviceTerminal));
  const interrupted = !!sessionId && interruptedSession === sessionId && !isTerminalState;

  // The terminal owns its stream only while mounted. The Host sends the current snapshot
  // on subscribe, including when verification finished during a view change or disconnect.
  useEffect(() => {
    if (!sessionId || terminalVisible || isTerminalState || interrupted) return;
    const ctrl = new AbortController();
    void (async () => {
      try {
        for await (const ev of authClient.events(sessionId, ctrl.signal)) {
          if (ctrl.signal.aborted) return;
          if (ev.type !== "auth.state") continue;
          handleSessionUpdate(ev.session);
          if (authEnded(ev.session)) return;
        }
      } catch {
        // A broken stream and an early EOF both leave the original sign-in pending.
      }
      if (!ctrl.signal.aborted) setInterruptedSession(sessionId);
    })();
    return () => ctrl.abort();
  }, [authClient, sessionId, terminalVisible, isTerminalState, interrupted, handleSessionUpdate]);

  useEffect(() => {
    mountedRef.current = true;
    onActiveChange(true);
    return () => {
      mountedRef.current = false;
      onActiveChange(false);
      const live = sessionRef.current;
      if (live && !authEnded(live)) {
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
          if (!authEnded(created)) {
            void authClient.cancel(created.id).catch(() => {});
          }
          return;
        }
        handleSessionUpdate(created);
        if (created.state !== "succeeded") setStep(1);
        if (created.browserUrl && created.state === "awaiting_browser" && !effectiveRemote) {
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
    if (live && !authEnded(live)) {
      await authClient.cancel(live.id).catch(() => {});
    }
  }, [authClient]);

  const returnToChoose = useCallback(async () => {
    if (startingRef.current) return;
    await cancelLiveSession();
    if (!mountedRef.current) return;
    setSession(null);
    setSecretVisible({});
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
    if (deviceCodeMethod.fields.length) {
      setStep(0);
      return;
    }
    await startMethod(deviceCodeMethod, initFieldValues(deviceCodeMethod));
  }, [cancelLiveSession, deviceCodeMethod, selectMethod, startMethod]);

  // Auto-start immediately when there is only a single zero-input non-API-key login method.
  useEffect(() => {
    if (
      !skipChoice ||
      autoStartedRef.current ||
      !selectedMethod ||
      selectedMethod.channel === "api_key" ||
      needsStepUp
    ) {
      return;
    }
    autoStartedRef.current = true;
    void startSelectedMethod();
  }, [needsStepUp, selectedMethod, skipChoice, startSelectedMethod]);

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

  const steps = [
    ...(skipChoice ? [] : [{ id: "choose", label: t("auth.stepChoose") }]),
    {
      id: "execute",
      label: selectedMethod?.channel === "api_key" ? t("auth.stepCredential") : t("auth.stepAuthorize"),
    },
    { id: "done", label: t("auth.stepDone") },
  ];
  const onBack = skipChoice ? undefined : () => void returnToChoose();
  const railCurrent = skipChoice ? Math.max(0, step - 1) : step;
  const nonApiStep0Fields = selectedMethod && selectedMethod.channel !== "api_key" ? selectedMethod.fields : [];
  const step0CanProceed =
    !!selectedMethod && nonApiStep0Fields.every((f) => !f.required || Boolean(fieldValues[f.key]?.trim()));

  const selectedMethodLocalized = selectedMethod
    ? localizeAuthMethod(selectedMethod, executor, t)
    : { title: executor.name, description: undefined };

  const needsFactorySignIn =
    rawExecutorId === "factory-droid" &&
    (session?.requiresLogin ||
      (session?.account?.provider === "magpie" && executor.readiness.status === "needs-login"));
  const isFailedOrExpired =
    session?.state === "failed" ||
    session?.state === "expired" ||
    session?.state === "cancelled" ||
    (!session && !!error && !busy);

  const checkProfile = async () => {
    if (!session || !profileId || !client.profiles || busy) return;
    setBusy(true);
    try {
      const result = await client.profiles.probe(profileId);
      if (!mountedRef.current) return;
      if (
        result.state === "authenticated" &&
        result.account?.status !== "expired" &&
        result.account?.status !== "invalid"
      ) {
        handleSessionUpdate({
          ...session,
          state: "succeeded",
          account: result.account,
          requiresLogin: false,
          error: null,
        });
      } else {
        setError(t(result.state === "unauthenticated" ? "accounts.profileMissing" : "accounts.profileUnconfirmed"));
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const methodCard = (method: AuthMethodDescriptor) => {
    const { title, description } = localizeAuthMethod(method, executor, t);
    const googleLogin = rawExecutorId === "agy" && method.id === "auth_pty";
    const localOnly = effectiveRemote && !method.remoteCompatible;
    const recommended = method === methods[0] && !localOnly;
    return (
      <WizardOptionCard
        key={method.id}
        icon={googleLogin ? "globe" : methodIcon(method)}
        title={
          googleLogin
            ? t("auth.googleSignIn")
            : profileId && method.channel === "api_key"
              ? t("auth.field.apiKey")
              : title
        }
        description={profileId && method.channel === "api_key" ? undefined : description}
        badge={localOnly ? t("auth.localOnly") : recommended ? t("auth.recommended") : undefined}
        selected={methodId === method.id}
        disabled={busy}
        onSelect={() => selectMethod(method)}
      />
    );
  };
  const secondarySelected = secondaryMethods.some((method) => method.id === methodId);

  if (importMode && client.profiles && isImportSupportedExecutor(rawExecutorId)) {
    const existingProfiles = hostState?.agentProfiles ?? [];
    return (
      <div className="wiz-shell">
        <ImportCredentialWizardBody
          profilesClient={client.profiles}
          existingProfiles={existingProfiles}
          initialExecutor={rawExecutorId}
          initialTargetProfileId={profileId}
          initialTargetName={profileName}
          onBack={() => setImportMode(false)}
          onImported={(result) => {
            if (result.probe.state === "authenticated") onSuccess?.();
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
          if (!skipChoice && idx === 0 && step === 1) {
            void returnToChoose();
          }
        }}
      />

      {profileLabel ? (
        <div className="auth-profile-label">
          <Icon name="shield" cls="sm" />
          <span>{t("flow.isolatedBadge", { name: profileLabel })}</span>
        </div>
      ) : null}
      {needsStepUp ? (
        <>
          <WizardStep stepKey="stepup">
            <StepUpInlinePanel
              client={client}
              title={t("auth.stepUpRequiredTitle")}
              description={t("auth.stepUpRequiredDesc")}
              onUnlocked={() => {
                if (stepUpGateTriggered && skipChoice && !session) autoStartedRef.current = false;
                setStepUpGateTriggered(false);
                setError(null);
              }}
            />
          </WizardStep>
          <WizardFooter onCancel={close} cancelLabel={t("common.cancel")} />
        </>
      ) : step === 0 ? (
        <>
          <WizardStep stepKey="choose" cls="auth-choose">
            <div className="auth-identity">
              <span className="auth-mark" aria-hidden="true">
                <ExecLogo executor={rawExecutorId} icon={executor.manifest?.icon} />
              </span>
              <WizardHead
                title={t("auth.chooseMethod")}
                sub={
                  <span className="auth-target">
                    <Icon name={effectiveRemote ? "server" : "monitor"} cls="xs" />
                    <span>{t(effectiveRemote ? "create.ws.hostRemote" : "host.localService")}</span>
                    {hostLabel ? <span>{hostLabel}</span> : null}
                  </span>
                }
              />
            </div>
            {profileId && rawExecutorId === "agy" ? (
              <p className="auth-profile-help">{t("accounts.profileGoogle")}</p>
            ) : null}
            {methods.length ? (
              <WizardOptionGroup label={t("auth.chooseMethod")}>{primaryMethods.map(methodCard)}</WizardOptionGroup>
            ) : (
              <div className="notice att" role="status">
                {t("auth.unsupported")}
              </div>
            )}
            {secondaryMethods.length > 0 || supportsImport ? (
              <div className="auth-method-tools">
                {secondaryMethods.length > 0 ? (
                  <Disclosure
                    className="auth-more-methods"
                    summary={
                      secondarySelected
                        ? selectedMethodLocalized.title
                        : t("auth.moreMethods", { n: secondaryMethods.length })
                    }
                    open={secondarySelected || undefined}
                  >
                    <WizardOptionGroup label={t("auth.moreMethods", { n: secondaryMethods.length })}>
                      {secondaryMethods.map(methodCard)}
                    </WizardOptionGroup>
                  </Disclosure>
                ) : null}
                {supportsImport ? (
                  <button type="button" className="auth-import" disabled={busy} onClick={() => setImportMode(true)}>
                    <Icon name="importData" cls="sm" />
                    <span>{t("auth.method.credential_import.label")}</span>
                  </button>
                ) : null}
              </div>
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
            onCancel={close}
            primaryType="button"
            primaryLabel={showBusy ? t("auth.starting") : t("auth.continue")}
            primaryArrow
            primaryBusy={showBusy}
            primaryDisabled={busy || !step0CanProceed}
            onPrimary={() => void startSelectedMethod()}
          />
        </>
      ) : step === 1 ? (
        <WizardStep stepKey="execute">
          {selectedMethod?.channel === "api_key" && !session ? (
            <>
              <WizardHead
                title={profileId ? t("auth.field.apiKey") : selectedMethodLocalized.title}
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
                onBack={onBack}
                onCancel={close}
                primaryType="button"
                primaryLabel={
                  showBusy
                    ? t("auth.testingAndSaving")
                    : showVaultSaveToggle && !saveToVault
                      ? t("auth.saveAndConnectDirect")
                      : t("auth.saveAndConnect")
                }
                primaryBusy={showBusy}
                backDisabled={busy}
                primaryDisabled={busy || !apiKeyCanSubmit}
                onPrimary={() => void submitApiKey(!showVaultSaveToggle || saveToVault)}
              />
            </>
          ) : !session && !error ? (
            <>
              <AuthProgress
                executor={rawExecutorId}
                icon={executor.manifest?.icon}
                title={t("auth.starting")}
                sub={selectedMethodLocalized.title}
              />
              <WizardFooter onCancel={close} />
            </>
          ) : interrupted ? (
            <>
              <div className="auth-wait-box" role="alert">
                <Icon name="info" cls="md" />
                <WizardHead title={t("auth.interrupted")} sub={t("auth.interruptedHint")} />
                <button type="button" className="btn primary" onClick={() => setInterruptedSession(null)}>
                  <Icon name="reload" cls="xs" />
                  {t("common.retry")}
                </button>
              </div>
              <WizardFooter onBack={onBack} onCancel={close} />
            </>
          ) : session?.state === "verifying" ? (
            <>
              <AuthProgress
                executor={rawExecutorId}
                icon={executor.manifest?.icon}
                title={t("auth.verifyingTitle")}
                sub={t("auth.verifyingDesc")}
              />
              <WizardFooter onCancel={close} cancelLabel={t("common.cancel")} />
            </>
          ) : isFailedOrExpired ? (
            <>
              <div className="auth-wait-box is-failed">
                <span className="auth-status-ic is-err" aria-hidden="true">
                  <Icon name="info" cls="md" />
                </span>
                <WizardHead title={session?.state === "expired" ? t("auth.expiredTitle") : t("auth.failedTitle")} />
                <p className="auth-fail-msg" role="alert">
                  {error || selectedMethodLocalized.title}
                </p>
                <div className="auth-fail-acts">
                  {profileId && session && client.profiles ? (
                    <button type="button" className="btn sm" disabled={busy} onClick={() => void checkProfile()}>
                      {showBusy ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
                      {t("accounts.profileProbe")}
                    </button>
                  ) : null}
                  <button type="button" className="btn sm primary" disabled={busy} onClick={() => void retryMethod()}>
                    <Icon name="reload" cls="xs" />
                    {t("auth.retry")}
                  </button>
                  {!skipChoice ? (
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
              <WizardFooter onCancel={close} cancelLabel={t("common.close")} />
            </>
          ) : session &&
            (session.channel === "cli_device_code" ||
              session.channel === "protocol_device_code" ||
              session.state === "awaiting_device_code") ? (
            <>
              {session.deviceCode ? (
                <AuthDeviceCode
                  key={session.id + session.deviceCode.userCode}
                  code={session.deviceCode}
                  createdAt={session.createdAt}
                  platform={api.platform}
                  busy={busy}
                  onRetry={() => void retryMethod()}
                />
              ) : (
                <AuthProgress
                  executor={rawExecutorId}
                  icon={executor.manifest?.icon}
                  title={t("auth.deviceCodeFetchingTitle")}
                  sub={session.channel === "cli_device_code" ? t("auth.deviceCodeFetchingDesc") : undefined}
                />
              )}
              {session.channel === "cli_device_code" ? (
                <>
                  <div className="auth-term-toggle">
                    <button
                      type="button"
                      className="btn sm ghost"
                      aria-expanded={showCliDeviceTerminal}
                      onClick={() => setShowCliDeviceTerminal((v) => !v)}
                    >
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
                </>
              ) : null}
              <WizardFooter onBack={onBack} onCancel={close} />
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
              <WizardFooter onBack={onBack} onCancel={close} />
            </>
          ) : session?.channel === "acp_authenticate" && !session.browserUrl ? (
            <>
              <AuthProgress
                executor={rawExecutorId}
                icon={executor.manifest?.icon}
                title={t("auth.acpWaitingTitle")}
                sub={t("auth.acpWaitingDesc")}
              />
              {error ? (
                <div className="notice err" role="alert">
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
              <WizardFooter onBack={onBack} onCancel={close} />
            </>
          ) : (
            <>
              {session?.browserUrl ? (
                <div className="auth-progress is-browser">
                  <span className="auth-mark" aria-hidden="true">
                    <Icon name="globe" cls="lg" />
                  </span>
                  <WizardHead
                    title={t("auth.browserWaitingTitle")}
                    sub={effectiveRemote ? t("auth.browserWaitingRemoteDesc") : t("auth.browserWaitingDesc")}
                  />
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => {
                      if (session.browserUrl) openExternal(session.browserUrl);
                    }}
                  >
                    <Icon name="externalLink" cls="xs" />
                    {effectiveRemote ? t("auth.openBrowser") : t("auth.openBrowserAgain")}
                  </button>
                </div>
              ) : (
                <AuthProgress
                  executor={rawExecutorId}
                  icon={executor.manifest?.icon}
                  title={t("auth.starting")}
                  sub={selectedMethodLocalized.title}
                />
              )}
              {effectiveRemote ? (
                <div className="notice att" role="status">
                  <Icon name="info" cls="sm" />
                  <span>{t("auth.remote.loopbackWarning")}</span>
                </div>
              ) : null}
              {deviceCodeMethod ? (
                <button
                  type="button"
                  className="btn ghost auth-switch-code"
                  disabled={busy}
                  onClick={() => void switchToDeviceCode()}
                >
                  <Icon name="phone" cls="xs" />
                  {t("auth.remote.useDeviceCode")}
                </button>
              ) : null}
              {session && (effectiveRemote || session.detectedAssist?.expectsLoopbackCallback) ? (
                <AuthCallbackRelay key={session.id} authClient={authClient} sessionId={session.id} />
              ) : null}
              {error ? (
                <div className="notice err" role="alert">
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
              <WizardFooter onBack={onBack} onCancel={close} />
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
            onCancel={onDonePrimary || needsFactorySignIn ? close : undefined}
            cancelLabel={t("common.close")}
            primaryType="button"
            primaryLabel={
              needsFactorySignIn
                ? t("agents.store.pill.signIn")
                : (donePrimaryLabel ?? t(onDonePrimary ? "auth.startChat" : "wizard.done"))
            }
            onPrimary={() => {
              if (needsFactorySignIn) {
                const native = methods.find((m) => m.id === "auth_pty");
                if (native) selectMethod(native);
                void returnToChoose();
                return;
              }
              close();
              onDonePrimary?.();
            }}
          />
        </>
      )}
    </div>
  );
}
