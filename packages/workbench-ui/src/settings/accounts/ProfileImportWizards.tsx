// Guided multi-account local discovery & safe OAuth RT / setup-token import wizards (.dlg.wiz).
import type { AgentProfilesClient } from "@ramulus/client";
import type {
  AgentProfile,
  DiscoveredAccountCandidate,
  ImportSupportedExecutor,
  ProfileImportPreviewResponse,
  ProfileImportResult,
} from "@ramulus/core";
import { formatDateTime } from "@ramulus/i18n/runtime";
import { type ChangeEvent, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import type { ShellApi } from "../../shell/api.ts";
import {
  WizardDone,
  type WizardFactItem,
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

const IMPORT_EXECUTORS: readonly { id: ImportSupportedExecutor; label: string }[] = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude Code" },
  { id: "agy", label: "Antigravity" },
];

export function isImportSupportedExecutor(id: string): id is ImportSupportedExecutor {
  return id === "codex" || id === "claude" || id === "agy";
}

function formatDetectedFormat(format: ProfileImportPreviewResponse["detectedFormat"]): string {
  switch (format) {
    case "codex_auth_json":
      return "Codex OAuth (auth.json / RT)";
    case "claude_oauth_json":
      return "Claude OAuth (.credentials.json / cswap)";
    case "claude_setup_token":
      return "Claude Setup Token (sk-ant-oat…)";
    case "agy_oauth_json":
      return "Antigravity Google OAuth";
    default:
      return format;
  }
}

export function DiscoverAccountsWizardBody({
  candidates,
  profilesClient,
  onAdopted,
  close,
}: {
  candidates: readonly DiscoveredAccountCandidate[];
  profilesClient: AgentProfilesClient;
  onAdopted?: (() => void) | undefined;
  close: () => void;
}) {
  const t = useT();
  const selectable = useMemo(() => candidates.filter((c) => !c.alreadyManagedProfileId), [candidates]);
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    selectable.filter((c) => c.hasRefreshToken || c.sourceKind === "agy_current_keychain").map((c) => c.id),
  );
  const [modeById, setModeById] = useState<Record<string, "external" | "managed">>(() => {
    const init: Record<string, "external" | "managed"> = {};
    for (const c of candidates) init[c.id] = c.recommendedMode;
    return init;
  });
  const [allowKeychain, setAllowKeychain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<ProfileImportResult[] | null>(null);

  const selectedCandidates = useMemo(
    () => candidates.filter((c) => selectedIds.includes(c.id)),
    [candidates, selectedIds],
  );
  const needsKeychainConsent = selectedCandidates.some((c) => c.sourceKind === "agy_current_keychain");
  const hasRtShareRisk = selectedCandidates.some(
    (c) =>
      c.warnings.includes("single_use_rt_shared") ||
      (c.sourceKind === "external_dir" && (modeById[c.id] ?? c.recommendedMode) === "managed"),
  );

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleAdopt = async () => {
    if (selectedCandidates.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    const adopted: ProfileImportResult[] = [];
    const errors: string[] = [];
    try {
      for (const cand of selectedCandidates) {
        try {
          const res = await profilesClient.import({
            kind: "discovered",
            candidateId: cand.id,
            mode: modeById[cand.id] ?? cand.recommendedMode,
            name: cand.suggestedName,
            forceOverwrite: false,
            allowKeychainRead: cand.sourceKind === "agy_current_keychain" ? allowKeychain : false,
            cloneBaseConfig: true,
            skipProbe: false,
          });
          adopted.push(res);
        } catch (err) {
          errors.push(`${cand.suggestedName}: ${formatUserError(err, t)}`);
        }
      }
      if (adopted.length > 0) {
        onAdopted?.();
        setResults(adopted);
      }
      if (errors.length > 0) {
        setError(errors.join(" · "));
      }
    } finally {
      setBusy(false);
    }
  };

  if (results) {
    return (
      <WizardStep stepKey="done">
        <WizardDone
          icon="check"
          title={t("accounts.discoverDoneTitle", { count: results.length })}
          sub={t("accounts.discoverDoneSub")}
          detail={
            <div className="acct-import-results">
              {results.map((r) => (
                <div className="acct-import-result-row" key={r.profile.id}>
                  <span className="set-logo" style={{ width: 20, height: 20 }}>
                    <ExecLogo executor={r.profile.executor} />
                  </span>
                  <b>{r.profile.name}</b>
                  <span className="set-sub">
                    {r.probe.account?.email ?? r.probe.account?.displayName ?? r.profile.sourceHint ?? ""}
                  </span>
                  <span className={`set-status ${r.probe.state === "authenticated" ? "ok" : "att"}`}>
                    {r.probe.state === "authenticated" ? t("set.agents.ready") : t("accounts.profileProbe")}
                  </span>
                </div>
              ))}
              {error ? (
                <div className="notice err" role="alert" style={{ marginTop: 8 }}>
                  <Icon name="info" cls="sm" />
                  <span>{error}</span>
                </div>
              ) : null}
            </div>
          }
          actions={
            <button type="button" className="btn primary" onClick={close}>
              {t("common.close")}
            </button>
          }
        />
      </WizardStep>
    );
  }

  return (
    <WizardStep stepKey="select">
      <WizardHead
        title={
          selectable.length > 0
            ? t("accounts.discoverBannerTitle", { count: selectable.length })
            : t("accounts.discoverBtn")
        }
        sub={t("accounts.discoverSub")}
      />
      {candidates.length === 0 ? (
        <div className="notice" style={{ marginTop: 8 }}>
          <Icon name="info" cls="sm" />
          <span>{t("accounts.discoverEmpty")}</span>
        </div>
      ) : (
        <WizardOptionGroup mode="check" label={t("accounts.discoverTitle")}>
          {candidates.map((cand) => {
            const managedAlready = Boolean(cand.alreadyManagedProfileId);
            const selected = selectedIds.includes(cand.id);
            const mode = modeById[cand.id] ?? cand.recommendedMode;
            const subParts = [cand.email, cand.plan, cand.pathHint].filter(Boolean);
            return (
              <div key={cand.id} className="acct-disc-item">
                <WizardOptionCard
                  mode="check"
                  selected={selected}
                  disabled={managedAlready || (!cand.hasRefreshToken && cand.sourceKind !== "agy_current_keychain")}
                  leading={
                    <span className="acct-preset-logo">
                      <ExecLogo executor={cand.executor} />
                    </span>
                  }
                  title={cand.suggestedName}
                  description={subParts.join(" · ")}
                  badge={managedAlready ? t("accounts.discoverAlreadyManaged") : (cand.plan ?? undefined)}
                  meta={
                    cand.sourceKind === "external_dir"
                      ? mode === "external"
                        ? t("accounts.discoverModeExternal")
                        : t("accounts.discoverModeManaged")
                      : t("accounts.profileManaged")
                  }
                  onSelect={() => toggleSelect(cand.id)}
                />
                {!managedAlready && selected && cand.sourceKind === "external_dir" ? (
                  <div className="acct-disc-mode-row">
                    <fieldset className="seg sm" aria-label={cand.suggestedName}>
                      <button
                        type="button"
                        className={mode === "external" ? "on" : ""}
                        onClick={() => setModeById((prev) => ({ ...prev, [cand.id]: "external" }))}
                      >
                        {t("accounts.discoverModeExternal")}
                      </button>
                      <button
                        type="button"
                        className={mode === "managed" ? "on" : ""}
                        onClick={() => setModeById((prev) => ({ ...prev, [cand.id]: "managed" }))}
                      >
                        {t("accounts.discoverModeManaged")}
                      </button>
                    </fieldset>
                  </div>
                ) : null}
              </div>
            );
          })}
        </WizardOptionGroup>
      )}

      {needsKeychainConsent ? (
        <WizardToggleList cls="acct-import-toggles">
          <WizardToggleRow
            icon="lock"
            title={t("accounts.discoverKeychainConsent")}
            description={t("accounts.discoverKeychainConsentDesc")}
            checked={allowKeychain}
            onChange={setAllowKeychain}
          />
        </WizardToggleList>
      ) : null}

      {hasRtShareRisk ? (
        <div className="notice warn" style={{ marginTop: 10 }}>
          <Icon name="info" cls="sm" />
          <span>{t("accounts.importWarnSingleUseRt")}</span>
        </div>
      ) : null}

      {error ? (
        <div className="notice err" role="alert" style={{ marginTop: 10 }}>
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      ) : null}

      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryType="button"
        primaryLabel={t("accounts.discoverAdoptAction", { n: selectedCandidates.length })}
        primaryDisabled={busy || selectedCandidates.length === 0 || (needsKeychainConsent && !allowKeychain)}
        onPrimary={() => void handleAdopt()}
      />
    </WizardStep>
  );
}

export function ImportCredentialWizardBody({
  profilesClient,
  existingProfiles,
  initialExecutor,
  initialTargetProfileId,
  initialTargetName,
  onBack,
  onImported,
  close,
}: {
  profilesClient: AgentProfilesClient;
  existingProfiles: readonly AgentProfile[];
  initialExecutor?: ImportSupportedExecutor | undefined;
  initialTargetProfileId?: string | null | undefined;
  initialTargetName?: string | undefined;
  onBack?: (() => void) | undefined;
  onImported?: ((result: ProfileImportResult) => void) | undefined;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [executor, setExecutor] = useState<ImportSupportedExecutor>(initialExecutor ?? "codex");
  const [targetProfileId, setTargetProfileId] = useState<string | null>(initialTargetProfileId ?? null);
  const [rawPayload, setRawPayload] = useState("");
  const [preview, setPreview] = useState<ProfileImportPreviewResponse | null>(null);
  const [profileName, setProfileName] = useState("");
  const [forceOverwrite, setForceOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProfileImportResult | null>(null);

  const managedForExecutor = useMemo(
    () => existingProfiles.filter((p) => p.executor === executor && p.mode === "managed"),
    [existingProfiles, executor],
  );

  const steps = useMemo(
    () => [
      { id: "input", label: t("accounts.importPreviewBtn") },
      { id: "confirm", label: t("accounts.importConfirmBtn") },
    ],
    [t],
  );

  const handleFileChange = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setRawPayload(text);
      setPreview(null);
      setError(null);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      ev.target.value = "";
    }
  };

  const handlePreview = async () => {
    if (!rawPayload.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await profilesClient.previewImport({
        kind: "payload",
        executor,
        format: "auto",
        rawPayload,
        targetProfileId,
      });
      if (!res.ok) {
        setError(res.errorMessage ?? formatUserError(new Error(res.errorCode ?? "Invalid credential"), t));
        return;
      }
      setPreview(res);
      const target = managedForExecutor.find((profile) => profile.id === targetProfileId);
      setProfileName(target?.name ?? initialTargetName ?? res.suggestedName);
      setForceOverwrite(false);
      setStep(1);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    if (!preview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await profilesClient.import({
        kind: "payload",
        executor,
        format: preview.detectedFormat,
        rawPayload,
        name: profileName.trim() || preview.suggestedName,
        targetProfileId,
        forceOverwrite,
        cloneBaseConfig: true,
        skipProbe: false,
      });
      setResult(res);
      setStep(2);
      onImported?.(res);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const previewFacts = useMemo<WizardFactItem[]>(() => {
    if (!preview) return [];
    const items: WizardFactItem[] = [
      { label: t("accounts.importFactFormat"), value: formatDetectedFormat(preview.detectedFormat) },
      {
        label: t("accounts.importFactStorage"),
        value: preview.isSetupToken ? t("accounts.importStorageVault") : t("accounts.importStorageManaged"),
      },
    ];
    const target = managedForExecutor.find((profile) => profile.id === targetProfileId);
    items.push({
      label: t("accounts.importTargetLabel"),
      value: targetProfileId
        ? t("accounts.importTargetUpdate", { name: target?.name ?? initialTargetName ?? targetProfileId })
        : t("accounts.importTargetNew"),
    });
    if (preview.email || preview.displayName) {
      items.push({ label: t("accounts.importFactAccount"), value: preview.email ?? preview.displayName ?? "" });
    }
    if (preview.plan) {
      items.push({ label: t("accounts.importFactPlan"), value: preview.plan });
    }
    if (preview.expiresAt) {
      items.push({
        label: t("accounts.importFactExpires"),
        value: formatDateTime(preview.expiresAt, locale),
        mono: true,
      });
    }
    return items;
  }, [initialTargetName, locale, managedForExecutor, preview, t, targetProfileId]);

  return (
    <>
      {step < 2 ? (
        <WizardRail
          steps={steps}
          current={step}
          highest={preview ? 1 : 0}
          disabled={busy}
          onSelect={(idx) => {
            if (idx === 0) setStep(0);
            if (idx === 1 && preview) setStep(1);
          }}
        />
      ) : null}

      {step === 0 ? (
        <WizardStep stepKey="input">
          <WizardHead title={t("accounts.importStep1Head")} sub={t("accounts.importStep1Sub")} />

          {!initialExecutor ? (
            <WizardSection title={t("accounts.importExecutorLabel")}>
              <WizardOptionGroup mode="radio" layout="grid" label={t("accounts.importExecutorLabel")}>
                {IMPORT_EXECUTORS.map((item) => (
                  <WizardOptionCard
                    key={item.id}
                    compact
                    selected={executor === item.id}
                    leading={
                      <span className="acct-preset-logo">
                        <ExecLogo executor={item.id} />
                      </span>
                    }
                    title={item.label}
                    onSelect={() => {
                      setExecutor(item.id);
                      setTargetProfileId(null);
                      setPreview(null);
                      setError(null);
                    }}
                  />
                ))}
              </WizardOptionGroup>
            </WizardSection>
          ) : null}

          {managedForExecutor.length > 0 && !initialTargetProfileId ? (
            <div className="field">
              <label htmlFor="acct-import-target">{t("accounts.importTargetLabel")}</label>
              <select
                id="acct-import-target"
                className="input"
                value={targetProfileId ?? ""}
                onChange={(e) => {
                  setTargetProfileId(e.target.value || null);
                  setPreview(null);
                }}
              >
                <option value="">{t("accounts.importTargetNew")}</option>
                {managedForExecutor.map((p) => (
                  <option key={p.id} value={p.id}>
                    {t("accounts.importTargetUpdate", { name: p.name })}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div className="field">
            <div className="acct-import-field-head">
              <label htmlFor="acct-import-payload">{t("accounts.importPayloadLabel")}</label>
              <button type="button" className="btn xs ghost" onClick={() => fileInputRef.current?.click()}>
                <Icon name="folder" cls="xs" />
                {t("accounts.importPickFile")}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.txt,application/json,text/plain"
                style={{ display: "none" }}
                onChange={(e) => void handleFileChange(e)}
              />
            </div>
            <textarea
              id="acct-import-payload"
              className="input mono acct-import-textarea"
              rows={5}
              autoComplete="off"
              spellCheck={false}
              value={rawPayload}
              placeholder={t("accounts.importPayloadPlaceholder")}
              onChange={(e) => {
                setRawPayload(e.target.value);
                setPreview(null);
                setError(null);
              }}
            />
          </div>

          {error ? (
            <div className="notice err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}

          <WizardFooter
            onCancel={close}
            cancelDisabled={busy}
            primaryType="button"
            onBack={onBack}
            backDisabled={busy}
            primaryLabel={t("accounts.importPreviewBtn")}
            primaryArrow
            primaryDisabled={busy || !rawPayload.trim()}
            onPrimary={() => void handlePreview()}
          />
        </WizardStep>
      ) : step === 1 && preview ? (
        <WizardStep stepKey="confirm">
          <WizardHead title={t("accounts.importStep2Head")} sub={t("accounts.importStep2Sub")} />
          <WizardFacts items={previewFacts} />

          <div className="field" style={{ marginTop: 12 }}>
            <label htmlFor="acct-import-name">{t("accounts.importProfileName")}</label>
            <input
              id="acct-import-name"
              type="text"
              className="input"
              maxLength={80}
              value={profileName}
              onChange={(e) => setProfileName(e.target.value)}
            />
          </div>

          {preview.warnings.includes("single_use_rt_shared") ? (
            <div className="notice warn" style={{ marginTop: 10 }}>
              <Icon name="info" cls="sm" />
              <span>{t("accounts.importWarnSingleUseRt")}</span>
            </div>
          ) : null}

          {preview.isOlderThanExisting ? (
            <>
              <div className="notice err" role="alert" style={{ marginTop: 10 }}>
                <Icon name="info" cls="sm" />
                <span>{t("accounts.importWarnOlder")}</span>
              </div>
              <WizardToggleList cls="acct-import-toggles">
                <WizardToggleRow
                  icon="lock"
                  title={t("accounts.importForceOverwrite")}
                  description={t("accounts.importForceOverwriteDesc")}
                  checked={forceOverwrite}
                  onChange={setForceOverwrite}
                />
              </WizardToggleList>
            </>
          ) : null}

          {error ? (
            <div className="notice err" role="alert" style={{ marginTop: 10 }}>
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}

          <WizardFooter
            onBack={() => {
              setStep(0);
              setError(null);
            }}
            backDisabled={busy}
            onCancel={close}
            cancelDisabled={busy}
            primaryType="button"
            primaryLabel={t("accounts.importConfirmBtn")}
            primaryDisabled={busy || !profileName.trim() || (preview.isOlderThanExisting && !forceOverwrite)}
            onPrimary={() => void handleImport()}
          />
        </WizardStep>
      ) : result ? (
        <WizardStep stepKey="done">
          <WizardDone
            icon="check"
            title={t("accounts.importDoneTitle")}
            sub={
              result.warnings.includes("verify_deferred")
                ? t("accounts.importDoneDeferred", { name: result.profile.name })
                : t("accounts.importDoneVerified", {
                    name: result.profile.name,
                    account:
                      result.probe.account?.email ??
                      result.probe.account?.displayName ??
                      result.profile.authCredentialHint ??
                      "OK",
                  })
            }
            actions={
              <button type="button" className="btn primary" onClick={close}>
                {t("common.close")}
              </button>
            }
          />
        </WizardStep>
      ) : null}
    </>
  );
}

export function openDiscoverAccountsWizard(
  api: ShellApi,
  opts: {
    title: string;
    candidates: readonly DiscoveredAccountCandidate[];
    profilesClient: AgentProfilesClient;
    onAdopted?: () => void;
  },
): void {
  api.overlays.dialog(
    (close) => (
      <DiscoverAccountsWizardBody
        candidates={opts.candidates}
        profilesClient={opts.profilesClient}
        onAdopted={opts.onAdopted}
        close={close}
      />
    ),
    { title: opts.title, cls: "wiz", sticky: true },
  );
}

export function openImportCredentialWizard(
  api: ShellApi,
  opts: {
    title: string;
    profilesClient: AgentProfilesClient;
    existingProfiles: readonly AgentProfile[];
    initialExecutor?: ImportSupportedExecutor;
    initialTargetProfileId?: string | null;
    onImported?: (result: ProfileImportResult) => void;
  },
): void {
  api.overlays.dialog(
    (close) => (
      <ImportCredentialWizardBody
        profilesClient={opts.profilesClient}
        existingProfiles={opts.existingProfiles}
        initialExecutor={opts.initialExecutor}
        initialTargetProfileId={opts.initialTargetProfileId}
        onImported={opts.onImported}
        close={close}
      />
    ),
    { title: opts.title, cls: "wiz", sticky: true },
  );
}
