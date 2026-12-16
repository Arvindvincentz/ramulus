// Guided 3-step Custom ACP Agent Wizard (DESIGN.md · .dlg.wiz visual grammar):
// Step 1: Launch command, presets (local / npx / uvx), arguments, env vars, optional login/API key hints.
// Step 2: Display name, Executor ID, tagline, icon picker, auth topology, model catalog & permission mode mapping.
// Step 3: Live prompt-free ACP initialize handshake test, summary review, and save -> WizardDone.
import type { HostClient } from "@ramulus/client";
import {
  type AgentCapabilities,
  type CustomAcpAgent,
  type CustomAcpAgentCreateInput,
  CustomAcpAgentId,
  type CustomAcpAgentUpdateInput,
  type CustomAcpPermissionConfig,
  type CustomAcpProbeResult,
  type PermissionMode,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { useMemo, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import {
  WizardDone,
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";

type LaunchPreset = "local" | "npx" | "uvx";

interface EnvRow {
  id: number;
  key: string;
  value: string;
}

const PERMISSION_MODES: readonly PermissionMode[] = ["read-only", "ask", "auto", "full"];

const PROBE_CAPS: ReadonlyArray<readonly [keyof AgentCapabilities, MessageKey]> = [
  ["permissionRequests", "cap.permissionRequests"],
  ["questions", "cap.questions"],
  ["plans", "cap.plans"],
  ["goals", "cap.goals"],
  ["goalState", "cap.goalState"],
  ["cancel", "cap.cancel"],
  ["resume", "cap.resume"],
  ["fork", "cap.fork"],
  ["modelCatalog", "cap.modelCatalog"],
  ["imageInput", "cap.imageInput"],
  ["slashCommands", "cap.slashCommands"],
  ["nativeSessions", "cap.nativeSessions"],
  ["compact", "cap.compact"],
];

function parseTagsString(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const clean = part.trim().slice(0, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

const ICON_CHOICES: ReadonlyArray<{ id: string | null; label?: string; labelKey?: MessageKey }> = [
  { id: null, labelKey: "agents.custom.iconAuto" },
  { id: "agent", labelKey: "agents.custom.iconAgent" },
  { id: "sparkles", labelKey: "agents.custom.iconSparkles" },
  { id: "term", labelKey: "agents.custom.iconTerminal" },
  { id: "code", labelKey: "agents.custom.iconCode" },
  { id: "qwen-code", label: "Qwen" },
  { id: "factory-droid", label: "Droid" },
  { id: "amp-acp", label: "Amp" },
  { id: "auggie", label: "Auggie" },
  { id: "junie", label: "Junie" },
  { id: "mistral-vibe", label: "Vibe" },
  { id: "kilo", label: "Kilo" },
  { id: "traecli", label: "Trae" },
  { id: "minimax-code", label: "MiniMax" },
  { id: "glm-acp-agent", label: "GLM" },
];

/** Parses a space-separated CLI argument string honoring single and double quotes. */
export function parseArgsString(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw.charAt(++i);
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) out.push(cur);
  return out;
}

function formatArgsString(args: readonly string[]): string {
  return args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
}

function slugifyId(raw: string): string {
  let base = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  if (base && !/^[a-z]/.test(base)) base = `acp-${base}`;
  return base.slice(0, 48).replaceAll(/-+$/g, "");
}

function detectInitialPreset(existing?: CustomAcpAgent): LaunchPreset {
  if (!existing) return "local";
  if (existing.distribution.kind === "npx" || existing.command === "npx") return "npx";
  if (existing.distribution.kind === "uvx" || existing.command === "uvx") return "uvx";
  return "local";
}

export interface CustomAcpWizardProps {
  client: HostClient;
  existing?: CustomAcpAgent | null;
  onSaved: (agent: CustomAcpAgent) => void;
  onOpenChat?: (executorId: string) => void;
  close: () => void;
}

function CustomAcpWizardBody({ client, existing, onSaved, onOpenChat, close }: CustomAcpWizardProps) {
  const t = useT();
  const isEdit = Boolean(existing);

  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(isEdit ? 2 : 0);
  const [preset, setPreset] = useState<LaunchPreset>(() => detectInitialPreset(existing ?? undefined));
  const [command, setCommand] = useState(existing?.command ?? "");
  const [argsText, setArgsText] = useState(existing ? formatArgsString(existing.args) : "--acp");
  const [envRows, setEnvRows] = useState<EnvRow[]>(() =>
    existing ? Object.entries(existing.env).map(([key, value], idx) => ({ id: idx + 1, key, value })) : [],
  );
  const [nextEnvId, setNextEnvId] = useState(envRows.length + 1);
  const [loginArgsText, setLoginArgsText] = useState(existing?.loginArgs ? formatArgsString(existing.loginArgs) : "");
  const [apiKeyEnvVar, setApiKeyEnvVar] = useState(existing?.apiKeyEnvVar ?? "");

  const [name, setName] = useState(existing?.name ?? "");
  const [id, setId] = useState(existing?.id ?? "");
  const [idTouched, setIdTouched] = useState(Boolean(existing));
  const [tagline, setTagline] = useState(existing?.tagline ?? "");
  const [homepage, setHomepage] = useState(existing?.homepage ?? "");
  const [docsUrl, setDocsUrl] = useState(existing?.docsUrl ?? "");
  const [tagsText, setTagsText] = useState(existing?.tags?.length ? existing.tags.join(", ") : "");
  const [icon, setIcon] = useState<string | null>(existing?.icon ?? null);
  const [authTopology, setAuthTopology] = useState<"single-account" | "multi-provider">(
    existing?.authTopology ?? "multi-provider",
  );
  const [isolateHome, setIsolateHome] = useState(existing?.isolateHome ?? false);
  const [modelCatalog, setModelCatalog] = useState(existing?.modelCatalog ?? true);
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [modeReadOnly, setModeReadOnly] = useState(existing?.permissions?.modes?.["read-only"] ?? "");
  const [modeAsk, setModeAsk] = useState(existing?.permissions?.modes?.ask ?? "");
  const [modeAuto, setModeAuto] = useState(existing?.permissions?.modes?.auto ?? "");
  const [modeFull, setModeFull] = useState(existing?.permissions?.modes?.full ?? "");
  const [launchArgsReadOnly, setLaunchArgsReadOnly] = useState(
    existing?.permissions?.launchArgs?.["read-only"]
      ? formatArgsString(existing.permissions.launchArgs["read-only"])
      : "",
  );
  const [launchArgsAsk, setLaunchArgsAsk] = useState(
    existing?.permissions?.launchArgs?.ask ? formatArgsString(existing.permissions.launchArgs.ask) : "",
  );
  const [launchArgsAuto, setLaunchArgsAuto] = useState(
    existing?.permissions?.launchArgs?.auto ? formatArgsString(existing.permissions.launchArgs.auto) : "",
  );
  const [launchArgsFull, setLaunchArgsFull] = useState(
    existing?.permissions?.launchArgs?.full ? formatArgsString(existing.permissions.launchArgs.full) : "",
  );
  const [nativeModes, setNativeModes] = useState<PermissionMode[]>(() =>
    existing?.permissions?.nativeModes ? [...existing.permissions.nativeModes] : [],
  );

  const [testing, setTesting] = useState(false);
  const [probe, setProbe] = useState<CustomAcpProbeResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [savedAgent, setSavedAgent] = useState<CustomAcpAgent | null>(null);

  const parsedArgs = useMemo(() => parseArgsString(argsText), [argsText]);
  const parsedLoginArgs = useMemo(() => parseArgsString(loginArgsText), [loginArgsText]);
  const envRecord = useMemo(() => {
    const out: Record<string, string> = {};
    for (const row of envRows) {
      const k = row.key.trim();
      if (k && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) {
        out[k] = row.value;
      }
    }
    return out;
  }, [envRows]);

  const effectiveId = isEdit && existing ? existing.id : id.trim() || slugifyId(name || command);
  const idValid = CustomAcpAgentId.safeParse(effectiveId).success;

  const steps = useMemo(
    () => [
      { id: "launch", label: t("agents.custom.stepLaunch") },
      { id: "identity", label: t("agents.custom.stepIdentity") },
      { id: "verify", label: t("agents.custom.stepVerify") },
    ],
    [t],
  );

  const applyPreset = (next: LaunchPreset) => {
    setPreset(next);
    setProbe(null);
    if (isEdit) return;
    if (next === "npx") {
      setCommand("npx");
      setArgsText("-y @scope/acp-agent --acp");
    } else if (next === "uvx") {
      setCommand("uvx");
      setArgsText("my-acp-agent acp");
    } else {
      if (command === "npx" || command === "uvx") setCommand("");
      setArgsText("--acp");
    }
  };

  const goStep = (next: number) => {
    setErr(null);
    setStep(next);
    setHighest((h) => Math.max(h, next));
  };

  const handleNext = () => {
    setErr(null);
    if (step === 0) {
      if (!command.trim()) {
        setErr(t("agents.custom.errCommandRequired"));
        return;
      }
      if (!name.trim()) {
        const inferred =
          command.trim() === "npx" || command.trim() === "uvx"
            ? (parsedArgs.find((a) => !a.startsWith("-")) ?? command.trim())
                .replace(/^@[^/]+\//, "")
                .replace(/@[^@]+$/, "")
            : (command.trim().split(/[/\\]/).pop() ?? command.trim());
        const pretty = inferred
          .split(/[-_]+/)
          .filter(Boolean)
          .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
          .join(" ");
        if (pretty) setName(pretty);
        if (!idTouched) setId(slugifyId(inferred));
      }
      goStep(1);
      return;
    }
    if (step === 1) {
      if (!name.trim()) {
        setErr(t("agents.custom.errNameRequired"));
        return;
      }
      if (!idValid) {
        setErr(t("agents.custom.errIdInvalid"));
        return;
      }
      goStep(2);
      return;
    }
  };

  const runHandshakeTest = async () => {
    if (!client.customAgents || testing) return;
    setTesting(true);
    setErr(null);
    try {
      const result = await client.customAgents.test({
        command: command.trim(),
        args: parsedArgs,
        env: envRecord,
      });
      setProbe(result);
      if (result.ok && !isEdit && !name.trim() && (result.agentTitle || result.agentName)) {
        setName(result.agentTitle || result.agentName || "");
      }
    } catch (error) {
      setErr(formatUserError(error, t));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!client.customAgents || saving) return;
    setErr(null);
    if (!command.trim()) {
      setErr(t("agents.custom.errCommandRequired"));
      return;
    }
    if (!name.trim()) {
      setErr(t("agents.custom.errNameRequired"));
      return;
    }
    if (!idValid) {
      setErr(t("agents.custom.errIdInvalid"));
      return;
    }
    setSaving(true);
    try {
      const parsedLaunchReadOnly = parseArgsString(launchArgsReadOnly);
      const parsedLaunchAsk = parseArgsString(launchArgsAsk);
      const parsedLaunchAuto = parseArgsString(launchArgsAuto);
      const parsedLaunchFull = parseArgsString(launchArgsFull);
      const hasModes = Boolean(modeReadOnly.trim() || modeAsk.trim() || modeAuto.trim() || modeFull.trim());
      const hasLaunchArgs = Boolean(
        parsedLaunchReadOnly.length || parsedLaunchAsk.length || parsedLaunchAuto.length || parsedLaunchFull.length,
      );
      const hasNativeModes = nativeModes.length > 0;
      const permissionsObj: CustomAcpPermissionConfig | undefined =
        hasModes || hasLaunchArgs || hasNativeModes
          ? {
              ...(hasModes
                ? {
                    modes: {
                      ...(modeReadOnly.trim() ? { "read-only": modeReadOnly.trim() } : {}),
                      ...(modeAsk.trim() ? { ask: modeAsk.trim() } : {}),
                      ...(modeAuto.trim() ? { auto: modeAuto.trim() } : {}),
                      ...(modeFull.trim() ? { full: modeFull.trim() } : {}),
                    },
                  }
                : {}),
              ...(hasLaunchArgs
                ? {
                    launchArgs: {
                      ...(parsedLaunchReadOnly.length ? { "read-only": parsedLaunchReadOnly } : {}),
                      ...(parsedLaunchAsk.length ? { ask: parsedLaunchAsk } : {}),
                      ...(parsedLaunchAuto.length ? { auto: parsedLaunchAuto } : {}),
                      ...(parsedLaunchFull.length ? { full: parsedLaunchFull } : {}),
                    },
                  }
                : {}),
              ...(hasNativeModes ? { nativeModes } : {}),
            }
          : undefined;
      const cleanHomepage = homepage.trim() && /^https?:\/\//i.test(homepage.trim()) ? homepage.trim() : null;
      const cleanDocsUrl = docsUrl.trim() && /^https?:\/\//i.test(docsUrl.trim()) ? docsUrl.trim() : null;
      const parsedTags = parseTagsString(tagsText);
      const cleanApiKeyVar =
        apiKeyEnvVar.trim() && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(apiKeyEnvVar.trim()) ? apiKeyEnvVar.trim() : null;

      let saved: CustomAcpAgent;
      if (isEdit && existing) {
        const patch: CustomAcpAgentUpdateInput = {
          name: name.trim(),
          tagline: tagline.trim(),
          command: command.trim(),
          args: parsedArgs,
          env: envRecord,
          icon,
          homepage: cleanHomepage,
          docsUrl: cleanDocsUrl,
          loginArgs: parsedLoginArgs.length > 0 ? parsedLoginArgs : null,
          apiKeyEnvVar: cleanApiKeyVar,
          authTopology,
          modelCatalog,
          isolateHome,
          enabled,
          tags: parsedTags.length > 0 ? parsedTags : ["ACP", "Custom"],
          // Explicitly send `{}` when cleared so Host update replaces any previously persisted permissions.
          permissions: permissionsObj ?? {},
        };
        saved = await client.customAgents.update(existing.id, patch);
      } else {
        const payload: CustomAcpAgentCreateInput = {
          id: effectiveId,
          name: name.trim(),
          tagline: tagline.trim(),
          command: command.trim(),
          args: parsedArgs,
          env: envRecord,
          icon,
          homepage: cleanHomepage,
          docsUrl: cleanDocsUrl,
          loginArgs: parsedLoginArgs.length > 0 ? parsedLoginArgs : null,
          apiKeyEnvVar: cleanApiKeyVar,
          authTopology,
          modelCatalog,
          isolateHome,
          enabled,
          ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
          ...(permissionsObj ? { permissions: permissionsObj } : {}),
        };
        saved = await client.customAgents.create(payload);
      }
      setSavedAgent(saved);
      onSaved(saved);
    } catch (error) {
      setErr(formatUserError(error, t));
    } finally {
      setSaving(false);
    }
  };

  if (savedAgent) {
    return (
      <div className="wiz-form">
        <WizardDone
          title={t("agents.custom.doneTitle", { name: savedAgent.name })}
          sub={t("agents.custom.doneDesc")}
          detail={
            <WizardFacts
              items={[
                { label: t("agents.custom.idLabel"), value: savedAgent.id, mono: true },
                {
                  label: t("agents.custom.commandLabel"),
                  value: [savedAgent.command, ...savedAgent.args].join(" "),
                  mono: true,
                },
              ]}
            />
          }
          actions={
            <>
              {onOpenChat ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    close();
                    onOpenChat(savedAgent.id);
                  }}
                >
                  {t("agents.custom.doneChat")}
                </button>
              ) : null}
              <button type="button" className="btn" onClick={close}>
                {t("agents.custom.doneClose")}
              </button>
            </>
          }
        />
      </div>
    );
  }

  return (
    <form
      className="wiz-form ag-custom-wiz"
      onSubmit={(e) => {
        e.preventDefault();
        if (step < 2) handleNext();
        else void handleSave();
      }}
    >
      <WizardRail steps={steps} current={step} highest={highest} onSelect={goStep} disabled={saving} />

      {step === 0 ? (
        <WizardStep stepKey="launch">
          <WizardHead title={t("agents.custom.launchTitle")} sub={t("agents.custom.launchDesc")} />
          {!isEdit ? (
            <WizardOptionGroup mode="radio" layout="grid" cls="ag-wiz-presets-3" label={t("agents.custom.launchTitle")}>
              <WizardOptionCard
                selected={preset === "local"}
                onSelect={() => applyPreset("local")}
                icon="term"
                title={t("agents.custom.presetLocalTitle")}
                description={t("agents.custom.presetLocalDesc")}
                compact
              />
              <WizardOptionCard
                selected={preset === "npx"}
                onSelect={() => applyPreset("npx")}
                icon="code"
                title={t("agents.custom.presetNpxTitle")}
                description={t("agents.custom.presetNpxDesc")}
                compact
              />
              <WizardOptionCard
                selected={preset === "uvx"}
                onSelect={() => applyPreset("uvx")}
                icon="sparkles"
                title={t("agents.custom.presetUvxTitle")}
                description={t("agents.custom.presetUvxDesc")}
                compact
              />
            </WizardOptionGroup>
          ) : null}

          <WizardSection>
            <div className="ag-wiz-field">
              <label htmlFor="custom-acp-cmd">{t("agents.custom.commandLabel")}</label>
              <input
                id="custom-acp-cmd"
                className="input mono"
                value={command}
                placeholder={t("agents.custom.commandPlaceholder")}
                onChange={(e) => {
                  setCommand(e.target.value);
                  setProbe(null);
                }}
              />
            </div>
            <div className="ag-wiz-field">
              <label htmlFor="custom-acp-args">{t("agents.custom.argsLabel")}</label>
              <input
                id="custom-acp-args"
                className="input mono"
                value={argsText}
                placeholder={t("agents.custom.argsPlaceholder")}
                onChange={(e) => {
                  setArgsText(e.target.value);
                  setProbe(null);
                }}
              />
              <small className="ag-wiz-hint">{t("agents.custom.argsHint")}</small>
            </div>
          </WizardSection>

          <WizardSection
            title={t("agents.custom.envLabel")}
            aside={
              <button
                type="button"
                className="btn xs"
                onClick={() => {
                  setEnvRows((rows) => [...rows, { id: nextEnvId, key: "", value: "" }]);
                  setNextEnvId((n) => n + 1);
                }}
              >
                <Icon name="plus" cls="xs" />
                {t("agents.custom.envAdd")}
              </button>
            }
          >
            {envRows.length > 0 ? (
              <div className="ag-env-list">
                {envRows.map((row) => (
                  <div className="acct-header-row" key={row.id}>
                    <input
                      className="input mono"
                      value={row.key}
                      placeholder={t("agents.custom.envKeyPlaceholder")}
                      onChange={(e) =>
                        setEnvRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)))
                      }
                    />
                    <input
                      className="input mono"
                      type={/(?:KEY|TOKEN|SECRET|PASSWORD)/i.test(row.key) ? "password" : "text"}
                      value={row.value}
                      placeholder={t("agents.custom.envValuePlaceholder")}
                      onChange={(e) =>
                        setEnvRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)))
                      }
                    />
                    <button
                      type="button"
                      className="ibtn xs"
                      aria-label={t("common.delete")}
                      onClick={() => setEnvRows((prev) => prev.filter((r) => r.id !== row.id))}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="ag-wiz-row-2">
              <div className="ag-wiz-field">
                <label htmlFor="custom-acp-login">{t("agents.custom.loginArgsLabel")}</label>
                <input
                  id="custom-acp-login"
                  className="input mono"
                  value={loginArgsText}
                  placeholder={t("agents.custom.loginArgsPlaceholder")}
                  onChange={(e) => setLoginArgsText(e.target.value)}
                />
              </div>
              <div className="ag-wiz-field">
                <label htmlFor="custom-acp-keyvar">{t("agents.custom.apiKeyEnvLabel")}</label>
                <input
                  id="custom-acp-keyvar"
                  className="input mono"
                  value={apiKeyEnvVar}
                  placeholder={t("agents.custom.apiKeyEnvPlaceholder")}
                  onChange={(e) => setApiKeyEnvVar(e.target.value)}
                />
              </div>
            </div>
          </WizardSection>
        </WizardStep>
      ) : null}

      {step === 1 ? (
        <WizardStep stepKey="identity">
          <WizardHead title={t("agents.custom.identityTitle")} sub={t("agents.custom.identityDesc")} />
          <WizardSection>
            <div className="ag-wiz-row-2">
              <div className="ag-wiz-field">
                <label htmlFor="custom-acp-name">{t("agents.custom.nameLabel")}</label>
                <input
                  id="custom-acp-name"
                  className="input"
                  value={name}
                  placeholder={t("agents.custom.namePlaceholder")}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setName(nextName);
                    if (!idTouched && !isEdit) setId(slugifyId(nextName));
                  }}
                />
              </div>
              <div className="ag-wiz-field">
                <label htmlFor="custom-acp-id">{t("agents.custom.idLabel")}</label>
                <input
                  id="custom-acp-id"
                  className="input mono"
                  value={effectiveId}
                  disabled={isEdit}
                  placeholder={t("agents.custom.idPlaceholder")}
                  onChange={(e) => {
                    setIdTouched(true);
                    setId(e.target.value.toLowerCase());
                  }}
                />
              </div>
            </div>
            {!isEdit ? <small className="ag-wiz-hint">{t("agents.custom.idHint")}</small> : null}
          </WizardSection>

          <WizardSection title={t("agents.custom.iconLabel")}>
            <fieldset className="ag-icon-grid" aria-label={t("agents.custom.iconLabel")}>
              {ICON_CHOICES.map((choice) => {
                const selected = icon === choice.id;
                return (
                  <button
                    key={choice.id ?? "auto"}
                    type="button"
                    className={`ag-icon-tile${selected ? " is-on" : ""}`}
                    aria-pressed={selected}
                    onClick={() => setIcon(choice.id)}
                  >
                    <span className="set-logo" style={{ width: 22, height: 22 }}>
                      <ExecLogo executor={choice.id ?? effectiveId} icon={choice.id} />
                    </span>
                    <span>{choice.labelKey ? t(choice.labelKey) : choice.label}</span>
                  </button>
                );
              })}
            </fieldset>
          </WizardSection>

          <WizardOptionGroup mode="radio" layout="grid" label={t("agents.custom.authTopologyLabel")}>
            <WizardOptionCard
              selected={authTopology === "multi-provider"}
              onSelect={() => setAuthTopology("multi-provider")}
              icon="server"
              title={t("agents.custom.authMulti")}
              description={t("agents.custom.authMultiDesc")}
              compact
            />
            <WizardOptionCard
              selected={authTopology === "single-account"}
              onSelect={() => setAuthTopology("single-account")}
              icon="key"
              title={t("agents.custom.authSingle")}
              description={t("agents.custom.authSingleDesc")}
              compact
            />
          </WizardOptionGroup>

          <Disclosure variant="section" className="set-disc-standalone" summary={t("agents.store.advanced")}>
            <div style={{ display: "grid", gap: 12, padding: 12 }}>
              <div className="ag-wiz-field">
                <label htmlFor="custom-acp-tagline">{t("agents.custom.taglineLabel")}</label>
                <input
                  id="custom-acp-tagline"
                  className="input"
                  value={tagline}
                  placeholder={t("agents.custom.taglinePlaceholder")}
                  onChange={(e) => setTagline(e.target.value)}
                />
              </div>
              <div className="ag-wiz-row-2">
                <div className="ag-wiz-field">
                  <label htmlFor="custom-acp-home">{t("agents.custom.homepageLabel")}</label>
                  <input
                    id="custom-acp-home"
                    className="input"
                    type="url"
                    value={homepage}
                    placeholder="https://..."
                    onChange={(e) => setHomepage(e.target.value)}
                  />
                </div>
                <div className="ag-wiz-field">
                  <label htmlFor="custom-acp-docs">{t("agents.custom.docsUrlLabel")}</label>
                  <input
                    id="custom-acp-docs"
                    className="input"
                    type="url"
                    value={docsUrl}
                    placeholder="https://..."
                    onChange={(e) => setDocsUrl(e.target.value)}
                  />
                </div>
              </div>
              <div className="ag-wiz-field">
                <label htmlFor="custom-acp-tags">{t("agents.custom.tagsLabel")}</label>
                <input
                  id="custom-acp-tags"
                  className="input"
                  value={tagsText}
                  placeholder={t("agents.custom.tagsPlaceholder")}
                  onChange={(e) => setTagsText(e.target.value)}
                />
                <small className="ag-wiz-hint">{t("agents.custom.tagsHint")}</small>
              </div>

              <WizardToggleList>
                <WizardToggleRow
                  checked={enabled}
                  onChange={setEnabled}
                  title={t("agents.custom.enabledLabel")}
                  description={t("agents.custom.enabledDesc")}
                />
                <WizardToggleRow
                  checked={isolateHome}
                  onChange={setIsolateHome}
                  title={t("agents.custom.isolateHomeLabel")}
                  description={t("agents.custom.isolateHomeDesc")}
                />
                <WizardToggleRow
                  checked={modelCatalog}
                  onChange={setModelCatalog}
                  title={t("agents.custom.modelCatalogLabel")}
                  description={t("agents.custom.modelCatalogDesc")}
                />
              </WizardToggleList>

              <WizardSection title={t("agents.custom.modesTitle")}>
                <small className="ag-wiz-hint">{t("agents.custom.modesDesc")}</small>
                <div className="ag-wiz-row-2">
                  <div className="ag-wiz-field">
                    <label htmlFor="custom-acp-mode-readonly">{t("perm.read-only")}</label>
                    <input
                      id="custom-acp-mode-readonly"
                      className="input mono"
                      value={modeReadOnly}
                      placeholder="plan"
                      onChange={(e) => setModeReadOnly(e.target.value)}
                    />
                  </div>
                  <div className="ag-wiz-field">
                    <label htmlFor="custom-acp-mode-ask">{t("perm.ask")}</label>
                    <input
                      id="custom-acp-mode-ask"
                      className="input mono"
                      value={modeAsk}
                      placeholder="default"
                      onChange={(e) => setModeAsk(e.target.value)}
                    />
                  </div>
                  <div className="ag-wiz-field">
                    <label htmlFor="custom-acp-mode-auto">{t("perm.auto")}</label>
                    <input
                      id="custom-acp-mode-auto"
                      className="input mono"
                      value={modeAuto}
                      placeholder="auto"
                      onChange={(e) => setModeAuto(e.target.value)}
                    />
                  </div>
                  <div className="ag-wiz-field">
                    <label htmlFor="custom-acp-mode-full">{t("perm.full")}</label>
                    <input
                      id="custom-acp-mode-full"
                      className="input mono"
                      value={modeFull}
                      placeholder="yolo"
                      onChange={(e) => setModeFull(e.target.value)}
                    />
                  </div>
                </div>
                <div className="ag-wiz-field" style={{ marginTop: 8 }}>
                  <span className="field-l">{t("agents.custom.nativeModesLabel")}</span>
                  <small className="ag-wiz-hint">{t("agents.custom.nativeModesDesc")}</small>
                  <fieldset className="ag-cats" aria-label={t("agents.custom.nativeModesLabel")}>
                    {PERMISSION_MODES.map((mode) => {
                      const active = nativeModes.includes(mode);
                      return (
                        <button
                          key={mode}
                          type="button"
                          className="ag-cat"
                          aria-pressed={active}
                          onClick={() =>
                            setNativeModes((prev) =>
                              prev.includes(mode) ? prev.filter((m) => m !== mode) : [...prev, mode],
                            )
                          }
                        >
                          {t(`perm.${mode}` as MessageKey)}
                        </button>
                      );
                    })}
                  </fieldset>
                </div>
                <div className="ag-wiz-field" style={{ marginTop: 8 }}>
                  <span className="field-l">{t("agents.custom.launchArgsTitle")}</span>
                  <small className="ag-wiz-hint">{t("agents.custom.launchArgsDesc")}</small>
                  <div className="ag-wiz-row-2">
                    <div className="ag-wiz-field">
                      <label htmlFor="custom-acp-launch-readonly">{t("perm.read-only")}</label>
                      <input
                        id="custom-acp-launch-readonly"
                        className="input mono"
                        value={launchArgsReadOnly}
                        placeholder="--read-only"
                        onChange={(e) => setLaunchArgsReadOnly(e.target.value)}
                      />
                    </div>
                    <div className="ag-wiz-field">
                      <label htmlFor="custom-acp-launch-ask">{t("perm.ask")}</label>
                      <input
                        id="custom-acp-launch-ask"
                        className="input mono"
                        value={launchArgsAsk}
                        placeholder="--ask"
                        onChange={(e) => setLaunchArgsAsk(e.target.value)}
                      />
                    </div>
                    <div className="ag-wiz-field">
                      <label htmlFor="custom-acp-launch-auto">{t("perm.auto")}</label>
                      <input
                        id="custom-acp-launch-auto"
                        className="input mono"
                        value={launchArgsAuto}
                        placeholder="--auto"
                        onChange={(e) => setLaunchArgsAuto(e.target.value)}
                      />
                    </div>
                    <div className="ag-wiz-field">
                      <label htmlFor="custom-acp-launch-full">{t("perm.full")}</label>
                      <input
                        id="custom-acp-launch-full"
                        className="input mono"
                        value={launchArgsFull}
                        placeholder="--yolo"
                        onChange={(e) => setLaunchArgsFull(e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              </WizardSection>
            </div>
          </Disclosure>
        </WizardStep>
      ) : null}

      {step === 2 ? (
        <WizardStep stepKey="verify">
          <WizardHead title={t("agents.custom.verifyTitle")} sub={t("agents.custom.verifyDesc")} />
          <WizardFacts
            items={[
              { label: t("agents.custom.nameLabel"), value: name.trim() },
              { label: t("agents.custom.idLabel"), value: effectiveId, mono: true },
              {
                label: t("agents.custom.commandLabel"),
                value: [command.trim(), ...parsedArgs].join(" "),
                mono: true,
              },
              ...(Object.keys(envRecord).length > 0
                ? [{ label: t("agents.custom.envLabel"), value: Object.keys(envRecord).join(", "), mono: true }]
                : []),
            ]}
          />

          <div className={`ag-probe-box${probe ? (probe.ok ? " is-ok" : " is-err") : ""}`}>
            <div className="ag-probe-head">
              <div className="ag-probe-copy">
                <b>
                  {probe
                    ? probe.ok
                      ? t("agents.custom.testOk", { ms: probe.durationMs })
                      : t("agents.custom.testFailed")
                    : t("agents.custom.testBtn")}
                </b>
                <small>
                  {probe?.ok
                    ? t("agents.custom.testMeta", {
                        proto: probe.protocolVersion ?? 1,
                        agent: probe.agentTitle || probe.agentName || command.trim(),
                        ver: probe.version ? ` v${probe.version}` : "",
                      })
                    : probe?.error
                      ? probe.error
                      : t("agents.custom.testHint")}
                </small>
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={testing || saving}
                onClick={() => void runHandshakeTest()}
              >
                <Icon name="reload" cls="xs" />
                {testing ? t("agents.custom.testing") : t("agents.custom.testBtn")}
              </button>
            </div>
            {probe?.ok && probe.capabilities ? (
              <div style={{ marginTop: 10 }}>
                <small className="ag-wiz-hint">{t("agents.custom.testCapsLabel")}</small>
                <div className="ag-reg-badges" style={{ marginTop: 5 }}>
                  {PROBE_CAPS.filter(([k]) => Boolean(probe.capabilities?.[k])).map(([k, labelKey]) => (
                    <span key={k} className="ag-reg-tag is-added">
                      <Icon name="check" cls="xs" />
                      {t(labelKey)}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            {probe?.ok && probe.authMethods.length > 0 ? (
              <div style={{ marginTop: 10 }}>
                <small className="ag-wiz-hint">{t("agents.custom.testAuthMethodsLabel")}</small>
                <div className="ag-reg-badges" style={{ marginTop: 5 }}>
                  {probe.authMethods.map((method) => (
                    <span key={method.id} className="ag-reg-tag">
                      {method.label || method.id}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            {probe && !probe.ok && probe.stderrTail ? (
              <pre className="ag-log-box" style={{ marginTop: 8 }}>
                {probe.stderrTail}
              </pre>
            ) : null}
          </div>
        </WizardStep>
      ) : null}

      {err ? (
        <div className="notice err" role="alert" style={{ marginTop: 10 }}>
          <Icon name="info" cls="sm" />
          <span>{err}</span>
        </div>
      ) : null}

      <WizardFooter
        onBack={step > 0 ? () => goStep(step - 1) : undefined}
        backDisabled={saving}
        onCancel={close}
        cancelDisabled={saving}
        primaryLabel={
          step < 2
            ? t("wizard.next")
            : saving
              ? t("agents.custom.saving")
              : isEdit
                ? t("agents.custom.saveChanges")
                : t("agents.custom.save")
        }
        primaryArrow={step < 2}
        primaryDisabled={saving}
      />
    </form>
  );
}

export function openCustomAcpWizard(api: ShellApi, options: Omit<CustomAcpWizardProps, "close">): void {
  api.overlays.dialog((close) => <CustomAcpWizardBody {...options} close={close} />, {
    title: options.existing ? api.t("agents.custom.dialogEdit") : api.t("agents.custom.dialogCreate"),
    cls: "wiz wide",
    sticky: true,
  });
}
