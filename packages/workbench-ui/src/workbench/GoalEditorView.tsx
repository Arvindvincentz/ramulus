// Right-side split-pane Goal Editor (`goal:<agentId>`):
// Matches the calm side-by-side "Edit goal" experience grounded in Ramulus's Workbench
// design language, exposing only the native controls verified for the active Agent runtime.
import { nativeGoalSupportsAction } from "@ramulus/core";
import { formatNumber, formatRelativeShort } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { formatGoalDuration, goalStatusLabelKey, useGoalActions, useLiveGoalSeconds } from "./GoalDock.tsx";
import { agentKey, goalKey } from "./keys.ts";
import { useNow } from "./use-now.ts";
import "./goal-editor.css";

export function GoalEditorView({ agentId, paneId }: { agentId: string; paneId: string }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const agent = useHostTree((s) => s.agents.find((a) => a.id === agentId));
  const exec = useHostTree((s) => {
    if (!agent) return undefined;
    const list = api.host.executorsForWorkspace?.(agent.workspaceId) ?? s.executors;
    return list.find((e) => e.id === agent.executor);
  });
  const connection = useHostTree((s) =>
    agent ? (api.host.connectionForWorkspace?.(agent.workspaceId) ?? s.connection) : s.connection,
  );
  const ws = useHostTree((s) => (agent ? s.workspaces.find((w) => w.id === agent.workspaceId) : undefined));

  const nativeId = agent?.nativeRef?.nativeId ?? null;
  const goal = agent?.nativeGoal && agent.nativeGoal.nativeId === nativeId ? agent.nativeGoal : null;
  const executing = agent?.state === "running";
  const live = connection === "live";
  const disabled = !live || Boolean(agent?.archived || ws?.archived || ws?.unavailable);

  const hasFullGoals = Boolean(exec?.capabilities.goals);
  const canEdit = Boolean(goal && nativeGoalSupportsAction(goal, "edit", hasFullGoals));
  const canPause = Boolean(goal && nativeGoalSupportsAction(goal, "pause", hasFullGoals));
  const canResume = Boolean(goal && nativeGoalSupportsAction(goal, "resume", hasFullGoals));
  const canClear = Boolean(goal && nativeGoalSupportsAction(goal, "clear", hasFullGoals));
  const canBudget = Boolean(goal && nativeGoalSupportsAction(goal, "budget", hasFullGoals));
  const canRefresh = Boolean(goal && nativeGoalSupportsAction(goal, "refresh", hasFullGoals));

  const actions = useGoalActions(agent?.id, nativeId, goal, { paneId });

  const [draft, setDraft] = useState(() => goal?.objective ?? "");
  const lastSavedRef = useRef<string>(goal?.objective ?? "");
  const hadGoalRef = useRef(Boolean(goal));
  const mountedAtRef = useRef(Date.now());

  // Sync draft when remote objective updates while user has no local unsaved edits.
  useEffect(() => {
    const nextObjective = goal?.objective ?? "";
    if (!goal) {
      if (hadGoalRef.current) {
        hadGoalRef.current = false;
        api.closeTab(goalKey(agentId), paneId, { silent: true });
      }
      return;
    }
    hadGoalRef.current = true;
    setDraft((prev) => {
      if (prev === lastSavedRef.current || prev === nextObjective) {
        lastSavedRef.current = nextObjective;
        return nextObjective;
      }
      lastSavedRef.current = nextObjective;
      return prev;
    });
  }, [agentId, api, goal, paneId]);

  const relativeNow = useNow(Boolean(goal), 30_000);
  const liveSeconds = useLiveGoalSeconds(goal, Boolean(goal?.status === "active" && executing));
  const dirty = Boolean(goal && draft !== goal.objective);
  const trimmed = draft.trim();
  const canSave = Boolean(
    canEdit && dirty && trimmed.length > 0 && trimmed.length <= 16_000 && !disabled && !actions.busy,
  );

  const handleSave = useCallback(async () => {
    if (!canSave || !goal) return;
    const ok = await actions.run({ kind: "edit", objective: trimmed });
    if (ok) {
      lastSavedRef.current = trimmed;
      setDraft(trimmed);
      api.overlays.toast(t("goal.saved"), { kind: "ok" });
    }
  }, [actions, api.overlays, canSave, goal, t, trimmed]);

  const handleUndo = useCallback(() => {
    if (!goal) return;
    setDraft(goal.objective);
  }, [goal]);

  if (!agent || !goal) {
    return (
      <div className="gedit-empty">
        <EmptyState
          surface="stage"
          scene="conversation"
          title={t("goal.empty")}
          actions={
            agent ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => api.openTab(agentKey(agent.id), { dest: "workbench" })}
              >
                {t("goal.backToChat")}
              </button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const active = goal.status === "active";
  const completed = goal.status === "complete";
  const limited = goal.status === "budgetLimited";
  const canToggle = !completed && (active ? canPause : limited ? canBudget : canResume);
  const statusLabel = t(goalStatusLabelKey(goal.status));
  const elapsed = formatGoalDuration(liveSeconds, locale);
  const n = (v: number) => formatNumber(v, locale);
  const usage = goal.tokenBudget ? `${n(goal.tokensUsed)} / ${n(goal.tokenBudget)}` : n(goal.tokensUsed);

  const updatedAnchor = goal.updatedAt ?? goal.createdAt ?? mountedAtRef.current;
  const updatedLabel =
    relativeNow - updatedAnchor < 60_000
      ? t("goal.updatedJustNow")
      : t("goal.updatedAt", { time: formatRelativeShort(updatedAnchor, locale, relativeNow) });

  return (
    <div className="gedit-root" data-state={goal.status}>
      <header className="gedit-bar">
        <div className="gedit-bar-l">
          <span className="gedit-status-pill" data-state={goal.status} role="status">
            <span className="gedit-dot" aria-hidden="true" />
            <span>{statusLabel}</span>
          </span>
          <span className="gedit-updated">{updatedLabel}</span>
        </div>

        <div className="gedit-bar-r">
          {canEdit ? (
            <>
              <button
                type="button"
                className="ibtn"
                disabled={!dirty || actions.busy}
                aria-label={t("goal.undo")}
                data-tip={t("goal.undo")}
                onClick={handleUndo}
              >
                <Icon name="undo" cls="sm" />
              </button>
              <button
                type="button"
                className="btn sm primary gedit-save"
                disabled={!canSave}
                aria-busy={actions.busy || undefined}
                onClick={() => void handleSave()}
              >
                {actions.busy ? <span className="spin" /> : null}
                <span>{t("common.save")}</span>
              </button>
            </>
          ) : null}
        </div>
      </header>

      <main className="gedit-body">
        {goal.progressNote ? (
          <div className="gedit-progress" role="status" dir="auto">
            <Icon name="goal" cls="xs" />
            <span>{goal.progressNote}</span>
          </div>
        ) : null}

        {canEdit ? (
          <textarea
            className="gedit-textarea"
            value={draft}
            dir="auto"
            aria-label={t("goal.editTitle")}
            placeholder={t("goal.placeholder")}
            disabled={disabled || actions.busy}
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={(ev) => {
              if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "s") {
                ev.preventDefault();
                void handleSave();
              }
            }}
          />
        ) : (
          <div className="gedit-readonly-wrap">
            <div className="gedit-readonly" dir="auto">
              {goal.objective}
            </div>
            <p className="gedit-readonly-hint">
              <Icon name="info" cls="xs" />
              <span>{t("goal.readOnlyEditHint")}</span>
            </p>
          </div>
        )}
      </main>

      <footer className="gedit-foot">
        <div className="gedit-stats">
          <span className="gedit-stat num">
            <Icon name="clock" cls="xs" />
            <span>{elapsed}</span>
          </span>
          <span className="gedit-stat num">
            <span>{t("usage.metric.tokens")}</span>
            <strong>{usage}</strong>
          </span>
          {goal.turnsUsed !== undefined ? (
            <span className="gedit-stat num">
              <span>{t("goal.turns")}</span>
              <strong>{goal.maxTurns ? `${n(goal.turnsUsed)} / ${n(goal.maxTurns)}` : n(goal.turnsUsed)}</strong>
            </span>
          ) : null}
        </div>

        <div className="gedit-acts">
          {canRefresh ? (
            <button
              type="button"
              className="btn sm ghost"
              disabled={disabled || actions.busy}
              onClick={() => void actions.run({ kind: "refresh" })}
            >
              <Icon name="reload" cls="xs" />
              <span>{t("usage.refresh")}</span>
            </button>
          ) : null}
          {canBudget && !completed ? (
            <button
              type="button"
              className="btn sm ghost"
              disabled={disabled || actions.busy}
              onClick={actions.editBudget}
            >
              <Icon name="edit" cls="xs" />
              <span>{t("goal.budget")}</span>
            </button>
          ) : null}
          {canToggle ? (
            <button
              type="button"
              className="btn sm"
              disabled={disabled || actions.busy}
              onClick={() => (limited ? actions.editBudget() : void actions.run({ kind: active ? "pause" : "resume" }))}
            >
              <Icon name={active ? "pause" : limited ? "edit" : "play"} cls="xs" />
              <span>{t(active ? "goal.pause" : limited ? "goal.budget" : "goal.resume")}</span>
            </button>
          ) : null}
          {canClear ? (
            <button
              type="button"
              className="btn sm ghost gedit-clear"
              disabled={disabled || actions.busy}
              onClick={() => void actions.run({ kind: "clear" })}
            >
              <Icon name="trash" cls="xs" />
              <span>{t("common.clear")}</span>
            </button>
          ) : null}
        </div>
      </footer>
    </div>
  );
}
