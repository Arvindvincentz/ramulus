// Deterministic in-process adapter for Host tests. No process, no protocol: scripted AgentEvents.
import {
  type AgentAdapter,
  type AgentAuthHooks,
  type AgentCapabilities,
  type AgentEvent,
  type AgentLiveObservation,
  type AgentSession,
  type ApprovalRiskView,
  classifyApprovalRisk,
  type ExecutorId,
  type NativeHistoryTurn,
  type NativeRef,
  type NativeSessionSummary,
  type PermissionMode,
  type PermissionOption,
  type QuestionSpec,
  type Readiness,
  type RequestAnswer,
  type ReviewTarget,
  type SlashCommand,
  type StartOptions,
  type TurnInput,
} from "@ramulus/core";
import { AgentError } from "./internal/errors.ts";
import { SessionCore } from "./internal/session.ts";

/**
 * One step of a scripted turn.
 *
 * - `event`: emit the event as-is. Emitting `turn.done` or `error` ends the turn.
 * - `permission`: emit `permission.requested` and wait for `answer()`; continue with `onAllow`
 *   when the chosen option's kind is `allow_*`, otherwise `onDeny`.
 * - `question`: emit `question.requested`, wait for `answer()`, then continue with `then`.
 * - `sleep`: wait `ms` milliseconds (cancel still interrupts).
 * - `hang`: wait until `cancel()` (the turn then ends `interrupted`).
 * - `crash`: behave like a process exit mid-turn: one `transport_lost` error, then the stream ends.
 */
export type FakeStep =
  | { kind: "event"; event: AgentEvent }
  | {
      kind: "permission";
      requestId?: string;
      title: string;
      detail?: string | null;
      toolCallId?: string | null;
      options?: PermissionOption[];
      riskView?: ApprovalRiskView | null;
      onAllow?: FakeStep[];
      onDeny?: FakeStep[];
    }
  | { kind: "question"; requestId?: string; questions: QuestionSpec[]; then?: FakeStep[] }
  | { kind: "sleep"; ms: number }
  | { kind: "hang" }
  | { kind: "crash"; message?: string };

/** A turn's steps, or a function of the user input and zero-based turn index. */
export type FakeTurn = FakeStep[] | ((input: TurnInput, index: number) => FakeStep[]);

export interface FakeScript {
  id?: ExecutorId;
  name?: string;
  protocol?: string;
  readiness?: Partial<Readiness>;
  capabilities?: Partial<AgentCapabilities>;
  /** Turns in order across a session. After the last, each send gets an empty completed turn. */
  turns?: FakeTurn[];
  /** Fail `start()`/`resume()` with this typed error. */
  startError?: { code: AgentError["code"]; message: string };
  /** Optional auth hooks for Host auth/account tests. */
  auth?: AgentAuthHooks;
  /** Optional native sessions returned by `listNativeSessions`. */
  nativeSessions?: NativeSessionSummary[];
  /** Optional native history returned by `readNativeHistory`. */
  nativeHistory?: Record<string, NativeHistoryTurn[]>;
  /** Optional native slash commands returned by `listCommands` and emitted on session open. */
  commands?: SlashCommand[];
  /** Optional initial native title emitted as `session.title` when a session opens. */
  initialTitle?: string | null;
  /** Optional on-demand native title generator (mimics Claude `generate_session_title` / built-in engine). */
  generatedTitle?:
    | string
    | null
    | ((prompt: string, assistantPreview?: string | null) => string | null | Promise<string | null>);
  /** Optional error thrown by `setTitle` to test rename failure handling. */
  renameError?: string;
}

const DEFAULT_FAKE_OPTIONS: PermissionOption[] = [
  { id: "allow", label: "Allow once", kind: "allow_once" },
  { id: "deny", label: "Deny", kind: "reject_once" },
];

