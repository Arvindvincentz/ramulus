import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";
import { EXIT_AUTH, EXIT_CONFLICT, EXIT_NOT_FOUND, EXIT_OK, EXIT_UNKNOWN, EXIT_USAGE } from "../framework/envelope.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

interface MockRouteResult {
  status?: number;
  body?: unknown;
}

async function startMockCompanionHost(
  handler: (
    req: IncomingMessage,
    pathname: string,
    search: URLSearchParams,
    body: unknown,
  ) => MockRouteResult | Promise<MockRouteResult>,
): Promise<{
  baseUrl: string;
  home: string;
  opEnv: NodeJS.ProcessEnv;
  companionTurnEnv: (extra?: Record<string, string>) => NodeJS.ProcessEnv;
  close: () => Promise<void>;
}> {
  const home = mkdtempSync(join(tmpdir(), "ramulus-cli-companion-"));
  tempDirs.push(home);
  mkdirSync(join(home, "host"), { recursive: true });
  writeFileSync(join(home, "host", "token"), "op-companion-token\n", "utf8");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? JSON.parse(rawBody) : null;

    const result = await handler(req, url.pathname, url.searchParams, parsedBody);
    res.setHeader("x-ramulus-host-id", "host-companion-1");
    res.setHeader("x-ramulus-data-epoch", "epoch-2");
    const status = result.status ?? 200;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body ?? {}));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return {
    baseUrl,
    home,
    opEnv: { RAMULUS_HOME: home, RAMULUS_HOST_URL: baseUrl },
    companionTurnEnv: (extra = {}) => ({
      RAMULUS_HOST_URL: baseUrl,
      RAMULUS_AGENT_TOKEN: "p".repeat(48),
      RAMULUS_COMPANION_ID: "companion_primary",
      RAMULUS_COMPANION_TURN_ID: "cturn_1",
      RAMULUS_COMPANION_ROLE: "main",
      ...extra,
    }),
    close,
  };
}

function makeCompanions() {
  const now = 1_733_256_000_000;
  const appearance = {
    speciesId: "ramulus",
    colorwayId: "sage",
    accessoryId: "none",
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
  };
  return [
    {
      companionId: "companion_primary",
      hostId: "host-companion-1",
      dataEpoch: "epoch-2",
      slug: "ramulus",
      name: "Ramulus",
      isPrimary: true,
      configured: true,
      status: "active",
      nativeSessionState: "live",
      appearance,
      workspacePath: "/tmp/companions/ramulus",
      isCustomDirectory: false,
      workspaceUnavailableReason: null,
      runtimeRevision: "rev-abc123",
      memoryRevision: "mrev-abc123",
      activeWorkerCount: 1,
      activeDelegationCount: 0,
      unreadCount: 0,
      blockingCount: 0,
      latestActivityAt: now,
      updatedAt: now,
    },
    {
      companionId: "companion_research",
      hostId: "host-companion-1",
      dataEpoch: "epoch-2",
      slug: "fox-lab",
      name: "Research Fox",
      isPrimary: false,
      configured: true,
      status: "active",
      nativeSessionState: "dormant",
      appearance: { ...appearance, speciesId: "fox" },
      workspacePath: "/tmp/companions/fox-lab",
      isCustomDirectory: true,
      workspaceUnavailableReason: null,
      runtimeRevision: "rev-def456",
      memoryRevision: "mrev-def456",
      activeWorkerCount: 0,
      activeDelegationCount: 0,
      unreadCount: 2,
      blockingCount: 0,
      latestActivityAt: now,
      updatedAt: now,
    },
  ];
}

function makeCompanionConfig(companionId = "companion_primary") {
  const companions = makeCompanions();
  const summary = companions.find((p) => p.companionId === companionId) ?? companions[0];
  if (!summary) {
    throw new Error("Expected at least one fake companion summary");
  }
  return {
    companionId: summary.companionId,
    hostId: summary.hostId,
    dataEpoch: summary.dataEpoch,
    slug: summary.slug,
    isPrimary: summary.isPrimary,
    configured: true,
    status: summary.status,
    workspacePath: summary.workspacePath,
    isCustomDirectory: summary.isCustomDirectory,
    workspaceUnavailableReason: null,
    runtimeRevision: summary.runtimeRevision,
    memoryRevision: summary.memoryRevision,
    appearance: summary.appearance,
    persona: { name: summary.name, tone: "warm", greeting: "Hi!", rules: ["Ask first"] },
    mainExec: { mode: "inherit", executor: null, model: null, effort: null },
    workerExec: { mode: "inherit", executor: null, model: null, effort: null },
    permissionMode: null,
    quiet: false,
    paceOverride: null,
    quietHoursOverride: "inherit",
    workspaceGrants: [],
    libraryBindings: [],
    computerScope: null,
    nativeSessionState: summary.nativeSessionState,
    createdAt: summary.updatedAt,
    updatedAt: summary.updatedAt,
  };
}

