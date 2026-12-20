import type { Snapshot } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import { createHostDirectoryStore } from "./host-directory.ts";
import { readSse, SseTimeoutError } from "./sse.ts";
import { conversationChangeHint, createHostStore } from "./store.ts";

function makeSnapshot(): Snapshot {
  return {
    seq: 1,
    host: { id: "h-perf", name: "Perf Host", kind: "local", status: "online", version: "0.0.0" },
    executors: [],
    projects: [],
    workspaces: [],
    agents: [],
    library: [],
  };
}

describe("Client SDK performance optimizations", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("uses a single lazy resettable SSE watchdog that resets across bursts and times out on silence", async () => {
    vi.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const enc = new TextEncoder();
    const seen: string[] = [];
    const gen = readSse(body, undefined, { readTimeoutMs: 1_000 });
    const run = (async () => {
      for await (const msg of gen) seen.push(msg.data);
    })();

    // Burst chunks every 600ms (< 1000ms timeout) — must not time out.
    controller.enqueue(enc.encode("event: host\ndata: one\n\n"));
    await vi.advanceTimersByTimeAsync(600);
    controller.enqueue(enc.encode("event: host\ndata: two\n\n"));
    await vi.advanceTimersByTimeAsync(600);
    expect(seen).toEqual(["one", "two"]);

    // Silence past 1000ms triggers SseTimeoutError cleanly.
    const failure = run.then(
      () => null,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(1_100);
    const err = await failure;
    expect(err).toBeInstanceOf(SseTimeoutError);
  });

  it("shares canonical ETag cache keys between normal and ?fresh=1 workspaceChanges requests", async () => {
    const seenIfNoneMatch: Array<string | null> = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const inm = headers.get("if-none-match");
        seenIfNoneMatch.push(inm);
        if (url.pathname === "/api/workspaces/w1/changes") {
          if (inm === 'W/"etag-v1"') {
            return new Response(null, { status: 304, headers: { etag: 'W/"etag-v1"' } });
          }
          return Response.json(
            { branch: "main", files: [{ path: "a.ts", area: "unstaged", status: "M", additions: 1, deletions: 0 }] },
            { headers: { etag: 'W/"etag-v1"' } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const first = await client.workspaceChanges("w1");
    expect(first.files[0]?.path).toBe("a.ts");
    const second = await client.workspaceChanges("w1", undefined, { fresh: true });
    expect(second.files[0]?.path).toBe("a.ts");
    expect(seenIfNoneMatch).toEqual([null, 'W/"etag-v1"']);
  });

  it("skips treeListeners broadcasts on silent unchanged loadWorkspaceChanges refreshes", async () => {
    const snap = makeSnapshot();
    const enc = new TextEncoder();
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const changesBody = {
      branch: "main",
      files: [{ path: "src/app.ts", area: "unstaged", status: "M", additions: 2, deletions: 1 }],
    };
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                sseCtrl = c;
                c.enqueue(enc.encode(": connected\n\n"));
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (url.pathname === "/api/workspaces/w1/changes") return Response.json(changesBody);
        return Response.json({ ok: true });
      },
    });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    store.start();
    try {
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
      store.loadWorkspaceChanges("w1");
      await vi.waitFor(() => expect(store.getState().changesByWorkspace.w1?.data?.branch).toBe("main"));
      await vi.waitFor(() => expect(store.getState().changesByWorkspace.w1?.refreshing).toBe(false));

      let treeNotifications = 0;
      const off = store.subscribeTree!(() => {
        treeNotifications++;
      });
      const prevUpdatedAt = store.getState().changesByWorkspace.w1?.updatedAt ?? 0;
      store.loadWorkspaceChanges("w1", { force: true, silent: true });
      await vi.waitFor(() =>
        expect((store.getState().changesByWorkspace.w1?.updatedAt ?? 0) >= prevUpdatedAt).toBe(true),
      );
      await new Promise((r) => setTimeout(r, 20));
      off();
      expect(treeNotifications).toBe(0);
    } finally {
      try {
        sseCtrl?.close();
      } catch {
        // ignore
      }
      store.dispose?.();
    }
  });

  it("scopes diff:<ws>: invalidations cleanly and preserves knowledge:history: in HostDirectory", async () => {
    const snap = makeSnapshot();
    const enc = new TextEncoder();
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(enc.encode(": connected\n\n"));
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return Response.json({ ok: true });
      },
    });
    const store = createHostDirectoryStore(client, () => async () => new Response(null, { status: 404 }));
    store.start();
    try {
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
      const srcRef = store.getState().hostSources?.[0]?.reference;
      expect(srcRef).toBeTruthy();
      const scopedWs = `${srcRef}~w1`;
      store.resources.prime(`diff:${scopedWs}:unstaged:src/a.ts`, { patch: "old" }, { staleTimeMs: 60_000 });
      store.resources.prime("knowledge:history:s1", { commits: [] }, { staleTimeMs: 60_000 });
      store.invalidateWorkspaceFiles?.(scopedWs);
      expect(store.resources.peek(`diff:${scopedWs}:unstaged:src/a.ts`)?.stale).toBe(true);
      expect(store.resources.peek("knowledge:history:s1")?.stale).toBe(false);
    } finally {
      store.dispose?.();
    }
  });

  it("passes Host Directory performance flags to the local projection store", () => {
    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317" });
    const store = createHostDirectoryStore(client, () => async () => new Response(null, { status: 404 }), {
      performanceFlags: { clientFrameBatching: false, inactivePaneDerivedWork: false },
    });
    try {
      expect(store.performanceFlags.clientFrameBatching).toBe(false);
      expect(store.performanceFlags.inactivePaneDerivedWork).toBe(false);
      expect(store.performanceFlags.clientProjectionIndex).toBe(true);
    } finally {
      store.dispose?.();
    }
  });

  it("coalesces burst SSE replay events into minimal subscriber notifications while converging state", async () => {
    const now = Date.now();
    const snap: Snapshot = {
      ...makeSnapshot(),
      projects: [{ id: "p1", name: "Proj", personal: false, createdAt: now }],
      workspaces: [
        {
          id: "w1",
          hostId: "h-perf",
          projectId: "p1",
          name: "WS",
          path: "/tmp/ws",
          branch: "main",
          primary: true,
          worktree: false,
          git: null,
          role: null,
          archived: false,
          unavailable: null,
          createdAt: now,
        },
      ],
      agents: [
        {
          id: "a1",
          workspaceId: "w1",
          title: "Perf Agent",
          executor: "codex",
          model: null,
          effort: null,
          permissionMode: "ask",
          parentId: null,
          forkOf: null,
          state: "running",
          attention: null,
          unread: false,
          archived: false,
          pinned: false,
          nativeRef: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    const enc = new TextEncoder();
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/agents/a1/conversation") {
          return Response.json({
            agentId: "a1",
            turns: [
              { id: "t1", agentId: "a1", index: 1, status: "running", startedAt: now, endedAt: null, message: null },
            ],
            items: [],
            hasMore: false,
            oldestTurnIndex: 1,
            seq: 1,
          });
        }
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                sseCtrl = c;
                c.enqueue(enc.encode(": connected\n\n"));
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return Response.json({ ok: true });
      },
    });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    store.start();
    try {
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
      await store.loadConversation("a1");

      let allNotifies = 0;
      let treeNotifies = 0;
      let convNotifies = 0;
      const offAll = store.subscribe(() => allNotifies++);
      const offTree = store.subscribeTree!(() => treeNotifies++);
      const offConv = store.subscribeConversation!("a1", () => convNotifies++);

      // Deliver a single chunk carrying a 200-event catch-up replay burst.
      const lines: string[] = [];
      for (let i = 2; i <= 201; i++) {
        const evt = {
          seq: i,
          type: "item.upserted",
          item: {
            id: `i-${i}`,
            agentId: "a1",
            turnId: "t1",
            order: i,
            createdAt: now + i,
            kind: "agent_message",
            text: `msg ${i}`,
            streaming: false,
          },
        };
        lines.push(`id: ${i}\nevent: host\ndata: ${JSON.stringify(evt)}\n\n`);
      }
      sseCtrl.enqueue(enc.encode(lines.join("")));

      await vi.waitFor(() => expect(store.getState().seq).toBe(201));
      expect(store.getConversation!("a1")?.items.length).toBe(200);
      expect(conversationChangeHint(store.getConversation!("a1"))).toMatchObject({
        kind: "append",
        itemId: "i-201",
        itemIndex: 199,
      });
      // Coalesced into a tiny handful of publishes (typically 1) instead of 200!
      expect(allNotifies).toBeLessThanOrEqual(5);
      expect(convNotifies).toBeLessThanOrEqual(5);
      expect(treeNotifies).toBe(0);

      // turn.usage.updated for an unloaded/non-tree agent skips treeListeners.
      const beforeTree = treeNotifies;
      const usageEvt = {
        seq: 202,
        type: "turn.usage.updated",
        usage: {
          agentId: "a-other",
          turnId: "t-other",
          executor: "codex",
          model: "gpt-5",
          inputTokens: 100,
          outputTokens: 50,
          cachedInputTokens: null,
          cacheCreationInputTokens: null,
          contextTokens: 150,
          contextWindow: 128_000,
          costUsd: null,
          updatedAt: now + 300,
        },
      };
      sseCtrl.enqueue(enc.encode(`id: 202\nevent: host\ndata: ${JSON.stringify(usageEvt)}\n\n`));
      await vi.waitFor(() => expect(store.getState().seq).toBe(202));
      expect(treeNotifies).toBe(beforeTree);

      const immediateStore = createHostStore(client, {
        reconnectDelayMs: 50,
        performanceFlags: { clientFrameBatching: false },
      });
      immediateStore.start();
      try {
        await vi.waitFor(() => expect(immediateStore.getState().connection).toBe("live"));
        await immediateStore.loadConversation("a1");
        let immediateNotifies = 0;
        const offImmediate = immediateStore.subscribe(() => immediateNotifies++);
        const immediateLines: string[] = [];
        for (let i = 2; i <= 6; i++) {
          const evt = {
            seq: i,
            type: "item.upserted",
            item: {
              id: `immediate-${i}`,
              agentId: "a1",
              turnId: "t1",
              order: i,
              createdAt: now + i,
              kind: "agent_message",
              text: `immediate ${i}`,
              streaming: false,
            },
          };
          immediateLines.push(`id: ${i}\nevent: host\ndata: ${JSON.stringify(evt)}\n\n`);
        }
        sseCtrl.enqueue(enc.encode(immediateLines.join("")));
        await vi.waitFor(() => expect(immediateStore.getState().seq).toBe(6));
        expect(immediateNotifies).toBeGreaterThan(1);
        offImmediate();
      } finally {
        immediateStore.dispose?.();
      }

      offAll();
      offTree();
      offConv();
    } finally {
      try {
        sseCtrl?.close();
      } catch {
        // ignore
      }
      store.dispose?.();
    }
  });
});