/** Steps that stream `text` as one item: a delta per word and a final `text.done`. */
export function fakeText(key: string, text: string): FakeStep[] {
  const parts = text.match(/\S+\s*/g) ?? [text];
  return [
    ...parts.map((delta): FakeStep => ({ kind: "event", event: { type: "text.delta", key, delta } })),
    { kind: "event", event: { type: "text.done", key, text } },
  ];
}

export interface FakeForkOptions {
  fromEntryId?: string;
  fromNativeTurnId?: string;
  fromNativeEntryId?: string;
  fromTurnIndex?: number;
  targetSessionId?: string;
}

export interface FakeSession extends AgentSession {
  readonly options: StartOptions;
  readonly resumedFrom: NativeRef | null;
  readonly forkedFrom: NativeRef | null;
  readonly forkOptions: FakeForkOptions | null;
  readonly sent: TurnInput[];
  readonly steered: TurnInput[];
  readonly observations: AgentLiveObservation[];
  readonly answers: { requestId: string; answer: RequestAnswer }[];
  readonly modes: PermissionMode[];
  readonly compacts: (string | undefined)[];
  readonly reviews: ReviewTarget[];
  readonly renames: string[];
  readonly generatedTitlePrompts: string[];
  cancelCount: number;
  closed: boolean;
}

export interface FakeAdapter extends AgentAdapter {
  /** Every session the adapter opened, in order. */
  readonly sessions: FakeSession[];
  /** Offline/idle native session renames recorded via `renameNativeSession`. */
  readonly offlineRenames: { ref: NativeRef; title: string }[];
}

const DEFAULT_CAPABILITIES: AgentCapabilities = {
  permissionRequests: true,
  permissionModes: ["read-only", "ask", "auto", "full"],
  questions: true,
  plans: true,
  cancel: true,
  steer: false,
  resume: true,
  fork: false,
  modelCatalog: false,
  imageInput: true,
  fileAttachment: true,
  compact: false,
  attachments: { images: true, files: false },
};

type Waiter = { resolve: (answer: RequestAnswer | null) => void };