describe("ramulus companion v2.0 full CLI command suite", () => {
  it("exposes progressive help and command catalog for all companion subcommands", async () => {
    const famHelp = await runCli(["companion", "--help"], {});
    expect(famHelp.exitCode).toBe(EXIT_OK);
    expect(famHelp.stdout).toContain("turn context");
    expect(famHelp.stdout).toContain("publish");
    expect(famHelp.stdout).toContain("publish receipt");
    expect(famHelp.stdout).toContain("worker start");
    expect(famHelp.stdout).toContain("delegate start");
    expect(famHelp.stdout).toContain("matter create");
    expect(famHelp.stdout).toContain("memory write");
    expect(famHelp.stdout).toContain("watch add");
    expect(famHelp.stdout).toContain("trigger preview");
    expect(famHelp.stdout).toContain("poke");

    const cat = await runCli(["commands", "companion", "--json"], {});
    expect(cat.exitCode).toBe(EXIT_OK);
    const cmds = (JSON.parse(cat.stdout).data as { fullCommand: string }[]).map((c) => c.fullCommand);
    expect(cmds).toContain("companion turn context");
    expect(cmds).toContain("companion publish");
    expect(cmds).toContain("companion publish receipt");
    expect(cmds).toContain("companion turn silence");
    expect(cmds).toContain("companion chat history");
    expect(cmds).toContain("companion worker report");
    expect(cmds).toContain("companion delegate report");
    expect(cmds).toContain("companion memory organize");
    expect(cmds).toContain("companion memory rollback");
    expect(cmds).toContain("companion watch add");
    expect(cmds).toContain("companion trigger history");
    expect(cmds).toContain("companion poke");
  });

  it("handles turn context, publish (with artifacts, refs, choices, --json), publish receipt, turn silence, chat history, and 409 EXIT_CONFLICT", async () => {
    const commandsSent: Array<{ type: string; commandId: string; [k: string]: unknown }> = [];
    const seenPublishHashes = new Map<string, string>();
    const mock = await startMockCompanionHost((req, pathname, search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/companions/companion_primary/turn/context") {
        expect(req.headers.authorization).toBe(`Ramulus-Agent ${"p".repeat(48)}`);
        return {
          body: {
            companionId: "companion_primary",
            turnId: "cturn_1",
            role: "main",
            priority: "P0",
            sourceKind: "chat",
            grantCap: "standard",
            untrustedSource: false,
            workspacePath: "/tmp/companions/ramulus",
            runtimeRevision: "rev-abc123",
            memoryRevision: "mrev-abc123",
            outputDirectory: "/tmp/out-cturn_1",
            attachments: [],
            triggerPayload: null,
          },
        };
      }
      if (pathname === "/api/companions/companion_primary/publish-receipt/op-pub-123456") {
        return {
          body: {
            companionId: "companion_primary",
            opId: "op-pub-123456",
            payloadHash: "abc",
            messageId: "cmsg_1",
            createdAt: 1_733_256_000_000,
            data: { messageId: "cmsg_1", seq: "1" },
          },
        };
      }
      if (pathname === "/api/companions/companion_primary/publish-receipt/op-missing") {
        return { status: 404, body: { error: { code: "not_found", message: "Not found" } } };
      }
      if (pathname === "/api/companions/companion_primary/messages") {
        expect(search.get("limit")).toBe("15");
        return {
          body: {
            messages: [
              {
                messageId: "cmsg_1",
                seq: 1,
                companionId: "companion_primary",
                hostId: "host-companion-1",
                turnId: "cturn_1",
                role: "companion",
                intent: "answer",
                mood: "happy",
                text: "All checks green.",
                sourceKind: "chat",
                sourceLabel: null,
                matterId: "pm_1",
                urgency: "normal",
                choices: [],
                refs: [],
                artifacts: [],
                execSummary: null,
                clientCommandId: null,
                createdAt: 1_733_256_000_000,
              },
            ],
            hasMore: false,
            hasNewer: false,
            oldestSeq: 1,
            newestSeq: 1,
          },
        };
      }
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as { type: string; commandId: string; [k: string]: unknown };
        commandsSent.push(cmd);
        if (cmd.type === "companion.publish") {
          const opId = String(cmd.opId);
          const payloadDigest = JSON.stringify({ text: cmd.text, intent: cmd.intent });
          const prior = seenPublishHashes.get(opId);
          if (prior && prior !== payloadDigest) {
            return {
              status: 409,
              body: { error: { code: "command_conflict", message: `opId ${opId} payload mismatch` } },
            };
          }
          seenPublishHashes.set(opId, payloadDigest);
          return {
            body: {
              commandId: cmd.commandId,
              status: "accepted",
              result: { messageId: "cmsg_1", seq: "1", opId },
              error: null,
              at: Date.now(),
            },
          };
        }
        if (cmd.type === "companion.turn.silence") {
          return {
            body: {
              commandId: cmd.commandId,
              status: "accepted",
              result: { turnId: "cturn_1", publicDelivery: "silenced", opId: String(cmd.opId) },
              error: null,
              at: Date.now(),
            },
          };
        }
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    // 1. turn context
    const ctxRes = await runCli(["companion", "turn", "context", "--json"], mock.companionTurnEnv());
    expect(ctxRes.exitCode, ctxRes.stderr).toBe(EXIT_OK);
    const ctxJson = JSON.parse(ctxRes.stdout);
    expect(ctxJson).toMatchObject({
      ok: true,
      command: "companion turn context",
      hostId: "host-companion-1",
      data: { companionId: "companion_primary", turnId: "cturn_1", grantCap: "standard" },
    });

    // 2. publish with repeatable --artifact/--name/--mime, --ref, --choice, --matter, --urgency
    const pubRes = await runCli(
      [
        "companion",
        "publish",
        "--id",
        "op-pub-123456",
        "--intent",
        "question",
        "--mood",
        "curious",
        "--artifact",
        "outputs/report.md",
        "--name",
        "report.md",
        "--mime",
        "text/markdown",
        "--artifact",
        "outputs/chart.png",
        "--name",
        "chart.png",
        "--mime",
        "image/png",
        "--ref",
        "matter:pm_1",
        "--ref",
        "file:ws_1:src/index.ts:42",
        "--choice",
        "Proceed",
        "--choice",
        "Abort",
        "--matter",
        "pm_1",
        "--urgency",
        "urgent",
        "--command-id",
        "cmd-pub-fixed-1",
        "--json",
        "Ready to deploy?",
      ],
      mock.companionTurnEnv(),
    );
    expect(pubRes.exitCode, pubRes.stdout + pubRes.stderr).toBe(EXIT_OK);
    expect(commandsSent[0]).toMatchObject({
      type: "companion.publish",
      commandId: "cmd-pub-fixed-1",
      companionId: "companion_primary",
      opId: "op-pub-123456",
      intent: "question",
      mood: "curious",
      text: "Ready to deploy?",
      matterId: "pm_1",
      urgency: "urgent",
      artifacts: [
        { path: "outputs/report.md", name: "report.md", mime: "text/markdown" },
        { path: "outputs/chart.png", name: "chart.png", mime: "image/png" },
      ],
      refs: [
        { kind: "matter", matterId: "pm_1", slug: "pm_1", title: "pm_1" },
        { kind: "file", workspaceId: "ws_1", path: "src/index.ts", line: 42 },
      ],
      choices: [{ label: "Proceed" }, { label: "Abort" }],
    });
    expect(commandsSent[0]?.turnId).toBeUndefined();
    expect(JSON.parse(pubRes.stdout).data).toMatchObject({ messageId: "cmsg_1", opId: "op-pub-123456" });

    // 2b. publish without explicit --id auto-generates a valid pub-<hex> opId
    const autoIdPubRes = await runCli(
      ["companion", "publish", "--intent", "answer", "--text", "Auto opId works", "--json"],
      mock.companionTurnEnv(),
    );
    expect(autoIdPubRes.exitCode).toBe(EXIT_OK);
    expect(String(commandsSent.at(-1)?.opId ?? "")).toMatch(/^pub-[0-9a-f]{16}$/);

    // 3. 409 command_conflict -> EXIT_CONFLICT (5)
    const conflictRes = await runCli(
      ["companion", "publish", "--id", "op-pub-123456", "--intent", "answer", "--json", "Different text!"],
      mock.companionTurnEnv(),
    );
    expect(conflictRes.exitCode).toBe(EXIT_CONFLICT);
    expect(JSON.parse(conflictRes.stdout).error.code).toBe("command_conflict");

    // 4. publish receipt (found & 404 -> EXIT_NOT_FOUND)
    const recRes = await runCli(
      ["companion", "publish", "receipt", "--id", "op-pub-123456", "--json"],
      mock.companionTurnEnv(),
    );
    expect(recRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(recRes.stdout).data.messageId).toBe("cmsg_1");

    const recMiss = await runCli(
      ["companion", "publish", "receipt", "--id", "op-missing", "--json"],
      mock.companionTurnEnv(),
    );
    expect(recMiss.exitCode).toBe(EXIT_NOT_FOUND);

    // 5. turn silence
    const silRes = await runCli(
      ["companion", "turn", "silence", "--id", "op-sil-123456", "--reason", "CI green; nothing to report", "--json"],
      mock.companionTurnEnv(),
    );
    expect(silRes.exitCode).toBe(EXIT_OK);
    expect(commandsSent.at(-1)).toMatchObject({
      type: "companion.turn.silence",
      companionId: "companion_primary",
      opId: "op-sil-123456",
      reason: "CI green; nothing to report",
    });
    expect(commandsSent.at(-1)?.turnId).toBeUndefined();

    // 5b. explicit --turn overrides (without falling back to env)
    const explicitSilence = await runCli(
      [
        "companion",
        "turn",
        "silence",
        "--id",
        "op-sil-explicit-turn",
        "--turn",
        "cturn_explicit",
        "--reason",
        "Explicit turn check",
        "--json",
      ],
      mock.companionTurnEnv(),
    );
    expect(explicitSilence.exitCode).toBe(EXIT_OK);
    expect(commandsSent.at(-1)).toMatchObject({
      type: "companion.turn.silence",
      companionId: "companion_primary",
      turnId: "cturn_explicit",
      opId: "op-sil-explicit-turn",
    });

    // 5c. turn silence without explicit --id auto-generates a valid sil-<hex> opId
    const autoSilence = await runCli(
      ["companion", "turn", "silence", "--reason", "Quiet turn", "--json"],
      mock.companionTurnEnv(),
    );
    expect(autoSilence.exitCode).toBe(EXIT_OK);
    expect(String(commandsSent.at(-1)?.opId ?? "")).toMatch(/^sil-[0-9a-f]{16}$/);

    // 6. chat history
    const histRes = await runCli(["companion", "chat", "history", "--limit", "15"], mock.opEnv);
    expect(histRes.exitCode).toBe(EXIT_OK);
    expect(histRes.stdout).toContain("#1 [companion/answer:happy] All checks green.");
  });

  it("handles worker lifecycle (start, list, status, send, stop, archive, report)", async () => {
    const cmds: Array<{ type: string; [k: string]: unknown }> = [];
    const sampleWorker = {
      workerId: "cw_1",
      companionId: "companion_primary",
      taskId: "task_1",
      matterId: "pm_1",
      coordinationId: null,
      title: "Analyze logs",
      brief: "Inspect CI logs",
      scratchRelDir: "scratch/task_1/cw_1/",
      status: "running",
      executor: "codex",
      model: "gpt-6-luna",
      latestProgress: "50%",
      reportSummary: null,
      reportArtifacts: [],
      createdAt: 100,
      updatedAt: 200,
      endedAt: null,
    };

    const mock = await startMockCompanionHost((req, pathname, _search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/companions/companion_primary/workers") return { body: [sampleWorker] };
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as { type: string; commandId: string; [k: string]: unknown };
        cmds.push(cmd);
        return {
          body: {
            commandId: cmd.commandId,
            status: "accepted",
            result: { workerId: "cw_1", taskId: "task_1", scratchRelDir: "scratch/task_1/cw_1/", status: "ok" },
            error: null,
            at: Date.now(),
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    expect(
      (
        await runCli(
          [
            "companion",
            "worker",
            "start",
            "--title",
            "Analyze logs",
            "--brief",
            "Inspect CI logs",
            "--matter",
            "pm_1",
            "--json",
          ],
          mock.companionTurnEnv(),
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(cmds[0]).toMatchObject({
      type: "companion.worker.start",
      companionId: "companion_primary",
      title: "Analyze logs",
      matterId: "pm_1",
    });

    const listRes = await runCli(["companion", "worker", "list", "--json"], mock.opEnv);
    expect(listRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(listRes.stdout).data).toHaveLength(1);

    const statusRes = await runCli(["companion", "worker", "status", "cw_1", "--json"], mock.opEnv);
    expect(statusRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(statusRes.stdout).data.workerId).toBe("cw_1");

    expect(
      (await runCli(["companion", "worker", "send", "cw_1", "Check stderr too", "--json"], mock.opEnv)).exitCode,
    ).toBe(EXIT_OK);
    expect(cmds[1]).toMatchObject({ type: "companion.worker.send", workerId: "cw_1", text: "Check stderr too" });

    expect((await runCli(["companion", "worker", "stop", "cw_1", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect(cmds[2]).toMatchObject({ type: "companion.worker.stop", workerId: "cw_1" });

    expect((await runCli(["companion", "worker", "archive", "cw_1", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect(cmds[3]).toMatchObject({ type: "companion.worker.archive", workerId: "cw_1" });

    const repRes = await runCli(
      [
        "companion",
        "worker",
        "report",
        "--status",
        "done",
        "--summary",
        "Zero errors found",
        "--artifact",
        "scratch/task_1/cw_1/out.md",
        "--json",
      ],
      mock.companionTurnEnv({ RAMULUS_COMPANION_ROLE: "worker", RAMULUS_COMPANION_WORKER_ID: "cw_1" }),
    );
    expect(repRes.exitCode).toBe(EXIT_OK);
    expect(cmds[4]).toMatchObject({
      type: "companion.worker.report",
      companionId: "companion_primary",
      workerId: "cw_1",
      status: "done",
      summary: "Zero errors found",
      artifacts: ["scratch/task_1/cw_1/out.md"],
    });
  });

  it("handles delegation targets, start (resolving hostId:slug), status, result, reply, cancel, and report", async () => {
    const cmds: Array<{ type: string; [k: string]: unknown }> = [];
    const sampleDel = {
      delegationId: "cdel_1",
      coordinationId: null,
      fromCompanion: { hostId: "host-companion-1", dataEpoch: "epoch-2", companionId: "companion_primary" },
      toCompanion: { hostId: "host-peer-9", dataEpoch: "epoch-9", companionId: "companion_peer_fox" },
      transportMode: "peer_direct",
      title: "Cross-check benchmarks",
      brief: "Run ARM64 benchmarks",
      matterId: null,
      attachments: [],
      status: "completed",
      version: 2,
      cancelRequested: false,
      resultSummary: "All benchmarks green",
      needsInputPrompt: null,
      resultArtifacts: [
        {
          name: "bench.json",
          mime: "application/json",
          sizeBytes: 128,
          sha256: "a".repeat(64),
          immutableRelPath: "delegations/cdel_1/bench.json",
        },
      ],
      wakeDispatchedVersion: 2,
      createdAt: 100,
      updatedAt: 200,
      endedAt: 200,
    };

    const mock = await startMockCompanionHost((req, pathname, _search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/companions/delegation-targets") {
        return {
          body: [
            {
              hostId: "host-peer-9",
              hostName: "Tablet Peer",
              dataEpoch: "epoch-9",
              companionId: "companion_peer_fox",
              slug: "tablet-fox",
              name: "Tablet Fox",
              isPrimary: true,
              status: "active",
              local: false,
              transportMode: "peer_direct",
              transportModes: ["peer_direct"],
              eligible: true,
              ineligibleReason: null,
            },
          ],
        };
      }
      if (pathname === "/api/companions/companion_primary/delegations") return { body: [sampleDel] };
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as { type: string; commandId: string; [k: string]: unknown };
        cmds.push(cmd);
        return {
          body: {
            commandId: cmd.commandId,
            status: "accepted",
            result: { delegationId: "cdel_1" },
            error: null,
            at: 1,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    const targetsRes = await runCli(["companion", "delegate", "targets", "--json"], mock.opEnv);
    expect(targetsRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(targetsRes.stdout).data[0].slug).toBe("tablet-fox");

    const startRes = await runCli(
      [
        "companion",
        "delegate",
        "start",
        "--to",
        "host-peer-9:tablet-fox",
        "--title",
        "Cross-check benchmarks",
        "--brief",
        "Run ARM64 benchmarks",
        "--attachment",
        "work/plan.md",
        "--name",
        "plan.md",
        "--mime",
        "text/markdown",
        "--json",
      ],
      mock.companionTurnEnv(),
    );
    expect(startRes.exitCode, startRes.stdout + startRes.stderr).toBe(EXIT_OK);
    expect(cmds[0]).toMatchObject({
      type: "companion.delegate.start",
      fromCompanionId: "companion_primary",
      toCompanion: { hostId: "host-peer-9", dataEpoch: "epoch-9", companionId: "companion_peer_fox" },
      title: "Cross-check benchmarks",
      brief: "Run ARM64 benchmarks",
      attachments: [{ path: "work/plan.md", name: "plan.md", mime: "text/markdown" }],
    });

    expect((await runCli(["companion", "delegate", "status", "cdel_1", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    const resCmd = await runCli(["companion", "delegate", "result", "cdel_1", "--json"], mock.opEnv);
    expect(resCmd.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(resCmd.stdout).data.resultSummary).toBe("All benchmarks green");

    expect(
      (await runCli(["companion", "delegate", "reply", "cdel_1", "Use release profile", "--json"], mock.opEnv))
        .exitCode,
    ).toBe(EXIT_OK);
    expect(cmds[1]).toMatchObject({
      type: "companion.delegate.reply",
      delegationId: "cdel_1",
      text: "Use release profile",
    });

    // delegate reply also accepts --text alias alongside positional <text>
    expect(
      (
        await runCli(
          ["companion", "delegate", "reply", "cdel_1", "--text", "Use staging profile", "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.delegate.reply",
      delegationId: "cdel_1",
      text: "Use staging profile",
    });

    expect((await runCli(["companion", "delegate", "cancel", "cdel_1", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({ type: "companion.delegate.cancel", delegationId: "cdel_1" });

    const delReport = await runCli(
      [
        "companion",
        "delegate",
        "report",
        "--status",
        "needs_input",
        "--needs-input",
        "Which target branch?",
        "--summary",
        "Prepared diff",
        "--json",
      ],
      mock.companionTurnEnv({ RAMULUS_COMPANION_ROLE: "delegate", RAMULUS_COMPANION_DELEGATION_ID: "cdel_1" }),
    );
    expect(delReport.exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.delegate.report",
      companionId: "companion_primary",
      delegationId: "cdel_1",
      status: "needs_input",
      needsInputPrompt: "Which target branch?",
      summary: "Prepared diff",
    });
  });

  it("handles matters CRUD and clean three-tier memory (list, read, write, pin, archive, delete, organize, runs, rollback)", async () => {
    const cmds: Array<{ type: string; [k: string]: unknown }> = [];
    const sampleMatter = {
      matterId: "pm_1",
      companionId: "companion_primary",
      slug: "release-v2",
      title: "Release v2",
      status: "active",
      coordinationId: null,
      linkedWorkerIds: [],
      linkedAgentRefs: [],
      linkedDelegationIds: [],
      fileRelPath: "matters/release-v2/MATTER.md",
      createdAt: 100,
      updatedAt: 200,
    };

    const mock = await startMockCompanionHost((req, pathname, search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/companions/companion_research/matters") return { body: [sampleMatter] };
      if (pathname === "/api/companions/companion_research/files") {
        const p = search.get("path") ?? "";
        return {
          body: {
            kind: "file",
            path: p,
            file: { path: p, size: 24, text: `# ${p}\n- Remember X\n`, truncated: false, version: "v1" },
          },
        };
      }
      if (pathname === "/api/companions/companion_research/memory/file") {
        const p = search.get("path") ?? "MEMORY.md";
        return {
          body: {
            companionId: "companion_research",
            relPath: p,
            tier: p === "MEMORY.md" ? "hot" : "warm",
            frontmatter: { title: "Memory" },
            body: "# Memory\n\n- Remember X\n",
            content: "# Memory\n\n- Remember X\n",
            sizeBytes: 24,
            accessCount: 1,
            lastAccessedAt: 100,
            secretWarning: null,
          },
        };
      }
      if (pathname === "/api/companions/companion_research/memory/runs") {
        return {
          body: [
            {
              runId: "mrun_1",
              companionId: "companion_research",
              kind: "expiry_sweep",
              status: "applied",
              summary: "Archived 1 expired file",
              changedFiles: ["MEMORY.md"],
              archivedFiles: ["memory/.archive/2026-12.md"],
              snapshotId: "msnap_1",
              conflicts: [],
              createdAt: 100,
            },
          ],
        };
      }
      if (pathname === "/api/companions/companion_research/memory") {
        return {
          body: {
            companionId: "companion_research",
            hotPath: "MEMORY.md",
            hotBytes: 24,
            hotLimitBytes: 4096,
            hotContent: "# Memory\n\n- Remember X\n",
            hotSecretWarning: null,
            memoryRevision: "mrev-def456",
            files: [
              {
                relPath: "memory/conventions.md",
                tier: (search.get("tier") as "hot" | "warm" | "archive" | null) ?? "warm",
                topic: "conventions",
                title: "Conventions",
                summary: "Always use Biome check",
                sizeBytes: 64,
                updated: "2026-12-03",
                pinned: false,
                expires: null,
                accessCount: 3,
                lastAccessedAt: 100,
                secretWarning: null,
              },
            ],
            recentRuns: [],
            pendingConflicts: [],
          },
        };
      }
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as { type: string; commandId: string; [k: string]: unknown };
        cmds.push(cmd);
        return {
          body: {
            commandId: cmd.commandId,
            status: "accepted",
            result: {
              matterId: "pm_1",
              runId: "mrun_1",
              snapshotId: "msnap_1",
              status: "applied",
            },
            error: null,
            at: 1,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    // Matters via --companion slug ("fox-lab" -> "companion_research")
    expect(
      (await runCli(["companion", "matter", "list", "--companion", "fox-lab", "--json"], mock.opEnv)).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          ["companion", "matter", "create", "--companion", "fox-lab", "--title", "Release v2", "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    const showMatter = await runCli(
      ["companion", "matter", "show", "release-v2", "--companion", "fox-lab", "--json"],
      mock.opEnv,
    );
    expect(showMatter.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(showMatter.stdout).data.markdown).toContain("MATTER.md");

    expect(
      (
        await runCli(
          ["companion", "matter", "update", "release-v2", "--companion", "fox-lab", "--status", "blocked", "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          ["companion", "matter", "resolve", "release-v2", "--companion", "fox-lab", "--summary", "Shipped", "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (await runCli(["companion", "matter", "archive", "release-v2", "--companion", "fox-lab", "--json"], mock.opEnv))
        .exitCode,
    ).toBe(EXIT_OK);

    // Clean 3-tier Memory commands
    expect(
      (await runCli(["companion", "memory", "list", "--companion", "fox-lab", "--tier", "warm", "--json"], mock.opEnv))
        .exitCode,
    ).toBe(EXIT_OK);
    const readMem = await runCli(["companion", "memory", "read", "MEMORY.md", "--companion", "fox-lab"], mock.opEnv);
    expect(readMem.exitCode).toBe(EXIT_OK);
    expect(readMem.stdout).toContain("Remember X");

    const writeRes = await runCli(
      [
        "companion",
        "memory",
        "write",
        "--companion",
        "fox-lab",
        "--topic",
        "conventions",
        "--title",
        "Conventions",
        "--text",
        "- Always run pnpm check",
        "--expires",
        "2026-12-31",
        "--json",
      ],
      mock.opEnv,
    );
    expect(writeRes.exitCode, writeRes.stdout + writeRes.stderr).toBe(EXIT_OK);
    expect(cmds.find((c) => c.type === "companion.memory.write")).toMatchObject({
      companionId: "companion_research",
      topic: "conventions",
      title: "Conventions",
      content: "- Always run pnpm check",
      expires: "2026-12-31",
    });

    expect(
      (
        await runCli(
          ["companion", "memory", "pin", "memory/conventions.md", "--companion", "fox-lab", "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          ["companion", "memory", "archive", "memory/conventions.md", "--companion", "fox-lab", "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          ["companion", "memory", "delete", "memory/conventions.md", "--companion", "fox-lab", "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);

    // Organize, runs, rollback
    expect(
      (
        await runCli(
          ["companion", "memory", "organize", "--mode", "sweep", "--companion", "fox-lab", "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (await runCli(["companion", "memory", "runs", "--companion", "fox-lab", "--json"], mock.opEnv)).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (await runCli(["companion", "memory", "rollback", "mrun_1", "--companion", "fox-lab", "--json"], mock.opEnv))
        .exitCode,
    ).toBe(EXIT_OK);
    expect(cmds.some((c) => c.type === "companion.memory.organize" && c.mode === "sweep")).toBe(true);
    expect(cmds.some((c) => c.type === "companion.memory.rollback" && c.runId === "mrun_1")).toBe(true);
  });

  it("handles watch & trigger suite, list/status/capabilities/send/poke, Pinned Agent Mode & exit codes 2/3/6", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ramulus-cli-trig-"));
    tempDirs.push(tmp);
    const payloadFile = join(tmp, "payload.json");
    writeFileSync(payloadFile, JSON.stringify({ event: "ci.failed", branch: "main" }), "utf8");

    const cmds: Array<{ type: string; [k: string]: unknown }> = [];
    const sampleTrigger = {
      triggerId: "trig_ci",
      companionId: "companion_primary",
      slug: "ci-watch",
      title: "CI Failure Watch",
      enabled: true,
      health: "ready",
      healthReason: null,
      source: { type: "ramulus_event", eventTypes: ["run.failed"] },
      fields: ["event", "branch"],
      debounceMs: 1000,
      coalesceWindowSec: 0,
      cooldownSec: 0,
      overlap: "merge",
      quietHoursPolicy: "defer_digest",
      untrustedSource: false,
      grantCap: "readonly_triage",
      notificationMode: "inherit",
      instructionBrief: "Inspect CI failure",
      yamlRelPath: "triggers/ci-watch.yaml",
      nextRunAt: null,
      updatedAt: 100,
    };

    const mock = await startMockCompanionHost((req, pathname, _search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/companions/companion_primary") return { body: makeCompanionConfig("companion_primary") };
      if (pathname === "/api/companions/companion_primary/capabilities") {
        return {
          body: {
            companionId: "companion_primary",
            runtimeRevision: "rev-abc123",
            memoryRevision: "mrev-abc123",
            instructionBudget: {
              usedBytes: 1024,
              limitBytes: 32_768,
              ratio: 1024 / 32_768,
              status: "ok",
              breakdown: [{ label: "AGENTS.md", bytes: 1024 }],
            },
            discoveredSkills: [
              {
                name: "ramulus-companion-main",
                source: "builtin",
                level: "native_discovered",
                nativePath: ".agents/skills/ramulus-companion-main",
              },
            ],
            effectiveGrants: {
              permissionMode: "ask",
              defaultWorkspacePolicy: "readonly_all",
              workspaceGrants: [],
              readOnly: false,
            },
          },
        };
      }
      if (pathname === "/api/companions/companion_primary/triggers") return { body: [sampleTrigger] };
      if (pathname === "/api/companions/companion_primary/trigger-runs") {
        return {
          body: [
            {
              runId: "trun_1",
              triggerId: "trig_ci",
              companionId: "companion_primary",
              eventId: "ev_1",
              outcome: "accepted",
              turnId: "cturn_9",
              extractedPayload: { event: "ci.failed", branch: "main" },
              reason: null,
              delayedDelivery: false,
              createdAt: 200,
            },
          ],
        };
      }
      if (pathname === "/api/companions/companion_primary/triggers/trig_ci/preview") {
        return {
          body: {
            triggerId: "trig_ci",
            companionId: "companion_primary",
            matched: true,
            filterMatched: true,
            extractedPayload: { event: "ci.failed", branch: "main" },
            inQuietHours: false,
            wouldOutcome: "accepted",
            grantCap: "readonly_triage",
            untrustedSource: false,
            reason: null,
          },
        };
      }
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as { type: string; commandId: string; [k: string]: unknown };
        cmds.push(cmd);
        if (cmd.commandId === "cmd-unknown-test") {
          return {
            body: {
              commandId: cmd.commandId,
              status: "rejected",
              result: null,
              error: { code: "outcome_unknown", message: "Unknown outcome" },
              at: 1,
            },
          };
        }
        return {
          body: {
            commandId: cmd.commandId,
            status: "accepted",
            result: {
              runId: "trun_2",
              triggerId: "trig_ci",
              outcome: "accepted",
              messageId: "cmsg_2",
              turnId: "cturn_2",
            },
            error: null,
            at: 1,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    // Introspection & send
    expect((await runCli(["companion", "list", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect((await runCli(["companion", "status", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    const capsRes = await runCli(["companion", "capabilities"], mock.opEnv);
    expect(capsRes.exitCode).toBe(EXIT_OK);
    expect(capsRes.stdout).toContain("ramulus-companion-main [builtin/native_discovered]");

    const sendRes = await runCli(["companion", "send", "--companion", "ramulus", "Check status", "--json"], mock.opEnv);
    expect(sendRes.exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.send",
      companionId: "companion_primary",
      text: "Check status",
      mode: "queue",
    });

    // Watches & Triggers
    expect((await runCli(["companion", "watch", "list", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    const addWatchRes = await runCli(
      [
        "companion",
        "watch",
        "add",
        "--type",
        "filesystem",
        "--title",
        "Inbox Watch",
        "--base-path",
        "inbox",
        "--globs",
        "*.md,*.txt",
        "--fields",
        "path,event",
        "--json",
      ],
      mock.opEnv,
    );
    expect(addWatchRes.exitCode, addWatchRes.stdout + addWatchRes.stderr).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.trigger.upsert",
      companionId: "companion_primary",
      trigger: {
        title: "Inbox Watch",
        source: { type: "filesystem", basePath: "inbox", globs: ["*.md", "*.txt"] },
        fields: ["path", "event"],
      },
    });

    expect((await runCli(["companion", "trigger", "list", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect((await runCli(["companion", "trigger", "show", "ci-watch", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    const prevRes = await runCli(
      ["companion", "trigger", "preview", "ci-watch", "--data-file", payloadFile, "--json"],
      mock.opEnv,
    );
    expect(prevRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(prevRes.stdout).data.wouldOutcome).toBe("accepted");

    // Inline --data JSON works on trigger preview, trigger test, and poke
    const inlinePrevRes = await runCli(
      ["companion", "trigger", "preview", "ci-watch", "--data", '{"event":"ci.failed"}', "--json"],
      mock.opEnv,
    );
    expect(inlinePrevRes.exitCode).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          ["companion", "trigger", "test", "ci-watch", "--data", '{"event":"ci.failed"}', "--json"],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          [
            "companion",
            "poke",
            "--companion",
            "ramulus",
            "--trigger",
            "ci-watch",
            "--data",
            '{"event":"ci.failed"}',
            "--json",
          ],
          mock.opEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);

    expect(
      (await runCli(["companion", "trigger", "test", "ci-watch", "--data-file", payloadFile, "--json"], mock.opEnv))
        .exitCode,
    ).toBe(EXIT_OK);
    expect((await runCli(["companion", "trigger", "enable", "ci-watch", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect((await runCli(["companion", "trigger", "disable", "ci-watch", "--json"], mock.opEnv)).exitCode).toBe(
      EXIT_OK,
    );
    expect(
      (await runCli(["companion", "trigger", "history", "ci-watch", "--limit", "5", "--json"], mock.opEnv)).exitCode,
    ).toBe(EXIT_OK);
    expect((await runCli(["companion", "watch", "remove", "ci-watch", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);

    // Poke
    const pokeRes = await runCli(
      ["companion", "poke", "--companion", "ramulus", "--trigger", "ci-watch", "--data-file", payloadFile, "--json"],
      mock.opEnv,
    );
    expect(pokeRes.exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.trigger.test",
      companionId: "companion_primary",
      triggerId: "trig_ci",
      payload: { event: "ci.failed", branch: "main" },
    });

    // Exit code 2 (usage), 3 (Pinned Agent Mode --host), 6 (outcome_unknown)
    const badUsage = await runCli(["companion", "publish", "--id", "op1", "--json"], mock.opEnv);
    expect(badUsage.exitCode).toBe(EXIT_USAGE);

    const pinnedHost = await runCli(["companion", "list", "--host", "remote", "--json"], mock.companionTurnEnv());
    expect(pinnedHost.exitCode).toBe(EXIT_AUTH);

    const unknownRes = await runCli(
      ["companion", "send", "--command-id", "cmd-unknown-test", "--json", "hello"],
      mock.opEnv,
    );
    expect(unknownRes.exitCode).toBe(EXIT_UNKNOWN);
  });

  it("supports pin, read, session reset, turn retry/check/cancel, permissions, and artifacts subcommands", async () => {
    const cmds: Array<Record<string, unknown>> = [];
    const mock = await startMockCompanionHost((req, pathname, search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/companions/companion_primary/messages") {
        return {
          body: {
            messages: [
              {
                messageId: "cmsg_1",
                seq: 42,
                companionId: "companion_primary",
                hostId: "host-companion-1",
                turnId: "cturn_live",
                role: "companion",
                intent: "answer",
                mood: "happy",
                text: "Latest update",
                sourceKind: "chat",
                sourceLabel: null,
                matterId: null,
                urgency: "normal",
                choices: [],
                refs: [],
                artifacts: [],
                execSummary: null,
                clientCommandId: null,
                createdAt: 1000,
              },
            ],
            hasMore: false,
            hasNewer: false,
            oldestSeq: 42,
            newestSeq: 42,
          },
        };
      }
      if (pathname === "/api/companions/companion_primary/permissions") {
        return {
          body: [
            {
              requestId: "perm_1",
              companionId: "companion_primary",
              turnId: "cturn_live",
              action: "Run calendar sync",
              detail: "mcp:calendar/create_event",
              toolName: "calendar/create_event",
              command: null,
              allowAlways: true,
              createdAt: 1000,
            },
          ],
        };
      }
      if (pathname === "/api/companions/companion_primary/artifacts") {
        const turnFilter = search.get("turnId");
        return {
          body: [
            {
              artifactId: "part_1",
              companionId: "companion_primary",
              messageId: "cmsg_1",
              turnId: turnFilter ?? "cturn_live",
              name: "summary.md",
              mime: "text/markdown",
              sizeBytes: 512,
              sha256: "a".repeat(64),
              sourceRelPath: null,
              immutableRelPath: "artifacts/part_1/summary.md",
              createdAt: 1000,
            },
          ],
        };
      }
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as Record<string, unknown>;
        cmds.push(cmd);
        return {
          body: {
            commandId: cmd.commandId,
            status: "accepted",
            result: { ok: "true", turnId: "cturn_retry_2", status: "failed" },
            error: null,
            at: 1,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    // pin / unpin
    const pinRes = await runCli(["companion", "pin", "--companion", "ramulus", "--json"], mock.opEnv);
    expect(pinRes.exitCode, pinRes.stdout + pinRes.stderr).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.configure",
      companionId: "companion_primary",
      patch: { pinned: true },
    });

    expect((await runCli(["companion", "pin", "--unpin", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.configure",
      companionId: "companion_primary",
      patch: { pinned: false },
    });

    // markRead (auto-resolved latestSeq & explicit --seq)
    expect((await runCli(["companion", "read", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.markRead",
      companionId: "companion_primary",
      lastReadSeq: 42,
    });

    expect((await runCli(["companion", "read", "--seq", "15", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.markRead",
      companionId: "companion_primary",
      lastReadSeq: 15,
    });

    // session reset
    expect(
      (await runCli(["companion", "session", "reset", "--reason", "fresh context", "--json"], mock.opEnv)).exitCode,
    ).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.session.reset",
      companionId: "companion_primary",
      reason: "fresh context",
    });

    // turn retry / check / cancel --withdraw
    expect((await runCli(["companion", "turn", "retry", "cturn_err", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.turn.retry",
      companionId: "companion_primary",
      turnId: "cturn_err",
    });

    expect((await runCli(["companion", "turn", "check", "cturn_unk", "--json"], mock.opEnv)).exitCode).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.turn.check",
      companionId: "companion_primary",
      turnId: "cturn_unk",
    });

    expect(
      (await runCli(["companion", "turn", "cancel", "cturn_q", "--withdraw", "--json"], mock.opEnv)).exitCode,
    ).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.turn.cancel",
      companionId: "companion_primary",
      turnId: "cturn_q",
      withdrawMessage: true,
    });

    // permissions list & answer (auto-resolves turnId)
    const permsRes = await runCli(["companion", "permissions", "--json"], mock.opEnv);
    expect(permsRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(permsRes.stdout).data.permissions).toHaveLength(1);

    const ansRes = await runCli(
      ["companion", "permission", "answer", "perm_1", "--decision", "allow-always", "--json"],
      mock.opEnv,
    );
    expect(ansRes.exitCode, ansRes.stdout + ansRes.stderr).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.permission.answer",
      companionId: "companion_primary",
      turnId: "cturn_live",
      requestId: "perm_1",
      decision: "allow_always",
    });

    // unknown permission -> EXIT_NOT_FOUND
    const missingPerm = await runCli(
      ["companion", "permission", "answer", "perm_missing", "--decision", "deny", "--json"],
      mock.opEnv,
    );
    expect(missingPerm.exitCode).toBe(EXIT_NOT_FOUND);

    // artifacts list
    const artRes = await runCli(["companion", "artifacts", "--turn", "cturn_live", "--json"], mock.opEnv);
    expect(artRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(artRes.stdout).data.artifacts[0].name).toBe("summary.md");

    // companion publish accepts --body alias alongside --text
    const bodyPubRes = await runCli(
      [
        "companion",
        "publish",
        "--id",
        "op-body-alias-1",
        "--intent",
        "answer",
        "--body",
        "Body alias message",
        "--json",
      ],
      mock.opEnv,
    );
    expect(bodyPubRes.exitCode, bodyPubRes.stdout + bodyPubRes.stderr).toBe(EXIT_OK);
    expect(cmds.at(-1)).toMatchObject({
      type: "companion.publish",
      companionId: "companion_primary",
      opId: "op-body-alias-1",
      intent: "answer",
      text: "Body alias message",
    });
  });
});
