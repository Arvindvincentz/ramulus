import {
  isGoalCommand,
  type Mention,
  type NativeGoal,
  type NativeGoalAction,
  nativeGoalSupportsAction,
  type SlashCommand,
} from "@ramulus/core";
import { formatNumber, type Locale } from "@ramulus/i18n/runtime";
import { useEffect, useRef, useState } from "react";
import { runCommand } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { formDialog } from "../ui/form-dialog.tsx";
import { ActivitySection } from "./ActivitySection.tsx";
import { goalKey } from "./keys.ts";
import { formatCompactDuration } from "./labels.ts";
import { useNow } from "./use-now.ts";
import "./goal-dock.css";

const GOAL_CONTROL_SUBCOMMANDS = new Set(["status", "show", "pause", "resume", "clear", "off", "stop", "done"]);

export interface ExtractedGoalCommand {
  token: string;
  name: "goal" | "autopilot" | "grind";
  body: string;
  isControl: boolean;
}

/**
 * Extracts a leading catalog-backed `/goal`, `/autopilot`, or `/grind` command prefix
 * from a user message so the bubble displays clean objective prose and the caption sits below.
 */
export function extractGoalCommand(
  text: string,
  mentions: readonly Mention[],
  rawMode = false,
): ExtractedGoalCommand | null {
  if (rawMode) return null;
  const prefix = /^\/(goal|autopilot|grind)(?=\s|$)/.exec(text);
  if (!prefix) return null;
  const name = prefix[1] as "goal" | "autopilot" | "grind";
  const token = prefix[0];
  const backed = mentions.some(
    (m) => m.kind === "command" && m.ref === name && (!m.invokeText || m.invokeText === token),
  );
  if (!backed) return null;
  const body = text.slice(token.length).trimStart();
  const isControl = !body || GOAL_CONTROL_SUBCOMMANDS.has(body.trim().toLowerCase());
  return { token, name, body, isControl };
}

/** Crisp compact elapsed duration (`0s`, `7s`, `1m 12s`, `1h 4m`) localized per active locale. */
export function formatGoalDuration(seconds: number, locale: Locale): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (total < 60) {
    return formatNumber(total, locale, { style: "unit", unit: "second", unitDisplay: "narrow" });
  }
  if (total < 3600) {
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    const minStr = formatNumber(mins, locale, { style: "unit", unit: "minute", unitDisplay: "narrow" });
    return secs > 0
      ? `${minStr} ${formatNumber(secs, locale, { style: "unit", unit: "second", unitDisplay: "narrow" })}`
      : minStr;
  }
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const hrStr = formatNumber(hrs, locale, { style: "unit", unit: "hour", unitDisplay: "narrow" });
  return mins > 0
    ? `${hrStr} ${formatNumber(mins, locale, { style: "unit", unit: "minute", unitDisplay: "narrow" })}`
    : hrStr;
}

/** Monotonic live elapsed-second counter anchored to the latest authoritative goal snapshot. */
export function useLiveGoalSeconds(goal: NativeGoal | null | undefined, ticking: boolean): number {
  const now = useNow(Boolean(goal && ticking), 1000);
  const anchorRef = useRef<{ nativeId: string; base: number; at: number } | null>(null);
  const base = Math.max(0, Math.floor(goal?.timeUsedSeconds ?? 0));
  const nativeId = goal?.nativeId ?? "";

  useEffect(() => {
    anchorRef.current = ticking ? { nativeId, base, at: Date.now() } : null;
  }, [nativeId, base, ticking]);

  if (!goal) return 0;
  if (!ticking) return base;
  const anchor = anchorRef.current;
  if (!anchor || anchor.nativeId !== nativeId || anchor.base !== base) {
    return base;
  }
  return base + Math.max(0, Math.floor((now - anchor.at) / 1000));
}

export function goalStatusLabelKey(status: NativeGoal["status"]) {
  switch (status) {
    case "active":
      return "goal.pursuing" as const;
    case "paused":
      return "goal.pausedLabel" as const;
    case "blocked":
      return "goal.blockedLabel" as const;
    case "budgetLimited":
      return "goal.budgetLimitedLabel" as const;
    case "usageLimited":
      return "goal.usageLimitedLabel" as const;
    case "complete":
      return "goal.complete" as const;
  }
}

