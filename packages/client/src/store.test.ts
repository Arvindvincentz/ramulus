import {
  type Agent,
  BrowserSession,
  createDefaultCompanionInstanceConfig,
  createDefaultHostCompanionDefaults,
  type HostEvent,
  type Item,
  type Snapshot,
  type StreamDelta,
  type Turn,
  toCompanionSummary,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import { createClientCacheStorage } from "./local-cache.ts";
import {
  applyDelta,
  applyEvent,
  applySoftwareEvent,
  conversationChangeHint,
  conversationLayout,
  createHostStore,
  type HostState,
  type HostStore,
} from "./store.ts";

const agent: Agent = {
  id: "a1",
  workspaceId: "w1",
  title: "t",
  executor: "codex",
  model: null,
  effort: null,
  permissionMode: "ask",
  parentId: null,
  forkOf: null,
  state: "idle",
  attention: null,
  unread: false,
  archived: false,
  pinned: false,
  nativeRef: null,
  createdAt: 1,
  updatedAt: 1,
};
const turn: Turn = { id: "t1", agentId: "a1", index: 1, status: "running", startedAt: 1, endedAt: null, message: null };
const msg: Extract<Item, { kind: "agent_message" }> = {
  id: "i1",
  agentId: "a1",
  turnId: "t1",
  order: 1,
  createdAt: 1,
  kind: "agent_message",
  text: "Hel",
  streaming: true,
};
const base: HostState = {
  connection: "live",
  connectionError: null,
  seq: 0,
  host: null,
  executors: [],
  projects: [],
  workspaces: [],
  agents: [],
  library: [],
  schedules: [],
  runs: [],
  companionDefaults: null,
  companions: [],
  primaryCompanionId: null,
  conversations: { a1: { status: "ready", turns: [turn], items: [msg], error: null } },
  changesByWorkspace: {},
};

const snapshot: Snapshot = {
  seq: 3,
  host: { id: "local", name: "这台 Mac", kind: "local", status: "online", version: "0.0.0" },
  executors: [],
  projects: [],
  workspaces: [],
  agents: [],
  library: [],
};

const loaded = (item: Item = msg) => Response.json({ agentId: agent.id, turns: [turn], items: [item] });
const delta: StreamDelta = { type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 3, delta: "lo" };
const headers = { "content-type": "text/event-stream" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function eventStream() {
  const opened = deferred<void>();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const write = (text: string) => controller?.enqueue(new TextEncoder().encode(text));
  return {
    opened: opened.promise,
    response() {
      opened.resolve();
      return new Response(body, { headers });
    },
    write,
    send(e: HostEvent | StreamDelta) {
      write(`event: ${"seq" in e ? "host" : "delta"}\ndata: ${JSON.stringify(e)}\n\n`);
    },
    end: () => controller?.close(),
  };
}

const stores = new Set<HostStore>();
afterEach(() => {
  for (const store of stores) store.dispose ? store.dispose() : store.stop();
  stores.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeStore(fetch: typeof globalThis.fetch, baseUrl = "http://host") {
  const store = createHostStore(createHostClient({ baseUrl, fetch }), { reconnectDelayMs: 0 });
  stores.add(store);
  store.start();
  return store;
}

function waitForState(store: HostStore, reached: (state: HostState) => boolean) {
  if (reached(store.getState())) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = store.subscribe(() => {
      if (!reached(store.getState())) return;
      off();
      resolve();
    });
  });
}

describe("projection", () => {
  it("retains one latest report per visibility group during replay, including out-of-order timestamps", () => {
    const report = {
      id: "late",
      createdAt: 200,
      agentId: "a1",
      assignmentId: null,
      coordinationId: null,
      status: "done",
      summary: "Done",
      findings: [],
      artifacts: [],
      nextAction: null,
      turnId: null,
    } as const;
    const make = (id: string, createdAt: number, coordinationId: string | null = null) => ({
      ...report,
      id,
      createdAt,
      coordinationId,
      findings: [],
      artifacts: [],
    });
    let s = base;
    for (const [i, r] of [
      make("late", 200),
      make("early", 100),
      make("alternate", 80, "other"),
      make("tie", 200),
    ].entries())
      s = applyEvent(s, { seq: 100 + i, type: "report.created", report: r });
    expect(s.reports?.map((r) => r.id)).toEqual(["alternate", "tie"]);
  });
  it("upserts agents and advances seq", () => {
    const s = applyEvent(base, { seq: 5, type: "agent.upserted", agent });
    expect(s.seq).toBe(5);
    expect(applyEvent(s, { seq: 6, type: "agent.upserted", agent: { ...agent, title: "u" } }).agents).toEqual([
      { ...agent, title: "u" },
    ]);
  });

  it("applies deltas only at the matching offset", () => {
    const s = applyDelta(base, delta);
    expect(s.conversations.a1?.items[0]).toMatchObject({ text: "Hello" });
    expect(applyDelta(s, delta)).toBe(s);
    expect(conversationLayout(s.conversations.a1!)).toBe(base.conversations.a1);
    const done = applyEvent(s, { seq: 4, type: "item.upserted", item: { ...msg, text: "Hello", streaming: false } });
    expect(conversationLayout(done.conversations.a1!)).toBe(done.conversations.a1);
  });

  it("ignores items for conversations that are not loaded", () => {
    const s = applyEvent(base, { seq: 1, type: "item.upserted", item: { ...msg, agentId: "zz" } });
    expect(s.conversations.zz).toBeUndefined();
  });

  it("keeps a newer follow-up revision when a pending event is replayed", () => {
    const pending = {
      kind: "follow_up",
      id: "q1",
      agentId: "a1",
      turnId: "t1",
      order: 2,
      createdAt: 1,
      text: "Queued",
      mentions: [],
      position: 0,
      revision: 0,
      status: "pending",
      afterTurnId: "t1",
      admittedTurnId: null,
    } as const;
    const old = { ...pending, mentions: [] };
    const admitted = { ...old, status: "admitted", revision: 2, afterTurnId: null, admittedTurnId: "t2" } as const;
    const newer = applyEvent(base, { seq: 1, type: "item.upserted", item: admitted });
    const replay = applyEvent(newer, { seq: 2, type: "item.upserted", item: old });
    expect(replay.conversations.a1?.items.find((item) => item.id === old.id)).toEqual(admitted);
  });

  it("ignores duplicate or older durable events", () => {
    const removed = applyEvent(base, { seq: 8, type: "project.deleted", projectId: "p" });
    for (const seq of [7, 8]) {
      expect(
        applyEvent(removed, {
          seq,
          type: "project.upserted",
          project: { id: "p", name: "P", personal: false, createdAt: 1 },
        }),
      ).toBe(removed);
    }
  });

  it("keeps unflushed text across a replayed checkpoint and accepts the final text", () => {
    const s = applyDelta(base, delta);
    const replayed = applyEvent(s, { seq: 1, type: "item.upserted", item: msg });
    expect(replayed.conversations.a1?.items[0]).toMatchObject({ text: "Hello", streaming: true });
    const final = { ...msg, text: "Hi!", streaming: false };
    const settled = applyEvent(replayed, { seq: 2, type: "item.upserted", item: final });
    expect(settled.conversations.a1?.items[0]).toEqual(final);
    expect(applyDelta(settled, delta)).toBe(settled);
    const lagged = applyEvent({ ...settled, seq: 0 }, { seq: 1, type: "item.upserted", item: msg });
    expect(lagged.conversations.a1?.items[0]).toEqual(final);
  });

  it("removes items cleanly on item.removed durable events", () => {
    const afterRemove = applyEvent(base, { seq: 1, type: "item.removed", agentId: "a1", itemId: msg.id });
    expect(afterRemove.conversations.a1?.items).toEqual([]);
    expect(afterRemove.seq).toBe(1);
  });

  it("prunes workspace-owned slices on workspace.deleted and cascades on project.deleted", () => {
    const rich: HostState = {
      ...base,
      projects: [
        { id: "p1", name: "Proj 1", personal: false, createdAt: 1 },
        { id: "p2", name: "Proj 2", personal: false, createdAt: 2 },
      ],
      workspaces: [
        {
          id: "w1",
          projectId: "p1",
          hostId: "h1",
          name: "primary",
          path: "/tmp/p1",
          branch: "main",
          primary: true,
          worktree: false,
          originWorkspaceId: null,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 1,
        },
        {
          id: "w2",
          projectId: "p1",
          hostId: "h1",
          name: "wt-1",
          path: "/tmp/p1-wt1",
          branch: "feat/1",
          primary: false,
          worktree: true,
          originWorkspaceId: "w1",
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 2,
        },
        {
          id: "w3",
          projectId: "p2",
          hostId: "h1",
          name: "other",
          path: "/tmp/p2",
          branch: "main",
          primary: true,
          worktree: false,
          originWorkspaceId: "w2",
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 3,
        },
      ],
      agents: [
        { ...agent, id: "a1", workspaceId: "w2", archived: false },
        { ...agent, id: "a2", workspaceId: "w1", archived: true },
        { ...agent, id: "a3", workspaceId: "w3", archived: false },
      ],
      archivedAgentTotal: 1,
      conversations: {
        a1: base.conversations.a1!,
        a2: base.conversations.a1!,
        a3: base.conversations.a1!,
      },
      schedules: [
        {
          id: "s1",
          workspaceId: "w2",
          title: "S1",
          cadence: { kind: "daily", hour: 9, minute: 0 },
          timeZone: "UTC",
          missedPolicy: "skip",
          target: {
            kind: "new",
            executor: "codex",
            model: null,
            effort: null,
            permissionMode: "ask",
            text: "hi",
          },
          revision: 1,
          enabled: true,
          executionAuthorized: true,
          calendarVersion: 1,
          nextAt: null,
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
        },
      ],
      changesByWorkspace: {
        w2: { data: null, pending: false, refreshing: false, error: null, updatedAt: 1 },
        w3: { data: null, pending: false, refreshing: false, error: null, updatedAt: 1 },
      },
    };

    const afterWsDel = applyEvent(rich, { seq: 10, type: "workspace.deleted", workspaceId: "w2" });
    expect(afterWsDel.workspaces.map((w) => w.id)).toEqual(["w1", "w3"]);
    expect(afterWsDel.workspaces.find((w) => w.id === "w3")?.originWorkspaceId).toBeNull();
    expect(afterWsDel.agents.map((a) => a.id)).toEqual(["a2", "a3"]);
    expect(afterWsDel.conversations.a1).toBeUndefined();
    expect(afterWsDel.conversations.a2).toBeDefined();
    expect(afterWsDel.schedules).toEqual([]);
    expect(afterWsDel.changesByWorkspace.w2).toBeUndefined();
    expect(afterWsDel.changesByWorkspace.w3).toBeDefined();

    const afterProjDel = applyEvent(afterWsDel, { seq: 11, type: "project.deleted", projectId: "p1" });
    expect(afterProjDel.projects.map((p) => p.id)).toEqual(["p2"]);
    expect(afterProjDel.workspaces.map((w) => w.id)).toEqual(["w3"]);
    expect(afterProjDel.agents.map((a) => a.id)).toEqual(["a3"]);
    expect(afterProjDel.archivedAgentTotal).toBe(0);
    expect(afterProjDel.conversations.a2).toBeUndefined();
    expect(afterProjDel.conversations.a3).toBeDefined();
  });
});

describe("store", () => {
  it("routes ephemeral browser cursors only to the subscribed tab without advancing the durable sequence", async () => {
    const stream = eventStream();
    const session = BrowserSession.parse({
      id: "bs-1",
      workspaceId: "w1",
      agentId: "a1",
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      controller: { kind: "agent", actorId: "a1", leaseId: "bl-1", expiresAt: Date.now() + 60_000 },
    });
    const store = makeStore(async (input) =>
      new URL(String(input)).pathname === "/api/events"
        ? stream.response()
        : Response.json({ ...snapshot, browserSessions: [session] }),
    );
    const receive = vi.fn();
    const off = store.subscribeBrowserCursor!("bs-1", receive);
    await stream.opened;
    const event = {
      type: "browser.cursor",
      sessionId: "bs-1",
      leaseId: "bl-1",
      action: "click",
      label: "检查登录页",
      nx: 0.5,
      ny: 0.1,
    };
    const send = (pose: unknown) => stream.write(`event: browser-cursor\ndata: ${JSON.stringify(pose)}\n\n`);
    send({ ...event, nx: 2 });
    send({ ...event, sessionId: "bs-2" });
    send(event);
    await vi.waitFor(() => expect(receive).toHaveBeenCalledExactlyOnceWith(event));
    expect(store.getState().seq).toBe(snapshot.seq);
    off();
    send(event);
    stream.send({ type: "host.cursor", seq: 4 });
    await waitForState(store, (state) => state.seq === 4);
    expect(receive).toHaveBeenCalledTimes(1);
    const late = vi.fn();
    store.subscribeBrowserCursor!("bs-1", late)();
    expect(late).toHaveBeenCalledExactlyOnceWith(event, expect.any(Number));
    stream.send({ type: "browser.session.upserted", seq: 5, session: { ...session, url: "https://example.org" } });
    await waitForState(store, (state) => state.seq === 5);
    store.subscribeBrowserCursor!("bs-1", late)();
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("fetches a finished reply across a filtered gap while the focus update is still pending", async () => {
    const stream = eventStream();
    const ack = deferred<Response>();
    const reads: (string | null)[] = [];
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, agents: [agent] });
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname === "/api/events/focus") return ack.promise;
      if (url.pathname.endsWith("/conversation")) {
        reads.push(url.searchParams.get("sinceSeq"));
        return Response.json(
          reads.length === 1
            ? { agentId: agent.id, seq: 3, turns: [], items: [] }
            : {
                agentId: agent.id,
                seq: 5,
                turns: [{ ...turn, status: "completed", endedAt: 5 }],
                items: [{ ...msg, streaming: false }],
                incremental: true,
              },
        );
      }
      return new Response(null, { status: 404 });
    }, "https://host.test");
    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation(agent.id);
    store.setObservedAgents?.([agent.id]);
    stream.send({ type: "agent.upserted", seq: 5, agent: { ...agent, state: "done", updatedAt: 5, unread: true } });
    await waitForState(store, (s) => s.seq === 5);
    expect(reads).toEqual([null, "3"]);
    await waitForState(store, (s) => s.conversations[agent.id]?.items.length === 1);
    stream.send({ type: "agent.upserted", seq: 6, agent: { ...agent, updatedAt: 5, state: "done", unread: false } });
    await waitForState(store, (s) => s.seq === 6);
    ack.resolve(Response.json({ ok: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toEqual([null, "3"]);
  });

  it.each(["accepted", "rejected", "newer activity"])(
    "reconciles a mark-read receipt before SSE replay (%s)",
    async (scenario) => {
      const stream = eventStream();
      const ack = deferred<Response>();
      const unread = { ...agent, unread: true };
      const store = makeStore(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/snapshot") return Response.json({ ...snapshot, agents: [unread] });
        if (path === "/api/events") return stream.response();
        if (path === "/api/commands") return ack.promise;
        return new Response(null, { status: 404 });
      });
      await waitForState(store, (s) => s.connection === "live");
      const read = store.command("agent.markRead", { agentId: agent.id }, "cmd-read");
      expect(store.getState().agents[0]?.unread).toBe(false);
      if (scenario === "newer activity") {
        stream.send({ type: "agent.upserted", seq: 4, agent: { ...unread, updatedAt: 3 } });
        await waitForState(store, (s) => s.seq === 4);
      }
      const rejected = scenario === "rejected";
      ack.resolve(
        Response.json({
          commandId: "cmd-read",
          status: rejected ? "rejected" : "accepted",
          result: null,
          error: rejected ? { code: "forbidden", message: "denied" } : null,
          at: 2,
        }),
      );
      await read;
      expect(store.getState().agents[0]?.unread).toBe(scenario !== "accepted");
      expect(store.getState().seq).toBe(scenario === "newer activity" ? 4 : 3);
      if (scenario === "accepted") {
        stream.send({ type: "agent.upserted", seq: 4, agent: { ...unread, updatedAt: 4 } });
        await waitForState(store, (s) => s.seq === 4);
        expect(store.getState().agents[0]?.unread).toBe(true);
      }
    },
  );

  describe("question submission", () => {
    const field = { id: "name", prompt: "Name?", header: null, options: [], multiSelect: false, allowOther: true };
    const question = {
      kind: "question",
      id: "question-1",
      requestId: "request-1",
      agentId: agent.id,
      turnId: turn.id,
      order: 1,
      createdAt: 1,
      skipPolicy: "individual",
      status: "pending",
      answers: null,
      questions: [field, { ...field, id: "key", prompt: "Key?", fieldKind: "secret" }],
    } satisfies Extract<Item, { kind: "question" }>;
    const other = { ...question, id: "question-2", requestId: "request-2", order: 2 };
    const preview = { kind: question.kind, requestId: question.requestId, questions: question.questions };
    const answered = { ...question, status: "answered", answers: { name: ["Robin"], key: ["••••••"] } } as const;
    const closed = {
      commandId: "cmd-answer",
      status: "rejected",
      result: null,
      error: { code: "request_closed", message: "Already handled" },
      at: 5,
    };

    async function setupQuestion(mode: "blocking" | "message" = "blocking") {
      const stream = eventStream();
      const ack = deferred<Response>();
      const write = vi.fn(() => ack.promise);
      const detail = vi.fn(() => Response.json(answered));
      const reads = vi.fn(() =>
        Response.json({ agentId: agent.id, turns: [turn], items: [{ ...question, mode }, other], seq: 3 }),
      );
      const store = makeStore(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/snapshot")
          return Response.json({
            ...snapshot,
            agents: [agent],
            pendingPreviews: mode === "message" ? {} : { [agent.id]: preview },
          });
        if (path === "/api/events") return stream.response();
        if (path.endsWith("/conversation")) return reads();
        if (path.endsWith("/items/question-1")) return detail();
        if (path === "/api/commands") return write();
        return new Response(null, { status: 404 });
      });
      await waitForState(store, (s) => s.connection === "live");
      await store.loadConversation(agent.id);
      const conversation = () => store.getState().conversations[agent.id]!;
      const submit = (skip = false) =>
        store.command(
          "agent.answer",
          {
            agentId: agent.id,
            requestId: question.requestId,
            answer: {
              kind: "question",
              answers: skip ? null : { name: ["Robin"], key: mode === "message" ? [] : ["private-value"] },
            },
          },
          "cmd-answer",
        );
      const accept = () =>
        ack.resolve(
          Response.json({
            commandId: "cmd-answer",
            status: "accepted",
            result: null,
            error: null,
            at: 5,
          }),
        );
      const emit = (seq: number, item: Item) => {
        stream.send({ type: "item.upserted", seq, item });
        return waitForState(store, (s) => s.seq === seq);
      };
      return { store, submit, conversation, accept, ack, emit, write, reads, detail };
    }

    it.each([false, true])(
      "settles only the confirmed item before SSE without advancing either cursor (skip=%s)",
      async (skip) => {
        const { store, submit, conversation, accept, emit, detail, reads } = await setupQuestion();
        const sent = submit(skip);
        expect(conversation().items[0]).toMatchObject({ status: "pending", answers: null });
        accept();
        await sent;
        const resolved = skip ? { ...question, status: "cancelled", skipped: true } : answered;
        expect(conversation().items).toEqual([{ ...resolved, mode: "blocking" }, other]);
        expect(store.getState().pendingPreviews?.[agent.id]).toBeUndefined();
        expect(conversation().seq).toBe(3);
        expect(store.getState().seq).toBe(3);
        expect(JSON.stringify(store.getState())).not.toContain("private-value");
        expect(reads).toHaveBeenCalledTimes(1);
        expect(detail).not.toHaveBeenCalled();
        await emit(4, question);
        expect(conversation().items[0]).toMatchObject(resolved);
        expect(store.getState().pendingPreviews?.[agent.id]).toBeUndefined();
        await emit(5, { ...question, status: "expired" });
        expect(conversation().items[0]).toMatchObject({ status: "expired" });
      },
    );

    it("settles an in-flight message after the Host reserves the reply", async () => {
      const { submit, conversation, accept, emit } = await setupQuestion("message");
      const sent = submit();
      await emit(4, { ...question, mode: "message", replyPending: true });
      accept();
      await sent;
      expect(conversation().items[0]).toEqual({
        ...question,
        mode: "message",
        status: "answered",
        answers: { name: ["Robin"], key: [] },
      });
    });

    it("keeps a withdrawal and a newer prompt even if the native ID is reused", async () => {
      const { submit, conversation, accept, emit } = await setupQuestion();
      const sent = submit();
      await emit(4, { ...question, status: "cancelled" });
      await emit(5, { ...other, requestId: question.requestId });
      accept();
      await sent;
      expect(conversation().items[0]).toMatchObject({ status: "cancelled", answers: null });
      expect(conversation().items[1]).toMatchObject({ status: "pending", answers: null });
    });

    it.each(["rejected", "lost"])("leaves the question open on a %s receipt", async (status) => {
      const { store, submit, conversation, ack } = await setupQuestion();
      const sent = submit();
      if (status === "lost") {
        ack.resolve(new Response(null, { status: 502 }));
        await expect(sent).rejects.toThrow();
      } else {
        ack.resolve(
          Response.json({
            commandId: "cmd-answer",
            status,
            result: null,
            error: { code: "invalid", message: "Invalid" },
            at: 5,
          }),
        );
        await sent;
      }
      expect(conversation().items[0]).toMatchObject(question);
      expect(store.getState().pendingPreviews?.[agent.id]).toEqual(preview);
    });

    it("reconciles request_closed with the Host answer without accepting or repeating our write", async () => {
      const { store, submit, conversation, ack, detail, reads, write } = await setupQuestion();
      const sent = submit(true);
      ack.resolve(Response.json(closed));
      expect(await sent).toMatchObject(closed);
      await waitForState(store, (state) => !state.pendingPreviews?.[agent.id]);
      expect(conversation().items).toEqual([answered, other]);
      expect(store.getState().pendingPreviews?.[agent.id]).toBeUndefined();
      expect(conversation().seq).toBe(3);
      expect(detail).toHaveBeenCalledTimes(1);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
    });

    it("does not manufacture an answer when another submission is still pending", async () => {
      const { submit, conversation, ack, detail, emit } = await setupQuestion();
      detail.mockImplementation(() => Response.json(question));
      const sent = submit();
      ack.resolve(Response.json(closed));
      await sent;
      expect(detail).toHaveBeenCalledTimes(1);
      expect(conversation().items[0]).toMatchObject(question);
      await emit(4, { ...question, status: "expired" });
      expect(conversation().items[0]).toMatchObject({ status: "expired", answers: null });
    });

    it("skips the request_closed check when a withdrawal has already arrived", async () => {
      const { submit, conversation, ack, detail, emit } = await setupQuestion();
      const sent = submit();
      await emit(4, { ...question, status: "cancelled" });
      ack.resolve(Response.json(closed));
      await sent;
      expect(detail).not.toHaveBeenCalled();
      expect(conversation().items[0]).toMatchObject({ status: "cancelled", answers: null });
    });

    it.each(["pending", "answered"])("checks one item when both response and events stall (%s)", async (status) => {
      const { submit, conversation, accept, write, detail, reads } = await setupQuestion();
      if (status === "pending") detail.mockImplementation(() => Response.json(question));
      vi.useFakeTimers();
      try {
        const sent = submit();
        await vi.advanceTimersByTimeAsync(1_499);
        expect(detail).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(4_000);
        expect(conversation().items[0]).toMatchObject({ status });
        expect(detail).toHaveBeenCalledTimes(1);
        expect(reads).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledTimes(1);
        accept();
        await sent;
        expect(conversation().items[0]).toMatchObject(answered);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("keeps a live command catalog out of drafts and evicts it when the native thread changes", async () => {
    const stream = eventStream();
    const store = makeStore(async (input) =>
      new URL(String(input)).pathname === "/api/snapshot"
        ? Response.json({ ...snapshot, agents: [agent] })
        : stream.response(),
    );
    await waitForState(store, (s) => s.connection === "live");
    const key = "slashCommands:w1:codex:a1";
    stream.write(
      `event: commands\ndata: ${JSON.stringify({
        type: "agent.commands.updated",
        workspaceId: "w1",
        executor: "codex",
        agentId: agent.id,
        probedAt: 1,
        origin: "live_session",
        commands: [
          {
            id: "session:goal",
            name: "goal",
            source: "agent_builtin",
            description: "",
            execution: "prompt",
            behavior: "arm_command",
          },
        ],
      })}\n\n`,
    );
    await vi.waitFor(() => expect(store.resources.peek(key)?.data).toBeDefined());
    expect(store.resources.peek("slashCommands:w1:codex:draft")?.data).toBeUndefined();
    stream.send({
      type: "agent.upserted",
      seq: 4,
      agent: { ...agent, nativeRef: { executor: "codex", nativeId: "other" } },
    });
    await vi.waitFor(() => expect(store.resources.peek(key)?.data).toBeUndefined());
  });
  it("keeps the snapshot usable while waiting for an accepted event stream", async () => {
    const pending = deferred<Response>();
    const stream = eventStream();
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      return url.pathname === "/api/snapshot" ? Response.json(snapshot) : pending.promise;
    });
    await waitForState(store, (s) => s.host !== null);
    expect(store.getState().connection).toBe("connecting");
    pending.resolve(stream.response());
    await waitForState(store, (s) => s.connection === "live");
    expect(store.getState().seq).toBe(snapshot.seq);
  });

  it("keeps the disconnected state through a reconnect and refreshes a failed conversation read once open", async () => {
    const first = eventStream();
    const resumed = eventStream();
    const pending = deferred<Response>();
    let reconnected = false;
    let reads = 0;
    let streams = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapshot);
      if (url.pathname.endsWith("/conversation")) {
        reads++;
        return !reconnected ? new Response(null, { status: 503 }) : loaded();
      }
      return ++streams === 1 ? first.response() : pending.promise;
    });
    const store = createHostStore(createHostClient({ baseUrl: "http://host", fetch, retryDelaysMs: [0, 0] }), {
      reconnectDelayMs: 0,
    });
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");
    first.end();
    await waitForState(store, (s) => s.connection === "reconnecting");
    await store.loadConversation(agent.id);
    expect(store.getState()).toMatchObject({ connection: "reconnecting", conversations: { a1: { status: "error" } } });
    reconnected = true;
    pending.resolve(resumed.response());
    await waitForState(store, (s) => s.conversations.a1?.status === "ready");
    expect(store.getState().connection).toBe("live");
    expect(reads).toBe(4);
  });

  it("reuses only a current idle tail for navigation and still honors explicit refresh", async () => {
    const stream = eventStream();
    let reads = 0;
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, agents: [agent] });
      if (url.pathname === "/api/events") return stream.response();
      reads++;
      return Response.json({ agentId: agent.id, turns: [], items: [], seq: snapshot.seq });
    });
    await waitForState(store, (s) => s.connection === "live");
    const open = () => store.loadConversation(agent.id, { silent: true, reuseCurrent: true });
    await open();
    const warm = store.getState().conversations[agent.id];
    await open();
    expect(reads).toBe(1);
    expect(store.getState().conversations[agent.id]).toBe(warm);
    await store.loadConversation(agent.id);
    expect(reads).toBe(2);
    stream.send({ type: "host.cursor", seq: 4 });
    await waitForState(store, (s) => s.seq === 4);
    await open();
    expect(reads).toBe(3);
  });

  it.each(["running", "stale stream", "running turn"] as const)(
    "checks with the Host on navigation despite a matching cursor for %s",
    async (scenario) => {
      const stream = eventStream();
      let reads = 0;
      const store = makeStore(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") {
          const state = scenario === "running" ? "running" : "idle";
          return Response.json({ ...snapshot, agents: [{ ...agent, state }] });
        }
        if (url.pathname === "/api/events") return stream.response();
        reads++;
        const turns = scenario === "running turn" ? [turn] : [];
        return Response.json({ agentId: agent.id, turns, items: [], seq: snapshot.seq });
      });
      await waitForState(store, (s) => s.connection === "live");
      await store.loadConversation(agent.id);
      if (scenario === "stale stream") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
      await store.loadConversation(agent.id, { silent: true, reuseCurrent: true });
      expect(reads).toBe(2);
    },
  );

  it("preserves a warm conversation on a background timeout and reports manual and domain failures", async () => {
    const stream = eventStream();
    let reply = loaded;
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapshot);
      if (url.pathname === "/api/events") return stream.response();
      return reply();
    });
    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation(agent.id);
    const warm = store.getState().conversations[agent.id];

    reply = () => new Response(null, { status: 503 });
    await store.loadConversation(agent.id, { silent: true });
    expect(store.getState().conversations[agent.id]).toBe(warm);

    const automatic = store.loadConversation(agent.id, { silent: true });
    await store.loadConversation(agent.id);
    await automatic;
    expect(store.getState().conversations[agent.id]?.error).toBe("Host responded 503");

    reply = () =>
      Response.json({ error: { code: "workspace_unavailable", message: "Workspace missing" } }, { status: 503 });
    await store.loadConversation(agent.id, { silent: true });
    expect(store.getState().conversations[agent.id]).toMatchObject({
      status: "ready",
      error: "Workspace missing",
    });
    expect(store.getState().conversations[agent.id]?.items).toBe(warm?.items);
  });

  it("resumes after the last applied durable event when the stream drops", async () => {
    const first = eventStream();
    const resumed = eventStream();
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapshot);
      if (url.pathname.endsWith("/conversation")) return loaded();
      expect(url.searchParams.get("streamId")).toBeTruthy();
      if (url.searchParams.get("since") === "3") return first.response();
      if (url.searchParams.get("since") === "4") return resumed.response();
      throw new Error(`Unexpected path ${url.pathname}${url.search}`);
    });
    const store = makeStore(fetch);
    await first.opened;
    await store.loadConversation(agent.id);
    first.write("event: delta\ndata: {\n\n");
    first.send({ seq: 4, type: "agent.upserted", agent });
    first.end();
    await resumed.opened;
    resumed.send({ seq: 4, type: "agent.upserted", agent: { ...agent, title: "stale duplicate" } });
    // "lo" was sent while disconnected. Only a durable item upsert can bridge that gap.
    resumed.send({ ...delta, offset: 5, delta: "!" });
    resumed.send({ seq: 5, type: "executors.updated", executors: [] });
    await waitForState(store, (s) => s.seq === 5);
    expect(store.getState().conversations.a1?.items[0]).toMatchObject({ text: "Hel", streaming: true });
    resumed.send({ seq: 6, type: "item.upserted", item: { ...msg, text: "Hello!" } });
    await waitForState(store, (s) => s.seq === 6);
    expect(store.getState().conversations.a1?.items[0]).toMatchObject({ text: "Hello!", streaming: true });
    expect(store.getState().agents).toEqual([agent]);
    expect(store.getState().host).toEqual(snapshot.host);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each(["first load", "refresh"])("reconciles SSE changes received during a conversation %s", async (mode) => {
    const stream = eventStream();
    const requested = deferred<void>();
    const read = deferred<Response>();
    let readCount = 0;
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapshot);
      if (url.pathname === "/api/events") return stream.response();
      if (mode === "refresh" && ++readCount === 1) return loaded();
      requested.resolve();
      return read.promise;
    });
    await stream.opened;
    if (mode === "refresh") await store.loadConversation(agent.id);
    const pending = store.loadConversation(agent.id);
    expect(store.loadConversation(agent.id)).toBe(pending);
    await requested.promise;
    const updatedTurn: Turn = { ...turn, status: "completed", endedAt: 2 };
    stream.send({ seq: 4, type: "item.upserted", item: msg });
    stream.send(delta);
    stream.send({ seq: 5, type: "item.upserted", item: { ...msg, text: "Hello", streaming: false } });
    stream.send({ seq: 6, type: "turn.upserted", turn: updatedTurn });
    const nextTurn: Turn = { ...turn, id: "t2", index: 2 };
    const nextItem = { ...msg, id: "i2", turnId: nextTurn.id };
    stream.send({ seq: 7, type: "turn.upserted", turn: nextTurn });
    stream.send({ seq: 8, type: "item.upserted", item: nextItem });
    stream.send({ ...delta, itemId: "i2" });
    stream.send({ seq: 9, type: "agent.upserted", agent });
    await waitForState(store, (s) => s.seq === 9);
    read.resolve(loaded());
    await pending;
    expect(store.getState().conversations.a1).toMatchObject({
      status: "ready",
      turns: [updatedTurn, nextTurn],
      items: [
        { text: "Hello", streaming: false },
        { text: "Hello", streaming: true },
      ],
    });
  });

  it.each(["HTTP 410", "invalid durable event"])("rebuilds from a snapshot after %s", async (failure) => {
    const first = eventStream();
    const resynced = eventStream();
    const oldRead = deferred<Response>();
    const readStarted = deferred<AbortSignal | null | undefined>();
    let snapshots = 0;
    let reads = 0;
    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        if (++snapshots === 1) return Response.json({ ...snapshot, seq: 10 });
        return Response.json({ ...snapshot, agents: [{ ...agent, title: "new snapshot" }] });
      }
      if (url.pathname === "/api/events") {
        expect(url.searchParams.get("streamId")).toBeTruthy();
        if (url.searchParams.get("since") === "3") return resynced.response();
        if (url.searchParams.get("since") === "10") return first.response();
        if (url.searchParams.get("since") === "11" && failure === "HTTP 410")
          return new Response(null, { status: 410 });
        throw new Error(`Unexpected cursor ${url.search}`);
      }
      if (++reads === 1) {
        readStarted.resolve(init?.signal);
        return oldRead.promise;
      }
      return loaded({ ...msg, text: "new history" });
    });
    await first.opened;
    const stale = store.loadConversation(agent.id);
    const oldSignal = await readStarted.promise;
    if (failure === "HTTP 410") {
      first.send({ seq: 11, type: "agent.upserted", agent });
      first.end();
    } else {
      first.write("event: host\ndata: {\n\n");
    }
    await resynced.opened;
    await waitForState(store, (s) => s.conversations.a1?.status === "ready");
    expect(oldSignal?.aborted).toBe(true);
    oldRead.resolve(loaded({ ...msg, text: "stale" }));
    await stale;
    expect(store.getState()).toMatchObject({
      seq: 3,
      agents: [{ title: "new snapshot" }],
      conversations: { a1: { items: [{ text: "new history" }] } },
    });
    expect(snapshots).toBe(2);
  });

  it("reloads the snapshot immediately when x-ramulus-instance-id changes across reconnect", async () => {
    const first = eventStream();
    const restarted = eventStream();
    const synced = eventStream();
    let snapshots = 0;
    let streams = 0;
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        const instanceId = ++snapshots === 1 ? "inst-1" : "inst-2";
        return Response.json({
          ...snapshot,
          seq: snapshots === 1 ? 3 : 4,
          host: { ...snapshot.host, instanceId },
        });
      }
      if (url.pathname === "/api/events") {
        const n = ++streams;
        if (n === 1) {
          const res = first.response();
          return new Response(res.body, { headers: { ...headers, "x-ramulus-instance-id": "inst-1" } });
        }
        if (n === 2) {
          const res = restarted.response();
          return new Response(res.body, { headers: { ...headers, "x-ramulus-instance-id": "inst-2" } });
        }
        const res = synced.response();
        return new Response(res.body, { headers: { ...headers, "x-ramulus-instance-id": "inst-2" } });
      }
      return loaded();
    });
    await waitForState(store, (s) => s.connection === "live" && s.host?.instanceId === "inst-1");
    first.end();
    await waitForState(store, (s) => s.connection === "live" && s.host?.instanceId === "inst-2");
    expect(snapshots).toBe(2);
    expect(store.getState().seq).toBe(4);
  });

  it("uses a fast-first reconnect delay by default so brief restarts recover quickly", async () => {
    const first = eventStream();
    const second = eventStream();
    let streams = 0;
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") return Response.json(snapshot);
          return ++streams === 1 ? first.response() : second.response();
        },
      }),
    );
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");
    const disconnectedAt = Date.now();
    first.end();
    await waitForState(store, (s) => s.connection === "reconnecting");
    await waitForState(store, (s) => s.connection === "live");
    expect(Date.now() - disconnectedAt).toBeLessThan(800);
  });

  it("ignores a stopped run's snapshot when it resolves after restart", async () => {
    const stale = deferred<Snapshot>();
    const current = eventStream();
    const snapshotRead = deferred<AbortSignal | undefined>();
    let reads = 0;
    const client = createHostClient({ baseUrl: "http://host", fetch: async () => current.response() });
    const store = createHostStore({
      ...client,
      snapshot(signal) {
        if (++reads > 1) return Promise.resolve(snapshot);
        snapshotRead.resolve(signal);
        return stale.promise;
      },
    });
    stores.add(store);
    store.start();
    const signal = await snapshotRead.promise;
    store.stop();
    store.start();
    await current.opened;
    stale.resolve({ ...snapshot, seq: 99 });
    await stale.promise;
    expect(signal?.aborted).toBe(true);
    expect(store.getState().seq).toBe(3);
  });

  it("applies vault, profile, binding, turn usage, and ephemeral software progress/log events", () => {
    let s: HostState = {
      connection: "live",
      connectionError: null,
      seq: 1,
      host: null,
      executors: [],
      projects: [],
      workspaces: [],
      agents: [agent],
      library: [],
      schedules: [],
      runs: [],
      companionDefaults: null,
      companions: [],
      primaryCompanionId: null,
      vaultCredentials: [],
      agentProfiles: [],
      executorBindings: [],
      agentSoftware: [],
      agentSoftwareLogs: {},
      conversations: { a1: { status: "ready", turns: [turn], items: [msg], error: null } },
      changesByWorkspace: {},
    };

    s = applyEvent(s, {
      seq: 2,
      type: "vault.updated",
      credentials: [
        {
          id: "cred-1",
          label: "Magpie",
          kind: "api_key",
          provider: "openai-compatible",
          hint: "sk-...1234",
          baseUrl: "http://127.0.0.1:3425/v1",
          region: null,
          headerNames: [],
          verifyStatus: "ok",
          lastVerifiedAt: 100,
          usedBy: [],
          createdAt: 100,
          updatedAt: 100,
        },
      ],
    });
    expect(s.vaultCredentials).toHaveLength(1);

    s = applyEvent(s, {
      seq: 3,
      type: "profiles.updated",
      profiles: [
        {
          id: "prof-1",
          executor: "codex",
          name: "Work",
          mode: "managed",
          directory: "/tmp/work",
          clonedFromDefault: true,
          envOverrides: {},
          lastAccountSummary: null,
          createdAt: 100,
          updatedAt: 100,
        },
      ],
    });
    expect(s.agentProfiles).toHaveLength(1);

    s = applyEvent(s, {
      seq: 4,
      type: "turn.usage.updated",
      usage: {
        turnId: "t1",
        agentId: "a1",
        executor: "codex",
        model: "gpt-5",
        inputTokens: 900,
        outputTokens: 100,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        contextWindow: 128_000,
        costUsd: 0.01,
        updatedAt: 200,
      },
    });
    expect(s.agents[0]?.lastContextUsage?.inputTokens).toBe(900);
    expect(s.conversations.a1?.turns[0]?.usage?.outputTokens).toBe(100);

    // When agent already holds context-window occupancy (`contextTokens`), turn.usage.updated
    // preserves contextTokens for the ring while updating full turn breakdown (input/output/cache).
    s = applyEvent(s, {
      seq: 5,
      type: "agent.upserted",
      agent: {
        ...s.agents[0]!,
        lastContextUsage: {
          inputTokens: 409_879,
          outputTokens: 0,
          contextTokens: 409_879,
          breakdownAvailable: false,
          contextWindow: 1_048_576,
          updatedAt: 210,
        },
        usage: {
          inputTokens: 409_879,
          outputTokens: 0,
          contextWindow: 1_048_576,
          updatedAt: 210,
        },
      },
    });
    s = applyEvent(s, {
      seq: 6,
      type: "turn.usage.updated",
      usage: {
        turnId: "t1",
        agentId: "a1",
        executor: "agy",
        model: "gemini-4-neon",
        inputTokens: 12_054_748,
        outputTokens: 52_654,
        cacheReadTokens: 11_909_372,
        cacheWriteTokens: 0,
        reasoningTokens: 38_000,
        contextWindow: 1_048_576,
        costUsd: null,
        updatedAt: 220,
      },
    });
    expect(s.agents[0]?.lastContextUsage?.contextTokens).toBe(409_879);
    expect(s.agents[0]?.lastContextUsage?.outputTokens).toBe(52_654);
    expect(s.agents[0]?.lastContextUsage?.cacheReadTokens).toBe(11_909_372);
    expect(s.agents[0]?.usage?.inputTokens).toBe(409_879);
    expect(s.conversations.a1?.turns[0]?.usage?.cacheReadTokens).toBe(11_909_372);

    s = applySoftwareEvent(s, {
      type: "agentSoftware.log",
      executor: "codex",
      operationId: "op-1",
      line: "Installing codex@1.0.0",
    });
    expect(s.agentSoftwareLogs?.codex).toEqual(["Installing codex@1.0.0"]);
  });

  it("coalesces frame-aligned deltas in one update, keeps host.cursor off treeListeners, and wires HostEvent resource invalidations", async () => {
    const stream = eventStream();
    const seenStreamIds: string[] = [];
    const focusBodies: unknown[] = [];
    let convCalls = 0;

    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, agents: [agent] });
      if (url.pathname === "/api/events") {
        const sid = url.searchParams.get("streamId");
        if (sid) seenStreamIds.push(sid);
        return stream.response();
      }
      if (url.pathname === "/api/events/focus") {
        focusBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/conversation")) {
        convCalls++;
        return loaded();
      }
      return new Response("not found", { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    expect(seenStreamIds.length).toBe(1);

    await store.loadConversation("a1");
    expect(convCalls).toBe(1);

    // Focusing a different agent then returning focus to running a1 triggers silent revalidation.
    store.setObservedAgents?.(["a2"]);
    await vi.waitFor(() => expect(focusBodies.length).toBe(1));
    store.setObservedAgents?.(["a1"]);
    await vi.waitFor(() => expect(convCalls).toBe(2));

    let treeHits = 0;
    let convHits = 0;
    const offTree = store.subscribeTree!(() => treeHits++);
    const offConv = store.subscribeConversation!("a1", () => convHits++);

    // Frame-aligned coalescing: 3 separate delta frames arriving together apply in ONE update.
    stream.send({ type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 3, delta: "l" });
    stream.send({ type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 4, delta: "o" });
    stream.send({ type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 5, delta: "!" });
    await vi.waitFor(() => expect(store.getConversation!("a1")?.items[0]).toMatchObject({ text: "Hello!" }));
    expect(conversationChangeHint(store.getConversation!("a1"))).toMatchObject({
      kind: "stream",
      itemId: "i1",
      itemIndex: 0,
    });
    expect(convHits).toBe(1);
    expect(treeHits).toBe(0);

    // host.cursor advances seq without waking treeListeners.
    stream.send({ seq: 4, type: "host.cursor" });
    await waitForState(store, (s) => s.seq === 4);
    expect(treeHits).toBe(0);

    // Declarative HostEvent invalidations mark matching ResourceCache keys stale.
    store.resources.prime("files:w1", ["a.ts"]);
    store.resources.prime("changes:w1", { branch: "main", files: [] });
    store.resources.prime("graph:tree", { id: "root" });
    store.resources.prime("vault:status", { locked: false });

    stream.send({
      seq: 5,
      type: "item.upserted",
      item: {
        id: "tool-1",
        agentId: "a1",
        turnId: "t1",
        order: 2,
        createdAt: 2,
        kind: "tool_call",
        callId: "c1",
        toolKind: "edit",
        title: "Edit file",
        input: {},
        output: "ok",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
    });
    stream.send({ seq: 6, type: "agent.upserted", agent: { ...agent, title: "Renamed" } });
    stream.send({ seq: 7, type: "vault.updated", credentials: [] });
    await waitForState(store, (s) => s.seq === 7);

    expect(store.resources.peek("files:w1")?.stale).toBe(true);
    expect(store.resources.peek("changes:w1")?.stale).toBe(true);
    expect(store.resources.peek("graph:tree")?.stale).toBe(true);
    expect(store.resources.peek("vault:status")?.stale).toBe(true);

    const usageKey = "usageSummary:local:30d:ramulus:0";
    store.resources.prime(usageKey, {});
    const usage = {
      turnId: turn.id,
      agentId: turn.agentId,
      executor: "codex",
      model: null,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
      contextWindow: 200000,
      costUsd: null,
      updatedAt: 2,
    };
    stream.send({ seq: 8, type: "turn.upserted", turn: { ...turn, usage } });
    await waitForState(store, (s) => s.seq === 8);
    expect(store.resources.peek(usageKey)?.stale).toBe(false);
    stream.send({ seq: 9, type: "turn.upserted", turn: { ...turn, usage, status: "completed", endedAt: 3 } });
    await waitForState(store, (s) => s.seq === 9);
    expect(store.resources.peek(usageKey)?.stale).toBe(true);

    offTree();
    offConv();
  });

  it("reports affected item ids for coalesced multi-item stream batches", async () => {
    const stream = eventStream();
    const second = { ...msg, id: "i2", text: "Yo" };
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, agents: [agent] });
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname.endsWith("/conversation")) {
        return Response.json({ agentId: agent.id, turns: [turn], items: [msg, second], seq: snapshot.seq });
      }
      return new Response(null, { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation(agent.id);

    stream.send({ type: "item.delta", agentId: agent.id, itemId: msg.id, field: "text", offset: 3, delta: "lo" });
    stream.send({ type: "item.delta", agentId: agent.id, itemId: second.id, field: "text", offset: 2, delta: "!" });
    await vi.waitFor(() => expect(store.getConversation!(agent.id)?.items[1]).toMatchObject({ text: "Yo!" }));
    expect(conversationChangeHint(store.getConversation!(agent.id))).toMatchObject({
      kind: "refresh",
      itemIds: ["i1", "i2"],
    });
  });

  it("hydrates cold-boot tree & sync peekConversation without loading flash, preserves older turns, and invalidates on command 401", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    const doneTurn = (index: number): Turn => ({
      id: `t${index}`,
      agentId: "a1",
      index,
      status: "completed",
      startedAt: index,
      endedAt: index + 1,
      message: null,
    });
    const doneItem = (index: number): Item => ({
      id: `i${index}`,
      agentId: "a1",
      turnId: `t${index}`,
      order: 1,
      createdAt: index,
      kind: "agent_message",
      text: `msg-${index}`,
      streaming: false,
    });

    await cache.putTree("tree:http://host|local", {
      observedAt: Date.now(),
      grantId: "local",
      tree: {
        host: { ...snapshot.host, dataEpoch: "ep1" },
        executors: [],
        projects: [{ id: "p-cached", name: "Cached Proj", personal: false, createdAt: 1 }],
        workspaces: [],
        agents: [agent],
      },
    });
    await cache.putConversation(
      { hostId: "local", dataEpoch: "ep1", grantId: null },
      {
        agentId: "a1",
        turns: [doneTurn(3), doneTurn(4)],
        items: [doneItem(3), doneItem(4)],
        hasMore: true,
        oldestTurnIndex: 3,
        seq: 10,
      },
    );

    const stream = eventStream();
    const convQueries: string[] = [];
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") {
            return Response.json({
              ...snapshot,
              seq: 10,
              host: { ...snapshot.host, dataEpoch: "ep1" },
              agents: [agent],
            });
          }
          if (url.pathname === "/api/events") return stream.response();
          if (url.pathname.endsWith("/conversation")) {
            convQueries.push(url.search);
            if (url.searchParams.get("beforeTurn") === "3") {
              return Response.json({
                agentId: "a1",
                turns: [doneTurn(1), doneTurn(2)],
                items: [doneItem(1), doneItem(2)],
                hasMore: false,
                oldestTurnIndex: 1,
                seq: 10,
              });
            }
            if (url.searchParams.get("sinceSeq") === "10" && convQueries.length === 1) {
              return Response.json({ agentId: "a1", turns: [], items: [], unchanged: true, seq: 10 });
            }
            // Revalidation returning only latest window [3..5] must preserve paginated older turns [1..2].
            return Response.json({
              agentId: "a1",
              turns: [doneTurn(3), doneTurn(4), doneTurn(5)],
              items: [doneItem(3), doneItem(4), doneItem(5)],
              hasMore: true,
              oldestTurnIndex: 3,
              seq: 12,
            });
          }
          if (url.pathname === "/api/commands") {
            return Response.json({ error: { code: "unauthorized", message: "revoked" } }, { status: 401 });
          }
          return new Response("not found", { status: 404 });
        },
      }),
      { cache, reconnectDelayMs: 0 },
    );
    stores.add(store);
    store.start();

    // Cold-boot tree hydrated synchronously before snapshot resolves.
    expect(store.getState().projects[0]?.id).toBe("p-cached");
    await waitForState(store, (s) => s.connection === "live");

    // Sync peekConversation hydrates immediately — NEVER flashes status: "loading"!
    const loadP = store.loadConversation("a1");
    expect(store.getConversation!("a1")?.status).toBe("ready");
    expect(store.getConversation!("a1")?.cached).toBe(true);
    await loadP;
    expect(convQueries[0]).toContain("sinceSeq=10");
    expect(store.getConversation!("a1")?.cached).toBe(false);

    // Concurrent loadOlderTurns coalesce into one fetch.
    const o1 = store.loadOlderTurns!("a1");
    const o2 = store.loadOlderTurns!("a1");
    expect(o1).toBe(o2);
    await o1;
    expect(store.getConversation!("a1")?.turns.map((t) => t.index)).toEqual([1, 2, 3, 4]);

    // Revalidating latest window [3..5] preserves paginated older turns [1..2] without gaps!
    await store.loadConversation("a1");
    expect(store.getConversation!("a1")?.turns.map((t) => t.index)).toEqual([1, 2, 3, 4, 5]);

    // 401 from command() transitions store to unauthorized and purges cache.
    await expect(store.command("project.create", { name: "Fail" })).rejects.toThrow("revoked");
    expect(store.getState().connection).toBe("unauthorized");
    cache.close();
  });

  it("pauses reconnect retries while offline and wakes immediately on recheck()", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const first = eventStream();
    const second = eventStream();
    let streams = 0;
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") return Response.json(snapshot);
          return ++streams === 1 ? first.response() : second.response();
        },
      }),
      { reconnectDelayMs: 10 },
    );
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");

    first.end();
    await waitForState(store, (s) => s.connection === "reconnecting");
    // While navigator.onLine === false, reconnect timer stays paused.
    await new Promise((r) => setTimeout(r, 40));
    expect(streams).toBe(1);

    // Calling recheck() (or online transition) wakes reconnect immediately.
    vi.stubGlobal("navigator", { onLine: true });
    await store.recheck?.();
    await waitForState(store, (s) => s.connection === "live");
    expect(streams).toBe(2);
  });

  it("updates lastActivityAt on SSE : ping comments so visibilitychange/recheck keep healthy idle streams alive", async () => {
    const stream = eventStream();
    let streams = 0;
    const visibilityListeners: (() => void)[] = [];
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener(type: string, fn: () => void) {
        if (type === "visibilitychange") visibilityListeners.push(fn);
      },
      removeEventListener() {},
    });

    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapshot);
      streams++;
      return stream.response();
    });
    await waitForState(store, (s) => s.connection === "live");
    const tBefore = store.lastActivityAt!();
    await new Promise((r) => setTimeout(r, 15));
    stream.write(": ping\n\n");
    await vi.waitFor(() => expect(store.lastActivityAt!()).toBeGreaterThan(tBefore));

    // Triggering visibilitychange and recheck() MUST NOT tear down the live stream!
    for (const fn of visibilityListeners) fn();
    await store.recheck?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(streams).toBe(1);
    expect(store.getState().connection).toBe("live");
  });

  it("suspends background Relay SSE streams after relayBgSuspendMs without error banner and resumes on visibility return", async () => {
    const first = eventStream();
    const second = eventStream();
    let streams = 0;
    const visibilityListeners: (() => void)[] = [];
    const doc = {
      visibilityState: "visible",
      addEventListener(type: string, fn: () => void) {
        if (type === "visibilitychange") visibilityListeners.push(fn);
      },
      removeEventListener() {},
    };
    vi.stubGlobal("document", doc);

    const client = createHostClient({
      baseUrl: "https://ramulus-host.invalid",
      getRouteKind: () => "relay",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(snapshot);
        if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
        streams++;
        return streams === 1 ? first.response() : second.response();
      },
    });
    const store = createHostStore(client, { reconnectDelayMs: 10, relayBgSuspendMs: 30 });
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");
    expect(streams).toBe(1);

    // Hide the tab for >30ms: stream suspends quietly (stays live, no reconnect loop while hidden).
    doc.visibilityState = "hidden";
    for (const fn of visibilityListeners) fn();
    await new Promise((r) => setTimeout(r, 70));
    expect(streams).toBe(1);
    expect(store.getState().connection).toBe("live");

    // Returning to visible immediately resumes SSE cleanly.
    doc.visibilityState = "visible";
    for (const fn of visibilityListeners) fn();
    await vi.waitFor(() => expect(streams).toBe(2));
    expect(store.getState().connection).toBe("live");
  });

  it("reopens the reader's history after an expired SSE cursor", async () => {
    const first = eventStream();
    const resumed = eventStream();
    const requests: Array<string | null> = [];
    let streams = 0;
    const makeTurn = (index: number) => ({ ...turn, id: `r-${index}`, index, status: "completed", endedAt: 2 });
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, seq: streams < 2 ? 3 : 8 });
      if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
      if (url.pathname === "/api/events") {
        if (++streams === 1) return first.response();
        if (streams === 2) return new Response(null, { status: 410 });
        return resumed.response();
      }
      const around = url.searchParams.get("aroundTurn");
      requests.push(around);
      const turns = around ? [makeTurn(2), makeTurn(3), makeTurn(4)] : [makeTurn(19), makeTurn(20)];
      return Response.json({
        agentId: "a1",
        turns,
        items: [],
        hasMore: true,
        hasNewer: Boolean(around),
        oldestTurnIndex: turns[0]?.index,
        newestTurnIndex: turns.at(-1)?.index,
        seq: streams < 2 ? 3 : 8,
      });
    });
    await waitForState(store, (s) => s.connection === "live");
    store.setObservedAgents?.(["a1"]);
    await store.loadConversationAroundTurn!("a1", 2);
    store.setConversationReadAnchor?.("a1", 3);
    first.end();
    await waitForState(store, (s) => s.connection === "live" && s.conversations.a1?.seq === 8);
    expect(requests).toEqual(["2", "3"]);
    expect(store.getConversation?.("a1")).toMatchObject({ hasNewer: true, oldestTurnIndex: 2, newestTurnIndex: 4 });
  });

  it("never switches an ordinary tail conversation to aroundTurn on silent reload or resync, and clears read anchor once caught up", async () => {
    const first = eventStream();
    const resumed = eventStream();
    const queries: URLSearchParams[] = [];
    let streams = 0;
    const makeTurn = (index: number) => ({ ...turn, id: `r-${index}`, index, status: "completed", endedAt: 2 });
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, seq: streams < 2 ? 3 : 8 });
      if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
      if (url.pathname === "/api/events") {
        if (++streams === 1) return first.response();
        if (streams === 2) return new Response(null, { status: 410 });
        return resumed.response();
      }
      queries.push(url.searchParams);
      if (url.searchParams.get("aroundTurn") === "1") {
        return Response.json({
          agentId: "a1",
          turns: [makeTurn(1)],
          items: [],
          hasMore: false,
          hasNewer: true,
          oldestTurnIndex: 1,
          newestTurnIndex: 1,
          seq: 8,
        });
      }
      if (url.searchParams.get("afterTurn") === "1") {
        return Response.json({
          agentId: "a1",
          turns: [makeTurn(2), makeTurn(3), makeTurn(4)],
          items: [],
          hasMore: false,
          hasNewer: false,
          oldestTurnIndex: 2,
          newestTurnIndex: 4,
          seq: 8,
        });
      }
      const turns = [makeTurn(2), makeTurn(3), makeTurn(4)];
      return Response.json({
        agentId: "a1",
        turns,
        items: [],
        hasMore: true,
        hasNewer: false,
        oldestTurnIndex: 2,
        newestTurnIndex: 4,
        seq: streams < 2 ? 3 : 8,
      });
    });

    await waitForState(store, (s) => s.connection === "live");
    store.setObservedAgents?.(["a1"]);
    await store.loadConversation("a1");
    expect(queries[0]?.get("limit")).toBe("30");
    expect(queries[0]?.get("maxBytes")).toBe(String(3 * 1024 * 1024));
    expect(queries[0]?.get("aroundTurn")).toBeNull();

    // Even if a read anchor is set while reading an ordinary tail conversation (hasNewer: false),
    // silent reloads and 410 cursor resyncs MUST stay on the live tail and keep sinceSeq working.
    store.setConversationReadAnchor?.("a1", 2);
    await store.loadConversation("a1", { silent: true });
    expect(queries[1]?.get("aroundTurn")).toBeNull();
    expect(queries[1]?.get("sinceSeq")).toBe("3");
    expect(store.getConversation?.("a1")).toMatchObject({ hasNewer: false, oldestTurnIndex: 2, newestTurnIndex: 4 });

    first.end();
    await waitForState(store, (s) => s.connection === "live" && s.conversations.a1?.seq === 8);
    expect(queries[2]?.get("aroundTurn")).toBeNull();
    expect(store.getConversation?.("a1")).toMatchObject({ hasNewer: false, oldestTurnIndex: 2, newestTurnIndex: 4 });

    // Entering an explicit historical window via aroundTurn and then catching up with loadNewerTurns
    // clears the read anchor so subsequent reloads stay on the live tail.
    await store.loadConversationAroundTurn!("a1", 1);
    expect(store.getConversation?.("a1")).toMatchObject({ hasNewer: true, oldestTurnIndex: 1, newestTurnIndex: 1 });
    await store.loadNewerTurns!("a1");
    expect(store.getConversation?.("a1")).toMatchObject({ hasNewer: false, oldestTurnIndex: 1, newestTurnIndex: 4 });

    const beforeReload = queries.length;
    await store.loadConversation("a1", { silent: true });
    expect(queries[beforeReload]?.get("aroundTurn")).toBeNull();
  });

  it("uses constrained turn limit and byte budget when stream profile is constrained", async () => {
    const stream = eventStream();
    const queries: URLSearchParams[] = [];
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        retryDelaysMs: [],
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") return Response.json(snapshot);
          if (url.pathname === "/api/events") return stream.response();
          queries.push(url.searchParams);
          return Response.json({
            agentId: "a1",
            turns: [{ ...turn, id: "t1", index: 1, status: "completed", endedAt: 2 }],
            items: [],
            hasMore: false,
            hasNewer: false,
            oldestTurnIndex: 1,
            newestTurnIndex: 1,
            seq: 3,
          });
        },
      }),
      { getProfile: () => "constrained" },
    );
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation("a1");
    expect(queries[0]?.get("limit")).toBe("10");
    expect(queries[0]?.get("maxBytes")).toBe(String(512 * 1024));
  });

  it("reports a failed adjacent page and consumes a prefetched page only when requested", async () => {
    const stream = eventStream();
    let olderRequests = 0;
    let fail = true;
    const page = (index: number, cursors: { hasMore: boolean; hasNewer: boolean }) =>
      Response.json({
        agentId: "a1",
        turns: [{ ...turn, id: `r-${index}`, index, status: "completed", endedAt: 2 }],
        items: [],
        ...cursors,
        oldestTurnIndex: index,
        newestTurnIndex: index,
        seq: 3,
      });
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        retryDelaysMs: [],
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") return Response.json(snapshot);
          if (url.pathname === "/api/events") return stream.response();
          if (url.searchParams.has("beforeTurn")) {
            olderRequests++;
            if (fail) return new Response(null, { status: 503 });
            return page(1, { hasMore: false, hasNewer: true });
          }
          if (url.searchParams.has("afterTurn")) return new Response(null, { status: 503 });
          return page(2, { hasMore: true, hasNewer: true });
        },
      }),
    );
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation("a1");
    await expect(store.loadOlderTurns!("a1")).rejects.toMatchObject({ status: 503 });
    await expect(store.loadNewerTurns!("a1")).rejects.toMatchObject({ status: 503 });
    expect(store.getConversation?.("a1")).toMatchObject({
      oldestTurnIndex: 2,
      newestTurnIndex: 2,
      loadingOlder: false,
      loadingNewer: false,
    });

    fail = false;
    store.prefetchOlderTurns?.("a1");
    store.prefetchOlderTurns?.("a1");
    expect(store.getConversation?.("a1")?.oldestTurnIndex).toBe(2);
    // Wait for the background prefetch response to settle, then verify consumption is synchronous
    // in a single notification with zero loadingOlder flash.
    await new Promise((r) => setTimeout(r, 10));
    const observedLoadingOlder: boolean[] = [];
    const unsub = store.subscribeConversation?.("a1", () => {
      observedLoadingOlder.push(Boolean(store.getConversation?.("a1")?.loadingOlder));
    });
    const loadPromise = store.loadOlderTurns!("a1");
    // Already committed synchronously before awaiting the returned promise.
    expect(store.getConversation?.("a1")).toMatchObject({
      oldestTurnIndex: 1,
      newestTurnIndex: 2,
      loadingOlder: false,
    });
    expect(observedLoadingOlder).toEqual([false]);
    await loadPromise;
    unsub?.();
    expect(olderRequests).toBe(2);
  });

  it("deduplicates setObservedAgents, passes ?focus= on SSE reconnect without extra POST, and limits snapshot reloads to observed stale agents", async () => {
    const first = eventStream();
    const second = eventStream();
    let streams = 0;
    const focusPosts: unknown[] = [];
    const seenFocusQueries: (string | null)[] = [];
    const convFetches: string[] = [];

    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        return Response.json({
          ...snapshot,
          seq: streams === 0 ? 3 : 10,
          agents: [agent, { ...agent, id: "a2", title: "Agent 2" }],
        });
      }
      if (url.pathname === "/api/events") {
        seenFocusQueries.push(url.searchParams.get("focus"));
        streams++;
        if (streams === 1) return first.response();
        if (streams === 2) return new Response(null, { status: 410 });
        return second.response();
      }
      if (url.pathname === "/api/events/focus") {
        focusPosts.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/conversation")) {
        const id = url.pathname.split("/")[3]!;
        convFetches.push(id);
        return Response.json({
          agentId: id,
          turns: [{ ...turn, id: `t-${id}`, agentId: id, status: "completed", endedAt: 2 }],
          items: [{ ...msg, id: `i-${id}`, agentId: id, turnId: `t-${id}`, streaming: false }],
          seq: streams <= 1 ? 3 : 10,
        });
      }
      return new Response("not found", { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation("a1");
    await store.loadConversation("a2");
    convFetches.length = 0;

    // Duplicate setObservedAgents calls with identical set (even different order) emit only 1 POST.
    store.setObservedAgents?.(["a1"]);
    store.setObservedAgents?.(["a1"]);
    store.setObservedAgents?.(["a1", "a1"]);
    await vi.waitFor(() => expect(focusPosts).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 15));
    expect(focusPosts).toHaveLength(1);

    // Drop stream -> 410 triggers snapshot resync + SSE reconnect with ?focus=a1.
    // Only currently observed "a1" reloads; unobserved "a2" is deferred until focused!
    first.end();
    await second.opened;
    await waitForState(store, (s) => s.connection === "live" && s.seq === 10);
    await vi.waitFor(() => expect(convFetches).toContain("a1"));
    expect(convFetches).toEqual(["a1"]);
    expect(seenFocusQueries.at(-1)).toBe("a1");
    // No extra POST /api/events/focus was fired on reconnect!
    expect(focusPosts).toHaveLength(1);

    // Focusing "a2" later silently revalidates it because it was marked dirty during resync!
    store.setObservedAgents?.(["a2"]);
    await vi.waitFor(() => expect(convFetches).toEqual(["a1", "a2"]));
  });

  it("sends only the latest pending focus after a slow focus request finishes", async () => {
    const stream = eventStream();
    const calls: string[][] = [];
    let finish!: () => void;
    const store = makeStore(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot") return Response.json(snapshot);
      if (path === "/api/events") return stream.response();
      if (path === "/api/events/focus") {
        calls.push(JSON.parse(String(init?.body)).agentIds);
        if (calls.length === 1)
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");
    store.setObservedAgents?.(["a1"]);
    await vi.waitFor(() => expect(calls).toEqual([["a1"]]));
    store.setObservedAgents?.([]);
    store.setObservedAgents?.(["a2"]);
    store.setObservedAgents?.(["a2", "a3"]);
    finish();
    await vi.waitFor(() => expect(calls).toEqual([["a1"], ["a2", "a3"]]));
  });

  it("recovers from mid-turn streaming delta offset gap via silent debounced resync without loading flicker", async () => {
    const stream = eventStream();
    let convCalls = 0;
    const statusesSeen: string[] = [];

    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot")
        return Response.json({ ...snapshot, agents: [{ ...agent, state: "running" }] });
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname.endsWith("/conversation")) {
        convCalls++;
        if (convCalls === 1) return loaded();
        return Response.json({
          agentId: "a1",
          turns: [turn],
          items: [{ ...msg, text: "Hello world!", streaming: true }],
        });
      }
      return new Response("not found", { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation("a1");
    const off = store.subscribeConversation!("a1", () => {
      statusesSeen.push(store.getConversation!("a1")?.status ?? "none");
    });

    // The fetched snapshot already includes the first character of this batch.
    stream.send({ type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 2, delta: "llo" });
    await vi.waitFor(() => expect(store.getConversation!("a1")?.items[0]).toMatchObject({ text: "Hello" }));
    expect(convCalls).toBe(1);

    // An actual gap still triggers a fresh read (local length is 5, delta offset is 6).
    stream.send({ type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 6, delta: "world!" });
    await vi.waitFor(() => expect(store.getConversation!("a1")?.items[0]).toMatchObject({ text: "Hello world!" }), {
      timeout: 1500,
    });
    expect(convCalls).toBe(2);
    expect(statusesSeen).not.toContain("loading");
    off();
  });

  it("skips doomed HTTP conversation fetch while reconnecting when cached history is displayed and syncs on reconnect", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    await cache.putConversation(
      { hostId: "local", dataEpoch: "ep1", grantId: null },
      {
        agentId: "a1",
        turns: [{ ...turn, status: "completed", endedAt: 2 }],
        items: [{ ...msg, text: "Cached msg", streaming: false }],
        hasMore: false,
        oldestTurnIndex: 1,
        seq: 3,
      },
    );

    const first = eventStream();
    const second = eventStream();
    const reconnectGate = deferred<Response>();
    let convCalls = 0;
    let streams = 0;
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") {
            return Response.json({ ...snapshot, host: { ...snapshot.host, dataEpoch: "ep1" } });
          }
          if (url.pathname === "/api/events") return ++streams === 1 ? first.response() : reconnectGate.promise;
          if (url.pathname.endsWith("/conversation")) {
            convCalls++;
            return Response.json({
              agentId: "a1",
              turns: [{ ...turn, status: "completed", endedAt: 2 }],
              items: [{ ...msg, text: "Fresh msg", streaming: false }],
              seq: 4,
            });
          }
          return new Response("not found", { status: 404 });
        },
      }),
      { cache, reconnectDelayMs: 0 },
    );
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");

    // Disconnect SSE, then open cached conversation while reconnecting -> 0 HTTP conversation GETs!
    first.end();
    await waitForState(store, (s) => s.connection === "reconnecting");
    await store.loadConversation("a1", { silent: true });
    expect(store.getConversation!("a1")?.items[0]).toMatchObject({ text: "Cached msg" });
    expect(convCalls).toBe(0);

    // Once SSE reconnects -> automatically syncs dirty conversation!
    reconnectGate.resolve(second.response());
    await vi.waitFor(() => expect(store.getConversation!("a1")?.items[0]).toMatchObject({ text: "Fresh msg" }));
    expect(convCalls).toBe(1);
    cache.close();
  });

  it("reuses fresh workspace changes cache unless forced and narrows invalidations for read-only execute & metadata-only agent updates", async () => {
    const stream = eventStream();
    let changesFetches = 0;
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, agents: [agent] });
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname === "/api/workspaces/w1/changes") {
        changesFetches++;
        return Response.json({ branch: "main", files: [] });
      }
      return new Response("not found", { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    store.loadWorkspaceChanges("w1");
    await vi.waitFor(() => expect(store.getState().changesByWorkspace.w1?.pending).toBe(false));
    expect(changesFetches).toBe(1);

    // Calling again while fresh reuses cache without another HTTP fetch.
    store.loadWorkspaceChanges("w1");
    await new Promise((r) => setTimeout(r, 15));
    expect(changesFetches).toBe(1);

    // Explicit { force: true } bypasses fresh cache.
    store.loadWorkspaceChanges("w1", { force: true });
    await vi.waitFor(() => expect(changesFetches).toBe(2));

    // Read-only execute tool (`git status`) must NOT invalidate files/changes.
    store.resources.prime("files:w1", ["a.ts"]);
    store.resources.prime("changes:w1", { branch: "main", files: [] });
    store.resources.prime("graph:tree", { id: "root" });
    store.resources.prime("nativeSessions:w1", []);

    stream.send({
      seq: 4,
      type: "item.upserted",
      item: {
        id: "exec-ro",
        agentId: "a1",
        turnId: "t1",
        order: 2,
        createdAt: 2,
        kind: "tool_call",
        callId: "c-ro",
        toolKind: "execute",
        title: "git status",
        input: { command: "git status" },
        output: "clean",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
    });
    // Metadata-only agent.upserted (pinned/unread) must NOT invalidate graph or nativeSessions!
    stream.send({ seq: 5, type: "agent.upserted", agent: { ...agent, pinned: true, unread: true } });
    await waitForState(store, (s) => s.seq === 5);
    expect(store.resources.peek("files:w1")?.stale).toBe(false);
    expect(store.resources.peek("changes:w1")?.stale).toBe(false);
    expect(store.resources.peek("graph:tree")?.stale).toBe(false);
    expect(store.resources.peek("nativeSessions:w1")?.stale).toBe(false);
  });

  it("projects only selected Library rows, rolls back rejected batches and keeps newer SSE revisions", async () => {
    const stream = eventStream();
    const pending = new Map<string, ReturnType<typeof deferred<Response>>>();
    const library: Snapshot["library"] = ["a", "b", "c"].map((id) => ({
      id,
      revision: 1,
      createdAt: 1,
      resource: { kind: "instruction", name: id, order: 0, text: "Test rules" },
      targets: id === "a" ? [{ executor: "codex", workspaceId: null, pinnedRevision: 1 }] : [],
    }));
    const store = makeStore(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot") return Response.json({ ...snapshot, library });
      if (path === "/api/events") return stream.response();
      if (path === "/api/commands") {
        const { commandId } = JSON.parse(String(init?.body)) as { commandId: string };
        const wait = deferred<Response>();
        pending.set(commandId, wait);
        return wait.promise;
      }
      return new Response(null, { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");
    const reject = async (id: string, command: Promise<unknown>) => {
      await vi.waitFor(() => expect(pending.has(id)).toBe(true));
      pending.get(id)!.resolve(
        Response.json({
          commandId: id,
          status: "rejected",
          result: null,
          error: { code: "library_changed", message: "changed" },
          at: 1,
        }),
      );
      await command;
    };
    const entries = [
      { entryId: "a", revision: 1 },
      { entryId: "b", revision: 1 },
    ];
    const rows = () => store.getState().library;
    const original = rows();
    const pendingTargets = store.command(
      "library.targetBatch",
      { entryIds: ["a", "b"], executor: "codex", workspaceId: null, enabled: true, revisions: { a: 1, b: 1 } },
      "targets",
    );
    expect(rows()[0]).toBe(original[0]);
    expect(rows()[0]?.targets[0]?.pinnedRevision).toBe(1);
    expect(rows()[1]?.targets).toEqual([{ workspaceId: null, executor: "codex" }]);
    expect(rows()[2]).toBe(original[2]);
    await reject("targets", pendingTargets);
    expect(rows()).toEqual(original);

    const pendingDelete = store.command("library.removeBatch", { entries }, "delete");
    expect(rows().map((e) => e.id)).toEqual(["c"]);
    await reject("delete", pendingDelete);
    expect(rows()).toEqual(original);

    const pendingPause = store.command(
      "library.editBatch",
      { entries, change: { kind: "disabled", value: true } },
      "pause",
    );
    expect(rows().map((e) => !!e.disabled)).toEqual([true, true, false]);
    const pendingLocal = store.command(
      "library.editBatch",
      { entries, change: { kind: "offHere", value: true } },
      "local",
    );
    expect(rows()[1]).toMatchObject({ disabled: true, offHere: true });
    await reject("pause", pendingPause);
    expect(rows()[1]?.disabled).toBeUndefined();
    expect(rows()[1]?.offHere).toBe(true);
    await reject("local", pendingLocal);

    const group = store.command("library.editBatch", { entries, change: { kind: "group", value: "pending" } }, "group");
    expect(rows().map((e) => e.group)).toEqual(["pending", "pending", undefined]);
    stream.send({ seq: 4, type: "library.upserted", entry: { ...library[0]!, group: "authoritative", revision: 2 } });
    await waitForState(store, (s) => s.seq >= 4);
    expect(rows().map((e) => e.group)).toEqual(["authoritative", "pending", undefined]);
    await reject("group", group);
    expect(rows().map((e) => e.group)).toEqual(["authoritative", undefined, undefined]);
  });

  it("invalidates cached native tool declarations when Skills change or disappear", async () => {
    const stream = eventStream();
    const store = makeStore(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot") return Response.json(snapshot);
      if (path === "/api/events") return stream.response();
      return new Response(null, { status: 404 });
    });
    await waitForState(store, (state) => state.connection === "live");
    const key = "nativeCli:host";
    const prime = () => store.resources.prime(key, [], { tags: ["library:skills"], staleTimeMs: 60_000 });
    prime();
    expect(store.resources.peek(key)?.stale).toBe(false);
    stream.send({
      seq: 4,
      type: "library.upserted",
      entry: {
        id: "device-check",
        revision: 1,
        createdAt: 1,
        targets: [],
        resource: {
          kind: "skill",
          name: "device-check",
          description: "Devices",
          text: "Inspect",
          nativeTools: ["adb"],
        },
      },
    });
    await waitForState(store, (state) => state.seq >= 4);
    expect(store.resources.peek(key)?.stale).toBe(true);
    prime();
    expect(store.resources.peek(key)?.stale).toBe(false);
    stream.send({ seq: 5, type: "library.removed", entryId: "device-check" });
    await waitForState(store, (state) => state.seq >= 5);
    expect(store.resources.peek(key)?.stale).toBe(true);
  });

  it("applies reversible optimistic overlays keyed by commandId and reconciles or rolls back cleanly", async () => {
    const stream = eventStream();
    const pendingCmds = new Map<string, ReturnType<typeof deferred<Response>>>();
    const followUp1: Extract<Item, { kind: "follow_up" }> = {
      id: "fu-1",
      agentId: "a1",
      turnId: "t1",
      order: 2,
      createdAt: 2,
      kind: "follow_up",
      text: "First follow-up",
      mentions: [],
      position: 0,
      revision: 1,
      status: "pending",
      afterTurnId: "t1",
      admittedTurnId: null,
    };
    const followUp2: Extract<Item, { kind: "follow_up" }> = {
      ...followUp1,
      id: "fu-2",
      order: 3,
      text: "Second follow-up",
      position: 1,
    };

    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        return Response.json({
          ...snapshot,
          agents: [{ ...agent, unread: true, pinned: false, title: "Old Title" }],
          library: [
            {
              id: "lib-1",
              revision: 1,
              createdAt: 1,
              resource: { kind: "instruction", name: "Rules", text: "Always test", order: 0 },
              targets: [],
            },
          ],
          schedules: [
            {
              id: "sch-1",
              workspaceId: "w1",
              revision: 1,
              enabled: false,
              executionAuthorized: true,
              calendarVersion: 1,
              nextAt: null,
              createdAt: 1,
              updatedAt: 1,
              deletedAt: null,
              title: "Daily",
              timeZone: "UTC",
              cadence: { kind: "hourly", minute: 0 },
              missedPolicy: "skip",
              target: { kind: "agent", agentId: "a1", text: "check" },
            },
          ],
        });
      }
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname.endsWith("/conversation")) {
        return Response.json({ agentId: "a1", turns: [turn], items: [msg, followUp1, followUp2] });
      }
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as { commandId: string };
        const d = deferred<Response>();
        pendingCmds.set(body.commandId, d);
        return d.promise;
      }
      return new Response("not found", { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation("a1");

    // 1. Instant optimistic mutation for agent.pin, markRead, rename, archive, configure, schedule.enable, library.target
    const pinP = store.command("agent.pin", { agentId: "a1", pinned: true }, "cmd-pin-1");
    expect(store.getState().agents[0]?.pinned).toBe(true);

    const readP = store.command("agent.markRead", { agentId: "a1" }, "cmd-read-1");
    expect(store.getState().agents[0]?.unread).toBe(false);

    const renameP = store.command("agent.rename", { agentId: "a1", title: "New Title" }, "cmd-rename-1");
    expect(store.getState().agents[0]?.title).toBe("New Title");

    const schedP = store.command("schedule.enable", { scheduleId: "sch-1", revision: 1, enabled: true }, "cmd-sched-1");
    expect(store.getState().schedules[0]?.enabled).toBe(true);

    const libP = store.command(
      "library.target",
      { entryId: "lib-1", target: { workspaceId: "w1", executor: "codex" }, enabled: true },
      "cmd-lib-1",
    );
    expect(store.getState().library[0]?.targets).toEqual([{ workspaceId: "w1", executor: "codex" }]);

    // 2. Optimistic follow-up edit, move, withdraw
    const editP = store.command(
      "agent.followUp.edit",
      { agentId: "a1", itemId: "fu-1", revision: 1, text: "Edited text", mentions: [] },
      "cmd-fu-edit",
    );
    expect(store.getConversation!("a1")?.items.find((i) => i.id === "fu-1")).toMatchObject({ text: "Edited text" });

    const moveP = store.command(
      "agent.followUp.move",
      { agentId: "a1", itemId: "fu-2", relativeToId: "fu-1", side: "before" },
      "cmd-fu-move",
    );
    expect(store.getConversation!("a1")?.items.find((i) => i.id === "fu-2")).toMatchObject({ position: 0 });
    expect(store.getConversation!("a1")?.items.find((i) => i.id === "fu-1")).toMatchObject({ position: 1 });

    const withdrawP = store.command("agent.followUp.withdraw", { agentId: "a1", itemId: "fu-1" }, "cmd-fu-withdraw");
    expect(store.getConversation!("a1")?.items.find((i) => i.id === "fu-1")).toMatchObject({ status: "withdrawn" });

    const steerP = store.command(
      "agent.followUp.steer",
      { agentId: "a1", itemId: "fu-2", revision: 1 },
      "cmd-fu-steer",
    );
    expect(store.getConversation!("a1")?.items.find((i) => i.id === "fu-2")).toMatchObject({
      status: "admitted",
      afterTurnId: null,
    });

    // Reject steer -> rolls back cleanly to pending!
    pendingCmds.get("cmd-fu-steer")!.resolve(
      Response.json({
        commandId: "cmd-fu-steer",
        status: "rejected",
        result: null,
        error: { code: "follow_up_changed", message: "changed" },
        at: 1,
      }),
    );
    await steerP;
    expect(store.getConversation!("a1")?.items.find((i) => i.id === "fu-2")).toMatchObject({ status: "pending" });

    const continueP = store.command("agent.followUp.continue", { agentId: "a1", itemId: "fu-2" }, "cmd-fu-continue");
    expect(store.getConversation!("a1")?.items.find((i) => i.id === "fu-2")).toMatchObject({
      status: "admitted",
      afterTurnId: null,
    });

    // 3. Rejection / error rolls back cleanly without polluting committed state!
    pendingCmds.get("cmd-pin-1")!.resolve(
      Response.json({
        commandId: "cmd-pin-1",
        status: "rejected",
        result: null,
        error: { code: "forbidden", message: "denied" },
        at: 1,
      }),
    );
    await pinP;
    expect(store.getState().agents[0]?.pinned).toBe(false);

    // 4. Host durable event + accepted receipt reconcile seamlessly!
    stream.send({ seq: 4, type: "agent.upserted", agent: { ...agent, unread: false, title: "New Title" } });
    await waitForState(store, (s) => s.seq === 4);
    for (const [cid, d] of pendingCmds) {
      if (cid === "cmd-pin-1" || cid === "cmd-fu-steer") continue;
      d.resolve(Response.json({ commandId: cid, status: "accepted", result: null, error: null, at: 2 }));
    }
    await Promise.all([readP, renameP, schedP, libP, editP, moveP, withdrawP, continueP]);
    // Host-committed state remains authoritative after overlays clear.
    expect(store.getState().agents[0]).toMatchObject({ unread: false, title: "New Title", pinned: false });
    expect(store.getState().schedules[0]?.enabled).toBe(false);
    expect(store.getState().library[0]?.targets).toEqual([]);
    expect(store.getConversation!("a1")?.items.find((i) => i.id === "fu-1")).toMatchObject({
      text: "First follow-up",
      status: "pending",
      position: 0,
    });
  });

  it("applies 0ms optimistic overlays for queued and idle agent.compact with zero-flicker SSE bridge", async () => {
    const stream = eventStream();
    const pendingCmds = new Map<string, ReturnType<typeof deferred<Response>>>();
    const runningAgent: Agent = {
      ...agent,
      id: "a-run",
      state: "running",
    };
    const runningTurn: Turn = {
      id: "t-run-1",
      agentId: "a-run",
      index: 1,
      status: "running",
      startedAt: 1,
      endedAt: null,
      message: null,
    };
    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        return Response.json({ ...snapshot, seq: 1, agents: [runningAgent] });
      }
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname === "/api/agents/a-run/conversation") {
        return Response.json({ agentId: "a-run", turns: [runningTurn], items: [] });
      }
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { commandId: string };
        const d = deferred<Response>();
        pendingCmds.set(body.commandId, d);
        return d.promise;
      }
      return new Response("not found", { status: 404 });
    });

    store.start();
    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation("a-run");

    // 1. Running agent: 0ms optimistic queued compact item appears immediately
    const qP = store.command("agent.compact", { agentId: "a-run", instructions: "keep spec" }, "cmd-cmp-1");
    expect(store.getConversation!("a-run")?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "opt-compact:cmd-cmp-1",
          kind: "follow_up",
          action: "compact",
          text: "keep spec",
          status: "pending",
        }),
      ]),
    );

    // Accepted queued receipt bridges seamlessly with real followUpId even before SSE arrives
    pendingCmds.get("cmd-cmp-1")!.resolve(
      Response.json({
        commandId: "cmd-cmp-1",
        status: "accepted",
        result: { queued: "true", followUpId: "i-real-cmp-1" },
        error: null,
        at: 2,
      }),
    );
    await qP;
    expect(store.getConversation!("a-run")?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "i-real-cmp-1",
          kind: "follow_up",
          action: "compact",
          text: "keep spec",
          status: "pending",
        }),
      ]),
    );

    // 2. Idle agent: 0ms optimistic agent.compacting = true, rolled back on rejection
    stream.send({ seq: 2, type: "turn.upserted", turn: { ...runningTurn, status: "completed", endedAt: 3 } });
    stream.send({ seq: 3, type: "agent.upserted", agent: { ...runningAgent, state: "idle" } });
    await waitForState(store, (s) => s.seq === 3);

    const idleP = store.command("agent.compact", { agentId: "a-run" }, "cmd-cmp-2");
    expect(store.getState().agents[0]?.compacting).toBe(true);
    pendingCmds.get("cmd-cmp-2")!.resolve(
      Response.json({
        commandId: "cmd-cmp-2",
        status: "rejected",
        result: null,
        error: { code: "unsupported", message: "unsupported" },
        at: 4,
      }),
    );
    await idleP;
    expect(store.getState().agents[0]?.compacting).toBeFalsy();
  });

  it("preserves reconnect backoff on non-resetting periodic recheck and wakes immediately on manual recheck", async () => {
    let snapshotAttempts = 0;
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") {
            snapshotAttempts++;
            throw new Error("Host unreachable");
          }
          return new Response("not found", { status: 404 });
        },
      }),
      { reconnectDelayMs: 10_000 },
    );
    stores.add(store);
    store.start();

    await waitForState(store, (s) => s.connection === "reconnecting");
    expect(snapshotAttempts).toBe(1);

    // Periodic recheck (`resetBackoff: false`) must NOT wake the active backoff timer
    await store.recheck?.({ resetBackoff: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(snapshotAttempts).toBe(1);

    // Manual recheck (`resetBackoff: true`) wakes immediately
    await store.recheck?.({ resetBackoff: true });
    await vi.waitFor(() => expect(snapshotAttempts).toBe(2));
  });

  it("invalidates only the DAG affected by an assignment or its local agent", async () => {
    const stream = eventStream();
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapshot);
      if (url.pathname === "/api/events") return stream.response();
      return new Response("not found", { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");

    let graphFetches = 0;
    const readGraph = () =>
      store.resources.read(
        "graphDag:coord-1",
        async () => {
          graphFetches++;
          return { coordinationId: "coord-1", version: graphFetches };
        },
        { staleTimeMs: 60_000 },
      );

    await readGraph();
    store.resources.prime("graphDag:coord-10", { coordinationId: "coord-10" }, { staleTimeMs: 60_000 });
    expect(graphFetches).toBe(1);
    expect(store.resources.peek("graphDag:coord-1")?.stale).toBe(false);

    stream.send({
      seq: 4,
      type: "assignment.upserted",
      assignment: {
        id: "asgn-1",
        coordinationId: "coord-1",
        suiteName: null,
        suiteDigest: null,
        rootAgent: { hostId: "h1", dataEpoch: "e1", agentId: "a1", workspaceId: "w1" },
        parentAssignmentId: null,
        fromAgent: { hostId: "h1", dataEpoch: "e1", agentId: "a1", workspaceId: "w1" },
        toAgent: { hostId: snapshot.host.id, dataEpoch: "e1", agentId: "a1", workspaceId: "w1" },
        targetHostId: "h1",
        targetWorkspaceId: "w1",
        scope: "same-workspace",
        depth: 1,
        title: "Subtask",
        profile: null,
        executor: "codex",
        model: null,
        effort: null,
        dependsOn: [],
        gate: "auto",
        context: {
          objective: "Do it",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        status: "completed",
        runId: null,
        latestReportId: null,
        hasExplicitReport: false,
        dispatchCommandId: null,
        reason: null,
        createdAt: 1,
        updatedAt: 2,
        completedAt: 2,
      },
    });
    await waitForState(store, (s) => s.seq === 4);
    expect(store.resources.peek("graphDag:coord-1")?.stale).toBe(true);
    expect(store.resources.peek("graphDag:coord-10")?.stale).toBe(false);

    store.resources.prime("graphDag:coord-1", { coordinationId: "coord-1" }, { staleTimeMs: 60_000 });
    stream.send({ seq: 5, type: "agent.upserted", agent: { ...agent, state: "running" } });
    await waitForState(store, (s) => s.seq === 5);
    expect(store.resources.peek("graphDag:coord-1")?.stale).toBe(true);
    expect(store.resources.peek("graphDag:coord-10")?.stale).toBe(false);
  });

  it("treats forkMode, forkSourceTurnId, and pendingNativeFork changes as non-metadata updates and preserves Turn native IDs", async () => {
    const stream = eventStream();
    const pendingFork = {
      sourceNativeRef: { executor: "claude", nativeId: "sess-src" },
      targetSessionId: "sess-fork",
      fromNativeTurnId: "nt-1",
      fromNativeEntryId: null,
      capturedTurnCount: 2,
      createdAt: 100,
    };
    const forkedAgent: Agent = {
      ...agent,
      forkOf: "a0",
      forkMode: "native",
      forkSourceTurnId: "t-src-1",
      pendingNativeFork: pendingFork,
    };
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, agents: [forkedAgent] });
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname.endsWith("/conversation")) return loaded();
      return new Response("not found", { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    await store.loadConversation("a1");

    let treeHits = 0;
    const offTree = store.subscribeTree!(() => treeHits++);

    // 1. Clearing pendingNativeFork invalidates graph, agentContext, and nativeSessions, and notifies tree subscribers.
    store.resources.prime("graph:tree", { id: "root" });
    store.resources.prime("agentContext:a1", { id: "a1" });
    store.resources.prime("nativeSessions:w1", []);
    stream.send({
      seq: 4,
      type: "agent.upserted",
      agent: { ...forkedAgent, pendingNativeFork: null },
    });
    await waitForState(store, (s) => s.seq === 4);
    expect(store.getState().agents[0]?.pendingNativeFork).toBeNull();
    expect(treeHits).toBe(1);
    expect(store.resources.peek("graph:tree")?.stale).toBe(true);
    expect(store.resources.peek("agentContext:a1")?.stale).toBe(true);
    expect(store.resources.peek("nativeSessions:w1")?.stale).toBe(true);

    // 2. Changing forkMode invalidates graph & agentContext (not treated as metadata-only).
    store.resources.prime("graph:tree", { id: "root" });
    store.resources.prime("agentContext:a1", { id: "a1" });
    stream.send({
      seq: 5,
      type: "agent.upserted",
      agent: { ...forkedAgent, pendingNativeFork: null, forkMode: "context_carry" },
    });
    await waitForState(store, (s) => s.seq === 5);
    expect(store.getState().agents[0]?.forkMode).toBe("context_carry");
    expect(store.resources.peek("graph:tree")?.stale).toBe(true);
    expect(store.resources.peek("agentContext:a1")?.stale).toBe(true);

    // 3. Changing forkSourceTurnId invalidates graph & agentContext.
    store.resources.prime("graph:tree", { id: "root" });
    stream.send({
      seq: 6,
      type: "agent.upserted",
      agent: { ...forkedAgent, pendingNativeFork: null, forkMode: "context_carry", forkSourceTurnId: "t-src-2" },
    });
    await waitForState(store, (s) => s.seq === 6);
    expect(store.getState().agents[0]?.forkSourceTurnId).toBe("t-src-2");
    expect(store.resources.peek("graph:tree")?.stale).toBe(true);

    // 4. Updating Turn with nativeTurnId and nativeEntryId propagates into conversation state.
    stream.send({
      seq: 7,
      type: "turn.upserted",
      turn: { ...turn, status: "completed", endedAt: 5, nativeTurnId: "nt-42", nativeEntryId: "ne-7" },
    });
    await waitForState(store, (s) => s.seq === 7);
    expect(store.getConversation!("a1")?.turns[0]).toMatchObject({
      id: "t1",
      nativeTurnId: "nt-42",
      nativeEntryId: "ne-7",
    });

    offTree();
  });

  it("keeps concurrent workspace changes isolated and fences reads superseded by a mutation", async () => {
    const stream = eventStream();
    const slowA = deferred<Response>();
    const slowB = deferred<Response>();
    const signals = new Map<string, AbortSignal>();
    const store = makeStore(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot") return Response.json(snapshot);
      if (path === "/api/events") return stream.response();
      if (path.endsWith("/changes")) {
        const workspace = path.split("/")[3]!;
        if (init?.signal) signals.set(workspace, init.signal);
        return workspace === "w1" ? slowA.promise : slowB.promise;
      }
      return new Response(null, { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    store.loadWorkspaceChanges("w1");
    store.loadWorkspaceChanges("w10");
    await vi.waitFor(() => expect(signals.size).toBe(2));
    expect(signals.get("w1")?.aborted).toBe(false);
    slowB.resolve(Response.json({ branch: "branch-b", files: [] }));
    await vi.waitFor(() => expect(store.getState().changesByWorkspace.w10?.data?.branch).toBe("branch-b"));
    const b = store.getState().changesByWorkspace.w10;
    expect(store.getState().changesByWorkspace.w1?.refreshing).toBe(true);

    store.primeWorkspaceChanges!("w1", { branch: "from-save", files: [] });
    expect(signals.get("w1")?.aborted).toBe(true);
    slowA.resolve(Response.json({ branch: "obsolete", files: [] }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(store.getState().changesByWorkspace.w1?.data?.branch).toBe("from-save");
    expect(store.resources.peek<{ branch: string }>("changes:w1")?.data.branch).toBe("from-save");
    expect(store.getState().changesByWorkspace.w10).toBe(b);
    store.invalidateWorkspaceFiles?.("w1");
    expect(store.resources.peek("changes:w1")?.stale).toBe(true);
    expect(store.resources.peek("changes:w10")?.stale).toBe(false);
  });

  it("drops a queued observer refresh when the last workspace observer leaves", async () => {
    const stream = eventStream();
    const slow = deferred<Response>();
    const getChanges = vi.fn(() => slow.promise);
    const store = makeStore(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot") return Response.json(snapshot);
      if (path === "/api/events") return stream.response();
      if (path === "/api/events/focus") return Response.json({ ok: true });
      if (path.endsWith("/changes")) return getChanges();
      return new Response(null, { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    const unwatch = store.watchWorkspaceChanges!("w1");
    store.loadWorkspaceChanges("w1");
    await vi.waitFor(() => expect(getChanges).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    try {
      store.invalidateWorkspaceFiles?.("w1");
      await vi.advanceTimersByTimeAsync(100);
      unwatch();
      slow.resolve(Response.json({ branch: "main", files: [] }));
      await vi.advanceTimersByTimeAsync(100);
      expect(store.getState().changesByWorkspace.w1?.refreshing).toBe(false);
      expect(getChanges).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-reloads observed workspace changes on SSE workspace.changes.dirty, tool edits, mid-flight reruns, and reconnect", async () => {
    let streamIndex = 0;
    const stream1 = eventStream();
    const stream2 = eventStream();
    const focusPayloads: unknown[] = [];
    const changeUrls: string[] = [];
    let version = 0;
    let firstGate: ReturnType<typeof deferred<Response>> | null = null;

    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, agents: [agent] });
      if (url.pathname === "/api/events") return ++streamIndex === 1 ? stream1.response() : stream2.response();
      if (url.pathname === "/api/events/focus") {
        focusPayloads.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/workspaces/w1/changes") {
        changeUrls.push(url.pathname + url.search);
        if (firstGate) {
          const gate = firstGate;
          firstGate = null;
          return gate.promise;
        }
        version++;
        return Response.json({
          branch: "main",
          files: [{ path: `v${version}.ts`, area: "unstaged", status: "M", additions: version, deletions: 0 }],
        });
      }
      return new Response("not found", { status: 404 });
    });

    await waitForState(store, (s) => s.connection === "live");
    const unwatch = store.watchWorkspaceChanges!("w1");

    // 1. Watching pins workspaceId via /api/events/focus.
    await vi.waitFor(() =>
      expect(focusPayloads.some((p) => (p as { workspaceId?: string }).workspaceId === "w1")).toBe(true),
    );

    // 2. Initial load populates changes.
    store.loadWorkspaceChanges("w1");
    await vi.waitFor(() => expect(store.getState().changesByWorkspace.w1?.data?.files[0]?.path).toBe("v1.ts"));

    // 3. Ephemeral SSE `workspace.changes.dirty` invalidates diff/files and triggers silent forced reload (?fresh=1).
    store.resources.prime("diff:w1:unstaged:v1.ts", { patch: "old" });
    store.resources.prime("files:w1", ["a.ts"]);
    stream1.write(
      `event: workspace\ndata: ${JSON.stringify({ type: "workspace.changes.dirty", workspaceId: "w1", reason: "fs", at: Date.now() })}\n\n`,
    );
    await vi.waitFor(() => expect(store.getState().changesByWorkspace.w1?.data?.files[0]?.path).toBe("v2.ts"));
    expect(store.resources.peek("diff:w1:unstaged:v1.ts")?.stale).toBe(true);
    expect(store.resources.peek("files:w1")?.stale).toBe(true);
    expect(changeUrls.at(-1)).toBe("/api/workspaces/w1/changes?fresh=1");

    // 4. Mid-flight forced refresh queues a trailing rerun instead of dropping it.
    const gate = deferred<Response>();
    firstGate = gate;
    store.loadWorkspaceChanges("w1", { force: true });
    store.loadWorkspaceChanges("w1", { force: true, silent: true });
    gate.resolve(
      Response.json({
        branch: "main",
        files: [{ path: "mid.ts", area: "unstaged", status: "M", additions: 1, deletions: 0 }],
      }),
    );
    await vi.waitFor(() => expect(store.getState().changesByWorkspace.w1?.data?.files[0]?.path).toBe("v3.ts"));

    // 5. primeWorkspaceChanges updates store synchronously and invalidates diffs.
    store.resources.prime("diff:w1:unstaged:v3.ts", { patch: "old" });
    store.primeWorkspaceChanges!("w1", {
      branch: "main",
      files: [{ path: "primed.ts", area: "staged", status: "A", additions: 5, deletions: 0 }],
    });
    expect(store.getState().changesByWorkspace.w1?.data?.files[0]?.path).toBe("primed.ts");
    expect(store.resources.peek("diff:w1:unstaged:v3.ts")?.stale).toBe(true);

    // 6. Reconnecting the SSE stream automatically revalidates observed workspace changes.
    stream1.end();
    await vi.waitFor(() => expect(streamIndex).toBe(2));
    await vi.waitFor(() => expect(store.getState().changesByWorkspace.w1?.data?.files[0]?.path).toBe("v4.ts"));

    unwatch();
  });

  it("projects Companion v2.0 defaults, primary transfer, and removal events", () => {
    const defaults = createDefaultHostCompanionDefaults("local", 10);
    const p1 = toCompanionSummary(
      createDefaultCompanionInstanceConfig({
        companionId: "companion-1",
        hostId: "local",
        dataEpoch: "ep1",
        workspacePath: "/tmp/companions/ramulus",
        slug: "ramulus",
        isPrimary: true,
        now: 10,
      }),
    );
    const p2 = toCompanionSummary(
      createDefaultCompanionInstanceConfig({
        companionId: "companion-2",
        hostId: "local",
        dataEpoch: "ep1",
        workspacePath: "/tmp/companions/fox",
        slug: "fox",
        isPrimary: false,
        now: 11,
      }),
    );

    let s = applyEvent(base, { seq: 1, type: "companion.defaults.updated", defaults });
    expect(s.companionDefaults?.hostId).toBe("local");

    s = applyEvent(s, { seq: 2, type: "companion.upserted", companion: p1 });
    s = applyEvent(s, { seq: 3, type: "companion.upserted", companion: p2 });
    expect(s.companions).toHaveLength(2);
    expect(s.primaryCompanionId).toBe("companion-1");

    // Transferring primary status clears isPrimary on the prior primary companion.
    s = applyEvent(s, { seq: 4, type: "companion.upserted", companion: { ...p2, isPrimary: true } });
    expect(s.primaryCompanionId).toBe("companion-2");
    expect(s.companions.find((p) => p.companionId === "companion-1")?.isPrimary).toBe(false);

    s = applyEvent(s, { seq: 5, type: "companion.removed", companionId: "companion-1" });
    expect(s.companions.map((p) => p.companionId)).toEqual(["companion-2"]);

    // Incremental `companion.message` events update `latestMessage` while ignoring transient progress / system notices.
    const msgBase = {
      companionId: "companion-2",
      hostId: "local",
      turnId: "t1",
      mood: null,
      sourceKind: "chat" as const,
      sourceLabel: null,
      matterId: null,
      urgency: "normal" as const,
      choices: [],
      refs: [],
      artifacts: [],
      execSummary: null,
      clientCommandId: null,
    };
    s = applyEvent(s, {
      seq: 6,
      type: "companion.message.upserted",
      message: {
        ...msgBase,
        messageId: "m1",
        seq: 1,
        role: "companion",
        intent: "answer",
        text: "## **Done** checking `src`",
        createdAt: 100,
      },
    });
    expect(s.companions[0]?.latestMessage).toEqual({
      role: "companion",
      text: "Done checking src",
      attachment: null,
      createdAt: 100,
    });

    s = applyEvent(s, {
      seq: 7,
      type: "companion.message.upserted",
      message: {
        ...msgBase,
        messageId: "m2",
        seq: 2,
        role: "companion",
        intent: "progress",
        text: "Scanning...",
        createdAt: 120,
      },
    });
    expect(s.companions[0]?.latestMessage?.text).toBe("Done checking src");

    s = applyEvent(s, {
      seq: 8,
      type: "companion.message.upserted",
      message: { ...msgBase, messageId: "m3", seq: 3, role: "user", intent: null, text: "Next task", createdAt: 150 },
    });
    expect(s.companions[0]?.latestMessage).toEqual({
      role: "user",
      text: "Next task",
      attachment: null,
      createdAt: 150,
    });

    // Repeated updates to a streaming message keep the inbox summary reference
    // stable once its clipped preview has stopped changing.
    const streamedText = "x".repeat(220);
    s = applyEvent(s, {
      seq: 9,
      type: "companion.message.upserted",
      message: {
        ...msgBase,
        messageId: "m4",
        seq: 4,
        role: "user",
        intent: null,
        text: streamedText,
        createdAt: 200,
      },
    });
    const summaryAfterFirstStreamUpdate = s.companions;
    s = applyEvent(s, {
      seq: 10,
      type: "companion.message.upserted",
      message: {
        ...msgBase,
        messageId: "m4",
        seq: 4,
        role: "user",
        intent: null,
        text: `${streamedText} plus more`,
        createdAt: 200,
      },
    });
    expect(s.companions).toBe(summaryAfterFirstStreamUpdate);
  });

  it("keeps dirty conversations dirty across unrelated SSE turn updates and failed silent refreshes until reload succeeds", async () => {
    let snapCount = 0;
    let convCalls = 0;
    let failNextConv = false;
    const stream1 = eventStream();
    const stream2 = eventStream();
    let streamCount = 0;
    const turn2: Turn = {
      id: "t2",
      agentId: "a1",
      index: 2,
      status: "running",
      startedAt: 20,
      endedAt: null,
      message: null,
    };
    const runningAgent: Agent = { ...agent, state: "running" };

    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        snapCount++;
        if (snapCount === 1) return Response.json({ ...snapshot, seq: 3, agents: [runningAgent] });
        return Response.json({ ...snapshot, seq: 10, agents: [runningAgent] });
      }
      if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
      if (url.pathname === "/api/events") {
        streamCount++;
        if (streamCount === 1) return stream1.response();
        if (streamCount === 2) return new Response(null, { status: 410 });
        return stream2.response();
      }
      if (url.pathname.endsWith("/conversation")) {
        convCalls++;
        if (convCalls === 1) {
          return Response.json({ agentId: "a1", turns: [turn], items: [msg], seq: 3 });
        }
        if (failNextConv) {
          failNextConv = false;
          return new Response(null, { status: 503 });
        }
        return Response.json({
          agentId: "a1",
          turns: [{ ...turn, status: "completed", endedAt: 9 }, turn2],
          items: [{ ...msg, streaming: false }],
          seq: 11,
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const store = makeStore(fetch);
    await stream1.opened;
    store.setObservedAgents?.(["a1"]);
    await store.loadConversation("a1");
    expect(store.getState().conversations.a1?.turns[0]?.status).toBe("running");

    // Unfocus a1, then trigger a 410 cursor_expired snapshot resync (marks unobserved a1 dirty at seq 10).
    store.setObservedAgents?.([]);
    stream1.end();
    await stream2.opened;
    await waitForState(store, (s) => s.seq === 10);
    expect(convCalls).toBe(1);

    // A later turn.upserted for Turn 2 must NOT clear a1's dirty flag (Turn 1 is still stale!).
    stream2.send({ seq: 11, type: "turn.upserted", turn: turn2 });
    await waitForState(store, (s) => s.seq === 11);
    expect(store.getState().conversations.a1?.turns.map((t) => `${t.id}:${t.status}`)).toEqual([
      "t1:running",
      "t2:running",
    ]);

    // Focusing a1 attempts a silent refresh; if that silent refresh fails (503), a1 MUST remain dirty.
    failNextConv = true;
    store.setObservedAgents?.(["a1"]);
    await vi.waitFor(() => expect(convCalls).toBe(2));
    // Give the failed promise time to settle.
    await new Promise((r) => setTimeout(r, 20));
    expect(store.getState().conversations.a1?.turns[0]?.status).toBe("running");
    expect(store.getState().conversations.a1?.error).toBeNull();

    // Refocusing retries the silent refresh and heals Turn 1 to completed.
    store.setObservedAgents?.([]);
    store.setObservedAgents?.(["a1"]);
    await vi.waitFor(() => expect(store.getState().conversations.a1?.turns[0]?.status).toBe("completed"));
    expect(convCalls).toBe(3);
  });

  it("self-heals a stale running turn when agent.upserted transitions from active to idle without turn.upserted", async () => {
    const stream = eventStream();
    let convCalls = 0;
    const runningAgent: Agent = { ...agent, state: "running" };

    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, seq: 3, agents: [runningAgent] });
      if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname.endsWith("/conversation")) {
        convCalls++;
        if (convCalls === 1) {
          return Response.json({ agentId: "a1", turns: [turn], items: [msg], seq: 3 });
        }
        return Response.json({
          agentId: "a1",
          turns: [{ ...turn, status: "completed", endedAt: 9 }],
          items: [{ ...msg, streaming: false }],
          seq: 5,
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const store = makeStore(fetch);
    await stream.opened;
    store.setObservedAgents?.(["a1"]);
    await store.loadConversation("a1");
    expect(store.getState().conversations.a1?.turns[0]?.status).toBe("running");

    // Simulate a missed turn.upserted: agent transitions running -> idle while conv still thinks t1 is running.
    stream.send({ seq: 5, type: "agent.upserted", agent: { ...runningAgent, state: "idle", unread: true } });
    await vi.waitFor(() => expect(store.getState().conversations.a1?.turns[0]?.status).toBe("completed"), {
      timeout: 2000,
    });
    expect(convCalls).toBe(2);
  });

  it("self-heals stale running agent and turn when agent.stop returns not_running", async () => {
    const stream = eventStream();
    let convCalls = 0;
    let agentByIdCalls = 0;
    const runningAgent: Agent = { ...agent, state: "running" };
    const idleAgent: Agent = { ...agent, state: "idle", updatedAt: 9 };

    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, seq: 3, agents: [runningAgent] });
      if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname === "/api/agents/a1") {
        agentByIdCalls++;
        return Response.json(idleAgent);
      }
      if (url.pathname === "/api/commands" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { commandId: string; type: string };
        if (body.type === "agent.stop") {
          return Response.json({
            commandId: body.commandId,
            status: "rejected",
            result: null,
            error: { code: "not_running", message: "Agent is not currently running" },
            at: 10,
          });
        }
      }
      if (url.pathname.endsWith("/conversation")) {
        convCalls++;
        if (convCalls === 1) {
          return Response.json({ agentId: "a1", turns: [turn], items: [msg], seq: 3 });
        }
        return Response.json({
          agentId: "a1",
          turns: [{ ...turn, status: "completed", endedAt: 9 }],
          items: [{ ...msg, streaming: false }],
          seq: 5,
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const store = makeStore(fetch);
    await stream.opened;
    store.setObservedAgents?.(["a1"]);
    await store.loadConversation("a1");
    expect(store.getState().agents[0]?.state).toBe("running");
    expect(store.getState().conversations.a1?.turns[0]?.status).toBe("running");

    const receipt = await store.command("agent.stop", { agentId: "a1" });
    expect(receipt.status).toBe("rejected");
    expect(receipt.error?.code).toBe("not_running");

    // Store automatically reconciles both the Agent summary and the loaded conversation from Host.
    await vi.waitFor(() => {
      expect(store.getState().agents[0]?.state).toBe("idle");
      expect(store.getState().conversations.a1?.turns[0]?.status).toBe("completed");
    });
    expect(agentByIdCalls).toBe(1);
    expect(convCalls).toBe(2);
  });

  it("ignores retired drafts in older snapshots and streams without polling on reconnect", async () => {
    const first = eventStream();
    const second = eventStream();
    let streamCount = 0;
    let listDraftsCalls = 0;
    const initialDraft = {
      scope: "agent",
      targetId: "a1",
      workspaceId: "w1",
      text: "Initial snapshot draft",
      attachments: [],
      snippets: [],
      captures: [],
      matterId: null,
      deviceId: "dev-phone",
      deviceName: "iPhone 16",
      devicePlatform: "mobile",
      revision: 1,
      updatedAt: 1000,
    };
    const sseDraft = { ...initialDraft, text: "Updated via SSE", revision: 2 };
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        return Response.json({ ...snapshot, syncedDrafts: [initialDraft] });
      }
      if (url.pathname === "/api/continuity/drafts") {
        listDraftsCalls++;
        return Response.json([]);
      }
      if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
      if (url.pathname === "/api/events") {
        return ++streamCount === 1 ? first.response() : second.response();
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const store = makeStore(fetch);
    await waitForState(store, (s) => s.connection === "live");
    expect(store.getState()).not.toHaveProperty("syncedDrafts");
    first.write(
      `event: continuity\ndata: ${JSON.stringify({
        type: "continuity.draft.updated",
        scope: "agent",
        targetId: "a1",
        workspaceId: "w1",
        draft: sseDraft,
        revision: 2,
        reason: "saved",
        at: 2000,
      })}\n\n`,
    );
    first.end();
    await second.opened;
    await waitForState(store, (s) => s.connection === "live");
    expect(store.getState()).not.toHaveProperty("syncedDrafts");
    expect(listDraftsCalls).toBe(0);
  });

  it("replaces snapshot syncWarnings without count inflation across reconnect resyncs", async () => {
    const first = eventStream();
    const second = eventStream();
    let streamCount = 0;
    let snapshotCount = 0;

    const snapshotWithBadRecord = {
      ...snapshot,
      agents: [
        ...snapshot.agents,
        {
          id: "a-broken-record",
          workspaceId: "w1",
          title: "Broken",
          executor: "claude",
          state: "not_a_valid_state_value",
        },
      ],
    };

    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        snapshotCount++;
        return Response.json(snapshotWithBadRecord);
      }
      if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
      if (url.pathname === "/api/events") {
        streamCount++;
        if (streamCount === 1) return first.response();
        if (streamCount === 2) {
          return Response.json({ error: { code: "cursor_expired", message: "Cursor expired" } }, { status: 410 });
        }
        return second.response();
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const store = makeStore(fetch);
    await waitForState(store, (s) => s.connection === "live");
    const firstWarnings = store.getState().syncWarnings;
    expect(firstWarnings).toHaveLength(1);
    expect(firstWarnings?.[0]?.count).toBe(1);

    // Force a 410 cursor_expired resync snapshot carrying the exact same malformed record.
    first.end();
    await second.opened;
    await vi.waitFor(() => expect(snapshotCount).toBe(2));
    await waitForState(store, (s) => s.connection === "live");

    // Count must stay 1 (not inflate to 2) and array reference stays referentially stable!
    expect(store.getState().syncWarnings).toBe(firstWarnings);
    expect(store.getState().syncWarnings?.[0]?.count).toBe(1);
  });

  it("soft suspend() and resume() preserve warm caches and continue from durable seq without re-fetching snapshot", async () => {
    const first = eventStream();
    const second = eventStream();
    let streamCount = 0;
    let snapshotCount = 0;
    const seenSince: (string | null)[] = [];

    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        snapshotCount++;
        return Response.json(snapshot);
      }
      if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
      if (url.pathname === "/api/events") {
        seenSince.push(url.searchParams.get("since"));
        return ++streamCount === 1 ? first.response() : second.response();
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const store = makeStore(fetch);
    await waitForState(store, (s) => s.connection === "live");
    expect(snapshotCount).toBe(1);

    // Prime a resource entry to confirm soft suspend keeps warm caches intact.
    store.resources.prime("test:warm", { value: 42 }, { staleTimeMs: 60_000 });
    expect(store.resources.peek<{ value: number }>("test:warm")?.data?.value).toBe(42);

    // Advance durable seq via SSE, then softly suspend & resume.
    first.send({ seq: 5, type: "host.cursor" });
    await waitForState(store, (s) => s.seq === 5);

    store.suspend?.();
    expect(store.resources.peek<{ value: number }>("test:warm")?.data?.value).toBe(42);
    expect(store.getState().disconnectNoticeVisible).toBe(false);

    store.resume?.();
    await second.opened;
    await waitForState(store, (s) => s.connection === "live");

    // Resumed directly via `/api/events?since=5` without re-downloading `/api/snapshot`!
    expect(snapshotCount).toBe(1);
    expect(seenSince).toEqual([String(snapshot.seq), "5"]);
    expect(store.resources.peek<{ value: number }>("test:warm")?.data?.value).toBe(42);
  });

  it("recheck({ waitForAttempt: true }) awaits the woken connect attempt instead of resolving immediately", async () => {
    let attempts = 0;
    const secondAttemptGate = { release: () => {} };
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") {
            attempts++;
            if (attempts === 1) throw new Error("Host unreachable");
            await new Promise<void>((resolve) => {
              secondAttemptGate.release = resolve;
            });
            throw new Error("Still unreachable");
          }
          return new Response("not found", { status: 404 });
        },
      }),
      { reconnectDelayMs: 60_000 },
    );
    stores.add(store);
    store.start();

    await waitForState(store, (s) => s.connection === "reconnecting");
    expect(attempts).toBe(1);

    let recheckResolved = false;
    const retryPromise = store.recheck?.({ resetBackoff: true, force: true, waitForAttempt: true }).then(() => {
      recheckResolved = true;
    });
    await vi.waitFor(() => expect(attempts).toBe(2));
    // Must still be pending while the 2nd snapshot attempt is in flight.
    await new Promise((r) => setTimeout(r, 20));
    expect(recheckResolved).toBe(false);

    secondAttemptGate.release();
    await retryPromise;
    expect(recheckResolved).toBe(true);
  });

  it("invalidates cached agentContextDetail on usage-only agent.upserted and note item.upserted events", async () => {
    const stream = eventStream();
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json({ ...snapshot, agents: [agent] });
      if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
      if (url.pathname === "/api/events") return stream.response();
      throw new Error(`Unexpected ${url.pathname}`);
    });
    await waitForState(store, (s) => s.connection === "live");

    const key = "agentContextDetail:a1";
    store.resources.prime(key, { version: 1 }, { staleTimeMs: 60_000, tags: ["agentContextDetail", "agent:a1"] });
    expect(store.resources.peek(key)?.stale).toBe(false);

    // Usage-only update (which previously looked metadata-only) MUST invalidate agentContextDetail:a1.
    stream.send({
      seq: 4,
      type: "agent.upserted",
      agent: {
        ...agent,
        usage: { inputTokens: 1200, outputTokens: 0, contextWindow: 200_000, updatedAt: 99 },
        lastContextUsage: {
          inputTokens: 1200,
          outputTokens: 0,
          contextTokens: 1200,
          contextWindow: 200_000,
          updatedAt: 99,
        },
      },
    });
    await vi.waitFor(() => expect(store.resources.peek(key)?.stale).toBe(true));

    // Re-prime fresh entry, then emit a compaction note item -> MUST also invalidate agentContextDetail:a1.
    store.resources.prime(key, { version: 2 }, { staleTimeMs: 60_000, tags: ["agentContextDetail", "agent:a1"] });
    expect(store.resources.peek(key)?.stale).toBe(false);
    stream.send({
      seq: 5,
      type: "item.upserted",
      item: {
        id: "n-cmp-1",
        agentId: "a1",
        turnId: "t1",
        order: 99,
        createdAt: 100,
        kind: "note",
        text: "Context compacted (48.2k → 1.2k tokens)",
      },
    });
    await vi.waitFor(() => expect(store.resources.peek(key)?.stale).toBe(true));
  });

  it("uses LAN budgets on Tailscale URLs, merges incremental deltas, and preserves on-demand hydrated tool_call items across compact refreshes", async () => {
    const stream = eventStream();
    const convQueries: URLSearchParams[] = [];
    let itemFetches = 0;
    let convCalls = 0;

    const compactEditItem: Item = {
      id: "i-edit",
      agentId: "a1",
      turnId: "t1",
      order: 1,
      createdAt: 10,
      completedAt: 20,
      kind: "tool_call",
      callId: "call-edit-1",
      toolKind: "edit",
      title: "Edit app.ts",
      status: "completed",
      input: { path: "app.ts" },
      output: "preview…",
      exitCode: 0,
      locations: [],
      diffs: [{ path: "app.ts", changeKind: "edit", oldText: null, newText: "", addedLines: 2, removedLines: 1 }],
      detailOmitted: true,
    };
    const fullEditItem: Item = {
      ...compactEditItem,
      output: "full output text",
      diffs: [
        {
          path: "app.ts",
          changeKind: "edit",
          oldText: null,
          newText: "",
          patch: "@@ -1 +1,2 @@\n-a\n+b\n+c",
          addedLines: 2,
          removedLines: 1,
        },
      ],
      detailOmitted: undefined,
    };
    const turn1: Turn = { ...turn, id: "t1", index: 1, status: "completed", endedAt: 25 };
    const turn2: Turn = { ...turn, id: "t2", index: 2, status: "completed", startedAt: 30, endedAt: 40 };
    const reply2: Item = {
      id: "i-reply-2",
      agentId: "a1",
      turnId: "t2",
      order: 1,
      createdAt: 35,
      kind: "agent_message",
      text: "delta message",
      streaming: false,
    };

    const store = createHostStore(
      createHostClient({
        baseUrl: "https://my-mac.tail1234.ts.net:8443",
        retryDelaysMs: [],
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") return Response.json(snapshot);
          if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
          if (url.pathname === "/api/events") return stream.response();
          if (url.pathname === "/api/agents/a1/items/i-edit") {
            itemFetches++;
            return Response.json(fullEditItem);
          }
          if (url.pathname === "/api/agents/a1/conversation") {
            convCalls++;
            convQueries.push(url.searchParams);
            if (convCalls === 1) {
              return Response.json({
                agentId: "a1",
                turns: [turn1],
                items: [compactEditItem],
                hasMore: false,
                hasNewer: false,
                oldestTurnIndex: 1,
                newestTurnIndex: 1,
                seq: 5,
              });
            }
            // Incremental delta response carries turn2 + reply2 AND re-sends compactEditItem.
            return Response.json({
              agentId: "a1",
              turns: [turn2],
              items: [compactEditItem, reply2],
              incremental: true,
              hasMore: false,
              hasNewer: false,
              oldestTurnIndex: 2,
              newestTurnIndex: 2,
              seq: 8,
            });
          }
          return new Response("not found", { status: 404 });
        },
      }),
    );
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");

    // 1. Initial load over Tailscale uses LAN budgets (15 turns, 1 MiB) and compact=1.
    await store.loadConversation("a1");
    expect(convQueries[0]?.get("limit")).toBe("15");
    expect(convQueries[0]?.get("maxBytes")).toBe(String(1024 * 1024));
    expect(convQueries[0]?.get("compact")).toBe("1");

    // 2. Concurrent loadConversationItem calls deduplicate to 1 HTTP request and hydrate in place.
    const [h1, h2] = await Promise.all([
      store.loadConversationItem!("a1", "i-edit"),
      store.loadConversationItem!("a1", "i-edit"),
    ]);
    expect(itemFetches).toBe(1);
    expect(h1?.kind === "tool_call" && h1.detailOmitted).toBeUndefined();
    expect(h2?.kind === "tool_call" && h2.output).toBe("full output text");

    // 3. Subsequent refresh sends sinceSeq=5&incremental=1, merges turn2+reply2, and preserves hydrated i-edit.
    await store.loadConversation("a1", { silent: true });
    expect(convQueries[1]?.get("sinceSeq")).toBe("5");
    expect(convQueries[1]?.get("incremental")).toBe("1");
    const conv = store.getConversation?.("a1");
    expect(conv?.turns.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(conv?.items.map((it) => it.id)).toEqual(["i-edit", "i-reply-2"]);
    const persistedEdit = conv?.items.find((it) => it.id === "i-edit");
    expect(persistedEdit?.kind === "tool_call" && persistedEdit.detailOmitted).toBeUndefined();
    expect(persistedEdit?.kind === "tool_call" && persistedEdit.output).toBe("full output text");
  });

  const compactExec = {
    id: "codex",
    name: "Codex",
    kind: "external" as const,
    protocol: "app-server",
    readiness: {
      status: "ready" as const,
      version: "1.0.0",
      binary: "/bin/codex",
      message: null,
      loginCommand: null,
      models: [{ id: "m-1", label: "M1", efforts: ["low", "high"], defaultEffort: "low", isDefault: true }],
      modelsOmitted: true,
      modelCount: 3,
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask" as const, "auto" as const],
      questions: true,
      plans: true,
      cancel: true,
      steer: true,
      resume: true,
      fork: true,
      modelCatalog: true,
    },
  };
  const fullModels = [
    { id: "m-1", label: "M1", efforts: ["low", "high"], defaultEffort: "low", isDefault: true },
    { id: "m-2", label: "M2", efforts: ["medium"], defaultEffort: "medium", isDefault: false },
    { id: "m-3", label: "M3", efforts: [], defaultEffort: null, isDefault: false },
  ];

  it("reopens a catalog without a request only for the same grant and model revision", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    let reads = 0;
    const open = async (grantId: string, modelRevision: string) => {
      const exec = { ...compactExec, readiness: { ...compactExec.readiness, modelRevision } };
      const client = createHostClient({
        baseUrl: "http://host",
        fetch: async () => {
          reads++;
          return Response.json({ executors: { codex: fullModels }, revisions: { codex: modelRevision } });
        },
      });
      const store = createHostStore(client, { grantId, cache, cachedTree: { ...snapshot, executors: [exec] } });
      await store.ensureExecutorModels?.("codex");
      expect(store.getState().executors[0]?.readiness.models).toEqual(fullModels);
      store.dispose?.();
    };
    await open("one", "v1");
    await open("one", "v1");
    expect(reads).toBe(1);
    await open("two", "v1");
    await open("two", "v2");
    expect(reads).toBe(3);
    cache.close?.();
  });

  it("hydrates a stale catalog before an automatic native probe finishes", async () => {
    const refresh = deferred<Response>();
    const exec = { ...compactExec, readiness: { ...compactExec.readiness, catalogExpiresAt: 1 } };
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (url) =>
        String(url).includes("/refresh") ? refresh.promise : Response.json({ executors: { codex: fullModels } }),
    });
    const store = createHostStore(client, { cachedTree: { ...snapshot, executors: [exec] } });
    const pending = store.refreshExecutorModels?.("codex", undefined, "auto");
    await store.ensureExecutorModels?.("codex");
    expect(store.getState().executors[0]?.readiness.models).toEqual(fullModels);
    refresh.resolve(
      Response.json({
        ok: true,
        seq: snapshot.seq,
        executor: { ...exec, readiness: { ...exec.readiness, modelsOmitted: false, models: fullModels.slice(0, 2) } },
      }),
    );
    await pending;
    expect(store.getState().executors[0]?.readiness.models).toHaveLength(2);
    store.dispose?.();
  });

  it("loads only the requested catalog, shares reads and rejects a pre-logout refresh", async () => {
    const stream = eventStream();
    const response = deferred<Response>();
    const reads: string[] = [];
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot")
        return Response.json({ ...snapshot, executors: [compactExec, { ...compactExec, id: "pi" }] });
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname === "/api/executors/models") {
        reads.push(url.search);
        return Response.json({ executors: { codex: fullModels } });
      }
      if (url.pathname === "/api/executors/codex/refresh") return response.promise;
      return Response.json({ ok: true });
    });
    await waitForState(store, (s) => s.connection === "live");
    await Promise.all([store.ensureExecutorModels?.("codex"), store.ensureExecutorModels?.("codex")]);
    await store.ensureExecutorModels?.("codex");
    expect(reads).toEqual(["?executor=codex"]);
    expect(store.getState().executors[1]?.readiness.modelsOmitted).toBe(true);
    const refresh = store.refreshExecutorModels?.("codex");
    const loggedOut = {
      ...compactExec,
      readiness: { ...compactExec.readiness, status: "needs-login" as const, models: [], modelsOmitted: false },
    };
    stream.send({ type: "executors.updated", seq: snapshot.seq + 2, executors: [loggedOut] });
    await waitForState(store, (s) => s.seq === snapshot.seq + 2);
    response.resolve(Response.json({ ok: true, seq: snapshot.seq + 1, executor: compactExec }));
    expect((await refresh)?.readiness.status).toBe("needs-login");
    expect(store.getState().executors[0]?.readiness.models).toEqual([]);
  });

  it("rejects a superseded catalog even when the count stays the same and catches up once", async () => {
    const stream = eventStream();
    let reads = 0;
    const store = makeStore(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot")
        return Response.json({
          ...snapshot,
          executors: [{ ...compactExec, readiness: { ...compactExec.readiness, modelRevision: "new" } }],
        });
      if (path === "/api/events") return stream.response();
      if (path === "/api/executors/models") {
        const revision = ++reads === 1 ? "old" : "new";
        return Response.json({
          executors: { codex: fullModels.map((m) => ({ ...m, label: revision })) },
          revisions: { codex: revision },
        });
      }
      return Response.json({ ok: true });
    });
    await waitForState(store, (s) => s.connection === "live");
    await store.ensureExecutorModels?.();
    expect(reads).toBe(2);
    expect(store.getState().executors[0]?.readiness.models[1]?.label).toBe("new");
  });

  it("coalesces foreground inventory and selected catalog checks without consuming a manual refresh", async () => {
    const stream = eventStream();
    const paths: string[] = [];
    const store = makeStore(async (input) => {
      const { pathname, search } = new URL(String(input));
      if (pathname === "/api/snapshot") return Response.json({ ...snapshot, executors: [compactExec] });
      if (pathname === "/api/events") return stream.response();
      if (pathname.startsWith("/api/executors/")) paths.push(pathname + search);
      return Response.json({
        ok: true,
        seq: snapshot.seq,
        executor: { ...compactExec, readiness: { ...compactExec.readiness, modelsOmitted: false, models: fullModels } },
      });
    });
    await waitForState(store, (s) => s.connection === "live");
    await Promise.all([store.client.checkExecutorChanges?.(), store.client.checkExecutorChanges?.()]);
    await Promise.all([
      store.refreshExecutorModels?.("codex", undefined, "auto"),
      store.refreshExecutorModels?.("codex", undefined, "auto"),
      store.ensureExecutorModels?.("codex"),
    ]);
    await store.refreshExecutorModels?.("codex", undefined, "auto");
    await store.refreshExecutorModels?.("codex");
    expect(paths).toEqual([
      "/api/executors/refresh?changes=1",
      "/api/executors/codex/refresh?auto=1",
      "/api/executors/codex/refresh",
    ]);
  });

  it("refreshes one catalog once and ignores late hydration and unchanged compact metadata", async () => {
    const stream = eventStream();
    const oldRead = deferred<Response>();
    const fresh = fullModels.map((m) => (m.id === "m-2" ? { ...m, label: "Replacement" } : m));
    let probes = 0;
    const store = makeStore(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot") return Response.json({ ...snapshot, executors: [compactExec] });
      if (path === "/api/events") return stream.response();
      if (path === "/api/executors/models") return oldRead.promise;
      if (path === "/api/executors/codex/refresh") {
        expect(init?.method).toBe("POST");
        probes++;
        return Response.json({
          ok: true,
          seq: snapshot.seq,
          executor: { ...compactExec, readiness: { ...compactExec.readiness, modelsOmitted: false, models: fresh } },
        });
      }
      return Response.json({ ok: true });
    });
    await waitForState(store, (s) => s.connection === "live");
    const loading = store.ensureExecutorModels?.();
    await Promise.all([store.refreshExecutorModels?.("codex"), store.refreshExecutorModels?.("codex")]);
    expect(probes).toBe(1);
    expect(store.getState().executors[0]?.readiness.models).toEqual(fresh);
    oldRead.resolve(Response.json({ executors: { codex: fullModels } }));
    await loading;
    stream.send({ type: "executors.updated", seq: snapshot.seq + 1, executors: [compactExec] });
    await waitForState(store, (s) => s.seq === snapshot.seq + 1);
    expect(store.getState().executors[0]?.readiness.models).toEqual(fresh);
  });

  it("reuses persisted IDB Snapshot ETag for cold-boot 304 + X-Ramulus-Seq and lazily hydrates executor models on demand", async () => {
    const stream1 = eventStream();
    const stream2 = eventStream();
    let sseCount = 0;
    let snapshot200s = 0;
    let snapshot304s = 0;
    let modelCatalogCalls = 0;
    const snap = {
      ...snapshot,
      seq: 10,
      executors: [compactExec],
    };
    const sharedCache = createClientCacheStorage();
    const treeKey = "tree:test-cold-304";
    let currentSeq = 10;
    const makeClient = () =>
      createHostClient({
        baseUrl: "http://100.64.0.10:4317",
        token: "tok",
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const headers = new Headers(init?.headers);
          if (url.pathname === "/api/snapshot") {
            expect(url.searchParams.get("compact")).toBe("1");
            expect(url.searchParams.get("archivedLimit")).toBe("30");
            if (headers.get("if-none-match") === 'W/"struct-etag-1"') {
              snapshot304s++;
              return new Response(null, {
                status: 304,
                headers: {
                  etag: 'W/"struct-etag-1"',
                  "x-ramulus-seq": String(currentSeq),
                  "x-ramulus-host-id": snap.host.id,
                  "x-ramulus-data-epoch": snap.host.dataEpoch ?? "",
                },
              });
            }
            snapshot200s++;
            return Response.json(
              { ...snap, seq: currentSeq },
              {
                headers: {
                  etag: 'W/"struct-etag-1"',
                  "x-ramulus-seq": String(currentSeq),
                  "x-ramulus-host-id": snap.host.id,
                  "x-ramulus-data-epoch": snap.host.dataEpoch ?? "",
                },
              },
            );
          }
          if (url.pathname === "/api/executors/models") {
            modelCatalogCalls++;
            return Response.json({ executors: { codex: fullModels } }, { headers: { etag: 'W/"models-1"' } });
          }
          if (url.pathname === "/api/events/focus") {
            return Response.json({ ok: true });
          }
          if (url.pathname === "/api/events") {
            sseCount++;
            return (sseCount === 1 ? stream1 : stream2).response();
          }
          return new Response("not found", { status: 404 });
        },
      });

    // A cold 200 populates IDB with the compact snapshot and ETag.
    const store1 = createHostStore(makeClient(), { cache: sharedCache, treeCacheKey: treeKey });
    stores.add(store1);
    store1.start();
    await waitForState(store1, (s) => s.connection === "live");
    expect(snapshot200s).toBe(1);
    expect(store1.getState().executors[0]?.readiness.modelsOmitted).toBe(true);

    // Lazy single-flight ensureExecutorModels hydrates all 3 models and survives subsequent compact executors.updated SSE.
    await Promise.all([store1.ensureExecutorModels?.(), store1.ensureExecutorModels?.()]);
    expect(modelCatalogCalls).toBe(1);
    expect(store1.getState().executors[0]?.readiness.models).toHaveLength(3);
    expect(store1.getState().executors[0]?.readiness.modelsOmitted).toBeUndefined();

    // Wait briefly for debounced tree persist (500ms) so IDB holds the snapshot + ETag before closing store1.
    await new Promise((r) => setTimeout(r, 550));
    store1.stop();

    // Boot #2: brand-new HostClient + HostStore on same cache, with seq advanced to 47 by chat traffic -> hits 304!
    currentSeq = 47;
    const store2 = createHostStore(makeClient(), { cache: sharedCache, treeCacheKey: treeKey });
    stores.add(store2);
    store2.start();
    await waitForState(store2, (s) => s.connection === "live");
    expect(snapshot200s).toBe(1);
    expect(snapshot304s).toBe(1);
    expect(store2.getState().seq).toBe(47);
    sharedCache.close();
  });

  it("defers heavy snapshot slices on non-local stores and hydrates single-flight via ensureDeferredSnapshot, plus consumes early boot snapshot", async () => {
    const snap = snapshot;
    const sse = eventStream();
    let deferredCalls = 0;
    let snapshotCalls = 0;
    let seenDeferHeavy = false;
    const remoteClient = createHostClient({
      baseUrl: "https://mac.tail12345.ts.net",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") {
          snapshotCalls++;
          seenDeferHeavy = url.searchParams.get("deferHeavy") === "1";
          return Response.json(
            {
              ...snap,
              library: [],
              runs: [],
              reports: [],
              specs: [],
              deferredSlices: true,
            },
            { headers: { etag: 'W/"def-1"', "x-ramulus-seq": String(snap.seq) } },
          );
        }
        if (url.pathname === "/api/snapshot/deferred") {
          deferredCalls++;
          return Response.json(
            {
              library: [],
              reports: [],
              runs: [],
              vaultCredentials: [],
              agentProfiles: [],
              executorBindings: [],
              specs: [],
              notifications: [],
            },
            { headers: { etag: 'W/"def-slices-1"' } },
          );
        }
        if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
        if (url.pathname === "/api/events") return sse.response();
        return new Response("not found", { status: 404 });
      },
    });
    const store = createHostStore(remoteClient, { treeCacheKey: null });
    stores.add(store);
    store.start();
    await waitForState(store, (s) => s.connection === "live");
    expect(snapshotCalls).toBe(1);
    expect(seenDeferHeavy).toBe(true);
    expect(store.getState().deferredSlicesHydrated).toBe(false);

    await Promise.all([store.ensureDeferredSnapshot?.(), store.ensureDeferredSnapshot?.()]);
    expect(deferredCalls).toBe(1);
    expect(store.getState().deferredSlicesHydrated).toBe(true);

    // Same-origin HostClient consumes `window.__ramulusEarlySnapshot` without firing a duplicate HTTP fetch.
    let sameOriginFetches = 0;
    const g = globalThis as {
      __ramulusEarlySnapshot?: { path?: string; etag?: string | null; promise?: Promise<Response> };
    };
    g.__ramulusEarlySnapshot = {
      path: "/api/snapshot?compact=1&archivedLimit=200",
      etag: null,
      promise: Promise.resolve(
        Response.json(snap, { headers: { etag: 'W/"early-1"', "x-ramulus-seq": String(snap.seq) } }),
      ),
    };
    const sameOriginClient = createHostClient({
      baseUrl: "",
      fetch: async () => {
        sameOriginFetches++;
        return Response.json(snap);
      },
    });
    const earlySnap = await sameOriginClient.snapshot(undefined, { compact: true, archivedLimit: 200 });
    expect(earlySnap.host.id).toBe(snap.host.id);
    expect(sameOriginFetches).toBe(0);
    expect(g.__ramulusEarlySnapshot).toBeUndefined();
  });

  it("tracks streaming git.clone.progress events and resolves them by operationId or commandId", async () => {
    const { findGitCloneProgress } = await import("./store.ts");
    const sse = eventStream();
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapshot);
      if (url.pathname === "/api/events") return sse.response();
      return new Response(null, { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");

    const sendClone = (ev: Record<string, unknown>) => sse.write(`event: git_clone\ndata: ${JSON.stringify(ev)}\n\n`);

    sendClone({
      type: "git.clone.progress",
      operationId: "op-1",
      commandId: "cmd-1",
      scope: "workspace",
      label: "acme/web",
      targetPath: "/tmp/web",
      phase: "receiving",
      percent: 42,
      stagePercent: 30,
      current: 300,
      total: 1000,
      transferred: "4.50 MiB",
      speed: "1.80 MiB/s",
      detail: "Receiving objects",
      startedAt: 1_000,
      updatedAt: 2_000,
    });

    await waitForState(store, (s) => Boolean(s.gitCloneProgress?.["op-1"]));
    expect(findGitCloneProgress(store.getState().gitCloneProgress, "op-1")?.percent).toBe(42);
    expect(findGitCloneProgress(store.getState().gitCloneProgress, "cmd-1")?.speed).toBe("1.80 MiB/s");

    sendClone({
      type: "git.clone.progress",
      operationId: "op-1",
      commandId: "cmd-1",
      scope: "workspace",
      label: "acme/web",
      targetPath: "/tmp/web",
      phase: "completed",
      percent: 100,
      workspaceId: "w-new",
      projectId: "p-1",
      startedAt: 1_000,
      updatedAt: 3_000,
    });
    await waitForState(store, (s) => s.gitCloneProgress?.["op-1"]?.phase === "completed");
    expect(findGitCloneProgress(store.getState().gitCloneProgress, "cmd-1")?.workspaceId).toBe("w-new");
  });

  it("backfills missing assignment reports in background without aborting SSE, invalidates orchestration caches accurately, and applies optimistic agent.switchExecutor overlay", async () => {
    const stream = eventStream();
    let sseOpens = 0;
    const reportFetches: string[] = [];
    let releaseSwitch!: () => void;
    let rejectSwitch = false;

    const fetchedReport = {
      id: "rep-99",
      coordinationId: null,
      assignmentId: "asgn-bg",
      agentId: "a1",
      turnId: null,
      status: "done" as const,
      summary: "Backfilled report summary",
      findings: [],
      artifacts: [],
      nextAction: null,
      createdAt: 500,
    };

    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapshot);
      if (url.pathname === "/api/events") {
        sseOpens++;
        return stream.response();
      }
      if (url.pathname === "/api/orchestration/reports") {
        const rid = url.searchParams.get("reportId") ?? "";
        reportFetches.push(rid);
        return Response.json(rid === "rep-99" ? [fetchedReport] : []);
      }
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { commandId: string; type: string };
        await new Promise<void>((r) => {
          releaseSwitch = r;
        });
        if (rejectSwitch) {
          return Response.json({
            commandId: body.commandId,
            status: "rejected",
            result: null,
            error: { code: "busy", message: "agent busy" },
            at: 20,
          });
        }
        return Response.json({
          commandId: body.commandId,
          status: "accepted",
          result: { agentId: "a1" },
          error: null,
          at: 20,
        });
      }
      return new Response("not found", { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");
    expect(sseOpens).toBe(1);

    // 1. assignment.upserted with unknown latestReportId applies immediately and fetches report in background without aborting SSE
    stream.send({
      seq: 4,
      type: "assignment.upserted",
      assignment: {
        id: "asgn-bg",
        coordinationId: "coord-bg",
        suiteName: null,
        suiteDigest: null,
        rootAgent: { hostId: snapshot.host.id, dataEpoch: "e1", agentId: "a1", workspaceId: "w1" },
        parentAssignmentId: null,
        fromAgent: { hostId: snapshot.host.id, dataEpoch: "e1", agentId: "a1", workspaceId: "w1" },
        toAgent: { hostId: snapshot.host.id, dataEpoch: "e1", agentId: "a-child", workspaceId: "w1" },
        targetHostId: snapshot.host.id,
        targetWorkspaceId: "w1",
        scope: "same-workspace",
        depth: 1,
        title: "Background worker",
        profile: null,
        executor: "codex",
        model: null,
        effort: null,
        dependsOn: [],
        gate: "auto",
        context: {
          objective: "Work",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        status: "completed",
        runId: null,
        latestReportId: "rep-99",
        hasExplicitReport: true,
        dispatchCommandId: null,
        reason: null,
        createdAt: 1,
        updatedAt: 2,
        completedAt: 2,
      },
    });
    await waitForState(store, (s) => s.reports?.some((r) => r.id === "rep-99") ?? false);
    expect(sseOpens).toBe(1);
    expect(reportFetches).toEqual(["rep-99"]);
    expect(store.getState().assignments?.find((a) => a.id === "asgn-bg")?.latestReportId).toBe("rep-99");

    // 2. item.removed invalidates agentContextDetail:<agentId>
    store.resources.prime("agentContextDetail:a1", { ok: true }, { staleTimeMs: 60_000 });
    stream.send({ seq: 5, type: "item.removed", agentId: "a1", itemId: "item-1" });
    await waitForState(store, (s) => s.seq === 5);
    expect(store.resources.peek("agentContextDetail:a1")?.stale).toBe(true);

    // 3. report.created & crossQuestion.upserted with coordinationId: null resolve coordinationId via assignmentId
    store.resources.prime("graphDag:coord-bg", { v: 1 }, { staleTimeMs: 60_000 });
    stream.send({ seq: 6, type: "report.created", report: fetchedReport });
    await waitForState(store, (s) => s.seq === 6);
    expect(store.resources.peek("graphDag:coord-bg")?.stale).toBe(true);

    store.resources.prime("graphDag:coord-bg", { v: 2 }, { staleTimeMs: 60_000 });
    stream.send({
      seq: 7,
      type: "crossQuestion.upserted",
      question: {
        id: "q-bg",
        coordinationId: null,
        assignmentId: "asgn-bg",
        fromAgent: { hostId: snapshot.host.id, dataEpoch: "e1", agentId: "a-child", workspaceId: "w1" },
        toAgent: { hostId: snapshot.host.id, dataEpoch: "e1", agentId: "a1", workspaceId: "w1" },
        question: "Need decision?",
        options: [],
        blocking: true,
        status: "open",
        reply: null,
        repliedBy: null,
        createdAt: 600,
        answeredAt: null,
      },
    });
    await waitForState(store, (s) => s.seq === 7);
    expect(store.resources.peek("graphDag:coord-bg")?.stale).toBe(true);

    // 4. agent.upserted invalidates graphDag for fromAgent/rootAgent/coordinationId and non-metadata fields (compacting, poolLease, etc.)
    store.resources.prime("graphDag:coord-bg", { v: 3 }, { staleTimeMs: 60_000 });
    store.resources.prime("agentContext:a1", { v: 1 }, { staleTimeMs: 60_000 });
    stream.send({ seq: 8, type: "agent.upserted", agent: { ...agent, compacting: true } });
    await waitForState(store, (s) => s.seq === 8);
    expect(store.resources.peek("agentContext:a1")?.stale).toBe(true);
    expect(store.resources.peek("graphDag:coord-bg")?.stale).toBe(true);

    // 5. Optimistic overlay for agent.switchExecutor updates executor/model/effort immediately and rolls back on rejection
    rejectSwitch = true;
    const switchPromise = store.command("agent.switchExecutor", {
      agentId: "a1",
      executor: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
    });
    expect(store.getState().agents.find((a) => a.id === "a1")).toMatchObject({
      executor: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
    });
    releaseSwitch();
    await switchPromise;
    expect(store.getState().agents.find((a) => a.id === "a1")?.executor).toBe(agent.executor);

    // 6. Optimistic revert restores fromExecutor/fromModel/fromEffort and clears pendingExecutorSwitch immediately
    stream.send({
      seq: 9,
      type: "agent.upserted",
      agent: {
        ...agent,
        executor: "claude",
        model: "claude-sonnet-4-6",
        effort: "high",
        pendingExecutorSwitch: {
          fromExecutor: "codex",
          fromModel: "gpt-5.4",
          fromEffort: "medium",
          fromPermissionMode: "auto",
          fromNativeRef: null,
          itemId: "item-sw-1",
          createdAt: 900,
        },
      },
    });
    await waitForState(store, (s) => s.seq === 9);
    rejectSwitch = false;
    const revertPromise = store.command("agent.switchExecutor", { agentId: "a1", revert: true });
    expect(store.getState().agents.find((a) => a.id === "a1")).toMatchObject({
      executor: "codex",
      model: "gpt-5.4",
      effort: "medium",
      pendingExecutorSwitch: null,
    });
    releaseSwitch();
    await revertPromise;
  });

  it("re-fires warmAgent immediately when executor or nativeRef changes instead of throttling for 30s", async () => {
    const stream = eventStream();
    const baseAgent = {
      ...agent,
      executor: "claude",
      nativeRef: { executor: "claude", nativeId: "claude-sess-1" },
    };
    const initialSnap = { ...snapshot, seq: 1, agents: [baseAgent] };
    const warmCalls: string[] = [];
    const store = makeStore(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(initialSnap);
      if (url.pathname === "/api/events") return stream.response();
      const prewarmMatch = /^\/api\/agents\/([^/]+)\/warm$/.exec(url.pathname);
      if (prewarmMatch) {
        warmCalls.push(prewarmMatch[1]!);
        return Response.json({ status: "warming" }, { status: 202 });
      }
      return new Response("not found", { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");

    // 1. Duplicate warm for same (agentId, executor, nativeId) is throttled within 30s
    store.warmAgent?.("a1");
    store.warmAgent?.("a1");
    await vi.waitFor(() => expect(warmCalls).toEqual(["a1"]));

    // 2. Switching to another resumable executor (codex) bypasses throttle immediately
    stream.send({
      seq: 2,
      type: "agent.upserted",
      agent: { ...baseAgent, executor: "codex", nativeRef: { executor: "codex", nativeId: "codex-sess-1" } },
    });
    await waitForState(store, (s) => s.seq === 2);
    store.warmAgent?.("a1");
    await vi.waitFor(() => expect(warmCalls).toEqual(["a1", "a1"]));

    // 3. Reverting back to claude (same nativeId as step 1, within 30s!) also bypasses throttle because Host closed claude on switch
    stream.send({
      seq: 3,
      type: "agent.upserted",
      agent: baseAgent,
    });
    await waitForState(store, (s) => s.seq === 3);
    store.warmAgent?.("a1");
    store.warmAgent?.("a1");
    await vi.waitFor(() => expect(warmCalls).toEqual(["a1", "a1", "a1"]));
  });

  it("applies optimistic overlay for agent.carriedContext.update skipContext and rolls back on rejection", async () => {
    const stream = eventStream();
    let releaseCmd!: () => void;
    const pendingAgent = {
      ...agent,
      pendingExecutorSwitch: {
        fromExecutor: "codex",
        fromModel: "gpt-5.4",
        fromEffort: "medium",
        fromPermissionMode: "auto" as const,
        fromNativeRef: null,
        itemId: "item-ctx-1",
        createdAt: 100,
        skipContext: false,
      },
    };
    const initialSnap = { ...snapshot, seq: 1, agents: [pendingAgent] };
    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(initialSnap);
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { commandId: string };
        await new Promise<void>((r) => {
          releaseCmd = r;
        });
        return Response.json({
          commandId: body.commandId,
          status: "rejected",
          result: null,
          error: { code: "conflict", message: "stale" },
          at: 200,
        });
      }
      return new Response("not found", { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");

    const p = store.command("agent.carriedContext.update", {
      agentId: "a1",
      itemId: "item-ctx-1",
      skipContext: true,
    });
    expect(store.getState().agents.find((a) => a.id === "a1")?.pendingExecutorSwitch?.skipContext).toBe(true);
    releaseCmd();
    await p;
    expect(store.getState().agents.find((a) => a.id === "a1")?.pendingExecutorSwitch?.skipContext).toBe(false);
  });

  it("applies reversible optimistic overlays for assignment.approve, assignment.cancel (cascade), and agent.reply", async () => {
    const stream = eventStream();
    const releases: Array<() => void> = [];
    const asgnA = {
      id: "asgn-a",
      coordinationId: "cord-1",
      suiteName: null,
      suiteDigest: null,
      rootAgent: { hostId: "h1", dataEpoch: "ep1", agentId: "a1", workspaceId: "w1" },
      parentAssignmentId: null,
      fromAgent: { hostId: "h1", dataEpoch: "ep1", agentId: "a1", workspaceId: "w1" },
      toAgent: null,
      targetHostId: "h1",
      targetWorkspaceId: "w1",
      scope: "same-workspace" as const,
      depth: 1,
      title: "Gated A",
      profile: null,
      executor: "codex",
      model: null,
      effort: null,
      dependsOn: [],
      gate: "human" as const,
      context: { objective: "A", background: "", decisions: [], constraints: [], acceptanceCriteria: [], refs: [] },
      status: "pending_gate" as const,
      runId: null,
      latestReportId: null,
      hasExplicitReport: false,
      dispatchCommandId: null,
      reason: null,
      createdAt: 1,
      updatedAt: 1,
      completedAt: null,
    };
    const asgnB = {
      ...asgnA,
      id: "asgn-b",
      title: "Downstream B",
      dependsOn: ["asgn-a"],
      gate: "auto" as const,
      status: "pending_deps" as const,
    };
    const xq = {
      id: "xq-1",
      coordinationId: "cord-1",
      assignmentId: "asgn-a",
      fromAgent: { hostId: "h1", dataEpoch: "ep1", agentId: "a2", workspaceId: "w1" },
      toAgent: { hostId: "h1", dataEpoch: "ep1", agentId: "a1", workspaceId: "w1" },
      question: "Proceed?",
      options: ["Yes", "No"],
      blocking: true,
      status: "open" as const,
      reply: null,
      repliedBy: null,
      createdAt: 1,
      answeredAt: null,
    };
    const initialSnap = { ...snapshot, seq: 1, assignments: [asgnA, asgnB], crossQuestions: [xq] };
    const store = makeStore(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(initialSnap);
      if (url.pathname === "/api/events") return stream.response();
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { commandId: string };
        await new Promise<void>((r) => releases.push(r));
        return Response.json({
          commandId: body.commandId,
          status: "rejected",
          result: null,
          error: { code: "conflict", message: "rejected" },
          at: 200,
        });
      }
      return new Response("not found", { status: 404 });
    });
    await waitForState(store, (s) => s.connection === "live");

    // 1. assignment.approve flips pending_gate -> queued immediately, rolls back on rejection
    const p1 = store.command("assignment.approve", { assignmentId: "asgn-a" });
    expect(store.getState().assignments?.find((a) => a.id === "asgn-a")?.status).toBe("queued");
    releases.shift()?.();
    await p1;
    expect(store.getState().assignments?.find((a) => a.id === "asgn-a")?.status).toBe("pending_gate");

    // 2. assignment.cancel cascade marks both root and downstream cancelled immediately, rolls back on rejection
    const p2 = store.command("assignment.cancel", { assignmentId: "asgn-a", cascade: true });
    expect(store.getState().assignments?.find((a) => a.id === "asgn-a")?.status).toBe("cancelled");
    expect(store.getState().assignments?.find((a) => a.id === "asgn-b")?.status).toBe("cancelled");
    releases.shift()?.();
    await p2;
    expect(store.getState().assignments?.find((a) => a.id === "asgn-b")?.status).toBe("pending_deps");

    // 3. agent.reply marks crossQuestion answered immediately, rolls back on rejection
    const p3 = store.command("agent.reply", { questionId: "xq-1", reply: "Yes" });
    expect(store.getState().crossQuestions?.find((q) => q.id === "xq-1")).toMatchObject({
      status: "answered",
      reply: "Yes",
    });
    releases.shift()?.();
    await p3;
    expect(store.getState().crossQuestions?.find((q) => q.id === "xq-1")).toMatchObject({
      status: "open",
      reply: null,
    });

    // 4. assignment.launchGraph flips pending_gate nodes in coordination -> queued immediately, rolls back on rejection
    const p4 = store.command("assignment.launchGraph", { coordinationId: "cord-1" });
    expect(store.getState().assignments?.find((a) => a.id === "asgn-a")?.status).toBe("queued");
    releases.shift()?.();
    await p4;
    expect(store.getState().assignments?.find((a) => a.id === "asgn-a")?.status).toBe("pending_gate");

    // 5. assignment.update patches title/dependsOn optimistically and rolls back cleanly on rejection
    const p5 = store.command("assignment.update", {
      assignmentId: "asgn-b",
      title: "Renamed downstream",
      dependsOn: [],
    });
    expect(store.getState().assignments?.find((a) => a.id === "asgn-b")).toMatchObject({
      title: "Renamed downstream",
      dependsOn: [],
    });
    releases.shift()?.();
    await p5;
    expect(store.getState().assignments?.find((a) => a.id === "asgn-b")).toMatchObject({
      title: "Downstream B",
      dependsOn: ["asgn-a"],
    });
  });
});