export function createFakeAdapter(script: FakeScript): FakeAdapter {
  const id: ExecutorId = script.id ?? "fake";
  const capabilities: AgentCapabilities = { ...DEFAULT_CAPABILITIES, ...script.capabilities };
  const sessions: FakeSession[] = [];
  const offlineRenames: { ref: NativeRef; title: string }[] = [];
  let turnIndex = 0;

  const open = async (
    options: StartOptions,
    resumedFrom: NativeRef | null,
    forkedFrom: NativeRef | null = null,
    forkOptions: FakeForkOptions | null = null,
  ): Promise<FakeSession> => {
    if (script.startError) throw new AgentError(script.startError.code, script.startError.message);
    if (!capabilities.permissionModes.includes(options.permissionMode)) {
      throw new AgentError("unsupported", `fake executor cannot express ${options.permissionMode}`);
    }
    const core = new SessionCore<Waiter>(id);
    const nativeId = forkedFrom
      ? (forkOptions?.targetSessionId ?? `${forkedFrom.nativeId}-fork-${sessions.length + 1}`)
      : (resumedFrom?.nativeId ?? `${id}-${sessions.length + 1}`);
    core.setNativeId(nativeId);
    let cancelled = false;
    let wake: (() => void) | null = null;
    let requestCounter = 0;

    const waitCancel = (ms: number | null) =>
      new Promise<void>((resolve) => {
        const timer = ms === null ? null : setTimeout(resolve, ms);
        wake = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
      }).finally(() => {
        wake = null;
      });

    const ask = (requestId: string, event: AgentEvent) =>
      new Promise<RequestAnswer | null>((resolve) => {
        core.pending.set(requestId, { resolve });
        core.emit(event);
        wake = () => resolve(null);
      }).finally(() => {
        wake = null;
      });

    const run = async (steps: FakeStep[]): Promise<boolean> => {
      for (const step of steps) {
        if (cancelled || !core.turnActive) return false;
        switch (step.kind) {
          case "event":
            if (step.event.type === "turn.done") core.endTurn(step.event.status, step.event.message);
            else if (step.event.type === "error") {
              core.failTurn(new AgentError(step.event.code, step.event.message, step.event.retryable));
            } else core.emit(step.event);
            break;
          case "permission": {
            const requestId = step.requestId ?? `req-${++requestCounter}`;
            const permOptions = step.options ?? DEFAULT_FAKE_OPTIONS;
            const answer = await ask(requestId, {
              type: "permission.requested",
              requestId,
              toolCallId: step.toolCallId ?? null,
              title: step.title,
              detail: step.detail ?? null,
              options: permOptions,
              riskView:
                step.riskView !== undefined
                  ? step.riskView
                  : classifyApprovalRisk({ title: step.title, detail: step.detail ?? null, cwd: options.cwd }),
            });
            if (answer?.kind !== "permission") return false;
            const chosen = permOptions.find((o) => o.id === answer.optionId);
            const allowed = chosen?.kind === "allow_once" || chosen?.kind === "allow_always";
            if (!(await run((allowed ? step.onAllow : step.onDeny) ?? []))) return false;
            break;
          }
          case "question": {
            const requestId = step.requestId ?? `req-${++requestCounter}`;
            const answer = await ask(requestId, { type: "question.requested", requestId, questions: step.questions });
            if (!answer) return false;
            if (!(await run(step.then ?? []))) return false;
            break;
          }
          case "sleep":
            await waitCancel(step.ms);
            break;
          case "hang":
            await waitCancel(null);
            break;
          case "crash":
            core.transportClosed(new AgentError("transport_lost", step.message ?? "fake executor exited", true));
            return false;
        }
      }
      return true;
    };

    const session: FakeSession = {
      executor: id,
      options,
      resumedFrom,
      forkedFrom,
      forkOptions,
      sent: [],
      steered: [],
      observations: [],
      answers: [],
      modes: [],
      compacts: [],
      reviews: [],
      renames: [],
      generatedTitlePrompts: [],
      cancelCount: 0,
      closed: false,
      nativeRef: () => core.ref,
      events: () => core.queue,
      async send(input) {
        if (session.closed || core.queue.ended) throw new AgentError("transport_lost", "fake session is closed", true);
        core.beginTurn();
        cancelled = false;
        session.sent.push(input);
        const index = turnIndex++;
        const turn = script.turns?.[index];
        const steps = turn === undefined ? [] : typeof turn === "function" ? turn(input, index) : turn;
        void (async () => {
          await Promise.resolve();
          await run(steps);
          if (cancelled) core.endTurn("interrupted");
          else core.endTurn("completed");
        })();
      },
      async cancel() {
        session.cancelCount++;
        if (!core.turnActive) return;
        cancelled = true;
        for (const [requestId, waiter] of core.pending) {
          core.emit({ type: "request.cancelled", requestId });
          waiter.resolve(null);
        }
        core.pending.clear();
        wake?.();
      },
      async answer(requestId, answer) {
        const waiter = core.pending.get(requestId);
        if (!waiter) throw new AgentError("protocol_error", `no pending request ${requestId}`);
        core.pending.delete(requestId);
        session.answers.push({ requestId, answer });
        waiter.resolve(answer);
      },
      async setPermissionMode(mode) {
        if (!capabilities.permissionModes.includes(mode)) throw new AgentError("unsupported", `cannot express ${mode}`);
        session.modes.push(mode);
      },
      async close() {
        session.closed = true;
        core.closing = true;
        cancelled = true;
        wake?.();
        core.transportClosed(new AgentError("transport_lost", "closed", true));
      },
    };
    if (capabilities.steer) {
      session.observeLive = async (view) => {
        if (!core.turnActive) return false;
        session.observations.push(view);
        return true;
      };
      session.steer = async (input) => {
        if (!core.turnActive) throw new AgentError("unsupported", "no running turn");
        session.steered.push(input);
      };
    }
    if (capabilities.compact) {
      session.compact = async (instructions) => {
        session.compacts.push(instructions);
        core.emit({
          type: "context.compacted",
          summary: instructions ?? "Compacted",
          tokensBefore: 1000,
          tokensAfter: 200,
        });
      };
    }
    if (capabilities.review) {
      session.review = async (target) => {
        if (session.closed || core.queue.ended) throw new AgentError("transport_lost", "fake session is closed", true);
        core.beginTurn();
        cancelled = false;
        session.reviews.push(target);
        const label =
          target.type === "uncommittedChanges"
            ? "uncommitted changes"
            : target.type === "baseBranch"
              ? `base branch ${target.branch}`
              : target.type === "commit"
                ? `commit ${target.sha}`
                : target.instructions;
        void (async () => {
          await Promise.resolve();
          await run(fakeText("review", `Reviewed ${label}.`));
          if (cancelled) core.endTurn("interrupted");
          else core.endTurn("completed");
        })();
      };
    }
    if (script.commands?.length) {
      core.emit({ type: "commands.updated", commands: script.commands });
    }
    if (script.initialTitle) {
      core.emit({ type: "session.title", title: script.initialTitle, source: "native" });
    }
    if (capabilities.renameNativeSession) {
      session.setTitle = async (title) => {
        if (script.renameError) throw new AgentError("protocol_error", script.renameError);
        session.renames.push(title);
        core.emit({ type: "session.title", title, source: "native" });
        return true;
      };
    }
    if (script.generatedTitle !== undefined) {
      session.generateTitle = async (prompt, assistantPreview) => {
        session.generatedTitlePrompts.push(prompt);
        if (typeof script.generatedTitle === "function") {
          return await script.generatedTitle(prompt, assistantPreview);
        }
        return script.generatedTitle ?? null;
      };
    }
    sessions.push(session);
    return session;
  };

  return {
    id,
    name: script.name ?? "Fake Agent",
    protocol: script.protocol ?? "fake",
    sessions,
    offlineRenames,
    capabilities: () => capabilities,
    ...(script.auth ? { auth: script.auth } : {}),
    probe: async () => ({
      status: "ready",
      version: "0.0.0",
      binary: null,
      message: null,
      loginCommand: null,
      models: [],
      ...script.readiness,
    }),
    start: (options) => open(options, null, null),
    resume: (ref, options) => open(options, ref, null),
    ...(capabilities.fork
      ? {
          fork: (ref, options) => {
            const forkOpts: FakeForkOptions = {
              ...(options.fromEntryId !== undefined ? { fromEntryId: options.fromEntryId } : {}),
              ...(options.fromNativeTurnId !== undefined ? { fromNativeTurnId: options.fromNativeTurnId } : {}),
              ...(options.fromNativeEntryId !== undefined ? { fromNativeEntryId: options.fromNativeEntryId } : {}),
              ...(options.fromTurnIndex !== undefined ? { fromTurnIndex: options.fromTurnIndex } : {}),
              ...(options.targetSessionId !== undefined ? { targetSessionId: options.targetSessionId } : {}),
            };
            return open(options, null, ref, forkOpts);
          },
        }
      : {}),
    ...(script.nativeSessions ? { listNativeSessions: async () => script.nativeSessions ?? [] } : {}),
    ...(script.nativeHistory ? { readNativeHistory: async (ref) => script.nativeHistory?.[ref.nativeId] ?? [] } : {}),
    ...(script.commands ? { listCommands: async () => script.commands ?? [] } : {}),
    ...(capabilities.renameNativeSession
      ? {
          renameNativeSession: async (ref, title) => {
            if (script.renameError) throw new AgentError("protocol_error", script.renameError);
            offlineRenames.push({ ref, title });
            return true;
          },
        }
      : {}),
  };
}
