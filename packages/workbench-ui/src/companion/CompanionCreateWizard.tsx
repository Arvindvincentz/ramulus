// Guided Companion Creation / Adoption Wizard (.dlg.wiz) with open directory binding & offline recovery banner.
import "./companion-dest-styles.ts";
import { COMPANION_SPECIES, defaultPersonaForSpecies, getCompanionSpecies } from "@ramulus/companion";
import type {
  CompanionAlertPace,
  CompanionAppearance,
  CompanionBackdropPreset,
  ExecutorInfo,
  PermissionMode,
} from "@ramulus/core";
import { DEFAULT_COMPANION_PERMISSION_MODE } from "@ramulus/core";
import { useId, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openPairRemoteHostDialog } from "../settings/host/HostConnections.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { RemoteDirBrowser } from "../ui/RemoteDirBrowser.tsx";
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
} from "../ui/Wizard.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionEmptyEmblem } from "./CompanionEmptyArt.tsx";
import { COMPANION_BACKDROP_PRESETS } from "./companion-backdrop.ts";
import { openCompanionViewTab } from "./keys.ts";
import { useCompanionActions, useCompanionSummary, useCompanionsDirectory, usePatReaction } from "./use-companion.ts";

const PERM_OPTIONS: readonly PermissionMode[] = ["read-only", "ask", "auto", "full"];
const PACE_OPTIONS: readonly CompanionAlertPace[] = ["urgent", "normal", "all"];

type CompanionStarterTemplateId = "ramulus" | "reviewer" | "watcher" | "researcher" | "custom";

interface CompanionStarterTemplate {
  id: CompanionStarterTemplateId;
  speciesId: string;
  colorwayId?: string;
  accessoryId?: string;
  titleKey:
    | "companion.template.ramulus.title"
    | "companion.template.reviewer.title"
    | "companion.template.watcher.title"
    | "companion.template.researcher.title"
    | "companion.template.custom.title";
  descKey:
    | "companion.template.ramulus.desc"
    | "companion.template.reviewer.desc"
    | "companion.template.watcher.desc"
    | "companion.template.researcher.desc"
    | "companion.template.custom.desc";
  paceOverride?: CompanionAlertPace | null;
  ruleKeys?: readonly [
    "companion.template.reviewer.rule1" | "companion.template.watcher.rule1" | "companion.template.researcher.rule1",
    "companion.template.reviewer.rule2" | "companion.template.watcher.rule2" | "companion.template.researcher.rule2",
  ];
}

const COMPANION_STARTER_TEMPLATES: readonly CompanionStarterTemplate[] = [
  {
    id: "ramulus",
    speciesId: "ramulus",
    titleKey: "companion.template.ramulus.title",
    descKey: "companion.template.ramulus.desc",
    paceOverride: null,
  },
  {
    id: "reviewer",
    speciesId: "owl",
    accessoryId: "glasses",
    titleKey: "companion.template.reviewer.title",
    descKey: "companion.template.reviewer.desc",
    paceOverride: "urgent",
    ruleKeys: ["companion.template.reviewer.rule1", "companion.template.reviewer.rule2"],
  },
  {
    id: "watcher",
    speciesId: "otter",
    titleKey: "companion.template.watcher.title",
    descKey: "companion.template.watcher.desc",
    paceOverride: "normal",
    ruleKeys: ["companion.template.watcher.rule1", "companion.template.watcher.rule2"],
  },
  {
    id: "researcher",
    speciesId: "fox",
    titleKey: "companion.template.researcher.title",
    descKey: "companion.template.researcher.desc",
    paceOverride: "normal",
    ruleKeys: ["companion.template.researcher.rule1", "companion.template.researcher.rule2"],
  },
  {
    id: "custom",
    speciesId: "cat",
    titleKey: "companion.template.custom.title",
    descKey: "companion.template.custom.desc",
  },
];

function slugifyName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `companion-${Math.random().toString(36).slice(2, 6)}`;
}

