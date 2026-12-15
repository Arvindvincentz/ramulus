import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentCapabilities,
  AgentSession,
  Command,
  CommandInput,
  CommandType,
  NativeRef,
  StartOptions,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import {
  type ControlledAdapter,
  type ControlledSession,
  createControlledAdapter,
  fullCaps,
} from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface TitleTestAdapter extends ControlledAdapter {
  readonly liveRenames: Array<{ nativeId: string; title: string }>;
  readonly offlineRenames: Array<{ nativeId: string; title: string; cwd: string }>;
  readonly generateCalls: Array<{ prompt: string; assistantPreview: string | null | undefined }>;
  nextGeneratedTitle: (() => Promise<string | null>) | null;
  historyPageTitle: string | null;
  echoOnSetTitle: boolean;
  setTitleReturnValue: boolean;
}

function createTitleAdapter(options?: {
  id?: string;
  caps?: Partial<AgentCapabilities>;
  supportLiveSetTitle?: boolean;
  supportOfflineRename?: boolean;
  supportGenerateTitle?: boolean;
  initialTitleOnResume?: string | null;
}): TitleTestAdapter {
  const id = options?.id ?? "fake";
  const supportLiveSetTitle = options?.supportLiveSetTitle ?? true;
  const supportOfflineRename = options?.supportOfflineRename ?? false;
  const supportGenerateTitle = options?.supportGenerateTitle ?? false;
  const caps: AgentCapabilities = {
    ...fullCaps,
    nativeTitles: true,
    renameNativeSession: supportLiveSetTitle || supportOfflineRename,
    ...options?.caps,
  };
  const base = createControlledAdapter(id, caps);
  const liveRenames: Array<{ nativeId: string; title: string }> = [];
  const offlineRenames: Array<{ nativeId: string; title: string; cwd: string }> = [];
  const generateCalls: Array<{ prompt: string; assistantPreview: string | null | undefined }> = [];

  const enhanceSession = (session: ControlledSession, resumed: boolean): ControlledSession => {
    const enhanced: ControlledSession = {
      ...session,
      ...(supportLiveSetTitle
        ? {
            async setTitle(title: string) {
              liveRenames.push({ nativeId: session.nativeRef()?.nativeId ?? "", title });
              if (!adapter.setTitleReturnValue) return false;
              if (adapter.echoOnSetTitle) {
                session.emit({ type: "session.title", title, source: "native" });
              }
              return true;
            },
          }
        : {}),
      ...(supportGenerateTitle
        ? {
            async generateTitle(prompt: string, assistantPreview?: string | null) {
              generateCalls.push({ prompt, assistantPreview });
              if (adapter.nextGeneratedTitle) return adapter.nextGeneratedTitle();
              return "Generated Native Title";
            },
          }
        : {}),
    };
    if (resumed && options?.initialTitleOnResume) {
      session.emit({ type: "session.title", title: options.initialTitleOnResume, source: "native" });
    }
    return enhanced;
  };

  const adapter: TitleTestAdapter = {
    ...base,
    liveRenames,
    offlineRenames,
    generateCalls,
    nextGeneratedTitle: null,
    historyPageTitle: null,
    echoOnSetTitle: false,
    setTitleReturnValue: true,
    async start(opts: StartOptions): Promise<AgentSession> {
      const s = (await base.start(opts)) as ControlledSession;
      return enhanceSession(s, false);
    },
    async resume(ref: NativeRef, opts: StartOptions): Promise<AgentSession> {
      const s = (await base.resume(ref, opts)) as ControlledSession;
      return enhanceSession(s, true);
    },
    ...(supportOfflineRename
      ? {
          async renameNativeSession(ref: NativeRef, title: string, cwd: string) {
            offlineRenames.push({ nativeId: ref.nativeId, title, cwd });
            return true;
          },
        }
      : {}),
    async readNativeHistoryPage() {
      return {
        turns: [
          {
            turnIndex: 1,
            userText: "Fallback prompt text",
            assistantText: "Reply",
            timestamp: Date.now(),
            status: "completed" as const,
          },
        ],
        totalTurns: 1,
        hasMore: false,
        oldestTurnIndex: 1,
        truncatedLargeFile: false,
        sourceBytes: null,
        title: adapter.historyPageTitle,
      };
    },
  };
  return adapter;
}

