// Settings › Agent Permissions: Host execution defaults, Full access confirmations,
// scoped preference memory, per-surface/executor overrides, and auto-resume.
import type { HostSourceSummary } from "@ramulus/client";
import {
  type AgentProjectScope,
  applyPermissionPreset,
  clearPermissionMemory,
  DEFAULT_COMPANION_PERMISSION_MODE,
  defaultPermissionPrefs,
  detectPermissionPreset,
  type ExecutorInfo,
  type FullAccessConfirmMode,
  forgetWorkspacePermission,
  isPermissionPrefsCustomized,
  type PermissionMemoryMode,
  type PermissionMode,
  type PermissionPrefs,
  type PermissionPresetId,
  permissionModeAvailable,
  rawExecutorKey,
  recordPermissionChoice,
  setExecutorPermissionDefault,
  unscopeIdentifier,
} from "@ramulus/core";
import { useCallback, useMemo, useState } from "react";
import { openCompanionViewTab } from "../companion/keys.ts";
import { useCompanionActions } from "../companion/use-companion.ts";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { readPermissionSettings, saveHostPermissionPrefs } from "../model/host-permission-settings.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
import { PERMISSION_MODES, permissionDescription } from "../workbench/model/composer.ts";
import { PERM_ICON, PermissionModeCards } from "../workbench/PermPicker.tsx";
import { ComposerMemorySection } from "./ComposerMemorySection.tsx";
import { hostSourceLabel, PageHead, Row, Seg, SetSection, useSavedFlash } from "./controls.tsx";
import { AutoResumeSettingsSection } from "./host/AutoResumeSettingsSection.tsx";

export function PermissionsPage({ selectedHostKey }: { selectedHostKey: string }) {
  const api = useShell();
  const workspaceId = useUi((s) => s.ws);
  const companionHostId = useUi((s) => (s.dest === "companion" ? s.selectedCompanionRef?.hostId : undefined));
  const source = useHostTree(
    (state) =>
      (companionHostId ? state.hostSources?.find((item) => item.host?.id === companionHostId) : undefined) ??
      (workspaceId ? api.host.directory?.sourceForWorkspace(workspaceId) : undefined) ??
      state.hostSources?.find((item) => item.key === selectedHostKey) ??
      state.hostSources?.find((item) => item.host?.id === state.host?.id),
  );
  const hostKey = api.host.directory ? (source?.key ?? null) : undefined;

  return <HostPermissions key={source?.host?.id ?? hostKey ?? "direct"} hostKey={hostKey} source={source} />;
}

const DEFAULT_PREFS = defaultPermissionPrefs();