export function CompanionOfflineBanner({ message, className = "" }: { message: string; className?: string }) {
  const api = useShell();
  const t = useT();
  const localCtrl = useLocalHostControl();
  const conn = useConnectionOverview();
  const canPairRemote = Boolean(api.platform.remoteHosts);
  const resolvedMessage = conn.phase === "no_host" ? t("companion.empty.noHostHint") : message;
  return (
    <div className={`companion-offline-banner${className ? ` ${className}` : ""}`} role="status">
      <Icon name="info" cls="xs" />
      <span>{resolvedMessage}</span>
      {localCtrl.canStart ? (
        <button
          type="button"
          className="btn xs primary"
          disabled={localCtrl.starting}
          aria-busy={localCtrl.starting || undefined}
          onClick={() => void localCtrl.startNow()}
        >
          {localCtrl.starting ? <span className="spin" /> : <Icon name="play" cls="xs" />}
          <span>{t(localCtrl.starting ? "host.quickStarting" : "host.quickStartShort")}</span>
        </button>
      ) : canPairRemote && (conn.phase === "no_host" || conn.phase === "unauthorized") ? (
        <button type="button" className="btn xs primary" onClick={() => openPairRemoteHostDialog(api)}>
          <Icon name="plus" cls="xs" />
          <span>{t(conn.phase === "unauthorized" ? "conn.repairHost" : "conn.connectHost")}</span>
        </button>
      ) : null}
      <button type="button" className="btn xs ghost" onClick={() => api.openSettings("host")}>
        {t("host.openSettings")}
      </button>
    </div>
  );
}

interface CompanionCreateWizardProps {
  initialHostId?: string | null | undefined;
  initialAppearance?: Partial<CompanionAppearance> | undefined;
  initialName?: string | undefined;
  onCancel: () => void;
  onCreated?: ((companionId: string, hostId: string) => void) | undefined;
}