function makeConfig(dir: string): HostConfig {
  return {
    home: dir,
    dataDir: join(dir, "host"),
    spacesDir: join(dir, "spaces"),
    personalDir: join(dir, "spaces", "Personal"),
    companionsDir: join(dir, "companions"),
    worktreesDir: join(dir, "spaces", "Worktrees"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Native Title Test Host",
  };
}

function setupHost(adapter: TitleTestAdapter, existingDir?: string, cmdPrefix = "title") {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), "ramulus-titles-host-"));
  const host = createHost(makeConfig(dir), {
    adapters: [adapter],
    probeOnStart: false,
    runtime: { flushMs: 5, stopTimeoutMs: 50 },
  });
  if (!existingDir) {
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  }
  cleanup.push(() => host.close());
  let seq = 0;
  const cmd = <T extends CommandType>(type: T, input: CommandInput<T>, commandId = `${cmdPrefix}-${++seq}-cmd`) =>
    executeCommand(host, { ...input, type, commandId } as unknown as Command);
  return { dir, host, adapter, cmd };
}

const until = async (cond: () => boolean, ms = 2500) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function createWorkspaceAndAgent(h: ReturnType<typeof setupHost>, text = "Help me debug SQLite lock contention") {
  await h.host.executors.refresh();
  const project = await h.cmd("project.create", { name: "TitleDemo" });
  const repoDir = join(h.dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Demo\n");
  const ws = await h.cmd("workspace.add", {
    projectId: project.result?.projectId ?? "",
    path: repoDir,
    name: null,
  });
  const created = await h.cmd("agent.create", {
    workspaceId: ws.result?.workspaceId ?? "",
    executor: h.adapter.id,
    model: null,
    effort: null,
    permissionMode: "auto",
    parentId: null,
    text,
    mentions: [],
  });
  const agentId = created.result?.agentId ?? "";
  await until(() => h.adapter.sessions.length === 1 && h.adapter.sessions[0]!.sent.length === 1);
  return { workspaceId: ws.result?.workspaceId ?? "", repoDir, agentId, session: h.adapter.sessions[0]! };
}

describe("Host native session title lifecycle", () => {
  it("propagates native session.title to SQLite, SSE, and History FTS5 while ignoring placeholders", async () => {
    const adapter = createTitleAdapter();
    const h = setupHost(adapter);
    const { agentId, session } = await createWorkspaceAndAgent(h);

    expect(h.host.repo.agent(agentId)?.titleSource).toBe("default");

    const upsertedTitles: string[] = [];
    const unsubscribe = h.host.repo.subscribe((ev) => {
      if (ev.type === "agent.upserted" && ev.agent.id === agentId) {
        upsertedTitles.push(ev.agent.title);
      }
    });

    // Placeholder and injected prompt titles must be ignored.
    session.emit({ type: "session.title", title: "New session - 2026-12-04T02:00:00.000Z", source: "native" });
    session.emit({
      type: "session.title",
      title: "<ramulus-library-context>\n## Ramulus Environment\n- Env: Host This Mac",
      source: "native",
    });
    session.emit({ type: "session.title", title: "## Ramulus Environment", source: "native" });
    session.emit({ type: "session.title", title: "New thread", source: "native" });
    await new Promise((r) => setTimeout(r, 25));
    expect(h.host.repo.agent(agentId)?.titleSource).toBe("default");

    // Meaningful native title updates SQLite, emits SSE agent.upserted, and updates FTS5 History.
    session.emit({ type: "session.title", title: '  "Refactor SQLite WAL Index"  ', source: "native" });
    await until(() => h.host.repo.agent(agentId)?.title === "Refactor SQLite WAL Index");
    expect(h.host.repo.agent(agentId)?.titleSource).toBe("native");
    expect(upsertedTitles).toContain("Refactor SQLite WAL Index");

    const hits = h.host.history.search({ q: "Refactor SQLite WAL Index" }, { kind: "operator" });
    expect(hits.hits.some((hit) => hit.session.agentId === agentId)).toBe(true);

    // Subsequent native title refinement updates an agent whose titleSource is "native".
    session.emit({ type: "session.title", title: "Optimize WAL Checkpoints", source: "native" });
    await until(() => h.host.repo.agent(agentId)?.title === "Optimize WAL Checkpoints");
    expect(h.host.repo.agent(agentId)?.titleSource).toBe("native");

    unsubscribe();
  });

  it("syncs user agent.rename to live native sessions, prevents echo loops, and protects user titles from auto overwrites", async () => {
    const adapter = createTitleAdapter();
    adapter.echoOnSetTitle = true;
    const h = setupHost(adapter);
    const { agentId, session } = await createWorkspaceAndAgent(h);

    // Rapid sequential renames must serialize in order.
    await h.cmd("agent.rename", { agentId, title: "First User Title" });
    await h.cmd("agent.rename", { agentId, title: "Final User Title" });

    await until(() => h.host.repo.agent(agentId)?.pendingNativeTitle === null);
    expect(h.host.repo.agent(agentId)).toMatchObject({
      title: "Final User Title",
      titleSource: "user",
      pendingNativeTitle: null,
    });
    expect(adapter.liveRenames.at(-1)).toEqual({
      nativeId: session.nativeRef()?.nativeId,
      title: "Final User Title",
    });

    // Automatic or generic native title events must NEVER overwrite explicit user title.
    let upsertCount = 0;
    const unsubscribe = h.host.repo.subscribe((ev) => {
      if (ev.type === "agent.upserted" && ev.agent.id === agentId) upsertCount += 1;
    });
    session.emit({ type: "session.title", title: "Final User Title", source: "native" }); // echo -> no-op
    session.emit({ type: "session.title", title: "Auto Overwrite Attempt", source: "auto" });
    session.emit({ type: "session.title", title: "Native Overwrite Attempt", source: "native" });
    await new Promise((r) => setTimeout(r, 30));
    expect(h.host.repo.agent(agentId)?.title).toBe("Final User Title");
    expect(h.host.repo.agent(agentId)?.titleSource).toBe("user");
    expect(upsertCount).toBe(0);

    // Explicit native user rename (source: "user") is honored once no Host rename is pending.
    session.emit({ type: "session.title", title: "CLI /rename Title", source: "user" });
    await until(() => h.host.repo.agent(agentId)?.title === "CLI /rename Title");
    expect(h.host.repo.agent(agentId)?.titleSource).toBe("user");
    unsubscribe();
  });

  it("triggers on-demand generateTitle once after Turn 1 and discards late results if the user renamed in flight", async () => {
    // Case A: normal Turn 1 completion triggers generateTitle once, not again on Turn 2.
    const adapter = createTitleAdapter({ supportGenerateTitle: true });
    adapter.nextGeneratedTitle = async () => "Summarize SQLite Lock Contention";
    const h = setupHost(adapter);
    const { agentId, session } = await createWorkspaceAndAgent(h, "Investigate lock contention");

    session.emit({ type: "text.delta", key: "m1", delta: "Found busy_timeout too low." });
    session.emit({ type: "turn.done", status: "completed", message: null });

    await until(() => h.host.repo.agent(agentId)?.title === "Summarize SQLite Lock Contention");
    expect(h.host.repo.agent(agentId)?.titleSource).toBe("native");
    expect(adapter.generateCalls).toEqual([
      { prompt: "Investigate lock contention", assistantPreview: "Found busy_timeout too low." },
    ]);

    // Turn 2 must NOT call generateTitle again.
    await h.cmd("agent.send", { agentId, text: "Follow-up turn", mentions: [], mode: "queue" });
    await until(() => session.sent.length === 2);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await new Promise((r) => setTimeout(r, 30));
    expect(adapter.generateCalls).toHaveLength(1);

    // Case B: user renames while generateTitle is in flight -> late generated title is discarded.
    const raceAdapter = createTitleAdapter({ supportGenerateTitle: true });
    let resolveGen!: (v: string | null) => void;
    raceAdapter.nextGeneratedTitle = () => new Promise<string | null>((r) => (resolveGen = r));
    const rh = setupHost(raceAdapter);
    const race = await createWorkspaceAndAgent(rh, "Race prompt");

    race.session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => raceAdapter.generateCalls.length === 1);

    await rh.cmd("agent.rename", { agentId: race.agentId, title: "User Won The Race" });
    await until(() => rh.host.repo.agent(race.agentId)?.pendingNativeTitle === null);
    resolveGen("Stale Generated Title");
    await new Promise((r) => setTimeout(r, 30));

    expect(rh.host.repo.agent(race.agentId)).toMatchObject({
      title: "User Won The Race",
      titleSource: "user",
    });
  });

  it("syncs offline via renameNativeSession when supported, and flushes deferred pendingNativeTitle across Host restart", async () => {
    // 1. Offline renameNativeSession (Engine pattern) executes immediately while idle.
    const offlineAdapter = createTitleAdapter({ supportLiveSetTitle: true, supportOfflineRename: true });
    const oh = setupHost(offlineAdapter);
    const off = await createWorkspaceAndAgent(oh);
    off.session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => oh.host.repo.agent(off.agentId)?.state === "idle");
    oh.host.runtime.closeIdle(off.agentId);

    await oh.cmd("agent.rename", { agentId: off.agentId, title: "Offline Engine Rename" });
    await until(() => oh.host.repo.agent(off.agentId)?.pendingNativeTitle === null);
    expect(offlineAdapter.offlineRenames).toEqual([
      { nativeId: off.session.nativeRef()?.nativeId, title: "Offline Engine Rename", cwd: realpathSync(off.repoDir) },
    ]);

    // 2. Deferred pendingNativeTitle persists across Host restart and flushes on next resume.
    const sharedDir = mkdtempSync(join(tmpdir(), "ramulus-title-restart-"));
    cleanup.push(() => rmSync(sharedDir, { recursive: true, force: true }));

    const firstAdapter = createTitleAdapter({ supportLiveSetTitle: true, supportOfflineRename: false });
    const h1 = setupHost(firstAdapter, sharedDir);
    const created = await createWorkspaceAndAgent(h1);
    created.session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h1.host.repo.agent(created.agentId)?.state === "idle");
    h1.host.runtime.closeIdle(created.agentId);

    // Rename while idle -> stays pending because no live session & no offline rename hook.
    await h1.cmd("agent.rename", { agentId: created.agentId, title: "Persisted Across Restart" });
    await new Promise((r) => setTimeout(r, 20));
    expect(h1.host.repo.agent(created.agentId)).toMatchObject({
      title: "Persisted Across Restart",
      titleSource: "user",
      pendingNativeTitle: "Persisted Across Restart",
    });
    await h1.host.close();

    // Restart Host on the same SQLite directory; resumed session even emits an old native title on open!
    const secondAdapter = createTitleAdapter({
      supportLiveSetTitle: true,
      supportOfflineRename: false,
      initialTitleOnResume: "Stale Native Resume Title",
    });
    const h2 = setupHost(secondAdapter, sharedDir, "restart");
    await h2.host.executors.refresh();
    expect(h2.host.repo.agent(created.agentId)?.pendingNativeTitle).toBe("Persisted Across Restart");

    const sendReceipt = await h2.cmd("agent.send", {
      agentId: created.agentId,
      text: "Resume after restart",
      mentions: [],
      mode: "queue",
    });
    expect(sendReceipt.status).toBe("accepted");
    await until(() => secondAdapter.liveRenames.length === 1);
    await until(() => h2.host.repo.agent(created.agentId)?.pendingNativeTitle === null);

    expect(secondAdapter.liveRenames).toEqual([
      { nativeId: created.session.nativeRef()?.nativeId, title: "Persisted Across Restart" },
    ]);
    expect(h2.host.repo.agent(created.agentId)).toMatchObject({
      title: "Persisted Across Restart",
      titleSource: "user",
      pendingNativeTitle: null,
    });
  });

  it("clears pendingNativeTitle for executors without native rename and adopts readNativeHistoryPage title on import", async () => {
    const adapter = createTitleAdapter({
      supportLiveSetTitle: false,
      supportOfflineRename: false,
      caps: { nativeTitles: false, renameNativeSession: false },
    });
    adapter.historyPageTitle = "Imported Native History Title";
    const h = setupHost(adapter);
    const { workspaceId, agentId } = await createWorkspaceAndAgent(h);

    await h.cmd("agent.rename", { agentId, title: "Local Only Rename" });
    await until(() => h.host.repo.agent(agentId)?.pendingNativeTitle === null);
    expect(h.host.repo.agent(agentId)).toMatchObject({
      title: "Local Only Rename",
      titleSource: "user",
      pendingNativeTitle: null,
    });

    // Importing a native session with omitted or placeholder title adopts readNativeHistoryPage().title.
    const imported1 = await h.host.runtime.importNativeSession(workspaceId, adapter.id, "ext-native-1");
    expect(h.host.repo.agent(imported1.agentId)).toMatchObject({
      title: "Imported Native History Title",
      titleSource: "native",
    });

    const imported2 = await h.host.runtime.importNativeSession(
      workspaceId,
      adapter.id,
      "ext-native-2",
      "New session - 2026-12-04T02:00:00Z",
    );
    expect(h.host.repo.agent(imported2.agentId)).toMatchObject({
      title: "Imported Native History Title",
      titleSource: "native",
    });

    // Importing a session with an injected prompt title and no historyPageTitle falls back to clean user prompt, never raw tag.
    adapter.historyPageTitle = null;
    const imported3 = await h.host.runtime.importNativeSession(
      workspaceId,
      adapter.id,
      "ext-native-3",
      "<ramulus-library-context>\n## Ramulus Environment\n- Env: Host This Mac",
    );
    expect(h.host.repo.agent(imported3.agentId)).toMatchObject({
      title: "Fallback prompt text",
      titleSource: "default",
    });
  });
});