/** Keep prompt commands on their original wire protocol, including argument case. */
export function matchGoalDraft(text: string, commands: readonly SlashCommand[]) {
  const match = /^\/(goal|autopilot|grind)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const command = commands.find((c) => c.name === match[1] && isGoalCommand(c));
  if (!command) return null;
  return { command, args: match[2] ?? "" };
}

export function shouldConfirmGoalStop(text: string, commands: readonly SlashCommand[]): boolean {
  const match = /^\/(goal|grind)\s+(clear|off|stop|done)$/i.exec(text.trim());
  if (!match) return false;
  const name = match[1]?.toLowerCase() ?? "goal";
  const verb = match[2]?.toLowerCase() ?? "";
  const command = commands.find((c) => c.name === name && (!c.invokeText || c.invokeText === `/${name}`));
  // A pasted command may arrive before discovery or while offline. Keep the
  // confirmation in that case, but leave known skills and Host actions alone.
  if (!command) return name === "goal";
  if (command.execution !== "prompt" || !isGoalCommand(command)) return false;
  return !command.goalActions || command.goalActions.some((a) => a === verb);
}

export function GoalCommandPreview({
  command,
  args,
  hasSession,
  mode = false,
  readOnly = false,
  stage,
}: {
  command: SlashCommand;
  args: string;
  hasSession: boolean;
  mode?: boolean;
  readOnly?: boolean;
  stage: (arg: string) => void;
}) {
  const t = useT();
  const structured = command.hostAction === "goal";
  const actions = structured ? (["status", "pause", "resume", "clear"] as const) : command.goalActions;
  const restricted = readOnly && command.goalRequiresTools;
  const hint = restricted
    ? t("goal.readOnly")
    : structured
      ? t("goal.enter")
      : command.argumentHint || command.description;
  const shortcuts = !args && !!actions?.length && (hasSession || !structured);
  const compact = mode && !restricted;
  if (compact && (structured || !hasSession || !shortcuts)) return null;
  return (
    <section className={compact ? "goal-shortcuts" : "goal-dock goal-preview"} aria-label={t("goal.nativeCommand")}>
      {!compact ? (
        <div className="goal-row goal-command-row">
          <span className="goal-summary goal-command-summary">
            <span className="goal-mark" aria-hidden="true">
              <Icon name="goal" cls="sm" />
            </span>
            <span className="goal-command-copy">
              <strong className="goal-status">{t("goal.nativeCommand")}</strong>{" "}
              <code className="goal-title" dir="ltr">
                /{command.name}
              </code>
              {hint && (!args || (restricted && !actions?.some((a) => a === args))) ? (
                <span className="goal-hint" dir="auto">
                  {hint}
                </span>
              ) : null}
            </span>
          </span>
        </div>
      ) : null}
      {shortcuts ? (
        <div className="goal-actions">
          {actions
            .filter(
              (a) =>
                !(restricted && a === "resume") &&
                ((a !== "stop" && a !== "done") || !command.goalActions?.includes("clear")),
            )
            .map((a) => (
              <button
                type="button"
                className="btn sm ghost"
                key={a}
                dir="auto"
                data-goal-argument={a}
                title={`/${command.name} ${a}`}
                onClick={() => stage(a)}
              >
                {t(
                  a === "pause"
                    ? "goal.pause"
                    : a === "resume"
                      ? "goal.resume"
                      : a === "status"
                        ? "goal.show"
                        : "common.clear",
                )}
                {a === "off" ? <code dir="ltr">off</code> : null}
              </button>
            ))}
        </div>
      ) : null}
    </section>
  );
}

export function parseGoalAction(input: string): NativeGoalAction {
  const text = input.trim();
  switch (text.toLowerCase()) {
    case "":
    case "show":
    case "status":
      return { kind: "refresh" };
    case "pause":
      return { kind: "pause" };
    case "resume":
      return { kind: "resume" };
    case "clear":
      return { kind: "clear" };
    default:
      return { kind: "set", objective: text.replace(/^--\s+/, "") };
  }
}