function CompanionCreateWizard({
  initialHostId,
  initialAppearance,
  initialName,
  onCancel,
  onCreated,
}: CompanionCreateWizardProps) {
  const api = useShell();
  const t = useT();
  const nameInputId = useId();
  const slugInputId = useId();
  const dirInputId = useId();
  const { hostGroups } = useCompanionsDirectory();
  const { locale, executors, readyExecutors, defaultExecutor, defaults } = useCompanionSummary();
  const { createCompanion, selectCompanion, setView } = useCompanionActions();

  const defaultHostId = initialHostId ?? hostGroups.find((g) => g.local)?.hostId ?? hostGroups[0]?.hostId ?? "";
  const [hostId, setHostId] = useState(defaultHostId);
  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdCompanion, setCreatedCompanion] = useState<{
    companionId: string;
    hostId: string;
    name: string;
  } | null>(null);

  const initialSpecies = getCompanionSpecies(initialAppearance?.speciesId ?? "ramulus");
  const [templateId, setTemplateId] = useState<CompanionStarterTemplateId>(
    initialAppearance?.speciesId && initialAppearance.speciesId !== "ramulus" ? "custom" : "ramulus",
  );
  const [speciesId, setSpeciesId] = useState(initialSpecies.id);
  const [colorwayId, setColorwayId] = useState(initialAppearance?.colorwayId ?? initialSpecies.defaultColorwayId);
  const [accessoryId, setAccessoryId] = useState(initialAppearance?.accessoryId ?? initialSpecies.defaultAccessoryId);
  const [backdropPreset, setBackdropPreset] = useState<CompanionBackdropPreset>(
    initialAppearance?.backdropPreset ?? "none",
  );
  const [name, setName] = useState(initialName ?? initialSpecies.defaultPersona[locale].name);
  const [slug, setSlug] = useState("");
  const [dirMode, setDirMode] = useState<"managed" | "custom">("managed");
  const [customPath, setCustomPath] = useState("");
  const [browsingDir, setBrowsingDir] = useState(false);
  const [execMode, setExecMode] = useState<"inherit" | "override">("inherit");
  const [mainExecutor, setMainExecutor] = useState<string>(
    defaults?.mainExecutor ?? defaultExecutor?.id ?? readyExecutors[0]?.id ?? "",
  );
  const [permissionOverride, setPermissionOverride] = useState<PermissionMode | null>(null);
  const [paceOverride, setPaceOverride] = useState<CompanionAlertPace | null>(null);
  const [makePrimary, setMakePrimary] = useState(false);
  const [pinCompanion, setPinCompanion] = useState(false);

  const selectedSpecies = getCompanionSpecies(speciesId);
  const resolvedName = name.trim() || selectedSpecies.defaultPersona[locale].name;
  const resolvedSlug = slug.trim() ? slugifyName(slug) : slugifyName(resolvedName);
  const previewAppearance: CompanionAppearance = {
    speciesId: selectedSpecies.id,
    colorwayId,
    accessoryId,
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
    backdropPreset,
  };
  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(selectedSpecies.id, locale);
  const targetHostGroup = hostGroups.find((g) => g.hostId === hostId) ?? hostGroups[0] ?? null;
  const targetDefaults = useHostTree((s) =>
    targetHostGroup && api.host.directory?.hostState
      ? api.host.directory.hostState(targetHostGroup.hostKey)?.companionDefaults
      : s.companionDefaults,
  );
  const permissionMode = permissionOverride ?? targetDefaults?.permissionMode ?? DEFAULT_COMPANION_PERMISSION_MODE;
  const targetHostLive = targetHostGroup ? targetHostGroup.connection === "live" : false;
  const hasActiveCompanionsOnHost = (targetHostGroup?.companions ?? []).some((p) => p.status !== "archived");
  const willBePrimary = !hasActiveCompanionsOnHost || makePrimary;

  const steps = [
    { id: "identity", label: t("companion.create.stepIdentity") },
    { id: "directory", label: t("companion.create.stepDirectory") },
    { id: "executors", label: t("companion.create.stepExecutors") },
    { id: "review", label: t("companion.create.stepReview") },
  ] as const;

  const goStep = (next: number) => {
    triggerHaptic(api.platform, api.ui, "selection");
    setError(null);
    setStep(next);
    setHighest((h) => Math.max(h, next));
  };

  const pickNativeFolder = async () => {
    if (!api.platform.pickFolder) {
      setBrowsingDir((v) => !v);
      return;
    }
    const picked = await api.platform.pickFolder();
    if (picked) setCustomPath(picked);
  };

  const submitCreate = async () => {
    if (saving) return;
    if (dirMode === "custom" && !customPath.trim()) {
      setError(t("companion.dir.path"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const basePersona = defaultPersonaForSpecies(selectedSpecies.id, locale);
      const selectedTemplate = COMPANION_STARTER_TEMPLATES.find((tpl) => tpl.id === templateId);
      const templateRules = selectedTemplate?.ruleKeys ? selectedTemplate.ruleKeys.map((k) => t(k)) : basePersona.rules;
      const outcome = await createCompanion(
        {
          name: resolvedName,
          slug: resolvedSlug,
          isPrimary: willBePrimary,
          ...(pinCompanion ? { pinned: true } : {}),
          workspacePath: dirMode === "custom" ? customPath.trim() : null,
          appearance: previewAppearance,
          persona: {
            name: resolvedName,
            tone: basePersona.tone,
            greeting: basePersona.greeting.replace(basePersona.name, resolvedName),
            rules: templateRules,
          },
          ...(execMode === "override" && mainExecutor
            ? {
                mainExec: {
                  mode: "override" as const,
                  executor: mainExecutor,
                  model: null,
                  effort: null,
                },
                ...(permissionOverride ? { permissionMode: permissionOverride } : {}),
              }
            : {}),
          ...(paceOverride ? { paceOverride } : {}),
        },
        { hostId: targetHostGroup?.hostId ?? null, silent: true },
      );

      if (outcome.error) {
        triggerHaptic(api.platform, api.ui, "error");
        setError(outcome.error);
        return;
      }

      const result = outcome.receipt?.result as
        | { companionId?: string; hostId?: string; dataEpoch?: string }
        | undefined;
      const newCompanionId = result?.companionId ?? "";
      const newHostId = result?.hostId ?? targetHostGroup?.hostId ?? "";
      const newEpoch = result?.dataEpoch ?? "";
      if (newCompanionId && newHostId) {
        selectCompanion({ hostId: newHostId, dataEpoch: newEpoch, companionId: newCompanionId });
      }
      triggerHaptic(api.platform, api.ui, "success");
      setCreatedCompanion({ companionId: newCompanionId, hostId: newHostId, name: resolvedName });
      api.overlays.toast(t("companion.create.created", { name: resolvedName }), { kind: "ok" });
    } finally {
      setSaving(false);
    }
  };

  if (createdCompanion) {
    return (
      <WizardDone
        cls="companion-create-done"
        icon={null}
        title={t("companion.create.created", { name: createdCompanion.name })}
        sub={
          targetHostGroup?.hostName ? (
            <span className="companion-create-done-host">
              <Icon name="server" cls="xs" />
              <span>{targetHostGroup.hostName}</span>
            </span>
          ) : null
        }
        detail={
          <div className="companion-create-done-preview">
            <CompanionAvatar
              appearance={previewAppearance}
              state="wave"
              size={120}
              glow
              motion="hero"
              className="companion-create-done-avatar"
            />
          </div>
        }
        actions={
          <>
            <button type="button" className="btn ghost" onClick={onCancel}>
              {t("common.close")}
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                if (onCreated) onCreated(createdCompanion.companionId, createdCompanion.hostId);
                else {
                  setView("talk");
                  onCancel();
                }
              }}
            >
              <Icon name="comment" cls="xs" />
              <span>{t("companion.wizard.goCompanion", { name: createdCompanion.name })}</span>
            </button>
          </>
        }
      />
    );
  }

  return (
    <div className="companion-wiz-shell">
      <WizardRail
        steps={steps}
        current={step}
        highest={highest}
        onSelect={goStep}
        disabled={saving}
        label={t("companion.create.title")}
      />

      {!targetHostLive ? <CompanionOfflineBanner message={t("companion.empty.offlineHint")} /> : null}

      <WizardStep stepKey={step}>
        {step === 0 ? (
          <>
            <WizardHead title={t("companion.wizard.step1Head")} sub={t("companion.wizard.step1Sub")} />

            <WizardSection title={t("companion.template.sectionTitle")}>
              <WizardOptionGroup mode="radio" label={t("companion.template.sectionTitle")}>
                {COMPANION_STARTER_TEMPLATES.map((tpl) => {
                  const sp = getCompanionSpecies(tpl.speciesId);
                  return (
                    <WizardOptionCard
                      key={tpl.id}
                      mode="radio"
                      compact
                      selected={templateId === tpl.id}
                      onSelect={() => {
                        setTemplateId(tpl.id);
                        if (tpl.id !== "custom") {
                          setSpeciesId(sp.id);
                          setColorwayId(tpl.colorwayId ?? sp.defaultColorwayId);
                          setAccessoryId(tpl.accessoryId ?? sp.defaultAccessoryId);
                          if (!initialName) setName(sp.defaultPersona[locale].name);
                          if (tpl.paceOverride !== undefined) setPaceOverride(tpl.paceOverride);
                        }
                      }}
                      leading={
                        <CompanionAvatar
                          appearance={{
                            speciesId: sp.id,
                            colorwayId: tpl.colorwayId ?? sp.defaultColorwayId,
                            accessoryId: tpl.accessoryId ?? sp.defaultAccessoryId,
                            customCoatColor: null,
                            customImage: null,
                            customImageKind: null,
                          }}
                          size={30}
                        />
                      }
                      title={t(tpl.titleKey)}
                      description={t(tpl.descKey)}
                    />
                  );
                })}
              </WizardOptionGroup>
            </WizardSection>

            <div
              className="companion-wiz-hero-stage"
              data-backdrop={backdropPreset !== "none" ? backdropPreset : undefined}
            >
              <button
                type="button"
                className="companion-stage-companion-btn"
                {...pressHandlers}
                onClick={pat}
                aria-label={`${resolvedName} · ${t("companion.pat")}`}
              >
                <CompanionAvatar
                  appearance={previewAppearance}
                  state={patted ? "wave" : "idle"}
                  size={92}
                  glow
                  patted={patted}
                  patTier={patTier}
                  squished={squished}
                  motion="hero"
                />
              </button>
              {bubble ? (
                <span className="companion-pat-bubble" role="status" aria-live="polite">
                  {bubble}
                </span>
              ) : (
                <span className="dim">{selectedSpecies.tagline[locale]}</span>
              )}
              <fieldset
                className="companion-wiz-swatches"
                aria-label={t("companion.studio.colorwayTitle")}
                style={{ border: 0, margin: 0, padding: 0 }}
              >
                {selectedSpecies.colorways.map((cw) => (
                  <button
                    key={cw.id}
                    type="button"
                    className="companion-wiz-swatch"
                    aria-label={cw.name[locale]}
                    aria-pressed={colorwayId === cw.id}
                    style={{ background: `linear-gradient(135deg, ${cw.swatch[0]} 0 54%, ${cw.swatch[1]} 54% 100%)` }}
                    onClick={() => setColorwayId(cw.id)}
                  >
                    {colorwayId === cw.id ? <Icon name="check" cls="xs" /> : null}
                  </button>
                ))}
              </fieldset>
            </div>

            <fieldset
              className="companion-wiz-species-grid"
              aria-label={t("companion.studio.speciesTitle")}
              style={{ border: 0, margin: 0, padding: 0 }}
            >
              {COMPANION_SPECIES.map((sp) => (
                <button
                  key={sp.id}
                  type="button"
                  className="companion-wiz-species-item"
                  aria-pressed={speciesId === sp.id}
                  onClick={() => {
                    setSpeciesId(sp.id);
                    setColorwayId(sp.defaultColorwayId);
                    setAccessoryId(sp.defaultAccessoryId);
                    if (!initialName) setName(sp.defaultPersona[locale].name);
                  }}
                >
                  <CompanionAvatar
                    appearance={{
                      speciesId: sp.id,
                      colorwayId: sp.defaultColorwayId,
                      accessoryId: sp.defaultAccessoryId,
                      customCoatColor: null,
                      customImage: null,
                      customImageKind: null,
                    }}
                    size={46}
                  />
                  <b>{sp.name[locale]}</b>
                </button>
              ))}
            </fieldset>

            <div className="field-row">
              <div className="field">
                <label htmlFor={nameInputId}>{t("companion.create.name")}</label>
                <input
                  id={nameInputId}
                  className="input"
                  value={name}
                  maxLength={40}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor={slugInputId}>{t("companion.create.slug")}</label>
                <input
                  id={slugInputId}
                  className="input mono"
                  value={slug}
                  placeholder={resolvedSlug}
                  maxLength={64}
                  onChange={(e) => setSlug(e.target.value)}
                />
              </div>
            </div>

            {hostGroups.length > 1 ? (
              <WizardSection title={t("companion.create.host")}>
                <WizardOptionGroup mode="radio" label={t("companion.create.host")}>
                  {hostGroups.map((hg) => (
                    <WizardOptionCard
                      key={hg.hostId}
                      mode="radio"
                      compact
                      icon="server"
                      selected={hostId === hg.hostId}
                      title={hg.hostName}
                      badge={hg.route ? t(`companion.route.${hg.route}`) : undefined}
                      meta={
                        hg.companions.length > 0
                          ? t("companion.create.hostCount", { n: hg.companions.length })
                          : undefined
                      }
                      onSelect={() => {
                        if (hostId !== hg.hostId) setPermissionOverride(null);
                        setHostId(hg.hostId);
                      }}
                    />
                  ))}
                </WizardOptionGroup>
              </WizardSection>
            ) : null}
          </>
        ) : step === 1 ? (
          <>
            <WizardHead
              title={t("companion.create.stepDirectory")}
              sub={t("companion.dir.unbindBody", { path: "<companionDir>" })}
            />
            <WizardOptionGroup mode="radio" label={t("companion.create.stepDirectory")}>
              <WizardOptionCard
                mode="radio"
                icon="folder"
                selected={dirMode === "managed"}
                title={t("companion.dir.defaultMode")}
                description={`~/.ramulus/companions/${resolvedSlug}/`}
                onSelect={() => setDirMode("managed")}
              />
              <WizardOptionCard
                mode="radio"
                icon="link"
                selected={dirMode === "custom"}
                title={t("companion.dir.customMode")}
                description={t("companion.dir.collision")}
                onSelect={() => setDirMode("custom")}
              />
            </WizardOptionGroup>

            {dirMode === "custom" ? (
              <div className="companion-wiz-dir-box">
                <label htmlFor={dirInputId} className="lbl">
                  {t("companion.dir.path")}
                </label>
                <div className="companion-wiz-dir-row">
                  <input
                    id={dirInputId}
                    className="input mono"
                    value={customPath}
                    placeholder="/path/to/workspace"
                    onChange={(e) => setCustomPath(e.target.value)}
                  />
                  <button type="button" className="btn sm" onClick={() => void pickNativeFolder()}>
                    <Icon name="folderOpen" cls="xs" />
                    <span>{t("companion.dir.browse")}</span>
                  </button>
                </div>
                {browsingDir && api.host.client ? (
                  <RemoteDirBrowser
                    client={api.host.client}
                    value={customPath}
                    onChange={setCustomPath}
                    onSelect={(p) => {
                      setCustomPath(p);
                      setBrowsingDir(false);
                    }}
                  />
                ) : null}
              </div>
            ) : null}
          </>
        ) : step === 2 ? (
          <>
            <WizardHead title={t("companion.create.stepExecutors")} sub={t("companion.cfg.executors")} />
            <WizardOptionGroup mode="radio" label={t("companion.create.stepExecutors")}>
              <WizardOptionCard
                mode="radio"
                icon="sparkles"
                selected={execMode === "inherit"}
                title={t("set.companion.inheritHost")}
                description={targetDefaults?.mainExecutor ?? defaultExecutor?.name ?? t("companion.cfg.autoExec")}
                onSelect={() => setExecMode("inherit")}
              />
              <WizardOptionCard
                mode="radio"
                icon="agent"
                selected={execMode === "override"}
                title={t("companion.cfg.mainExec")}
                description={t("companion.cfg.mainExecSub")}
                onSelect={() => setExecMode("override")}
              />
            </WizardOptionGroup>

            {execMode === "override" ? (
              <WizardSection title={t("companion.cfg.executors")}>
                <WizardOptionGroup mode="radio" layout="grid" label={t("companion.cfg.mainExec")}>
                  {executors.map((ex: ExecutorInfo) => (
                    <WizardOptionCard
                      key={ex.id}
                      mode="radio"
                      compact
                      icon="agent"
                      selected={mainExecutor === ex.id}
                      title={ex.name}
                      meta={ex.readiness.status}
                      onSelect={() => setMainExecutor(ex.id)}
                    />
                  ))}
                </WizardOptionGroup>
                <div className="field" style={{ marginTop: 10 }}>
                  <span className="lbl">{t("companion.cfg.permission")}</span>
                  <fieldset className="seg" aria-label={t("companion.cfg.permission")}>
                    {PERM_OPTIONS.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={permissionMode === mode}
                        onClick={() => setPermissionOverride(mode)}
                      >
                        {t(`perm.${mode}`)}
                      </button>
                    ))}
                  </fieldset>
                </div>
              </WizardSection>
            ) : null}

            <WizardSection title={t("companion.cfg.pace")}>
              <fieldset className="seg" aria-label={t("companion.cfg.pace")}>
                <button type="button" aria-pressed={paceOverride === null} onClick={() => setPaceOverride(null)}>
                  {t("set.companion.inheritHost")}
                </button>
                {PACE_OPTIONS.map((p) => (
                  <button key={p} type="button" aria-pressed={paceOverride === p} onClick={() => setPaceOverride(p)}>
                    {t(`companion.cfg.pace.${p}`)}
                  </button>
                ))}
              </fieldset>
            </WizardSection>

            <WizardSection title={t("companion.backdrop.sectionTitle")}>
              <div className="companion-backdrop-grid is-compact">
                {COMPANION_BACKDROP_PRESETS.filter((p) => p.id !== "custom").map((preset) => {
                  const selected = backdropPreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`companion-backdrop-card${selected ? " is-selected" : ""}`}
                      aria-pressed={selected}
                      onClick={() => setBackdropPreset(preset.id)}
                    >
                      <span className="companion-backdrop-swatch" data-preset={preset.id} />
                      <span className="companion-backdrop-label ell">
                        {t(preset.labelKey as Parameters<typeof t>[0])}
                      </span>
                    </button>
                  );
                })}
              </div>
            </WizardSection>

            <WizardToggleList>
              <WizardToggleRow
                icon="pin"
                title={t("companion.list.pin")}
                description={t("companion.create.pinDesc")}
                checked={pinCompanion}
                onChange={setPinCompanion}
              />
              {hasActiveCompanionsOnHost ? (
                <WizardToggleRow
                  icon="spark"
                  title={t("companion.primary.set")}
                  description={t("companion.primary.transferBody")}
                  checked={makePrimary}
                  onChange={setMakePrimary}
                />
              ) : null}
            </WizardToggleList>
          </>
        ) : (
          <>
            <WizardHead title={t("companion.create.stepReview")} sub={resolvedName} />
            <WizardFacts
              items={[
                { label: t("companion.create.name"), value: resolvedName },
                { label: t("companion.create.slug"), value: resolvedSlug, mono: true },
                { label: t("companion.create.host"), value: targetHostGroup?.hostName || "-" },
                {
                  label: t("companion.create.stepDirectory"),
                  value: dirMode === "custom" ? customPath.trim() : `~/.ramulus/companions/${resolvedSlug}/`,
                  mono: true,
                },
                {
                  label: t("companion.cfg.mainExec"),
                  value:
                    execMode === "inherit"
                      ? t("set.companion.inheritHost")
                      : (executors.find((e) => e.id === mainExecutor)?.name ?? mainExecutor),
                },
                {
                  label: t("companion.primary.badge"),
                  value: willBePrimary ? t("companion.switcher.primaryBadge") : "-",
                },
              ]}
            />
          </>
        )}

        {error ? (
          <p className="inline-err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </p>
        ) : null}
      </WizardStep>

      <WizardFooter
        stepLabel={`${step + 1} / ${steps.length}`}
        backLabel={step > 0 ? t("companion.wizard.prev") : undefined}
        onBack={step > 0 ? () => goStep(step - 1) : undefined}
        backDisabled={saving}
        cancelLabel={step === 0 ? t("common.cancel") : undefined}
        onCancel={step === 0 ? onCancel : undefined}
        primaryType="button"
        primaryLabel={step < steps.length - 1 ? t("companion.wizard.next") : t("companion.create.finish")}
        primaryArrow={step < steps.length - 1}
        primaryDisabled={saving || (step === steps.length - 1 && !targetHostLive)}
        onPrimary={step < steps.length - 1 ? () => goStep(step + 1) : () => void submitCreate()}
      />
    </div>
  );
}