function HostPermissions({
  hostKey,
  source,
}: {
  hostKey: string | null | undefined;
  source: HostSourceSummary | undefined;
}) {
  const api = useShell();
  const t = useT();
  const settings = useHostTree((s) => readPermissionSettings(s, hostKey));
  const permPrefs = settings?.prefs ?? DEFAULT_PREFS;
  const [saved, markSaved] = useSavedFlash();
  const [saving, setSaving] = useState(false);
  const connected = useHostTree((s) =>
    source ? source.connection === "live" : hostKey === undefined && s.connection === "live",
  );
  const canManage = settings?.writeScope !== "workspace" && settings?.writeScope !== "none";
  const canEdit = Boolean(settings && connected && canManage);
  const hostName = useHostTree((s) =>
    hostSourceLabel(source, (hostKey === undefined ? s.host?.name : null) ?? t("host.localService")),
  );

  const workspaces = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  const executors = useHostTree((s) =>
    typeof hostKey === "string" ? (api.host.directory?.executors(hostKey) ?? s.executors) : s.executors,
  );
  const companionDefaults = useHostTree((s) =>
    typeof hostKey === "string" ? api.host.directory?.hostState?.(hostKey)?.companionDefaults : s.companionDefaults,
  );
  const selectedHostCompanionId = useHostTree((s) => {
    const companions = source?.host?.id ? s.companionsByHost?.[source.host.id] : s.companions;
    return companions?.find((companion) => companion.isPrimary)?.companionId ?? companions?.[0]?.companionId;
  });
  const { updateHostDefaults } = useCompanionActions();
  const [companionPermBusy, setCompanionPermBusy] = useState(false);

  const update = useCallback(
    async (fn: (cur: PermissionPrefs) => PermissionPrefs, flashKey?: string, preset?: PermissionPresetId) => {
      if (!canEdit || saving) return false;
      setSaving(true);
      try {
        await saveHostPermissionPrefs(api.host, hostKey, fn, preset ? { preset } : undefined);
        triggerHaptic(api.platform, api.ui, "selection");
        if (flashKey) markSaved(flashKey);
        return true;
      } catch (error) {
        api.overlays.toast(t("set.perm.saveFailed", { message: formatUserError(error, t) }), { kind: "err" });
        return false;
      } finally {
        setSaving(false);
      }
    },
    [api, canEdit, hostKey, markSaved, saving, t],
  );

  const customized = useMemo(() => isPermissionPrefsCustomized(permPrefs), [permPrefs]);

  const workspaceMap = useMemo(() => {
    const entries = workspaces
      .filter((w) => hostKey === undefined || api.host.directory?.sourceForWorkspace(w.id)?.key === hostKey)
      .map((w) => [unscopeIdentifier(w.id), w] as const);
    return new Map(entries);
  }, [api.host.directory, hostKey, workspaces]);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const rememberedWorkspaces = useMemo(() => {
    return Object.entries(permPrefs.byWorkspace)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .map(([wsId, entry]) => {
        const ws = workspaceMap.get(wsId);
        const proj = ws ? projectMap.get(ws.projectId) : undefined;
        return {
          wsId,
          mode: entry.mode,
          updatedAt: entry.updatedAt,
          name: ws?.name ?? wsId,
          projectName: proj?.name ?? null,
          missing: !ws,
          archived: Boolean(ws?.archived),
        };
      });
  }, [permPrefs.byWorkspace, projectMap, workspaceMap]);

  // Use the execution options installed on this Host.
  const executorList = useMemo(() => {
    const byKey = new Map<string, ExecutorInfo>();
    for (const exec of executors) {
      if (exec.readiness.status === "not-installed" || exec.readiness.status === "unsupported") continue;
      if (exec.capabilities.permissionModes.length === 0) continue;
      const key = rawExecutorKey(exec.id) ?? exec.id;
      const existing = byKey.get(key);
      if (!existing || (existing.readiness.status !== "ready" && exec.readiness.status === "ready")) {
        byKey.set(key, exec);
      }
    }
    return [...byKey.entries()];
  }, [executors]);

  const companionPerm: PermissionMode = companionDefaults?.permissionMode ?? DEFAULT_COMPANION_PERMISSION_MODE;
  const activePreset: PermissionPresetId | null = useMemo(
    () => detectPermissionPreset(permPrefs, companionDefaults),
    [permPrefs, companionDefaults],
  );

  const selectPreset = async (preset: PermissionPresetId) => {
    if (!canEdit || saving || preset === activePreset) return;
    if (preset === "unrestricted") {
      const ok = await api.overlays.confirm({
        title: t("set.perm.preset.unrestrictedConfirmTitle"),
        body: t("set.perm.preset.unrestrictedConfirmBody"),
        ok: t("set.perm.preset.unrestrictedConfirmOk"),
        danger: true,
      });
      if (!ok) return;
    }
    const applied = await update((cur) => applyPermissionPreset(cur, preset), "preset", preset);
    if (applied) {
      api.overlays.toast(
        t(
          preset === "unrestricted"
            ? "set.perm.preset.appliedUnrestricted"
            : preset === "smooth"
              ? "set.perm.preset.appliedSmooth"
              : "set.perm.preset.appliedSafe",
        ),
        { kind: "ok" },
      );
    }
  };

  const selectCompanionDefault = async (mode: PermissionMode) => {
    if (!canEdit || mode === companionPerm || companionPermBusy) return;
    if (mode === "full") {
      const ok = await api.overlays.confirm({
        title: t("perm.fullConfirmTitle"),
        body: t("perm.fullConfirmBody"),
        ok: t("perm.fullConfirmOk"),
        danger: true,
      });
      if (!ok) return;
    }
    setCompanionPermBusy(true);
    try {
      const res = await updateHostDefaults({ permissionMode: mode }, source?.host?.id);
      if (!res.error) {
        triggerHaptic(api.platform, api.ui, "selection");
        markSaved("companionDefault");
      }
    } finally {
      setCompanionPermBusy(false);
    }
  };

  const selectDefaultMode = async (mode: PermissionMode) => {
    if (!canEdit || mode === permPrefs.defaultMode) return;
    if (mode === "full") {
      const ok = await api.overlays.confirm({
        title: t("set.perm.defaultFullConfirmTitle"),
        body: t("set.perm.defaultFullConfirmBody"),
        ok: t("perm.fullConfirmOk"),
        danger: true,
      });
      if (!ok) return;
    }
    await update((cur) => ({ ...cur, defaultMode: mode }), "defaultMode");
  };

  const selectPlansDefault = async (mode: PermissionMode) => {
    if (!canEdit || mode === permPrefs.surfaceDefaults.plans) return;
    if (mode === "full") {
      const ok = await api.overlays.confirm({
        title: t("set.perm.plansFullConfirmTitle"),
        body: t("set.perm.plansFullConfirmBody"),
        ok: t("perm.fullConfirmOk"),
        danger: true,
      });
      if (!ok) return;
    }
    await update(
      (cur) => ({
        ...cur,
        surfaceDefaults: { ...cur.surfaceDefaults, plans: mode },
      }),
      "plansDefault",
    );
  };

  const resetAll = async () => {
    const ok = await api.overlays.confirm({
      title: t("set.perm.resetConfirmTitle"),
      body: t("set.perm.resetConfirmBody"),
      ok: t("set.perm.resetAll"),
      danger: true,
    });
    if (!ok) return;
    if (await update(() => defaultPermissionPrefs(), "reset")) {
      api.overlays.toast(t("set.perm.resetDone"), { kind: "ok" });
    }
  };

  const clearAllMemory = async () => {
    if (await update(clearPermissionMemory, "memoryList")) {
      api.overlays.toast(t("set.perm.memoryClearedAll"), { kind: "ok" });
    }
  };

  const openCompanionSettings = () => {
    api.ui.getState().set(() => ({ settings: null }));
    openCompanionViewTab(
      api,
      "settings",
      selectedHostCompanionId ? { companionId: selectedHostCompanionId } : undefined,
    );
  };

  const projectScopeSub =
    permPrefs.agentProjectScope === "all_projects"
      ? t("set.perm.projectScopeAllSub")
      : t("set.perm.projectScopeCurrentSub");

  const fullConfirmSub =
    permPrefs.fullConfirm === "always"
      ? t("set.perm.fullConfirmAlwaysSub")
      : permPrefs.fullConfirm === "once"
        ? t("set.perm.fullConfirmOnceSub")
        : t("set.perm.fullConfirmNeverSub");

  const memoryModeSub =
    permPrefs.memoryMode === "workspace"
      ? t("set.perm.memoryWorkspaceSub")
      : permPrefs.memoryMode === "global"
        ? t("set.perm.memoryGlobalSub")
        : t("set.perm.memoryOffSub");

  const memoryTotalCount =
    rememberedWorkspaces.length + (permPrefs.memoryMode === "global" && permPrefs.lastUsed ? 1 : 0);

  return (
    <>
      <PageHead
        title={t("set.permissions")}
        lead={t("set.perm.hostLead", { host: hostName })}
        actions={
          customized ? (
            <button
              type="button"
              className="btn sm ghost"
              disabled={!canEdit || saving}
              onClick={() => void resetAll()}
            >
              <Icon name="reset" cls="xs" />
              <span>{t("set.perm.resetAll")}</span>
            </button>
          ) : null
        }
      />
      {!connected || !settings || !canManage ? (
        <p className="set-note" role="status">
          {t(!connected ? "set.perm.hostOffline" : !settings ? "set.perm.hostUnavailable" : "set.perm.hostReadOnly")}
        </p>
      ) : null}

      <fieldset disabled={!canEdit || saving} aria-busy={saving}>
        {/* 0. One-Click Permission Presets */}
        <SetSection
          setting="set.perm.presetSection"
          title={t("set.perm.presetSection")}
          actions={
            saved === "preset" ? (
              <span className="set-save" role="status" aria-live="polite">
                {t("set.saved")}
              </span>
            ) : undefined
          }
        >
          <div className="perm-cards-wrap">
            <WizardOptionGroup mode="radio" layout="stack" label={t("set.perm.presetSection")}>
              <WizardOptionCard
                compact
                icon="lock"
                disabled={!canEdit || saving}
                title={t("set.perm.preset.safe")}
                description={t("set.perm.preset.safeDesc")}
                selected={activePreset === "safe"}
                onSelect={() => void selectPreset("safe")}
              />
              <WizardOptionCard
                compact
                icon="checks"
                disabled={!canEdit || saving}
                title={t("set.perm.preset.smooth")}
                description={t("set.perm.preset.smoothDesc")}
                badge={t("set.perm.preset.smoothBadge")}
                selected={activePreset === "smooth"}
                onSelect={() => void selectPreset("smooth")}
              />
              <WizardOptionCard
                compact
                icon="unlock"
                disabled={!canEdit || saving}
                title={t("set.perm.preset.unrestricted")}
                description={t("set.perm.preset.unrestrictedDesc")}
                badge={t("set.perm.preset.unrestrictedBadge")}
                selected={activePreset === "unrestricted"}
                onSelect={() => void selectPreset("unrestricted")}
              />
            </WizardOptionGroup>
          </div>
        </SetSection>

        {/* 1. Default Execution Permission & Core Toggles */}
        <SetSection
          setting="set.perm.defaultMode"
          title={t("set.perm.defaultSection")}
          actions={
            saved === "defaultMode" ? (
              <span className="set-save" role="status" aria-live="polite">
                {t("set.saved")}
              </span>
            ) : undefined
          }
        >
          <div className="perm-cards-wrap">
            <PermissionModeCards
              value={permPrefs.defaultMode}
              label={t("set.perm.defaultMode")}
              onSelect={(mode) => void selectDefaultMode(mode)}
            />
            <p className="perm-native-note">{t("set.perm.nativeNote")}</p>
          </div>

          <Row
            setting="set.perm.projectScope"
            title={t("set.perm.projectScope")}
            sub={projectScopeSub}
            saved={saved === "projectScope"}
          >
            <Seg<AgentProjectScope>
              label={t("set.perm.projectScope")}
              value={permPrefs.agentProjectScope}
              options={[
                ["current_project", t("set.perm.projectScopeCurrent")],
                ["all_projects", t("set.perm.projectScopeAll")],
              ]}
              onChange={(agentProjectScope) => update((cur) => ({ ...cur, agentProjectScope }), "projectScope")}
            />
          </Row>

          <Row
            setting="set.perm.autoDispatchPeers"
            title={t("set.perm.autoDispatchPeers")}
            sub={t("set.perm.autoDispatchPeersSub")}
            saved={saved === "autoDispatchPeers"}
          >
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={permPrefs.autoDispatchPeers}
              aria-label={t("set.perm.autoDispatchPeers")}
              onClick={() =>
                update((cur) => ({ ...cur, autoDispatchPeers: !cur.autoDispatchPeers }), "autoDispatchPeers")
              }
            />
          </Row>

          <Row
            setting="set.perm.fullConfirm"
            title={t("set.perm.fullConfirm")}
            sub={fullConfirmSub}
            saved={saved === "fullConfirm"}
          >
            <Seg<FullAccessConfirmMode>
              label={t("set.perm.fullConfirm")}
              value={permPrefs.fullConfirm}
              options={[
                ["always", t("set.perm.fullConfirmAlways")],
                ["once", t("set.perm.fullConfirmOnce")],
                ["never", t("set.perm.fullConfirmNever")],
              ]}
              onChange={(fullConfirm) => update((cur) => ({ ...cur, fullConfirm }), "fullConfirm")}
            />
          </Row>
        </SetSection>

        {/* 2. Advanced & Per-Surface Fine-Tuning (collapsed cleanly by default) */}
        <div className="set-section">
          <Disclosure
            variant="section"
            className="set-disc-standalone"
            summary={t("set.perm.advancedTitle")}
            trailing={memoryTotalCount > 0 ? <span className="tag num">{memoryTotalCount}</span> : undefined}
          >
            <div className="perm-adv-stack">
              <Row
                setting="set.perm.memoryMode"
                title={t("set.perm.memoryMode")}
                sub={memoryModeSub}
                saved={saved === "memoryMode"}
              >
                <Seg<PermissionMemoryMode>
                  label={t("set.perm.memoryMode")}
                  value={permPrefs.memoryMode}
                  options={[
                    ["workspace", t("set.perm.memoryWorkspace")],
                    ["global", t("set.perm.memoryGlobal")],
                    ["off", t("set.perm.memoryOff")],
                  ]}
                  onChange={(memoryMode) => update((cur) => ({ ...cur, memoryMode }), "memoryMode")}
                />
              </Row>

              {permPrefs.memoryMode !== "off" ? (
                <>
                  <Row
                    setting="set.perm.rememberFull"
                    title={t("set.perm.rememberFull")}
                    sub={t("set.perm.rememberFullSub")}
                    saved={saved === "rememberFull"}
                  >
                    <button
                      type="button"
                      className="switch"
                      role="switch"
                      aria-checked={permPrefs.rememberFull}
                      aria-label={t("set.perm.rememberFull")}
                      onClick={() => update((cur) => ({ ...cur, rememberFull: !cur.rememberFull }), "rememberFull")}
                    />
                  </Row>

                  <Row
                    setting="set.perm.rememberConv"
                    title={t("set.perm.rememberConv")}
                    sub={t("set.perm.rememberConvSub")}
                    saved={saved === "rememberConv"}
                  >
                    <button
                      type="button"
                      className="switch"
                      role="switch"
                      aria-checked={permPrefs.rememberFromConversations}
                      aria-label={t("set.perm.rememberConv")}
                      onClick={() =>
                        update(
                          (cur) => ({ ...cur, rememberFromConversations: !cur.rememberFromConversations }),
                          "rememberConv",
                        )
                      }
                    />
                  </Row>
                </>
              ) : null}

              {permPrefs.memoryMode === "global" && permPrefs.lastUsed ? (
                <Row
                  setting="set.perm.rememberedWorkspaces"
                  title={t("set.perm.globalLastUsed")}
                  sub={t("set.perm.globalLastUsedSub")}
                >
                  <span className="perm-mode-pill" data-perm={permPrefs.lastUsed}>
                    <Icon name={PERM_ICON[permPrefs.lastUsed]} cls="xs" />
                    <span>{t(`perm.${permPrefs.lastUsed}`)}</span>
                  </span>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("set.perm.forgetGlobal")}
                    data-tip={t("set.perm.forgetGlobal")}
                    onClick={() => update((cur) => ({ ...cur, lastUsed: null }), "memoryList")}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </Row>
              ) : null}

              {rememberedWorkspaces.length > 0 ? (
                <div className="perm-mem-block" data-setting="set.perm.rememberedWorkspaces" tabIndex={-1}>
                  <div className="perm-mem-head">
                    <span>{t("set.perm.rememberedWorkspaces")}</span>
                    <span className="perm-mem-count num">{rememberedWorkspaces.length}</span>
                    <button type="button" className="btn xs ghost" onClick={clearAllMemory}>
                      {t("set.perm.clearMemory")}
                    </button>
                  </div>
                  <div className="perm-mem-list">
                    {rememberedWorkspaces.map((item) => (
                      <div className="perm-mem-row" key={item.wsId}>
                        <span className="perm-ws-ic" aria-hidden="true">
                          <Icon name="folder" cls="sm" />
                        </span>
                        <div className="perm-mem-copy">
                          <b className="ell">{item.name}</b>
                          <span className="ell">
                            {[
                              item.projectName,
                              item.missing
                                ? t("set.perm.wsOfflineOrRemoved")
                                : item.archived
                                  ? t("set.perm.wsArchived")
                                  : null,
                            ]
                              .filter(Boolean)
                              .join(" · ") || item.wsId}
                          </span>
                        </div>
                        <div className="perm-mem-ctl">
                          <button
                            type="button"
                            className="perm-mode-pill is-interactive"
                            data-perm={item.mode}
                            aria-haspopup="menu"
                            aria-label={`${item.name} · ${t(`perm.${item.mode}`)}`}
                            onClick={(e) =>
                              api.overlays.menu(
                                e.currentTarget,
                                PERMISSION_MODES.map((m) => ({
                                  label: t(`perm.${m}`),
                                  sub: t(`perm.${m}.desc`),
                                  icon: PERM_ICON[m],
                                  checked: item.mode === m,
                                  run: () =>
                                    update(
                                      (cur) =>
                                        recordPermissionChoice(cur, {
                                          mode: m,
                                          workspaceId: item.wsId,
                                          origin: "explicit_save",
                                        }),
                                      "memoryList",
                                    ),
                                })),
                              )
                            }
                          >
                            <Icon name={PERM_ICON[item.mode]} cls="xs" />
                            <span>{t(`perm.${item.mode}`)}</span>
                            <Icon name="down" cls="xs" />
                          </button>
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={t("set.perm.forgetWorkspaceAria", { name: item.name })}
                            data-tip={t("set.perm.forgetWorkspace")}
                            onClick={() => update((cur) => forgetWorkspacePermission(cur, item.wsId), "memoryList")}
                          >
                            <Icon name="x" cls="xs" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : permPrefs.memoryMode !== "off" ? (
                <Row
                  setting="set.perm.rememberedWorkspaces"
                  title={t("set.perm.rememberedWorkspaces")}
                  sub={t("set.perm.memoryEmpty")}
                />
              ) : null}

              <Row
                setting="set.perm.plansDefault"
                title={t("set.perm.plansDefault")}
                sub={t("set.perm.plansDefaultSub")}
                saved={saved === "plansDefault"}
              >
                <button
                  type="button"
                  className="perm-mode-pill is-interactive"
                  data-perm={permPrefs.surfaceDefaults.plans}
                  aria-haspopup="menu"
                  aria-label={`${t("set.perm.plansDefault")} · ${t(`perm.${permPrefs.surfaceDefaults.plans}`)}`}
                  onClick={(e) =>
                    api.overlays.menu(
                      e.currentTarget,
                      PERMISSION_MODES.map((m) => ({
                        label: t(`perm.${m}`),
                        sub: t(`perm.${m}.desc`),
                        icon: PERM_ICON[m],
                        checked: permPrefs.surfaceDefaults.plans === m,
                        run: () => void selectPlansDefault(m),
                      })),
                      { align: "end" },
                    )
                  }
                >
                  <Icon name={PERM_ICON[permPrefs.surfaceDefaults.plans]} cls="xs" />
                  <span>{t(`perm.${permPrefs.surfaceDefaults.plans}`)}</span>
                  <Icon name="down" cls="xs" />
                </button>
              </Row>

              <Row
                setting="set.perm.companionDefault"
                title={t("set.perm.companionDefault")}
                sub={t("set.perm.companionDefaultSub")}
                saved={saved === "companionDefault"}
              >
                <button
                  type="button"
                  className="perm-mode-pill is-interactive"
                  data-perm={companionPerm}
                  disabled={companionPermBusy}
                  aria-haspopup="menu"
                  aria-label={`${t("set.perm.companionDefault")} · ${t(`perm.${companionPerm}`)}`}
                  onClick={(e) =>
                    api.overlays.menu(
                      e.currentTarget,
                      PERMISSION_MODES.map((m) => ({
                        label: t(`perm.${m}`),
                        sub: t(`perm.${m}.desc`),
                        icon: PERM_ICON[m],
                        disabled: companionPermBusy,
                        checked: companionPerm === m,
                        run: () => void selectCompanionDefault(m),
                      })),
                      { align: "end" },
                    )
                  }
                >
                  <Icon name={PERM_ICON[companionPerm]} cls="xs" />
                  <span>{t(`perm.${companionPerm}`)}</span>
                  <Icon name="down" cls="xs" />
                </button>
                {selectedHostCompanionId || hostKey === undefined ? (
                  <button type="button" className="btn xs ghost" onClick={openCompanionSettings}>
                    {t("set.perm.openCompanion")}
                  </button>
                ) : null}
              </Row>

              {executorList.length > 0 ? (
                <Disclosure
                  variant="section"
                  className="set-disc-in-group"
                  summary={t("set.perm.executorsTitle")}
                  trailing={<span className="tag num">{executorList.length}</span>}
                >
                  <div className="perm-exec-block" data-setting="set.perm.executorsTitle" tabIndex={-1}>
                    {executorList.map(([rawKey, exec]) => {
                      const supported = exec.capabilities.permissionModes;
                      const rawCurrent = permPrefs.executorDefaults[rawKey] ?? null;
                      const current =
                        rawCurrent && permissionModeAvailable(exec.capabilities, rawCurrent) ? rawCurrent : null;
                      const singleOnly = supported.length <= 1;
                      const currentChoice: PermissionMode | "follow" = current ?? "follow";
                      return (
                        <Row
                          key={rawKey}
                          leading={
                            <span className="set-logo" style={{ width: 22, height: 22 }}>
                              <ExecLogo executor={exec.id} />
                            </span>
                          }
                          title={exec.name}
                          sub={
                            singleOnly
                              ? t("set.perm.execFixedSub", { mode: t(`perm.${supported[0] ?? "auto"}`) })
                              : t("set.perm.execNativeSub", {
                                  modes: supported.map((m) => t(`perm.${m}`)).join(" · "),
                                })
                          }
                          saved={saved === `exec:${rawKey}`}
                        >
                          {singleOnly ? (
                            <span className="perm-mode-pill" data-perm={supported[0] ?? "auto"}>
                              <Icon name={PERM_ICON[supported[0] ?? "auto"]} cls="xs" />
                              <span>{t(`perm.${supported[0] ?? "auto"}`)}</span>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="perm-mode-pill is-interactive"
                              data-perm={current ?? undefined}
                              aria-haspopup="menu"
                              aria-label={`${exec.name} · ${t("set.perm.executorsTitle")}`}
                              onClick={(e) =>
                                api.overlays.menu(
                                  e.currentTarget,
                                  [
                                    {
                                      label: t("set.perm.followGlobal"),
                                      icon: "sparkles",
                                      checked: currentChoice === "follow",
                                      run: () =>
                                        update(
                                          (cur) => setExecutorPermissionDefault(cur, rawKey, null),
                                          `exec:${rawKey}`,
                                        ),
                                    },
                                    { sep: true as const },
                                    ...PERMISSION_MODES.map((m) => ({
                                      label: t(`perm.${m}`),
                                      sub: permissionModeAvailable(exec.capabilities, m)
                                        ? t(permissionDescription(m, exec.capabilities.readOnlyEnforcement))
                                        : t("composer.perm.unsupported"),
                                      icon: PERM_ICON[m],
                                      disabled: !permissionModeAvailable(exec.capabilities, m),
                                      checked: currentChoice === m,
                                      run: () =>
                                        update((cur) => setExecutorPermissionDefault(cur, rawKey, m), `exec:${rawKey}`),
                                    })),
                                  ],
                                  { align: "end" },
                                )
                              }
                            >
                              <Icon name={current ? PERM_ICON[current] : "sparkles"} cls="xs" />
                              <span>{current ? t(`perm.${current}`) : t("set.perm.followShort")}</span>
                              <Icon name="down" cls="xs" />
                            </button>
                          )}
                        </Row>
                      );
                    })}
                  </div>
                </Disclosure>
              ) : null}
            </div>
          </Disclosure>
        </div>
      </fieldset>

      {/* 4. New Agent & Model Defaults */}
      <ComposerMemorySection />

      {/* 5. Auto-Resume after Disconnect (Host-authoritative) */}
      <AutoResumeSettingsSection connected={connected && canManage} {...(hostKey ? { hostKey } : {})} />
    </>
  );
}
