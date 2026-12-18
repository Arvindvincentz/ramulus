import { newCommandId } from "@ramulus/client";
import {
  type HostCredential,
  type LibraryEntry,
  type LibraryMcp,
  LibraryResource,
  type McpHealthReport,
  type McpOAuthAccountSummary,
} from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { openExternalUrl } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import {
  WizardOptionCard,
  WizardOptionGroup,
  WizardSection,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { ProjectCopy } from "./ConfigurationReview.tsx";
import { useInitialTargets } from "./InitialTargets.tsx";
import { LibraryItemIcon } from "./LibraryItemIcon.tsx";
import { LibraryError, useLibraryMutation } from "./shared.tsx";

export function McpHealthBadge({
  report,
  missing,
  checking,
  onClick,
  expanded,
}: {
  report?: McpHealthReport | undefined;
  missing?: boolean | undefined;
  checking?: boolean | undefined;
  onClick?: (() => void) | undefined;
  expanded?: boolean | undefined;
}) {
  const t = useT();
  if (checking || report?.status === "checking") {
    return (
      <span className="orch-pill is-muted lib-inline-pill">
        <span className="spin" />
        {t("recovery.checking")}
      </span>
    );
  }
  const status = report?.status ?? "unchecked";
  const cls =
    status === "ok"
      ? "is-run"
      : status === "needs_auth" || status === "timeout"
        ? "is-warn"
        : status === "error"
          ? "is-err"
          : "is-muted";
  const label = missing
    ? t("library.health.missing")
    : status === "ok"
      ? `${t("library.mcp.status.ok")} · ${t("library.mcp.toolsCount", { count: report?.tools.length ?? 0 })}`
      : t(`library.mcp.status.${status}` as "library.mcp.status.unchecked");

  if (onClick) {
    return (
      <button
        type="button"
        className={`orch-pill lib-inline-pill lib-mcp-badge-btn ${cls}`}
        aria-expanded={expanded}
        title={report?.error ?? undefined}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
      >
        <span>{label}</span>
        <span className={`lib-chev${expanded ? " is-open" : ""}`} aria-hidden="true">
          <Icon name="chev" cls="xs" />
        </span>
      </button>
    );
  }

  return (
    <span className={`orch-pill lib-inline-pill ${cls}`} title={report?.error ?? undefined}>
      {label}
    </span>
  );
}

/** Inline expandable MCP tools & OAuth drawer directly underneath an MCP row. */
export function McpInlineToolsDrawer({
  entry,
  report,
  checking,
  onCheck,
  onAfterToggle,
}: {
  entry: LibraryEntry;
  report?: McpHealthReport | undefined;
  checking?: boolean | undefined;
  onCheck: () => void;
  onAfterToggle?: (() => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const locale = useLocale();
  const mutation = useLibraryMutation(null);
  const [preinstalling, setPreinstalling] = useState(false);
  const [toolQuery, setToolQuery] = useState("");
  if (entry.resource.kind !== "mcp") return null;
  const server = entry.resource.server;
  const disabledSet = new Set(server.disabledTools ?? []);
  const isNpx = server.transport === "stdio" && (server.command === "npx" || server.command.endsWith("/npx"));

  const allTools = report?.tools ?? [];
  const trimmedQuery = toolQuery.trim().toLowerCase();
  const filteredTools = trimmedQuery
    ? allTools.filter(
        (tool) =>
          tool.name.toLowerCase().includes(trimmedQuery) ||
          (tool.description ?? "").toLowerCase().includes(trimmedQuery),
      )
    : allTools;

  const runPreinstall = async () => {
    if (!host.client.libraryMcpPreinstall || preinstalling) return;
    setPreinstalling(true);
    try {
      const res = await host.client.libraryMcpPreinstall(entry.id);
      api.overlays.toast(
        res.ok ? t("library.mcp.preinstalled", { pkg: res.packageSpec ?? entry.resource.name }) : res.message,
        {
          kind: res.ok ? "ok" : "err",
        },
      );
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setPreinstalling(false);
    }
  };

  const commitDisabledTools = async (itemKey: string, nextDisabled: Set<string>) => {
    const list = [...nextDisabled].sort();
    const { disabledTools: _prev, ...restServer } = server;
    const nextServer: LibraryMcp = {
      ...restServer,
      ...(list.length ? { disabledTools: list } : {}),
    };
    const ok = await mutation.performItem(itemKey, {
      type: "library.update",
      commandId: newCommandId(),
      entryId: entry.id,
      revision: entry.revision,
      resource: { kind: "mcp", name: entry.resource.name, server: nextServer },
      note: entry.note ?? null,
    });
    if (ok) onAfterToggle?.();
  };

  const toggleTool = async (toolName: string, enable: boolean) => {
    const nextDisabled = new Set(disabledSet);
    if (enable) nextDisabled.delete(toolName);
    else nextDisabled.add(toolName);
    await commitDisabledTools(`${entry.id}:tool:${toolName}`, nextDisabled);
  };

  const setBulkTools = async (enable: boolean) => {
    const targetTools = filteredTools.length > 0 ? filteredTools : allTools;
    const nextDisabled = new Set(disabledSet);
    for (const tool of targetTools) {
      if (enable) nextDisabled.delete(tool.name);
      else nextDisabled.add(tool.name);
    }
    await commitDisabledTools(`${entry.id}:tools:bulk`, nextDisabled);
  };

  const startOAuth = async () => {
    if (!host.client.libraryMcpOAuthStart) return;
    try {
      const flow = await host.client.libraryMcpOAuthStart(entry.id);
      openExternalUrl(flow.authUrl, api.platform);
      api.overlays.toast(t("library.mcp.oauthOpened"), { kind: "info" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const bulkBusy = mutation.pendingKeys.has(`${entry.id}:tools:bulk`);
  const activeCount = allTools.filter((tool) => !disabledSet.has(tool.name)).length;

  return (
    <div className="lib-inline-tools-drawer">
      <div className="lib-subhead">
        <div className="lib-inline-title">
          <span className="dim">
            {report?.status === "ok"
              ? allTools.length === 0
                ? t("library.mcp.toolsEmpty")
                : t("library.mcp.toolsActiveCount", {
                    active: activeCount,
                    total: allTools.length,
                  })
              : t(`library.mcp.status.${report?.status ?? "unchecked"}` as "library.mcp.status.unchecked")}
          </span>
          {report?.checkedAt ? (
            <time dateTime={new Date(report.checkedAt).toISOString()} className="dim">
              {new Date(report.checkedAt).toLocaleString(locale)}
            </time>
          ) : null}
          {report?.step && report.step !== "done" ? <code>{report.step}</code> : null}
          {report?.latencyMs != null ? <span className="dim num">· {report.latencyMs} ms</span> : null}
        </div>
        <div className="acts">
          {isNpx && host.client.libraryMcpPreinstall ? (
            <button type="button" className="btn xs" disabled={preinstalling} onClick={() => void runPreinstall()}>
              {preinstalling ? <span className="spin" /> : <Icon name="download" cls="xs" />}
              <span>{preinstalling ? t("library.mcp.preinstalling") : t("library.mcp.preinstall")}</span>
            </button>
          ) : null}
          {report?.status === "needs_auth" && host.client.libraryMcpOAuthStart ? (
            <button type="button" className="btn xs primary" onClick={() => void startOAuth()}>
              <Icon name="key" cls="xs" />
              <span>{t("library.mcp.oauthSignIn")}</span>
            </button>
          ) : null}
          <button type="button" className="btn xs ghost" disabled={checking} onClick={onCheck}>
            {checking ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
            <span>{t("library.mcp.check")}</span>
          </button>
        </div>
      </div>

      {report?.error ? <div className="notice err">{report.error}</div> : null}

      {allTools.length > 0 ? (
        <>
          <div className="lib-tools-toolbar">
            <div className="lib-search-pill lib-tools-filter">
              <Icon name="search" cls="xs" />
              <input
                type="search"
                className="lib-search-input"
                aria-label={t("library.mcp.toolsFilterPlaceholder")}
                placeholder={t("library.mcp.toolsFilterPlaceholder")}
                value={toolQuery}
                onChange={(e) => setToolQuery(e.target.value)}
              />
              {toolQuery ? (
                <button
                  type="button"
                  className="lib-search-clear"
                  aria-label={t("right.clearFilter")}
                  onClick={() => setToolQuery("")}
                >
                  <Icon name="x" cls="xs" />
                </button>
              ) : null}
            </div>
            <div className="acts">
              <button
                type="button"
                className="btn xs ghost"
                disabled={bulkBusy || !mutation.live || filteredTools.every((tool) => !disabledSet.has(tool.name))}
                onClick={() => void setBulkTools(true)}
              >
                {t("library.mcp.toolsEnableAll")}
              </button>
              <button
                type="button"
                className="btn xs ghost"
                disabled={bulkBusy || !mutation.live || filteredTools.every((tool) => disabledSet.has(tool.name))}
                onClick={() => void setBulkTools(false)}
              >
                {t("library.mcp.toolsDisableAll")}
              </button>
            </div>
          </div>

          {filteredTools.length > 0 ? (
            <div className="lib-tool-scroll">
              <ul className="lib-inline-tool-list">
                {filteredTools.map((tool) => {
                  const enabled = !disabledSet.has(tool.name);
                  const busy = bulkBusy || mutation.pendingKeys.has(`${entry.id}:tool:${tool.name}`);
                  return (
                    <li key={tool.name} className={`lib-inline-tool-row${enabled ? "" : " is-off"}`}>
                      <div className="library-entry-copy lib-row-copy">
                        <strong className="mono">{tool.name}</strong>
                        {tool.description ? <small>{tool.description}</small> : null}
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        aria-label={tool.name}
                        className={`switch${enabled ? " on" : ""}`}
                        disabled={busy || !mutation.live}
                        onClick={() => void toggleTool(tool.name, !enabled)}
                      />
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <p className="empty-note">{t("library.noMatches")}</p>
          )}
        </>
      ) : null}
    </div>
  );
}

/** Single-value Vault picker + "Save to Vault" control (for Bearer token & OAuth Client Secret). */
function VaultSingleField({
  label,
  value,
  onChange,
  placeholder,
  vaultPrefix,
  defaultCredLabel,
  provider,
  creds,
  canCreate,
  onCreateSecret,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  vaultPrefix: boolean;
  defaultCredLabel: string;
  provider: string;
  creds: readonly HostCredential[];
  canCreate: boolean;
  onCreateSecret: (label: string, secret: string, provider: string) => Promise<HostCredential | null>;
}) {
  const t = useT();
  const currentCredId = vaultPrefix
    ? value.startsWith("vault:")
      ? value.slice("vault:".length)
      : ""
    : value.startsWith("vault:")
      ? value.slice("vault:".length)
      : value;
  const matchedCred = creds.find((c) => c.id === currentCredId);
  const [mode, setMode] = useState<"manual" | "vault" | "create">(() =>
    matchedCred ? "vault" : !vaultPrefix && creds.length > 0 && !value ? "vault" : "manual",
  );
  const [secretValue, setSecretValue] = useState("");
  const [secretLabel, setSecretLabel] = useState(defaultCredLabel);
  const [saving, setSaving] = useState(false);

  const saveNew = async () => {
    const raw = secretValue.trim();
    if (!raw || saving) return;
    setSaving(true);
    try {
      const created = await onCreateSecret(secretLabel.trim() || defaultCredLabel, raw, provider);
      if (created) {
        onChange(vaultPrefix ? `vault:${created.id}` : created.id);
        setSecretValue("");
        setMode("vault");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="field">
      <div className="lib-vault-field-head">
        <span className="lbl">{label}</span>
        <div className="lib-seg">
          <button
            type="button"
            aria-pressed={mode === "manual"}
            className={`lib-seg-btn${mode === "manual" ? " is-active" : ""}`}
            onClick={() => setMode("manual")}
          >
            {t("library.mcp.manualValue")}
          </button>
          {creds.length > 0 ? (
            <button
              type="button"
              aria-pressed={mode === "vault"}
              className={`lib-seg-btn${mode === "vault" ? " is-active" : ""}`}
              onClick={() => setMode("vault")}
            >
              {t("library.market.envModeVault")}
            </button>
          ) : null}
          {canCreate ? (
            <button
              type="button"
              aria-pressed={mode === "create"}
              className={`lib-seg-btn${mode === "create" ? " is-active" : ""}`}
              onClick={() => {
                setSecretLabel(defaultCredLabel);
                setMode("create");
              }}
            >
              {t("library.market.envModePaste")}
            </button>
          ) : null}
        </div>
      </div>

      {mode === "vault" && creds.length > 0 ? (
        <select
          className="input"
          aria-label={t("library.mcp.pickVaultCred")}
          value={matchedCred ? matchedCred.id : ""}
          onChange={(e) => {
            const cid = e.target.value;
            onChange(cid ? (vaultPrefix ? `vault:${cid}` : cid) : "");
          }}
        >
          <option value="">{t("library.mcp.pickVaultCred")}</option>
          {creds.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      ) : mode === "create" && canCreate ? (
        <div className="lib-vault-create-row">
          <input
            className="input sm"
            aria-label={t("common.name")}
            placeholder={defaultCredLabel}
            value={secretLabel}
            onChange={(e) => setSecretLabel(e.target.value)}
          />
          <input
            type="password"
            autoComplete="off"
            className="input sm mono"
            aria-label={label}
            placeholder={t("library.market.pasteSecretPlaceholder")}
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
          />
          <button
            type="button"
            className="btn xs primary"
            disabled={saving || !secretValue.trim()}
            onClick={() => void saveNew()}
          >
            {saving ? <span className="spin" /> : <Icon name="lock" cls="xs" />}
            <span>{t("common.save")}</span>
          </button>
        </div>
      ) : (
        <input
          className="input mono"
          aria-label={label}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

/** Compact Vault insert + "Save to Vault" bar for key-value textareas (`env`, `headers`, `headerAccounts`). */
function VaultKeyValueBar({
  separator,
  keyPlaceholder,
  defaultKey,
  provider,
  creds,
  canCreate,
  onInsert,
  onCreateSecret,
}: {
  separator: "=" | ": ";
  keyPlaceholder: string;
  defaultKey: string;
  provider: string;
  creds: readonly HostCredential[];
  canCreate: boolean;
  onInsert: (key: string, credentialId: string) => void;
  onCreateSecret: (label: string, secret: string, provider: string) => Promise<HostCredential | null>;
}) {
  const t = useT();
  const [entryKey, setEntryKey] = useState("");
  const [creating, setCreating] = useState(false);
  const [secretValue, setSecretValue] = useState("");
  const [saving, setSaving] = useState(false);

  if (creds.length === 0 && !canCreate) return null;

  const resolvedKey = entryKey.trim() || defaultKey;

  const handleSaveNew = async () => {
    const raw = secretValue.trim();
    if (!raw || saving) return;
    setSaving(true);
    try {
      const created = await onCreateSecret(`${provider || "MCP"} (${resolvedKey})`, raw, provider || "mcp");
      if (created) {
        onInsert(resolvedKey, created.id);
        setSecretValue("");
        setCreating(false);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="lib-vault-bar">
      <div className="lib-vault-bar-row">
        <input
          className="input sm mono lib-vault-key-input"
          aria-label={keyPlaceholder}
          placeholder={keyPlaceholder}
          value={entryKey}
          onChange={(e) => setEntryKey(e.target.value)}
        />
        {creds.length > 0 ? (
          <select
            className="input sm lib-vault-select"
            aria-label={t("library.mcp.pickVaultCred")}
            value=""
            onChange={(e) => {
              const cid = e.target.value;
              if (cid) onInsert(resolvedKey, cid);
            }}
          >
            <option value="">{t("library.mcp.pickVaultCred")}</option>
            {creds.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        ) : null}
        {canCreate ? (
          <button
            type="button"
            className={`btn xs${creating ? " primary" : " ghost"}`}
            onClick={() => setCreating((v) => !v)}
          >
            <Icon name="lock" cls="xs" />
            <span>{t("library.market.envModePaste")}</span>
          </button>
        ) : null}
      </div>
      {creating && canCreate ? (
        <div className="lib-vault-create-row">
          <input
            type="password"
            autoComplete="off"
            className="input sm mono"
            aria-label={`${resolvedKey}${separator}vault`}
            placeholder={t("library.market.pasteSecretPlaceholder")}
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
          />
          <button
            type="button"
            className="btn xs primary"
            disabled={saving || !secretValue.trim()}
            onClick={() => void handleSaveNew()}
          >
            {saving ? <span className="spin" /> : <Icon name="check" cls="xs" />}
            <span>{t("common.save")}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

function upsertKeyValueLine(raw: string, key: string, value: string, sep: "=" | ": "): string {
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  const needle = key.toLowerCase();
  const formatted = `${key}${sep}${value}`;
  let replaced = false;
  const next = lines.map((line) => {
    const idx = sep === "=" ? line.indexOf("=") : line.indexOf(":");
    const lineKey = (idx >= 0 ? line.slice(0, idx) : line).trim().toLowerCase();
    if (!replaced && lineKey === needle) {
      replaced = true;
      return formatted;
    }
    return line;
  });
  if (!replaced) next.push(formatted);
  return next.join("\n");
}

function parseHeaderEntries(raw: unknown): Array<{ name: string; value: string; credentialId?: string }> {
  const out: Array<{ name: string; value: string; credentialId?: string }> = [];
  if (Array.isArray(raw)) {
    for (const h of raw as Array<{ name?: string; value?: string; credentialId?: string }>) {
      if (h?.name) {
        out.push({
          name: h.name,
          value: h.value ?? "",
          ...(h.credentialId ? { credentialId: h.credentialId } : {}),
        });
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const str = String(v);
      if (str.startsWith("vault:")) out.push({ name: k, value: "", credentialId: str.slice("vault:".length) });
      else out.push({ name: k, value: str });
    }
  }
  return out;
}

export function McpEditorModal({
  entry,
  healthReport,
  onHealthUpdated,
  close,
}: {
  entry?: LibraryEntry | undefined;
  healthReport?: McpHealthReport | undefined;
  onHealthUpdated?: ((reports: McpHealthReport[]) => void) | undefined;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const vaultCredentials = useHostTree((s) => s.vaultCredentials ?? []);
  const mcpVaultCreds = useMemo<readonly HostCredential[]>(
    () => vaultCredentials.filter((c) => c.kind === "mcp_secret" || c.kind === "api_key"),
    [vaultCredentials],
  );
  const canSaveToVault = Boolean(host.client.vault?.create);
  const existing = entry?.resource.kind === "mcp" ? entry.resource : null;

  const [tab, setTab] = useState<"form" | "json" | "tools">("form");
  const [name, setName] = useState(existing?.name ?? "");
  const [transport, setTransport] = useState<"stdio" | "http" | "sse">(existing?.server.transport ?? "stdio");
  const [command, setCommand] = useState(existing?.server.transport === "stdio" ? existing.server.command : "");
  const [argsText, setArgsText] = useState(
    existing?.server.transport === "stdio" ? existing.server.args.join("\n") : "",
  );
  const [envText, setEnvText] = useState(
    existing?.server.transport === "stdio"
      ? existing.server.env
          .map((e) => (e.credentialId ? `${e.name}=vault:${e.credentialId}` : `${e.name}=${e.variable ?? ""}`))
          .join("\n")
      : "",
  );
  const [url, setUrl] = useState(existing && existing.server.transport !== "stdio" ? existing.server.url : "");
  const [bearer, setBearer] = useState(
    existing && existing.server.transport !== "stdio"
      ? existing.server.bearerCredentialId
        ? `vault:${existing.server.bearerCredentialId}`
        : (existing.server.bearerTokenEnv ?? "")
      : "",
  );
  const [headersText, setHeadersText] = useState(
    existing && existing.server.transport !== "stdio" && existing.server.headers
      ? existing.server.headers
          .map((h) => (h.credentialId ? `${h.name}: vault:${h.credentialId}` : `${h.name}: ${h.value}`))
          .join("\n")
      : "",
  );
  const existingOAuth = existing && existing.server.transport !== "stdio" ? existing.server.oauth : undefined;
  const [oauthEnabled, setOauthEnabled] = useState(Boolean(existingOAuth));
  const [oauthMode, setOauthMode] = useState<"auto" | "app">(existingOAuth?.mode ?? "auto");
  const [oauthClientId, setOauthClientId] = useState(existingOAuth?.clientId ?? "");
  const [oauthClientSecretCred, setOauthClientSecretCred] = useState(existingOAuth?.clientSecretCredentialId ?? "");
  const [oauthCallbackPort, setOauthCallbackPort] = useState(
    existingOAuth?.callbackPort ? String(existingOAuth.callbackPort) : "",
  );
  const [oauthScopes, setOauthScopes] = useState(existingOAuth?.scopes?.join(" ") ?? "");
  const [startupTimeoutSec, setStartupTimeoutSec] = useState(existing?.server.startupTimeoutSec ?? 30);
  const [routerPolicy, setRouterPolicy] = useState<"shared" | "direct">(existing?.server.routerPolicy ?? "shared");
  const [disabledTools, setDisabledTools] = useState<Set<string>>(() => new Set(existing?.server.disabledTools ?? []));
  const [overrideCmd, setOverrideCmd] = useState(
    existing?.server.transport === "stdio" ? (existing.server.localOverride?.command ?? "") : "",
  );
  const [overrideArgs, setOverrideArgs] = useState(
    existing?.server.transport === "stdio" ? (existing.server.localOverride?.args ?? []).join("\n") : "",
  );
  const [headerAccounts, setHeaderAccounts] = useState<Array<{ id: string; label: string; headersText: string }>>(() =>
    existing && existing.server.transport !== "stdio" && existing.server.headerAccounts
      ? existing.server.headerAccounts.map((acc) => ({
          id: acc.id,
          label: acc.label,
          headersText: acc.headers
            .map((h) => (h.credentialId ? `${h.name}: vault:${h.credentialId}` : `${h.name}: ${h.value}`))
            .join("\n"),
        }))
      : [],
  );
  const [activeHeaderAccountId, setActiveHeaderAccountId] = useState<string>(
    existing && existing.server.transport !== "stdio" ? (existing.server.activeHeaderAccountId ?? "") : "",
  );
  const [note, setNote] = useState(entry?.note ?? "");
  const [localOnly, setLocalOnly] = useState(Boolean(entry?.localOnly));
  const [offHere, setOffHere] = useState(Boolean(entry?.offHere));
  const [jsonText, setJsonText] = useState("");
  const [toolQuery, setToolQuery] = useState("");
  const [validation, setValidation] = useState<string | null>(null);

  const [report, setReport] = useState<McpHealthReport | undefined>(healthReport);
  const [checking, setChecking] = useState(false);
  const [accounts, setAccounts] = useState<McpOAuthAccountSummary[]>([]);
  const mcpOAuthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);

  const onHealthUpdatedRef = useRef(onHealthUpdated);
  onHealthUpdatedRef.current = onHealthUpdated;
  useEffect(() => {
    if (!entry || !host.client.libraryMcpOAuthAccounts || tab !== "tools") return;
    let active = true;
    void host.client
      .libraryMcpOAuthAccounts(entry.id)
      .then((next) => {
        if (active) setAccounts(next);
      })
      .catch(() => {});
    if (mcpOAuthSeq > 0 && host.client.libraryMcpHealth) {
      void host.client
        .libraryMcpHealth()
        .then((list) => {
          if (!active) return;
          const match = list.find((r) => r.entryId === entry.id);
          if (match) {
            setReport(match);
            onHealthUpdatedRef.current?.(list);
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [entry, host, mcpOAuthSeq, tab]);

  const createVaultSecret = async (label: string, secret: string, provider: string): Promise<HostCredential | null> => {
    if (!host.client.vault?.create) return null;
    try {
      const created = await host.client.vault.create({
        label,
        kind: "mcp_secret",
        provider: provider || name.trim() || "mcp",
        secrets: { apiKey: secret },
      });
      api.overlays.toast(t("set.saved"), { kind: "ok" });
      return created;
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      return null;
    }
  };

  const parsedArgs = useMemo(
    () =>
      argsText
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
    [argsText],
  );

  const buildServerFromForm = (): LibraryMcp => {
    const disabledList = [...disabledTools].sort();
    const common = {
      ...(startupTimeoutSec && startupTimeoutSec !== 30 ? { startupTimeoutSec } : {}),
      ...(disabledList.length ? { disabledTools: disabledList } : {}),
      ...(routerPolicy !== "shared" ? { routerPolicy } : {}),
    };
    if (transport === "stdio") {
      const ovCmd = overrideCmd.trim();
      const ovArgs = overrideArgs
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const localOverride = ovCmd || ovArgs.length > 0 ? { command: ovCmd || command.trim(), args: ovArgs } : undefined;
      return {
        transport: "stdio",
        command: command.trim(),
        args: parsedArgs,
        env: envText
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => {
            const idx = line.indexOf("=");
            const envKey = (idx >= 0 ? line.slice(0, idx) : line).trim();
            const val = (idx >= 0 ? line.slice(idx + 1) : "").trim();
            if (val.startsWith("vault:")) {
              return { name: envKey, variable: envKey, credentialId: val.slice("vault:".length) };
            }
            return { name: envKey, variable: val };
          }),
        ...(localOverride ? { localOverride } : {}),
        ...common,
      };
    }
    const parseHeaderLines = (raw: string) => {
      const out: Array<{ name: string; value: string; credentialId?: string }> = [];
      for (const line of raw.split("\n")) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k && v) {
            if (v.startsWith("vault:")) out.push({ name: k, value: "", credentialId: v.slice("vault:".length) });
            else out.push({ name: k, value: v });
          }
        }
      }
      return out;
    };
    const headers = parseHeaderLines(headersText);
    const builtHeaderAccounts = headerAccounts
      .filter((a) => a.label.trim())
      .map((a) => ({
        id: a.id,
        label: a.label.trim(),
        headers: parseHeaderLines(a.headersText),
      }));
    const bearerTrim = bearer.trim();
    const parsedPort = Number(oauthCallbackPort.trim());
    const parsedScopes = oauthScopes
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const secretCred = oauthClientSecretCred.trim().replace(/^vault:/, "");
    const oauthConfig = oauthEnabled
      ? {
          mode: oauthMode,
          ...(oauthMode === "app" && oauthClientId.trim() ? { clientId: oauthClientId.trim() } : {}),
          ...(oauthMode === "app" && secretCred ? { clientSecretCredentialId: secretCred } : {}),
          ...(oauthMode === "app" && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
            ? { callbackPort: parsedPort }
            : {}),
          ...(parsedScopes.length ? { scopes: parsedScopes } : {}),
          ...(existingOAuth?.activeAccountId ? { activeAccountId: existingOAuth.activeAccountId } : {}),
        }
      : undefined;
    const validActiveHeaderId =
      activeHeaderAccountId && builtHeaderAccounts.some((a) => a.id === activeHeaderAccountId)
        ? activeHeaderAccountId
        : undefined;
    const remoteCommon = {
      url: url.trim(),
      bearerTokenEnv: bearerTrim && !bearerTrim.startsWith("vault:") ? bearerTrim : null,
      ...(bearerTrim.startsWith("vault:") ? { bearerCredentialId: bearerTrim.slice("vault:".length) } : {}),
      ...(headers.length ? { headers } : {}),
      ...(builtHeaderAccounts.length ? { headerAccounts: builtHeaderAccounts } : {}),
      ...(validActiveHeaderId ? { activeHeaderAccountId: validActiveHeaderId } : {}),
      ...(oauthConfig ? { oauth: oauthConfig } : {}),
      ...common,
    };
    return transport === "sse" ? { transport: "sse", ...remoteCommon } : { transport: "http", ...remoteCommon };
  };

  const syncFormToJson = () => {
    const srv = buildServerFromForm();
    const obj = { mcpServers: { [name.trim() || "my-server"]: srv } };
    setJsonText(JSON.stringify(obj, null, 2));
  };

  const parseJsonDraft = (
    raw: string,
  ): { ok: true; name: string; server: LibraryMcp } | { ok: false; error: string } => {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: t("library.mcp.errInvalidJsonObj") };
      }
      const serversMap =
        parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
          ? (parsed.mcpServers as Record<string, Record<string, unknown>>)
          : null;
      let targetName = name.trim();
      let def: Record<string, unknown> = parsed;
      if (serversMap) {
        const firstKey = Object.keys(serversMap)[0];
        const firstServer = firstKey ? serversMap[firstKey] : undefined;
        if (firstKey && firstServer && typeof firstServer === "object") {
          targetName = firstKey;
          def = firstServer;
        }
      }
      const disabledList = Array.isArray(def.disabledTools)
        ? def.disabledTools.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [...disabledTools].sort();
      const timeoutVal =
        typeof def.startupTimeoutSec === "number" && Number.isInteger(def.startupTimeoutSec)
          ? def.startupTimeoutSec
          : startupTimeoutSec !== 30
            ? startupTimeoutSec
            : undefined;
      const policyVal =
        def.routerPolicy === "direct" || def.routerPolicy === "shared"
          ? def.routerPolicy
          : routerPolicy !== "shared"
            ? routerPolicy
            : undefined;
      const common = {
        ...(timeoutVal ? { startupTimeoutSec: timeoutVal } : {}),
        ...(disabledList.length ? { disabledTools: disabledList } : {}),
        ...(policyVal && policyVal !== "shared" ? { routerPolicy: policyVal } : {}),
      };

      if (typeof def.url === "string") {
        const nextTransport = def.transport === "sse" || def.type === "sse" ? "sse" : "http";
        const headers = parseHeaderEntries(def.headers);
        const rawBearer = typeof def.bearerTokenEnv === "string" ? def.bearerTokenEnv : null;
        const rawBearerCred = typeof def.bearerCredentialId === "string" ? def.bearerCredentialId : undefined;
        const rawOauth =
          def.oauth && typeof def.oauth === "object" && !Array.isArray(def.oauth)
            ? (def.oauth as Extract<LibraryMcp, { transport: "http" }>["oauth"])
            : undefined;
        const parsedHeaderAccounts: Array<{
          id: string;
          label: string;
          headers: Array<{ name: string; value: string; credentialId?: string }>;
        }> = [];
        if (Array.isArray(def.headerAccounts)) {
          for (const rawAcc of def.headerAccounts as Array<Record<string, unknown>>) {
            if (!rawAcc || typeof rawAcc !== "object") continue;
            const id = typeof rawAcc.id === "string" && rawAcc.id.trim() ? rawAcc.id.trim() : "";
            const label = typeof rawAcc.label === "string" && rawAcc.label.trim() ? rawAcc.label.trim() : "";
            if (!id || !label) continue;
            parsedHeaderAccounts.push({
              id,
              label,
              headers: parseHeaderEntries(rawAcc.headers),
            });
          }
        }
        const parsedActiveHeaderAccountId =
          typeof def.activeHeaderAccountId === "string" &&
          parsedHeaderAccounts.some((acc) => acc.id === def.activeHeaderAccountId)
            ? def.activeHeaderAccountId
            : undefined;
        const server: LibraryMcp = {
          transport: nextTransport,
          url: def.url.trim(),
          bearerTokenEnv: rawBearer,
          ...(rawBearerCred ? { bearerCredentialId: rawBearerCred } : {}),
          ...(headers.length ? { headers } : {}),
          ...(parsedHeaderAccounts.length ? { headerAccounts: parsedHeaderAccounts } : {}),
          ...(parsedActiveHeaderAccountId ? { activeHeaderAccountId: parsedActiveHeaderAccountId } : {}),
          ...(rawOauth ? { oauth: rawOauth } : {}),
          ...common,
        };
        return { ok: true, name: targetName, server };
      }

      if (typeof def.command === "string") {
        const env: Array<{ name: string; variable: string; credentialId?: string }> = [];
        if (Array.isArray(def.env)) {
          for (const e of def.env as Array<{ name?: string; variable?: string; credentialId?: string }>) {
            if (e?.name) {
              env.push({
                name: e.name,
                variable: e.variable ?? e.name,
                ...(e.credentialId ? { credentialId: e.credentialId } : {}),
              });
            }
          }
        } else if (def.env && typeof def.env === "object") {
          for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
            const str = String(v);
            if (str.startsWith("vault:")) env.push({ name: k, variable: k, credentialId: str.slice("vault:".length) });
            else env.push({ name: k, variable: str });
          }
        }
        const rawOverride =
          def.localOverride && typeof def.localOverride === "object" && !Array.isArray(def.localOverride)
            ? (def.localOverride as { command?: unknown; args?: unknown })
            : null;
        const localOverride =
          rawOverride && typeof rawOverride.command === "string" && rawOverride.command.trim()
            ? {
                command: rawOverride.command.trim(),
                args: Array.isArray(rawOverride.args) ? rawOverride.args.map(String) : [],
              }
            : undefined;
        const server: LibraryMcp = {
          transport: "stdio",
          command: def.command.trim(),
          args: Array.isArray(def.args) ? def.args.map(String) : [],
          env,
          ...(localOverride ? { localOverride } : {}),
          ...common,
        };
        return { ok: true, name: targetName, server };
      }

      return { ok: false, error: t("library.mcp.errMissingUrlOrCommand") };
    } catch {
      return { ok: false, error: t("library.mcp.errInvalidJson") };
    }
  };

  const applyJsonToForm = (raw: string): boolean => {
    const res = parseJsonDraft(raw);
    if (!res.ok) {
      setValidation(res.error);
      return false;
    }
    if (res.name) setName(res.name);
    setTransport(res.server.transport);
    if (res.server.transport === "stdio") {
      setCommand(res.server.command);
      setArgsText(res.server.args.join("\n"));
      setEnvText(
        res.server.env
          .map((e) => (e.credentialId ? `${e.name}=vault:${e.credentialId}` : `${e.name}=${e.variable}`))
          .join("\n"),
      );
      setOverrideCmd(res.server.localOverride?.command ?? "");
      setOverrideArgs((res.server.localOverride?.args ?? []).join("\n"));
    } else {
      setUrl(res.server.url);
      setBearer(
        res.server.bearerCredentialId ? `vault:${res.server.bearerCredentialId}` : (res.server.bearerTokenEnv ?? ""),
      );
      setHeadersText(
        (res.server.headers ?? [])
          .map((h) => (h.credentialId ? `${h.name}: vault:${h.credentialId}` : `${h.name}: ${h.value}`))
          .join("\n"),
      );
      setHeaderAccounts(
        (res.server.headerAccounts ?? []).map((acc) => ({
          id: acc.id,
          label: acc.label,
          headersText: acc.headers
            .map((h) => (h.credentialId ? `${h.name}: vault:${h.credentialId}` : `${h.name}: ${h.value}`))
            .join("\n"),
        })),
      );
      setActiveHeaderAccountId(res.server.activeHeaderAccountId ?? "");
      setOauthEnabled(Boolean(res.server.oauth));
      if (res.server.oauth) {
        setOauthMode(res.server.oauth.mode ?? "auto");
        setOauthClientId(res.server.oauth.clientId ?? "");
        setOauthClientSecretCred(res.server.oauth.clientSecretCredentialId ?? "");
        setOauthCallbackPort(res.server.oauth.callbackPort ? String(res.server.oauth.callbackPort) : "");
        setOauthScopes(res.server.oauth.scopes?.join(" ") ?? "");
      }
    }
    setStartupTimeoutSec(res.server.startupTimeoutSec ?? 30);
    setRouterPolicy(res.server.routerPolicy ?? "shared");
    setDisabledTools(new Set(res.server.disabledTools ?? []));
    setValidation(null);
    return true;
  };

  const jsonDraft = tab === "json" ? parseJsonDraft(jsonText) : null;
  const initial = useInitialTargets({
    kind: "mcp",
    server: { transport: jsonDraft?.ok ? jsonDraft.server.transport : transport },
  });
  const mutation = useLibraryMutation(initial.workspaceId);

  const submit = async () => {
    let finalName = name.trim();
    let finalServer: LibraryMcp;
    if (jsonDraft) {
      const drafted = jsonDraft;
      if (!drafted.ok) {
        setValidation(drafted.error);
        return;
      }
      finalName = drafted.name;
      finalServer = drafted.server;
    } else {
      finalServer = buildServerFromForm();
    }
    const parsed = LibraryResource.safeParse({ kind: "mcp", name: finalName, server: finalServer });
    if (!parsed.success) {
      setValidation(t("library.invalid.mcp"));
      return;
    }
    if (!entry && initial.invalid) return;
    setValidation(null);
    const commandId = newCommandId();
    const saved = await mutation.perform(
      entry
        ? {
            type: "library.update",
            commandId,
            entryId: entry.id,
            revision: entry.revision,
            resource: parsed.data,
            note: note.trim() || null,
            localOnly,
            offHere,
          }
        : {
            type: "library.add",
            commandId,
            targets: initial.targets,
            resource: parsed.data,
            ...(note.trim() ? { note: note.trim() } : {}),
            ...(localOnly ? { localOnly: true } : {}),
            ...(offHere ? { offHere: true } : {}),
          },
    );
    if (saved) close();
  };

  const checkNow = async () => {
    if (!entry || !host.client.libraryMcpCheck) return;
    setChecking(true);
    try {
      const res = await host.client.libraryMcpCheck([entry.id]);
      if (res[0]) setReport(res[0]);
      onHealthUpdated?.(res);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setChecking(false);
    }
  };

  const startOAuth = async () => {
    if (!entry || !host.client.libraryMcpOAuthStart) return;
    try {
      const flow = await host.client.libraryMcpOAuthStart(entry.id);
      openExternalUrl(flow.authUrl, api.platform);
      api.overlays.toast(t("library.mcp.oauthOpened"), { kind: "info" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const copyAgentConfig = () => {
    if (!entry) return;
    overlays.dialog(
      (closeReview) => (
        <ProjectCopy entries={[entry]} workspaceId={initial.workspaceId} status={initial.status} close={closeReview} />
      ),
      { title: t("library.scope.copyMcp"), cls: "wide lib-config-dialog" },
    );
  };

  const allTools = report?.tools ?? [];
  const trimmedToolQuery = toolQuery.trim().toLowerCase();
  const filteredTools = trimmedToolQuery
    ? allTools.filter(
        (tool) =>
          tool.name.toLowerCase().includes(trimmedToolQuery) ||
          (tool.description ?? "").toLowerCase().includes(trimmedToolQuery),
      )
    : allTools;

  return (
    <form
      className="library-editor"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (!mutation.locked) void submit();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!mutation.locked) void submit();
      }}
    >
      <div className="lib-modal-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "form"}
          className={`lib-tab-btn${tab === "form" ? " is-active" : ""}`}
          onClick={() => {
            if (tab === "json" && !applyJsonToForm(jsonText)) return;
            setTab("form");
          }}
        >
          {t("library.mcp.tabForm")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "json"}
          className={`lib-tab-btn${tab === "json" ? " is-active" : ""}`}
          onClick={() => {
            syncFormToJson();
            setTab("json");
          }}
        >
          {t("library.mcp.tabJson")}
        </button>
        {entry ? (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "tools"}
            className={`lib-tab-btn${tab === "tools" ? " is-active" : ""}`}
            onClick={() => {
              if (tab === "json" && !applyJsonToForm(jsonText)) return;
              setTab("tools");
            }}
          >
            {t("library.mcp.tabTools")}
            {report?.tools.length ? <span className="lib-count-badge num">{report.tools.length}</span> : null}
          </button>
        ) : null}
      </div>

      <div className="library-editor-body">
        <fieldset disabled={mutation.locked}>
          {!entry && initial.field(mutation.locked)}
          {tab === "form" ? (
            <>
              <div className="lib-editor-identity">
                <LibraryItemIcon
                  kind="mcp"
                  name={name || "mcp"}
                  url={transport !== "stdio" ? url : undefined}
                  command={transport === "stdio" ? command : undefined}
                  args={transport === "stdio" ? parsedArgs : undefined}
                  size={38}
                />
                <label className="field lib-row-copy">
                  <span className="lbl">{t("common.name")}</span>
                  <input
                    className="input mono"
                    required
                    maxLength={64}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <span className="help">{t("library.nameHelp")}</span>
                </label>
              </div>

              <div className="field">
                <span className="lbl">{t("library.transport")}</span>
                <WizardOptionGroup mode="radio" layout="grid" label={t("library.transport")}>
                  <WizardOptionCard
                    compact
                    icon="term"
                    title={t("library.mcp.stdioTitle")}
                    description={t("library.mcp.stdioDesc")}
                    selected={transport === "stdio"}
                    onSelect={() => setTransport("stdio")}
                  />
                  <WizardOptionCard
                    compact
                    icon="globe"
                    title={t("library.mcp.httpTitle")}
                    description={t("library.mcp.httpDesc")}
                    selected={transport === "http"}
                    onSelect={() => setTransport("http")}
                  />
                  <WizardOptionCard
                    compact
                    icon="bolt"
                    title={t("library.mcp.sseTitle")}
                    description={t("library.mcp.sseDesc")}
                    selected={transport === "sse"}
                    onSelect={() => setTransport("sse")}
                  />
                </WizardOptionGroup>
              </div>

              {transport === "stdio" ? (
                <WizardSection title={t("library.mcp.stdioTitle")}>
                  <label className="field">
                    <span className="lbl">{t("library.command")}</span>
                    <input
                      className="input mono"
                      required
                      placeholder="npx"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span className="lbl">{t("library.args")}</span>
                    <textarea
                      className="input mono"
                      rows={3}
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                    />
                  </label>
                  <div className="field">
                    <label className="field">
                      <span className="lbl">{t("library.env")}</span>
                      <textarea
                        className="input mono"
                        rows={2}
                        placeholder="GITHUB_TOKEN=vault:cred_xxx"
                        value={envText}
                        onChange={(e) => setEnvText(e.target.value)}
                      />
                    </label>
                    <VaultKeyValueBar
                      separator="="
                      keyPlaceholder="ENV_KEY"
                      defaultKey="API_KEY"
                      provider={name || "mcp"}
                      creds={mcpVaultCreds}
                      canCreate={canSaveToVault}
                      onInsert={(key, cid) => setEnvText((prev) => upsertKeyValueLine(prev, key, `vault:${cid}`, "="))}
                      onCreateSecret={createVaultSecret}
                    />
                  </div>
                  <Disclosure
                    variant="section"
                    className="library-hook-options"
                    open={Boolean(overrideCmd || overrideArgs) || undefined}
                    summary={t("library.mcp.localOverrideTitle")}
                  >
                    <div className="lib-sync-stack">
                      <span className="help">{t("library.mcp.localOverrideHelp")}</span>
                      <label className="field">
                        <span className="lbl">{t("library.command")}</span>
                        <input
                          className="input mono"
                          placeholder="/usr/local/bin/node"
                          value={overrideCmd}
                          onChange={(e) => setOverrideCmd(e.target.value)}
                        />
                      </label>
                      <label className="field">
                        <span className="lbl">{t("library.args")}</span>
                        <textarea
                          className="input mono"
                          rows={2}
                          value={overrideArgs}
                          onChange={(e) => setOverrideArgs(e.target.value)}
                        />
                      </label>
                    </div>
                  </Disclosure>
                </WizardSection>
              ) : (
                <WizardSection title={transport === "sse" ? t("library.mcp.sseTitle") : t("library.mcp.httpTitle")}>
                  <label className="field">
                    <span className="lbl">URL</span>
                    <input
                      className="input mono"
                      required
                      placeholder="https://example.com/mcp"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                    />
                  </label>
                  <VaultSingleField
                    label={t("library.bearer")}
                    value={bearer}
                    onChange={setBearer}
                    placeholder="API_TOKEN"
                    vaultPrefix
                    defaultCredLabel={`${name.trim() || "MCP"} Bearer`}
                    provider={name || "mcp"}
                    creds={mcpVaultCreds}
                    canCreate={canSaveToVault}
                    onCreateSecret={createVaultSecret}
                  />
                  <div className="field">
                    <label className="field">
                      <span className="lbl">{t("library.mcp.headers")}</span>
                      <textarea
                        className="input mono"
                        rows={2}
                        placeholder="X-Tenant-Id: acme"
                        value={headersText}
                        onChange={(e) => setHeadersText(e.target.value)}
                      />
                    </label>
                    <VaultKeyValueBar
                      separator=": "
                      keyPlaceholder="Authorization"
                      defaultKey="Authorization"
                      provider={name || "mcp"}
                      creds={mcpVaultCreds}
                      canCreate={canSaveToVault}
                      onInsert={(key, cid) =>
                        setHeadersText((prev) => upsertKeyValueLine(prev, key, `vault:${cid}`, ": "))
                      }
                      onCreateSecret={createVaultSecret}
                    />
                  </div>
                  <Disclosure
                    variant="section"
                    className="library-hook-options"
                    open={headerAccounts.length > 0 || undefined}
                    summary={t("library.mcp.headerAccountsTitle")}
                  >
                    <div className="lib-sync-stack">
                      {headerAccounts.map((acc, idx) => {
                        const isActive = activeHeaderAccountId === acc.id;
                        return (
                          <div key={acc.id} className="lib-ref-row">
                            <div className="lib-ref-head">
                              <input
                                className="input sm"
                                aria-label={t("library.mcp.headerAccountLabel")}
                                placeholder={t("library.mcp.headerAccountLabel")}
                                value={acc.label}
                                onChange={(e) =>
                                  setHeaderAccounts((prev) =>
                                    prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)),
                                  )
                                }
                              />
                              <div className="acts">
                                <button
                                  type="button"
                                  className={`btn xs${isActive ? " primary" : ""}`}
                                  onClick={() => setActiveHeaderAccountId(isActive ? "" : acc.id)}
                                >
                                  {isActive ? t("library.mcp.headerAccountActive") : t("library.mcp.oauthUse")}
                                </button>
                                <button
                                  type="button"
                                  className="ibtn sm"
                                  aria-label={t("common.delete")}
                                  onClick={async () => {
                                    const ok = await overlays.confirm({
                                      title: t("common.delete"),
                                      body: acc.label || t("library.mcp.headerAccountsTitle"),
                                      danger: true,
                                    });
                                    if (!ok) return;
                                    setHeaderAccounts((prev) => prev.filter((_, i) => i !== idx));
                                    if (activeHeaderAccountId === acc.id) setActiveHeaderAccountId("");
                                  }}
                                >
                                  <Icon name="trash" cls="xs" />
                                </button>
                              </div>
                            </div>
                            <textarea
                              className="input mono"
                              rows={2}
                              placeholder="Authorization: Bearer ... or vault:cred_xxx"
                              value={acc.headersText}
                              onChange={(e) =>
                                setHeaderAccounts((prev) =>
                                  prev.map((x, i) => (i === idx ? { ...x, headersText: e.target.value } : x)),
                                )
                              }
                            />
                            <VaultKeyValueBar
                              separator=": "
                              keyPlaceholder="Authorization"
                              defaultKey="Authorization"
                              provider={`${name || "mcp"}-${acc.label || idx + 1}`}
                              creds={mcpVaultCreds}
                              canCreate={canSaveToVault}
                              onInsert={(key, cid) =>
                                setHeaderAccounts((prev) =>
                                  prev.map((x, i) =>
                                    i === idx
                                      ? {
                                          ...x,
                                          headersText: upsertKeyValueLine(x.headersText, key, `vault:${cid}`, ": "),
                                        }
                                      : x,
                                  ),
                                )
                              }
                              onCreateSecret={createVaultSecret}
                            />
                          </div>
                        );
                      })}
                      <div className="acts">
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() =>
                            setHeaderAccounts((prev) => [
                              ...prev,
                              { id: `hdr-${Date.now()}-${prev.length + 1}`, label: "", headersText: "" },
                            ])
                          }
                        >
                          <Icon name="plus" cls="xs" />
                          <span>{t("library.mcp.headerAccountAdd")}</span>
                        </button>
                        {activeHeaderAccountId ? (
                          <button type="button" className="btn xs ghost" onClick={() => setActiveHeaderAccountId("")}>
                            {t("library.mcp.headerAccountClear")}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </Disclosure>
                  <WizardToggleList>
                    <WizardToggleRow
                      icon="lock"
                      title={t("library.mcp.oauthEnable")}
                      checked={oauthEnabled}
                      onChange={setOauthEnabled}
                    />
                  </WizardToggleList>
                  {oauthEnabled ? (
                    <div className="lib-sync-stack lib-oauth-panel">
                      <WizardOptionGroup mode="radio" layout="grid" label={t("library.mcp.oauthMode")}>
                        <WizardOptionCard
                          compact
                          icon="sparkles"
                          title={t("library.mcp.oauthAutoTitle")}
                          description={t("library.mcp.oauthAutoDesc")}
                          selected={oauthMode === "auto"}
                          onSelect={() => setOauthMode("auto")}
                        />
                        <WizardOptionCard
                          compact
                          icon="key"
                          title={t("library.mcp.oauthAppTitle")}
                          description={t("library.mcp.oauthAppDesc")}
                          selected={oauthMode === "app"}
                          onSelect={() => setOauthMode("app")}
                        />
                      </WizardOptionGroup>
                      {oauthMode === "app" ? (
                        <div className="lib-sync-stack">
                          <div className="lib-form-grid-2">
                            <label className="field">
                              <span className="lbl">{t("library.mcp.oauthClientId")}</span>
                              <input
                                className="input mono"
                                value={oauthClientId}
                                onChange={(e) => setOauthClientId(e.target.value)}
                                placeholder="oauth-client-id"
                              />
                            </label>
                            <label className="field">
                              <span className="lbl">{t("library.mcp.oauthCallbackPort")}</span>
                              <input
                                className="input mono"
                                type="number"
                                min={1}
                                max={65535}
                                value={oauthCallbackPort}
                                onChange={(e) => setOauthCallbackPort(e.target.value)}
                                placeholder={t("library.mcp.oauthCallbackAuto")}
                              />
                            </label>
                          </div>
                          <VaultSingleField
                            label={t("library.mcp.oauthClientSecretVault")}
                            value={oauthClientSecretCred}
                            onChange={setOauthClientSecretCred}
                            placeholder={t("library.mcp.oauthClientSecretPlaceholder")}
                            vaultPrefix={false}
                            defaultCredLabel={`${name.trim() || "MCP"} OAuth Secret`}
                            provider={name || "mcp"}
                            creds={mcpVaultCreds}
                            canCreate={canSaveToVault}
                            onCreateSecret={createVaultSecret}
                          />
                          <label className="field">
                            <span className="lbl">{t("library.mcp.oauthScopes")}</span>
                            <input
                              className="input mono"
                              value={oauthScopes}
                              onChange={(e) => setOauthScopes(e.target.value)}
                              placeholder="read write"
                            />
                          </label>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </WizardSection>
              )}

              <div className="lib-form-grid-2 lib-mcp-meta-grid">
                <div className="field">
                  <span className="lbl">{t("library.mcp.routerPolicy")}</span>
                  <div className="lib-seg">
                    <button
                      type="button"
                      aria-pressed={routerPolicy === "shared"}
                      className={`lib-seg-btn${routerPolicy === "shared" ? " is-active" : ""}`}
                      onClick={() => setRouterPolicy("shared")}
                    >
                      {t("library.mcp.policyShared")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={routerPolicy === "direct"}
                      className={`lib-seg-btn${routerPolicy === "direct" ? " is-active" : ""}`}
                      onClick={() => setRouterPolicy("direct")}
                    >
                      {t("library.mcp.policyDirect")}
                    </button>
                  </div>
                  <span className="help">{t("library.mcp.routerPolicyHelp")}</span>
                </div>
                <label className="field">
                  <span className="lbl">{t("library.mcp.startupTimeout")}</span>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={600}
                    value={startupTimeoutSec}
                    onChange={(e) => setStartupTimeoutSec(Number(e.target.value))}
                  />
                </label>
              </div>
              <label className="field">
                <span className="lbl">{t("library.note")}</span>
                <input className="input" maxLength={240} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <WizardToggleList cls="lib-editor-toggles">
                <WizardToggleRow
                  title={t("library.wysiwyg.localOnly")}
                  description={t("library.wysiwyg.localOnlyDesc")}
                  checked={localOnly}
                  disabled={mutation.locked}
                  onChange={setLocalOnly}
                />
                <WizardToggleRow
                  title={t("library.wysiwyg.offHereToggle")}
                  checked={offHere}
                  disabled={mutation.locked}
                  onChange={setOffHere}
                />
              </WizardToggleList>
            </>
          ) : tab === "json" ? (
            <label className="field">
              <span className="lbl">.mcp.json</span>
              <textarea
                className="input mono"
                rows={16}
                spellCheck={false}
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
              />
            </label>
          ) : (
            <div className="lib-sync-stack">
              <div className="lib-subhead">
                <div className="lib-inline-title">
                  <McpHealthBadge report={report} checking={checking} />
                  {report?.latencyMs != null ? <span className="dim num">{report.latencyMs} ms</span> : null}
                </div>
                <div className="acts">
                  {oauthEnabled || report?.status === "needs_auth" ? (
                    <button type="button" className="btn xs primary" onClick={() => void startOAuth()}>
                      <Icon name="key" cls="xs" />
                      <span>{t("library.mcp.oauthSignIn")}</span>
                    </button>
                  ) : null}
                  <button type="button" className="btn xs" disabled={checking} onClick={() => void checkNow()}>
                    {checking ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                    <span>{t("library.mcp.check")}</span>
                  </button>
                </div>
              </div>

              {report?.error ? <div className="notice err">{report.error}</div> : null}

              {accounts.length > 0 ? (
                <WizardSection title={t("library.mcp.oauthAccounts")}>
                  <ul className="library-rows">
                    {accounts.map((acc) => (
                      <li key={acc.id} className="lib-flat-row">
                        <div className="library-entry-copy lib-row-copy">
                          <strong>
                            {acc.label}
                            {acc.active ? (
                              <span className="orch-pill is-run lib-inline-pill">{t("library.mcp.oauthActive")}</span>
                            ) : null}
                          </strong>
                          <small>
                            {acc.email && acc.email !== acc.label ? `${acc.email} · ` : ""}
                            {acc.expiresAt
                              ? t("library.mcp.oauthExpires", { time: new Date(acc.expiresAt).toLocaleString(locale) })
                              : t("library.mcp.oauthActive")}
                          </small>
                        </div>
                        <div className="acts">
                          {!acc.active && entry && host.client.libraryMcpOAuthUseAccount ? (
                            <button
                              type="button"
                              className="btn xs"
                              onClick={() =>
                                void host.client.libraryMcpOAuthUseAccount?.(entry.id, acc.id).then(setAccounts)
                              }
                            >
                              {t("library.mcp.oauthUse")}
                            </button>
                          ) : null}
                          {entry && host.client.libraryMcpOAuthRemoveAccount ? (
                            <button
                              type="button"
                              className="ibtn sm"
                              aria-label={t("common.delete")}
                              onClick={async () => {
                                const ok = await overlays.confirm({
                                  title: t("common.delete"),
                                  body: acc.email ? `${acc.label} (${acc.email})` : acc.label,
                                  danger: true,
                                });
                                if (!ok) return;
                                void host.client.libraryMcpOAuthRemoveAccount?.(entry.id, acc.id).then(setAccounts);
                              }}
                            >
                              <Icon name="trash" cls="xs" />
                            </button>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                </WizardSection>
              ) : null}

              {allTools.length > 0 ? (
                <>
                  <div className="lib-tools-toolbar">
                    <div className="lib-search-pill lib-tools-filter">
                      <Icon name="search" cls="xs" />
                      <input
                        type="search"
                        className="lib-search-input"
                        aria-label={t("library.mcp.toolsFilterPlaceholder")}
                        placeholder={t("library.mcp.toolsFilterPlaceholder")}
                        value={toolQuery}
                        onChange={(e) => setToolQuery(e.target.value)}
                      />
                      {toolQuery ? (
                        <button
                          type="button"
                          className="lib-search-clear"
                          aria-label={t("right.clearFilter")}
                          onClick={() => setToolQuery("")}
                        >
                          <Icon name="x" cls="xs" />
                        </button>
                      ) : null}
                    </div>
                    <div className="acts">
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={filteredTools.every((tool) => !disabledTools.has(tool.name))}
                        onClick={() =>
                          setDisabledTools((prev) => {
                            const next = new Set(prev);
                            for (const tool of filteredTools) next.delete(tool.name);
                            return next;
                          })
                        }
                      >
                        {t("library.mcp.toolsEnableAll")}
                      </button>
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={filteredTools.every((tool) => disabledTools.has(tool.name))}
                        onClick={() =>
                          setDisabledTools((prev) => {
                            const next = new Set(prev);
                            for (const tool of filteredTools) next.add(tool.name);
                            return next;
                          })
                        }
                      >
                        {t("library.mcp.toolsDisableAll")}
                      </button>
                    </div>
                  </div>
                  {filteredTools.length > 0 ? (
                    <div className="lib-tool-scroll">
                      <WizardToggleList cls="lib-tool-row-mono">
                        {filteredTools.map((tool) => {
                          const enabled = !disabledTools.has(tool.name);
                          return (
                            <WizardToggleRow
                              key={tool.name}
                              title={tool.name}
                              description={tool.description}
                              checked={enabled}
                              onChange={(next) =>
                                setDisabledTools((prev) => {
                                  const copy = new Set(prev);
                                  if (next) copy.delete(tool.name);
                                  else copy.add(tool.name);
                                  return copy;
                                })
                              }
                            />
                          );
                        })}
                      </WizardToggleList>
                    </div>
                  ) : (
                    <p className="empty-note">{t("library.noMatches")}</p>
                  )}
                </>
              ) : (
                <p className="empty-note">
                  {report?.status === "ok" ? t("library.mcp.toolsEmpty") : t("library.mcp.status.unchecked")}
                </p>
              )}
            </div>
          )}
        </fieldset>

        {validation ? <div className="notice err">{validation}</div> : null}
        <LibraryError mutation={mutation} done={close} />
      </div>

      <div className="dlg-f">
        {entry ? (
          <button
            type="button"
            className="btn ghost"
            disabled={mutation.locked}
            onClick={async () => {
              if (!(await overlays.confirm({ title: t("library.remove"), body: entry.resource.name, danger: true })))
                return;
              if (
                await mutation.perform({
                  type: "library.remove",
                  commandId: newCommandId(),
                  entryId: entry.id,
                  revision: entry.revision,
                })
              )
                close();
            }}
          >
            {t("library.remove")}
          </button>
        ) : null}
        {entry ? (
          <button type="button" className="btn ghost" onClick={copyAgentConfig}>
            <Icon name="copy" cls="xs" />
            <span>{t("library.scope.copyMcp")}</span>
          </button>
        ) : null}
        <span className="sp" />
        <button type="button" className="btn" onClick={close}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn primary" disabled={mutation.locked}>
          {t("common.save")}
        </button>
      </div>
    </form>
  );
}