export function openCompanionCreateWizard(
  api: ShellApi,
  opts?: {
    hostId?: string | null;
    initialAppearance?: Partial<CompanionAppearance>;
    initialName?: string;
    onCreated?: (companionId: string, hostId: string) => void;
  },
) {
  return api.overlays.dialog(
    (close) => (
      <CompanionCreateWizard
        initialHostId={opts?.hostId}
        initialAppearance={opts?.initialAppearance}
        initialName={opts?.initialName}
        onCancel={close}
        onCreated={(companionId, hostId) => {
          opts?.onCreated?.(companionId, hostId);
          close();
        }}
      />
    ),
    { title: api.t("companion.create.title"), cls: "wiz" },
  );
}

export function CompanionEmptySanctuary({ inbox = false }: { inbox?: boolean } = {}) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();
  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}
        <section className="companion-sanctuary">
          <div className="companion-sanctuary-pedestal">
            <div className="companion-sanctuary-aura" aria-hidden="true" />
            <div className="companion-sanctuary-avatar">
              <CompanionEmptyEmblem size={96} />
            </div>
          </div>
          <h2>{t("companion.empty.title")}</h2>
          <p className="companion-sanctuary-lead">{t("companion.empty.lead")}</p>
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              openCompanionCreateWizard(
                api,
                inbox ? { onCreated: (companionId) => openCompanionViewTab(api, "talk", { companionId }) } : undefined,
              )
            }
          >
            <Icon name="plus" cls="xs" />
            <span>{t("companion.empty.cta")}</span>
          </button>
        </section>
      </div>
    </div>
  );
}

export function CompanionSidebarEmpty() {
  const api = useShell();
  const t = useT();
  return (
    <div className="companion-sb-empty">
      <CompanionEmptyEmblem size={56} />
      <p className="companion-sb-empty-hint">{t("companion.empty.sidebarHint")}</p>
      <button type="button" className="btn sm primary" onClick={() => openCompanionCreateWizard(api)}>
        <Icon name="plus" cls="xs" />
        <span>{t("companion.empty.cta")}</span>
      </button>
    </div>
  );
}
