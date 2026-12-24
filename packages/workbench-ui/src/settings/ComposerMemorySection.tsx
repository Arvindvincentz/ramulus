// Settings › General — New Agent & model memory section:
// Configures workspace/global/off Agent & model memory, conversation sync, pinned default Agent,
// and exposes per-Agent, per-workspace, and pinned orchestration records with 1-click cleanup.
import { type ExecutorInfo, matchModelOption, sortByExecutorOrder } from "@ramulus/core";
import { useCallback, useMemo } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import {
  type ComposerMemoryMode,
  type ComposerMemoryPrefs,
  clearComposerMemory,
  clearExecutorModelDefault,
  forgetExecutorComposerMemory,
  forgetWorkspaceComposerMemory,
  forgetWorkspaceOrchDefault,
  pinDefaultExecutor,
} from "../state/composer-memory.ts";
import { rawExecutorKey } from "../state/permissions.ts";
import { useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { effortLabel, modelDisplayName } from "../workbench/ModelPicker.tsx";
import { Row, Seg, SetSection, useSavedFlash } from "./controls.tsx";

export function ComposerMemorySection() {
  const api = useShell();
  const t = useT();
  const mem = useUi((s) => s.prefs.composer);
  const executors = useHostTree((s) => s.executors);
  const workspaces = useHostTree((s) => s.workspaces);
  const projects = useHostTree((s) => s.projects);
  const [saved, markSaved] = useSavedFlash();

  const update = useCallback(
    (fn: (cur: ComposerMemoryPrefs) => ComposerMemoryPrefs, flashKey?: string) => {
      api.ui.getState().set((s) => {
        const next = fn(s.prefs.composer);
        if (next === s.prefs.composer) return {};
        return { prefs: { ...s.prefs, composer: next } };
      });
      triggerHaptic(api.platform, api.ui, "selection");
      if (flashKey) markSaved(flashKey);
    },
    [api.platform, api.ui, markSaved],
  );

  // Deduplicate executors across Hosts by raw executor ID in canonical order.
  const executorList = useMemo(() => {
    const byKey = new Map<string, ExecutorInfo>();
    for (const exec of sortByExecutorOrder(executors)) {
      if (exec.readiness.status === "not-installed" || exec.readiness.status === "unsupported") continue;
      const key = rawExecutorKey(exec.id) ?? exec.id;
      const existing = byKey.get(key);
      if (!existing || (existing.readiness.status !== "ready" && exec.readiness.status === "ready")) {
        byKey.set(key, exec);
      }
    }
    return [...byKey.entries()];
  }, [executors]);

  const execByRaw = useMemo(() => new Map(executorList), [executorList]);
  const workspaceMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const execName = useCallback((rawKey: string) => execByRaw.get(rawKey)?.name ?? rawKey, [execByRaw]);

  const modelLabelOf = useCallback(
    (rawKey: string, modelId: string | null) => {
      if (!modelId) return null;
      const exec = execByRaw.get(rawKey);
      const hit = matchModelOption(modelId, exec?.readiness.models ?? []);
      return modelDisplayName(hit ?? undefined, null, t("model.unknown"));
    },
    [execByRaw, t],
  );

  const rememberedExecRows = useMemo(() => {
    const keys = new Set<string>([...Object.keys(mem.executorDefaults), ...Object.keys(mem.byExecutor)]);
    return [...keys]
      .map((rawKey) => {
        const pinned = mem.executorDefaults[rawKey];
        const learned = mem.byExecutor[rawKey];
        const active = pinned ?? learned;
        const mLabel = modelLabelOf(rawKey, active?.model ?? null);
        const effLabel = active?.effort ? effortLabel(t, active.effort) : null;
        const summary = [mLabel, effLabel, active?.fast ? t("model.fast") : null].filter(Boolean).join(" · ");
        return {
          rawKey,
          name: execName(rawKey),
          summary: summary || t("model.defaultBadge"),
          isPinned: Boolean(pinned),
          hasMemory: Boolean(learned),
          updatedAt: Math.max(pinned?.updatedAt ?? 0, learned?.updatedAt ?? 0),
        };
      })
      .sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || b.updatedAt - a.updatedAt);
  }, [execName, mem.byExecutor, mem.executorDefaults, modelLabelOf, t]);

  const rememberedWsRows = useMemo(() => {
    return Object.entries(mem.byWorkspace)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .map(([wsId, entry]) => {
        const ws = workspaceMap.get(wsId);
        const proj = ws ? projectMap.get(ws.projectId) : undefined;
        const src = api.host.directory?.sourceForWorkspace(wsId);
        const isRemote = src ? !src.local : false;
        const wsExecKey = entry.executor;
        const wsModel = wsExecKey ? entry.byExecutor?.[wsExecKey] : undefined;
        const summary = [
          wsExecKey ? execName(wsExecKey) : null,
          wsExecKey && wsModel?.model ? modelLabelOf(wsExecKey, wsModel.model) : null,
          wsModel?.effort ? effortLabel(t, wsModel.effort) : null,
          wsModel?.fast ? t("model.fast") : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return {
          wsId,
          name: ws?.name ?? wsId,
          sub:
            [proj?.name, isRemote ? src?.name : null, !ws ? t("set.perm.wsOfflineOrRemoved") : null]
              .filter(Boolean)
              .join(" · ") || wsId,
          summary,
          isRemote,
        };
      });
  }, [api.host.directory, execName, mem.byWorkspace, modelLabelOf, projectMap, t, workspaceMap]);

  const pinnedOrchRows = useMemo(() => {
    return Object.entries(mem.orchByWorkspace)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .map(([wsId, entry]) => {
        const ws = workspaceMap.get(wsId);
        const proj = ws ? projectMap.get(ws.projectId) : undefined;
        const summary = [
          entry.suite ? `${t("draft.suite")}: ${entry.suite}` : null,
          entry.profile ? `${t("draft.profile")}: ${entry.profile}` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return {
          wsId,
          name: ws?.name ?? wsId,
          sub: [proj?.name, summary].filter(Boolean).join(" · ") || summary,
        };
      });
  }, [mem.orchByWorkspace, projectMap, t, workspaceMap]);

  const hasLearnedMemory = Boolean(
    mem.lastExecutor ||
      Object.keys(mem.byExecutor).length > 0 ||
      Object.keys(mem.byModel).length > 0 ||
      Object.keys(mem.byWorkspace).length > 0,
  );

  const memoryModeSub =
    mem.memoryMode === "workspace"
      ? t("set.composer.memoryWorkspaceSub")
      : mem.memoryMode === "global"
        ? t("set.composer.memoryGlobalSub")
        : t("set.composer.memoryOffSub");

  const defaultExecLabel = mem.defaultExecutor ? execName(mem.defaultExecutor) : t("set.composer.defaultExecAuto");

  return (
    <SetSection
      setting="set.composer.section"
      title={t("set.composer.section")}
      actions={
        hasLearnedMemory ? (
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => {
              update((cur) => clearComposerMemory(cur), "composerMemoryList");
              api.overlays.toast(t("set.composer.clearedAll"), { kind: "ok" });
            }}
          >
            {t("set.composer.clearMemory")}
          </button>
        ) : undefined
      }
    >
      <Row
        setting="set.composer.memoryMode"
        title={t("set.composer.memoryMode")}
        sub={memoryModeSub}
        saved={saved === "composerMemoryMode"}
      >
        <Seg<ComposerMemoryMode>
          label={t("set.composer.memoryMode")}
          value={mem.memoryMode}
          options={[
            ["workspace", t("set.composer.memoryWorkspace")],
            ["global", t("set.composer.memoryGlobal")],
            ["off", t("set.composer.memoryOff")],
          ]}
          onChange={(mode) => update((cur) => ({ ...cur, memoryMode: mode }), "composerMemoryMode")}
        />
      </Row>

      {mem.memoryMode !== "off" ? (
        <Row
          setting="set.composer.rememberConv"
          title={t("set.composer.rememberConv")}
          sub={t("set.composer.rememberConvSub")}
          saved={saved === "composerRememberConv"}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={mem.rememberFromConversations}
            aria-label={t("set.composer.rememberConv")}
            onClick={() =>
              update(
                (cur) => ({ ...cur, rememberFromConversations: !cur.rememberFromConversations }),
                "composerRememberConv",
              )
            }
          />
        </Row>
      ) : null}

      <Row
        setting="set.composer.defaultExec"
        title={t("set.composer.defaultExec")}
        sub={t("set.composer.defaultExecSub")}
        saved={saved === "composerDefaultExec"}
      >
        <button
          type="button"
          className="perm-mode-pill is-interactive"
          aria-haspopup="menu"
          aria-label={`${t("set.composer.defaultExec")} · ${defaultExecLabel}`}
          onClick={(e) =>
            api.overlays.menu(
              e.currentTarget,
              [
                {
                  label: t("set.composer.defaultExecAuto"),
                  icon: "sparkles",
                  checked: mem.defaultExecutor === null,
                  run: () => update((cur) => pinDefaultExecutor(cur, null), "composerDefaultExec"),
                },
                ...(executorList.length > 0 ? [{ sep: true as const }] : []),
                ...executorList.map(([rawKey, exec]) => ({
                  label: exec.name,
                  sub: exec.protocol,
                  icon: "agent" as const,
                  checked: mem.defaultExecutor === rawKey,
                  run: () => update((cur) => pinDefaultExecutor(cur, rawKey), "composerDefaultExec"),
                })),
              ],
              { align: "end" },
            )
          }
        >
          {mem.defaultExecutor ? (
            <span className="set-logo" style={{ width: 14, height: 14 }}>
              <ExecLogo executor={mem.defaultExecutor} />
            </span>
          ) : (
            <Icon name="sparkles" cls="xs" />
          )}
          <span className="ell">{defaultExecLabel}</span>
          <Icon name="down" cls="xs" />
        </button>
      </Row>

      {rememberedExecRows.length +
        (mem.memoryMode === "workspace" ? rememberedWsRows.length : 0) +
        pinnedOrchRows.length >
      0 ? (
        <Disclosure
          variant="section"
          className="set-disc-in-group"
          summary={t("set.composer.rememberedExecs")}
          trailing={
            <span className="tag num">
              {rememberedExecRows.length +
                (mem.memoryMode === "workspace" ? rememberedWsRows.length : 0) +
                pinnedOrchRows.length}
            </span>
          }
        >
          {rememberedExecRows.length > 0 ? (
            <div className="perm-mem-block" data-setting="set.composer.rememberedExecs" tabIndex={-1}>
              <div className="perm-mem-head">
                <span>{t("set.composer.rememberedExecs")}</span>
                <span className="perm-mem-count num">{rememberedExecRows.length}</span>
              </div>
              <div className="perm-mem-list">
                {rememberedExecRows.map((item) => (
                  <div className="perm-mem-row" key={item.rawKey}>
                    <span className="set-logo" style={{ width: 22, height: 22, flex: "none" }}>
                      <ExecLogo executor={item.rawKey} />
                    </span>
                    <div className="perm-mem-copy">
                      <b className="ell">{item.name}</b>
                      <span className="ell">{item.summary}</span>
                    </div>
                    <div className="perm-mem-ctl">
                      {item.isPinned ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          data-tip={t("model.clearPinnedDefault")}
                          aria-label={t("model.clearPinnedDefault")}
                          onClick={() =>
                            update((cur) => clearExecutorModelDefault(cur, item.rawKey), "composerMemoryList")
                          }
                        >
                          <Icon name="pin" cls="xs" />
                          {t("set.composer.pinnedTag")}
                        </button>
                      ) : null}
                      {item.hasMemory ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("set.composer.forgetExecAria", { name: item.name })}
                          data-tip={t("set.composer.forgetExecAria", { name: item.name })}
                          onClick={() =>
                            update((cur) => forgetExecutorComposerMemory(cur, item.rawKey), "composerMemoryList")
                          }
                        >
                          <Icon name="x" cls="xs" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {mem.memoryMode === "workspace" && rememberedWsRows.length > 0 ? (
            <div className="perm-mem-block" data-setting="set.composer.rememberedWorkspaces" tabIndex={-1}>
              <div className="perm-mem-head">
                <span>{t("set.composer.rememberedWorkspaces")}</span>
                <span className="perm-mem-count num">{rememberedWsRows.length}</span>
              </div>
              <div className="perm-mem-list">
                {rememberedWsRows.map((item) => (
                  <div className="perm-mem-row" key={item.wsId}>
                    <span className="perm-ws-ic" aria-hidden="true">
                      <Icon name={item.isRemote ? "server" : "folder"} cls="sm" />
                    </span>
                    <div className="perm-mem-copy">
                      <b className="ell">{item.name}</b>
                      <span className="ell">{[item.summary, item.sub].filter(Boolean).join(" · ")}</span>
                    </div>
                    <div className="perm-mem-ctl">
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("set.composer.forgetWsAria", { name: item.name })}
                        data-tip={t("set.perm.forgetWorkspace")}
                        onClick={() =>
                          update((cur) => forgetWorkspaceComposerMemory(cur, item.wsId), "composerMemoryList")
                        }
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {pinnedOrchRows.length > 0 ? (
            <div className="perm-mem-block" data-setting="set.composer.pinnedOrchWorkspaces" tabIndex={-1}>
              <div className="perm-mem-head">
                <span>{t("set.composer.pinnedOrchWorkspaces")}</span>
                <span className="perm-mem-count num">{pinnedOrchRows.length}</span>
              </div>
              <div className="perm-mem-list">
                {pinnedOrchRows.map((item) => (
                  <div className="perm-mem-row" key={item.wsId}>
                    <span className="perm-ws-ic" aria-hidden="true">
                      <Icon name="suites" cls="sm" />
                    </span>
                    <div className="perm-mem-copy">
                      <b className="ell">{item.name}</b>
                      <span className="ell">{item.sub}</span>
                    </div>
                    <div className="perm-mem-ctl">
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("set.composer.forgetOrchAria", { name: item.name })}
                        data-tip={t("draft.orch.clearWorkspaceDefault")}
                        onClick={() =>
                          update((cur) => forgetWorkspaceOrchDefault(cur, item.wsId), "composerMemoryList")
                        }
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </Disclosure>
      ) : null}
    </SetSection>
  );
}