export function useGoalActions(
  agentId: string | undefined,
  nativeId: string | null | undefined,
  goal: NativeGoal | null | undefined,
  opts?: { paneId?: string | undefined; openOnRefresh?: boolean | undefined },
) {
  const api = useShell();
  const t = useT();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [expandedThread, setExpandedThread] = useState<string | null>(null);
  const open = Boolean(nativeId && expandedThread === nativeId);
  const setOpen = (value: boolean) => setExpandedThread(value ? (nativeId ?? null) : null);

  function openEditor() {
    if (!agentId) return;
    api.openTab(goalKey(agentId), {
      dest: "workbench",
      beside: opts?.paneId ? { paneId: opts.paneId } : true,
    });
  }

  async function run(action: NativeGoalAction): Promise<boolean> {
    if (!agentId || lock.current) return false;
    lock.current = true;
    try {
      if (
        action.kind === "clear" &&
        !(await api.overlays.confirm({
          title: t("goal.clear"),
          body: goal?.objective ?? t("goal.title"),
          ok: t("common.clear"),
          danger: true,
        }))
      )
        return false;
      setBusy(true);
      const result = await runCommand(api.host, "agent.goal", { agentId, nativeId: nativeId ?? null, action });
      if (result.error) {
        api.overlays.toast(result.error, { kind: "err" });
        return false;
      }
      if (action.kind === "refresh") {
        if (result.receipt?.result?.hasGoal === "false") {
          api.overlays.toast(t("goal.empty"), { kind: "info" });
        } else {
          setOpen(true);
          if (opts?.openOnRefresh) openEditor();
        }
      }
      if (action.kind === "clear") {
        setOpen(false);
        api.closeTab(goalKey(agentId), undefined, { silent: true });
      }
      return true;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function editBudget() {
    if (!goal) return;
    formDialog(api.overlays, {
      title: t("goal.budget"),
      ok: goal.status === "budgetLimited" ? t("goal.resume") : t("common.save"),
      fields: [
        {
          id: "budget",
          label: t("usage.metric.tokens"),
          optional: true,
          value: goal.tokenBudget?.toString() ?? "",
          placeholder: t("goal.unlimited"),
        },
      ],
      submit: async (values) => {
        const raw = values.budget?.trim() ?? "";
        const tokenBudget = raw ? Number(raw) : null;
        if (
          tokenBudget !== null &&
          (!/^\d+$/.test(raw) || !Number.isSafeInteger(tokenBudget) || tokenBudget <= goal.tokensUsed)
        )
          return { field: "budget", message: t("goal.more") };
        return (await run({ kind: "budget", tokenBudget, resume: goal.status === "budgetLimited" }))
          ? null
          : { field: "_", message: t("common.retry") };
      },
    });
  }

  return { busy, open, setOpen, run, editBudget, openEditor };
}

export function GoalDock({
  goal,
  actions,
  disabled,
  readOnly = false,
  executing = false,
  onOpenEditor,
}: {
  goal: NativeGoal;
  actions: Pick<ReturnType<typeof useGoalActions>, "busy" | "open" | "setOpen" | "run" | "editBudget">;
  disabled: boolean;
  readOnly?: boolean;
  executing?: boolean;
  onOpenEditor?: (() => void) | undefined;
}) {
  const { busy, open, setOpen, run, editBudget } = actions;
  const t = useT();
  const locale = useLocale();
  const active = goal.status === "active";
  const completed = goal.status === "complete";
  const limited = goal.status === "budgetLimited";
  const hasFullGoals = !readOnly;

  const canPause = nativeGoalSupportsAction(goal, "pause", hasFullGoals);
  const canResume = nativeGoalSupportsAction(goal, "resume", hasFullGoals);
  const canClear = nativeGoalSupportsAction(goal, "clear", hasFullGoals);
  const canEdit = nativeGoalSupportsAction(goal, "edit", hasFullGoals);
  const canBudget = nativeGoalSupportsAction(goal, "budget", hasFullGoals);
  const canRefresh = nativeGoalSupportsAction(goal, "refresh", hasFullGoals);
  const canToggle = !completed && (active ? canPause : limited ? canBudget : canResume);
  const hasInlinePanelActions = canBudget || canRefresh || canClear;

  const statusLabel = t(goalStatusLabelKey(goal.status));
  const liveSeconds = useLiveGoalSeconds(goal, active && executing);
  const elapsed = formatGoalDuration(liveSeconds, locale);
  const n = (v: number) => formatNumber(v, locale);
  const usage = goal.tokenBudget ? `${n(goal.tokensUsed)} / ${n(goal.tokenBudget)}` : n(goal.tokensUsed);

  const toggleLabel = t(active ? "goal.pause" : limited ? "goal.budget" : "goal.resume");
  const expandLabel = t(canEdit ? "goal.expand" : "goal.inspect");
  const inlineOpen = !onOpenEditor && open;

  return (
    <ActivitySection
      className="goal-dock"
      data-state={goal.status}
      data-executing={active && executing ? "true" : undefined}
      aria-label={t("goal.title")}
      aria-busy={busy || undefined}
    >
      <div className="goal-row">
        <button
          type="button"
          className="goal-summary"
          title={onOpenEditor ? expandLabel : undefined}
          aria-expanded={onOpenEditor ? undefined : inlineOpen}
          onClick={() => (onOpenEditor ? onOpenEditor() : setOpen(!open))}
        >
          <span className="goal-mark" aria-hidden="true">
            <Icon name={completed ? "check" : "goal"} cls="sm" />
          </span>
          <span className={active && onOpenEditor ? "sr-only" : "goal-status"} role="status">
            {statusLabel}
          </span>
          <span className="goal-title" dir="auto">
            {inlineOpen ? null : goal.objective}
          </span>
        </button>

        <div className="goal-trail">
          {!inlineOpen && goal.tokenBudget ? (
            <span className="goal-count num" title={`${t("usage.metric.tokens")}: ${usage}`}>
              {usage}
            </span>
          ) : null}
          <span className="goal-timer num" title={elapsed}>
            {formatCompactDuration(liveSeconds)}
          </span>
          {busy ? (
            <span className="goal-busy-slot" aria-hidden="true">
              <span className="spin" />
            </span>
          ) : (
            <div className="goal-icon-acts">
              {canClear ? (
                <button
                  type="button"
                  className="goal-icon-btn"
                  data-goal-action="clear"
                  disabled={disabled}
                  aria-label={t("goal.clearAction")}
                  data-tip={t("goal.clearAction")}
                  onClick={() => void run({ kind: "clear" })}
                >
                  <Icon name="trash" cls="xs" />
                </button>
              ) : null}
              {canToggle ? (
                <button
                  type="button"
                  className="goal-icon-btn goal-toggle"
                  data-goal-action={active ? "pause" : limited ? "budget" : "resume"}
                  data-resume={!active ? "true" : undefined}
                  disabled={disabled}
                  aria-label={toggleLabel}
                  data-tip={toggleLabel}
                  onClick={() => (limited ? editBudget() : void run({ kind: active ? "pause" : "resume" }))}
                >
                  <Icon name={active ? "pause" : limited ? "edit" : "play"} cls="sm" />
                </button>
              ) : null}
              {onOpenEditor ? (
                <button
                  type="button"
                  className="goal-icon-btn goal-expand-btn"
                  data-goal-action="expand"
                  aria-label={expandLabel}
                  data-tip={expandLabel}
                  onClick={onOpenEditor}
                >
                  <Icon name="fullscreen" cls="xs" />
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>

      {inlineOpen ? (
        <div className="goal-info">
          <div className="goal-text" dir="auto">
            {goal.objective}
          </div>
          {goal.progressNote ? (
            <div className="goal-progress-note" dir="auto">
              {goal.progressNote}
            </div>
          ) : null}
          <div className="goal-details">
            <span className="num">
              {t("usage.metric.tokens")} {usage}
            </span>
            <span className="num">
              <Icon name="clock" cls="xs" />
              {elapsed}
            </span>
            {hasInlinePanelActions ? (
              <div className="goal-actions">
                {canBudget && !completed && !limited ? (
                  <button type="button" disabled={disabled || busy} className="btn sm ghost" onClick={editBudget}>
                    {t("goal.budget")}
                  </button>
                ) : null}
                {canRefresh ? (
                  <button
                    type="button"
                    disabled={disabled || busy}
                    className="btn sm ghost"
                    onClick={() => void run({ kind: "refresh" })}
                  >
                    {t("usage.refresh")}
                  </button>
                ) : null}
                {canClear ? (
                  <button
                    type="button"
                    disabled={disabled || busy}
                    className="btn sm ghost"
                    onClick={() => void run({ kind: "clear" })}
                  >
                    {t("common.clear")}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </ActivitySection>
  );
}
