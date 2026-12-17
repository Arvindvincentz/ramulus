import { type ComputerClient, HostRequestError, newCommandId } from "@ramulus/client";
import type { CommandOf, ComputerLiveRunnerStatus, ComputerSession } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { formatUserError } from "../errors.ts";
import { useConversation, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ComputerLiveCapsuleSubmission } from "../platform.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { agentKey, computerKey } from "../workbench/keys.ts";
import { openComputerWizard } from "./ComputerWizard.tsx";

type Delivery = ComputerLiveCapsuleSubmission["status"];
type Draft = { text: string; source: "field" | "voice" | "capsule" };
type Instruction = {
  draft: Draft;
  at: number;
  sentBefore: number;
  submissionId?: string;
  commandId: string;
  command?: CommandOf<"agent.create" | "agent.send">;
};

type TaskContext = {
  session: ComputerSession | null | undefined;
  hostName?: string | null | undefined;
  computer: ComputerClient;
  loop: ComputerLiveRunnerStatus | null;
  enabled: boolean;
  compact: boolean;
  onStatus(status: ComputerLiveRunnerStatus): void;
};

/** Draft and receipt recovery stay in memory and belong to one Live run.
 * Never feed a dictated instruction to the remote keyboard. */
export function useLiveTask({ session, hostName, computer, loop, enabled, compact, onStatus }: TaskContext) {
  const api = useShell();
  const t = useT();
  const id = session?.id;
  const workspaceId = session?.workspaceId;
  const run = loop?.sessionId === id && loop?.running ? loop.liveRunId : undefined;
  const active = Boolean(
    run &&
      session?.mode === "live" &&
      enabled &&
      !session.preempted &&
      loop?.state !== "paused" &&
      loop?.state !== "error" &&
      loop?.state !== "connecting",
  );
  const standard = loop?.effectiveProvider === "standard_agent";
  const draft = useComputerDestStore((s) => (id ? s.liveDrafts[id] : undefined));
  const template = draft && draft.workspaceId === workspaceId ? draft : null;
  const [picked, setPicked] = useState<string | null>(null);
  const [accepted, setAccepted] = useState<{ agentId: string; turnId?: string; at: number; sentBefore: number } | null>(
    null,
  );
  // Each edit gets a new identity, even if its text matches the previous request.
  // Consecutive microphone finals can arrive before React renders a new field.
  const inbox = useRef<Draft[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  function replaceDrafts(next: Draft[]) {
    inbox.current = next;
    setDrafts(next);
  }
  const text = drafts[0]?.text ?? "";
  const submissions = useRef(new Set<string>());
  const pickButton = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef({ run, id });
  const pending = useRef<string | null>(null);
  const retry = useRef<Instruction | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const agents = useHostTree((s) => (standard ? s.agents : null));
  const bound = session?.agentId ?? accepted?.agentId;
  const selected = standard ? (bound ?? picked) : null;
  const agent = agents?.find(
    (a) => a.id === selected && a.workspaceId === workspaceId && !a.archived && !a.nativeSubagent,
  );
  const executor = agent?.executor ?? (!selected ? template?.executor : undefined);
  const executorInfo = useHostTree((s) =>
    standard && workspaceId && executor
      ? (api.host.executorsForWorkspace?.(workspaceId) ?? s.executors).find((item) => item.id === executor)
      : undefined,
  );
  const unavailable = Boolean(executor && (!executorInfo || executorInfo.capabilities.imageInput !== true));
  const missing = !!selected && !agent;
  const model = standard
    ? [agent ? (agent.model ?? agent.executor) : (template?.model ?? executor), agent ? agent.effort : template?.effort]
        .filter(Boolean)
        .join(" · ")
    : loop?.model;
  const ready =
    active && (standard ? Boolean((agent || (!selected && template)) && !unavailable) : !!computer.sendLiveInstruction);
  const conversation = useConversation(accepted && standard && active ? accepted.agentId : null);
  const message =
    accepted &&
    conversation?.items.findLast(
      (item) =>
        item.kind === "agent_message" &&
        !item.subagentId &&
        item.createdAt >= accepted.at &&
        (!accepted.turnId || item.turnId === accepted.turnId),
    );
  const reply = message?.kind === "agent_message" ? message.text.trim().slice(-2000) : null;
  useLayoutEffect(() => {
    current.current = { run, id };
    pending.current = null;
    retry.current = null;
    setPicked(null);
    setAccepted(null);
    inbox.current = [];
    setDrafts([]);
    submissions.current.clear();
    setError("");
    setBusy(false);
    setOpen(null);
    return () => {
      current.current = { run: undefined, id: undefined };
      pending.current = null;
    };
  }, [run, id]);

  function resolveCapsule(submissionId: string | undefined, status: Delivery) {
    if (!id || !run || !submissionId || current.current.id !== id || current.current.run !== run) return;
    void api.platform.computerLive
      ?.resolveCapsuleSubmission?.({ sessionId: id, liveRunId: run, submissionId, status })
      .catch(() => {});
  }

  function advance(status: Exclude<Delivery, "unknown">) {
    // Resolving an unknown outcome in the Workbench must release that exact
    // capsule submission, even when the next draft contains identical text.
    resolveCapsule(retry.current?.submissionId, status);
    const tail = inbox.current.slice(1);
    replaceDrafts(tail);
    setOpen(tail.length > 0);
    setError("");
    retry.current = null;
  }

  const submit = async (raw: string, source: Draft["source"], submissionId?: string): Promise<Delivery> => {
    const instruction = raw.trim();
    if (!instruction || !run || !id || current.current.run !== run || current.current.id !== id || !active)
      return "rejected";
    const original = retry.current;
    if (
      (!ready && !(original?.command && api.host.recoverReceipt)) ||
      pending.current ||
      (source === "voice" && (original || error || inbox.current.length))
    ) {
      if (source === "voice") {
        replaceDrafts([...inbox.current.filter((item) => item.text.trim()), { text: instruction, source }]);
        setOpen(true);
      }
      return "rejected";
    }
    if (
      original &&
      (original.draft.text.trim() !== instruction || (source === "capsule" && original.draft.source !== "capsule"))
    )
      return "rejected";
    const draft = original?.draft ?? (source === "field" ? inbox.current[0] : { text: instruction, source });
    if (!draft) return "rejected";
    const commandId = original?.commandId ?? newCommandId();
    const attempt: Instruction = original ?? {
      draft,
      commandId,
      at: Date.now(),
      ...(submissionId ? { submissionId } : {}),
      sentBefore: loop?.instructionsSent ?? 0,
    };
    pending.current = commandId;
    setBusy(true);
    setError("");
    const valid = () => current.current.run === run && current.current.id === id && pending.current === commandId;
    const retain = (status: "unknown" | "rejected", reason: string): Delivery => {
      if (!valid()) return "unknown";
      if (status === "rejected" && original?.submissionId) {
        // The capsule restores its rejected draft. Keep a later Workbench
        // edit in place rather than offering two copies for submission.
        advance("rejected");
        return status;
      }
      retry.current = status === "unknown" ? attempt : null;
      // A definite capsule rejection restores the input in its own window.
      // Unknown delivery also exposes a way to check the original in Workbench.
      if (status === "unknown" || source !== "capsule") {
        if (inbox.current[0] !== draft) replaceDrafts([draft, ...inbox.current]);
        setOpen(true);
      }
      setError(reason);
      return status;
    };
    const unknown = () => retain("unknown", t("computer.liveTask.unknown"));
    try {
      if (standard) {
        const context = { computerSessionId: id, computerLiveRunId: run, text: instruction, mentions: [] };
        const command: CommandOf<"agent.send" | "agent.create"> | undefined =
          original?.command ??
          (agent
            ? { ...context, type: "agent.send", commandId, agentId: agent.id, mode: "steer" }
            : template
              ? { ...template, ...context, type: "agent.create", commandId, guidanceScenario: "computer_live" }
              : undefined);
        if (!command || (original && !original.command)) return unknown();
        attempt.command = command;
        // Look up the exact original. A later draft can supersede that intent,
        // so a missing receipt is never permission to retransmit it.
        let receipt = original ? await api.host.recoverReceipt?.(command) : null;
        if (!valid()) return "unknown";
        if (!receipt) {
          if (original && (inbox.current.length > 1 || api.host.recoverReceipt || original.draft.source === "capsule"))
            return unknown();
          const { type, commandId: cid, ...input } = command;
          receipt = await api.host.command(type, input, cid);
          if (!valid()) return "unknown";
        }
        if (!receipt || receipt.commandId !== commandId || receipt.error?.code === "outcome_unknown") return unknown();
        if (receipt.status !== "accepted")
          return retain("rejected", formatUserError(receipt.error ?? t("host.operation.failed"), t));
        const agentId = receipt.result?.agentId ?? (command.type === "agent.send" ? command.agentId : undefined);
        if (agentId) {
          const turnId = receipt.result?.turnId;
          setAccepted((previous) => ({
            agentId,
            at: attempt.at,
            sentBefore: attempt.sentBefore,
            ...(turnId
              ? { turnId }
              : previous?.agentId === agentId && previous.turnId
                ? { turnId: previous.turnId }
                : {}),
          }));
          useComputerDestStore.getState().setLiveDraft(id, null);
          void api.host.loadConversation(agentId, { silent: true, reuseCurrent: true }).catch(() => {});
        }
      } else {
        if (!computer.sendLiveInstruction || original?.command || (original && inbox.current.length > 1))
          return unknown();
        const next = await computer.sendLiveInstruction(id, { liveRunId: run, commandId, text: instruction });
        if (!valid() || next.liveRunId !== run || next.sessionId !== id) return unknown();
        onStatus(next);
      }
      if (inbox.current[0] === draft) advance("accepted");
      return "accepted";
    } catch (err) {
      if (
        !original &&
        err instanceof HostRequestError &&
        err.code !== "outcome_unknown" &&
        [400, 401, 403, 404, 409, 413, 422, 429].includes(err.status)
      )
        return retain("rejected", formatUserError(err, t));
      return unknown();
    } finally {
      if (valid()) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  function submitCapsule(raw: string, submissionId?: string) {
    if (submissionId) {
      if (submissions.current.has(submissionId)) return;
      submissions.current.add(submissionId);
    }
    void submit(raw, "capsule", submissionId).then((status) => resolveCapsule(submissionId, status));
  }

  function openTask() {
    setOpen(true);
    requestAnimationFrame(() => {
      if (current.current.run !== run || current.current.id !== id) return;
      if (standard && !ready && pickButton.current && !pickButton.current.disabled) pickButton.current.focus();
      else field.current?.focus();
    });
  }

  function selectAgent(anchor: HTMLElement) {
    const available = workspaceId
      ? (api.host.executorsForWorkspace?.(workspaceId) ?? api.host.getState().executors)
      : [];
    const choices = (agents ?? []).filter(
      (a) =>
        a.workspaceId === workspaceId &&
        !a.archived &&
        !a.nativeSubagent &&
        available.some((exec) => exec.id === a.executor && exec.capabilities.imageInput === true),
    );
    api.overlays.menu(
      anchor,
      [
        ...choices.map((a) => ({
          label: a.title,
          checked: a.id === selected,
          run: () => {
            if (bound && id && workspaceId) {
              // Rebinding a previously authorized task requires fresh consent.
              // Leave the previous conversation untouched if the picker is cancelled.
              openComputerWizard(api, {
                liveSubMode: "guide",
                workspaceId,
                agentId: a.id,
                hostKey: api.host.directory?.sourceForWorkspace(workspaceId)?.key ?? null,
                onOpened: (next) => {
                  if (current.current.run === run && current.current.id === id)
                    void computer
                      .stopLiveLoop?.(id)
                      .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
                  api.openTab(computerKey(next.id), { dest: "workbench" });
                },
              });
              return;
            }
            setPicked(a.id);
            setError("");
          },
        })),
        {
          label: t("computer.copilot.newAgent"),
          icon: "edit" as const,
          run: () => api.actions.newAgent(workspaceId ?? null),
        },
      ],
      { align: "start" },
    );
  }
  function toggle() {
    if (!expanded) requestAnimationFrame(() => field.current?.focus());
    setOpen(!expanded);
  }
  const scope = [hostName, session?.target.label].filter(Boolean).join(" · ");
  const explanation = !run
    ? t("computer.liveTask.update")
    : standard
      ? unavailable
        ? t("computer.liveTask.unsupported")
        : t("computer.liveTask.saved")
      : t("computer.liveBar.tierRealtime");
  const degraded = loop?.degradedReason;
  const fallback =
    degraded === "realtime_connect_failed_using_standard_mode" ||
    degraded === "realtime_direct_disabled_by_policy" ||
    (standard && loop?.requestedProvider !== "auto" && loop?.requestedProvider !== "standard_agent");
  // Keep a draft, a user-opened field and recovery messages visible across rotation.
  const expanded =
    open ??
    (standard &&
      !accepted &&
      !loop?.instructionsSent &&
      (!compact || !!text || !!error || fallback || unavailable || missing));
  const uncertain = retry.current !== null;
  const checkOnly =
    uncertain &&
    standard &&
    (drafts.length > 1 || !!api.host.recoverReceipt || retry.current?.draft.source === "capsule");
  const canSend =
    (ready || (active && checkOnly && !!api.host.recoverReceipt)) &&
    !busy &&
    !!text.trim() &&
    !(uncertain && !standard && drafts.length > 1);
  const discardLabel = [t("draft.discardSaved"), text].filter(Boolean).join(" · ");
  const sendLabel = checkOnly ? t("queue.checkReceipt") : uncertain ? t("common.retry") : t("common.send");
  const panel =
    expanded && loop?.running && enabled && !session?.preempted && loop.state !== "paused" ? (
      <form
        className="comp-live-task"
        data-testid="computer-live-task"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSend) void submit(text, "field");
        }}
      >
        <div className="comp-live-task-head">
          <span className="ell" title={scope}>
            {scope}
          </span>
          {standard ? (
            <button
              type="button"
              ref={pickButton}
              className="pill"
              disabled={busy || uncertain}
              onClick={(e) => {
                if (bound && !unavailable && !missing) api.openTab(agentKey(bound), { dest: "workbench" });
                else selectAgent(e.currentTarget);
              }}
              title={agent?.title ?? model ?? undefined}
            >
              <span className="ell">
                {unavailable || missing
                  ? t("computer.liveTask.pick")
                  : model || agent?.title || t("computer.liveTask.pick")}
              </span>
              <Icon name={bound && !unavailable && !missing ? "arrowDiag" : "down"} cls="xs" />
            </button>
          ) : (
            <span className="ell">{model}</span>
          )}
        </div>
        <div className="comp-live-task-field">
          <input
            ref={field}
            onFocus={() => setOpen(true)}
            value={text}
            maxLength={4000}
            disabled={!active}
            readOnly={uncertain}
            placeholder={t("computer.liveTask.placeholder")}
            aria-label={t("computer.liveTask.placeholder")}
            onChange={(e) => {
              if (uncertain) return;
              setOpen(true);
              const value = e.currentTarget.value;
              replaceDrafts(
                !value && inbox.current.length <= 1
                  ? []
                  : [{ text: value, source: "field" }, ...inbox.current.slice(1)],
              );
              setError("");
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                setOpen(false);
              }
            }}
          />
          {drafts.length > 1 || uncertain ? (
            <button
              type="button"
              className="comp-live-icon-btn"
              disabled={busy}
              aria-label={discardLabel}
              data-tip={discardLabel}
              onClick={() => {
                if (pending.current || inbox.current[0] !== drafts[0]) return;
                advance("discarded");
                if (inbox.current.length) field.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
          <button
            className="comp-live-icon-btn"
            type="submit"
            disabled={!canSend}
            title={sendLabel}
            aria-label={sendLabel}
          >
            {busy ? (
              <span className="spin" />
            ) : (
              <Icon name={checkOnly ? "search" : uncertain ? "reload" : "up"} cls="sm" />
            )}
          </button>
        </div>
        {drafts[1] ? (
          <div className="comp-live-task-head" data-testid="live-held-drafts">
            <span className="ell" role="status" title={drafts[1].text}>
              {t("queue.headerHeld", { n: drafts.length - 1 })} · {drafts[1].text}
            </span>
          </div>
        ) : null}
        {error ? (
          <div role="alert" className="comp-live-task-error">
            {error}
          </div>
        ) : null}
        <div className="comp-live-task-info" role="status">
          {fallback ? `${t("computer.liveTask.fallback")} ` : ""}
          {explanation}
        </div>
        {loop.framesCaptured !== undefined && (loop.framesCaptured > 0 || loop.captureFailures || loop.sendFailures) ? (
          <Disclosure
            className="comp-live-metrics"
            summary={t("computer.liveTask.counts", { sent: loop.framesSent, captured: loop.framesCaptured })}
          >
            <div className="comp-live-task-info">
              {t("computer.liveStats.deliveries", {
                responses: loop.responsesReceived ?? 0,
                failures: (loop.captureFailures ?? 0) + (loop.sendFailures ?? 0) + (loop.toolFailures ?? 0),
                dropped: loop.framesDropped ?? 0,
              })}
            </div>
            {!standard ? (
              <div className="comp-live-task-info">
                {t("computer.liveStats.audio", { sent: loop.audioChunksSent, received: loop.audioChunksReturned ?? 0 })}
              </div>
            ) : null}
            <dl className="comp-live-timing-list">
              {(["capture", "feedback", "tool", "changedFrame", "interrupt"] as const).map((stage) => {
                const timing = loop.timings?.[stage];
                return (
                  <div key={stage}>
                    <dt>{t(`computer.liveStats.${stage}`)}</dt>
                    <dd className="num">
                      {timing ? `P50 ${timing.p50Ms} · P95 ${timing.p95Ms} ms (n=${timing.samples})` : "—"}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </Disclosure>
        ) : null}
      </form>
    ) : null;
  const handoff =
    accepted?.turnId &&
    agent?.state === "running" &&
    agent.id === accepted.agentId &&
    standard &&
    session?.liveSubMode === "act" &&
    !session?.preempted
      ? { agentId: agent.id, turnId: accepted.turnId }
      : null;
  // Never attribute a pre-existing running Agent or an earlier send counter to this request.
  const turn = accepted?.turnId ? conversation?.turns.find((item) => item.id === accepted.turnId) : undefined;
  const failed = turn?.status === "failed" || turn?.status === "interrupted";
  function progress() {
    if (busy) return t(uncertain ? "recovery.checking" : "live.sending");
    if (uncertain) return t("state.unknown");
    if (error) return t("computer.liveTask.deliveryFailed");
    if (failed) return t(turn?.status === "failed" ? "state.failed" : "state.interrupted");
    if (reply) return null;
    if (turn?.status === "running") return t(agent?.state === "waiting" ? "state.waiting" : "state.running");
    if (turn?.status === "completed") return t("state.done");
    if (turn?.status === "unknown") return t("state.unknown");
    if (accepted)
      return t(
        (loop?.instructionsSent ?? 0) > accepted.sentBefore ? "computer.liveTask.sent" : "computer.liveTask.submitted",
      );
    return null;
  }
  const progressLabel = progress();
  return {
    ready,
    canSelectAgent: active && standard && !ready,
    standard,
    expanded,
    toggle,
    panel,
    submit,
    submitCapsule,
    openTask,
    progressLabel,
    agentId: bound,
    model,
    handoff,
    reply: busy || error || failed ? null : reply,
  };
}
