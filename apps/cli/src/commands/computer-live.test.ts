import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerSession } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";
import { EXIT_AUTH, EXIT_CONFLICT, EXIT_OK, EXIT_USAGE } from "../framework/envelope.ts";

interface MockReply {
  status?: number;
  body?: unknown;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeLiveSession(overrides: Partial<ComputerSession> = {}): ComputerSession {
  const now = Date.now();
  return {
    id: "cs-live-1",
    targetId: "display:1",
    target: {
      id: "display:1",
      kind: "display",
      label: "Primary Display",
      detail: "1920x1080",
      appName: null,
      pid: null,
      windowId: null,
      displayId: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      pixelScale: 2,
      spaceId: null,
      onCurrentSpace: true,
      backgroundCapable: false,
      geometryEpoch: 4,
    },
    workspaceId: "ws-1",
    agentId: "a-1",
    state: "observing",
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    transport: "local_ws",
    qualityPreset: "auto",
    isolationMode: "allow_foreground",
    mode: "live",
    liveSubMode: "guide",
    preempted: false,
    preemptReason: null,
    recordingPath: null,
    handoff: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function startMockHost(
  handler: (req: IncomingMessage, pathname: string, search: URLSearchParams, body: unknown) => MockReply,
) {
  const home = mkdtempSync(join(tmpdir(), "ramulus-cli-live-home-"));
  mkdirSync(join(home, "host"), { recursive: true });
  writeFileSync(join(home, "host", "token"), "op-token-test", "utf8");

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsedBody: unknown;
      if (raw.trim()) {
        try {
          parsedBody = JSON.parse(raw);
        } catch {
          parsedBody = raw;
        }
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const reply = handler(req, url.pathname, url.searchParams, parsedBody);
      const status = reply.status ?? 200;
      res.writeHead(status, {
        "content-type": "application/json",
        "x-ramulus-host-id": "host-live-test",
        "x-ramulus-data-epoch": "epoch-live-1",
      });
      res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
    () => rmSync(home, { recursive: true, force: true }),
  );
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    home,
  };
}

describe("ramulus computer dual-mode & live CLI commands", () => {
  it("exposes live sub-group help, open alias help, and move help", async () => {
    const liveHelp = await runCli(["computer", "live", "--help"], {});
    expect(liveHelp.exitCode).toBe(EXIT_OK);
    for (const verb of [
      "live open",
      "live annotate",
      "live clear",
      "live mode",
      "live handoff-bg",
      "live barge-in",
      "live frame",
      "live telemetry",
      "live start-loop",
      "live stop-loop",
      "live loop-status",
      "live credentials",
    ]) {
      expect(liveHelp.stdout).toContain(verb);
    }

    const openHelp = await runCli(["computer", "open", "--help"], {});
    expect(openHelp.exitCode).toBe(EXIT_OK);
    expect(openHelp.stdout).toContain("--mode");
    expect(openHelp.stdout).toContain("--live-sub-mode");

    const moveHelp = await runCli(["computer", "move", "--help"], {});
    expect(moveHelp.exitCode).toBe(EXIT_OK);
    expect(moveHelp.stdout).toContain("--observe-after");
    expect(moveHelp.stdout).toContain("--observed-frame-seq");
    expect(moveHelp.stdout).toContain("--expected-geometry-epoch");
  });

  it("serializes dual-mode open, live subcommands, and frame-anchored observeAfter payloads via @ramulus/client", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ramulus-cli-live-tmp-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));

    const received: Array<{ method: string; path: string; body: unknown }> = [];
    const fakeFrameBytes = "masked-ai-vision-jpeg";
    const fakeFrameBase64 = Buffer.from(fakeFrameBytes).toString("base64");
    const fakeObserveBytes = "post-action-observe-jpeg";
    const fakeObserveBase64 = Buffer.from(fakeObserveBytes).toString("base64");

    const liveSession = makeLiveSession();
    const bgSession = makeLiveSession({
      id: "cs-live-1",
      targetId: "win:101:202",
      mode: "background",
      liveSubMode: undefined,
      isolationMode: "background_only",
    });

    const mock = await startMockHost((req, pathname, search, body) => {
      received.push({
        method: req.method ?? "GET",
        path: pathname + (search.toString() ? `?${search.toString()}` : ""),
        body,
      });

      if (pathname === "/api/computer/sessions" && req.method === "POST") {
        const b = body as { mode?: "background" | "live"; liveSubMode?: "guide" | "act"; targetId: string };
        return {
          status: 201,
          body: makeLiveSession({
            targetId: b.targetId,
            mode: b.mode ?? "background",
            ...(b.liveSubMode ? { liveSubMode: b.liveSubMode } : {}),
          }),
        };
      }
      if (pathname === "/api/computer/sessions" && req.method === "GET") {
        return { body: [liveSession] };
      }
      if (pathname === "/api/computer/sessions/cs-live-1" && req.method === "GET") {
        return { body: liveSession };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/input" && req.method === "POST") {
        return {
          body: {
            status: "confirmed",
            observe: {
              frameSeq: 145,
              captureTsUs: 1_700_000_123_000,
              geometryEpoch: 4,
              width: 1024,
              height: 576,
              mimeType: "image/jpeg",
              frameBase64: fakeObserveBase64,
              axDiff: { added: 1, removed: 0 },
            },
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/act" && req.method === "POST") {
        return {
          body: {
            status: "confirmed",
            effect: "click",
            geometryEpoch: 4,
            observe: {
              frameSeq: 146,
              geometryEpoch: 4,
              axDiff: { changed: 2 },
            },
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/annotations" && req.method === "POST") {
        const b = body as { annotations: unknown[] };
        return { body: { ok: true, count: b.annotations.length, geometryEpoch: 4 } };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/annotations" && req.method === "DELETE") {
        const b = (body ?? {}) as { ids?: string[] };
        return { body: { ok: true, cleared: b.ids ? b.ids.length : 3 } };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/mode" && req.method === "POST") {
        const b = body as { mode: "background" | "live"; liveSubMode?: "guide" | "act"; targetId?: string };
        return {
          body:
            b.mode === "background"
              ? { ...bgSession, targetId: b.targetId ?? bgSession.targetId }
              : makeLiveSession({ mode: "live", liveSubMode: b.liveSubMode ?? "guide" }),
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/barge-in" && req.method === "POST") {
        return { body: { ok: true, sessionId: "cs-live-1", paused: true } };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/ai-frame" && req.method === "GET") {
        return {
          body: {
            frameBase64: fakeFrameBase64,
            mimeType: "image/jpeg",
            width: 1024,
            height: 576,
            anchor: {
              frameSeq: 200,
              captureTsUs: 1_700_000_999_000,
              geometryEpoch: 4,
              displayId: 1,
              cursorNx: 0.5,
              cursorNy: 0.25,
            },
          },
        };
      }
      if (
        (pathname === "/api/computer/telemetry" || pathname === "/api/computer/sessions/cs-live-1/telemetry") &&
        req.method === "GET"
      ) {
        return {
          body: {
            entries: [
              {
                ts: 1_700_000_000_000,
                sessionId: "cs-live-1",
                agentId: "a-1",
                mode: "live",
                actionKind: "click",
                outcome: "ok",
                totalStepMs: 48.5,
              },
            ],
            summary: { count: 1, p50StepMs: 48.5, p95StepMs: 48.5, avgStepMs: 48.5 },
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/live-loop/start" && req.method === "POST") {
        const b = (body ?? {}) as { provider?: string; model?: string };
        return {
          body: {
            sessionId: "cs-live-1",
            running: true,
            state: "listening",
            requestedProvider: b.provider ?? "auto",
            effectiveProvider: b.provider && b.provider !== "auto" ? b.provider : "standard_agent",
            degradedReason: !b.provider || b.provider === "auto" ? "no_realtime_api_key_using_standard_mode" : null,
            model: b.model ?? null,
            activeKeySlot: b.provider === "openai_realtime" ? "primary" : "none",
            startedAt: 1_700_000_000_000,
            lastFrameSeq: 200,
            framesSent: 4,
            audioChunksSent: 10,
            actionsExecuted: 1,
            lastTranscript: "Point to Export",
            lastError: null,
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/live-loop" && req.method === "GET") {
        return {
          body: {
            sessionId: "cs-live-1",
            running: true,
            state: "listening",
            requestedProvider: "openai_realtime",
            effectiveProvider: "openai_realtime",
            degradedReason: null,
            model: "gpt-4o-realtime-preview",
            activeKeySlot: "primary",
            startedAt: 1_700_000_000_000,
            lastFrameSeq: 205,
            framesSent: 6,
            audioChunksSent: 12,
            actionsExecuted: 2,
            lastTranscript: "Click Save",
            lastError: null,
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/live-loop/stop" && req.method === "POST") {
        return {
          body: {
            sessionId: "cs-live-1",
            running: false,
            state: "idle",
            requestedProvider: "openai_realtime",
            effectiveProvider: "openai_realtime",
            degradedReason: null,
            model: "gpt-4o-realtime-preview",
            activeKeySlot: "none",
            startedAt: 1_700_000_000_000,
            lastFrameSeq: 205,
            framesSent: 6,
            audioChunksSent: 12,
            actionsExecuted: 2,
            lastTranscript: "Click Save",
            lastError: null,
          },
        };
      }
      if (pathname === "/api/computer/live-credentials" && req.method === "GET") {
        return {
          body: {
            preferredProvider: "auto",
            standardFallbackReady: true,
            openai: {
              configured: true,
              primaryMasked: "sk-…abcd",
              fallbackConfigured: false,
              fallbackMasked: null,
              baseUrl: null,
              realtimeUrl: null,
              source: "vault",
            },
            gemini: { configured: false, primaryMasked: null, source: "none" },
            openVlm: { configured: false, endpointUrl: null },
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${req.method} ${pathname}` } } };
    });

    const agentEnv: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_HOME: mock.home,
      RAMULUS_AGENT_TOKEN: "t".repeat(48),
      RAMULUS_AGENT_ID: "a-1",
      RAMULUS_WORKSPACE_ID: "ws-1",
      TMPDIR: tmp,
    };

    // 1. open --mode live --live-sub-mode guide
    const openRes = await runCli(
      ["computer", "open", "display:1", "--mode", "live", "--live-sub-mode", "guide", "--json"],
      agentEnv,
    );
    expect(openRes.exitCode, openRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(openRes.stdout).data).toMatchObject({
      id: "cs-live-1",
      mode: "live",
      liveSubMode: "guide",
    });
    expect(received.at(-1)?.body).toMatchObject({
      targetId: "display:1",
      mode: "live",
      liveSubMode: "guide",
    });

    // 2. live open --sub-mode act
    const liveOpenRes = await runCli(
      ["computer", "live", "open", "display:1", "--sub-mode", "act", "--name", "demo-live", "--json"],
      agentEnv,
    );
    expect(liveOpenRes.exitCode, liveOpenRes.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toMatchObject({
      targetId: "display:1",
      mode: "live",
      liveSubMode: "act",
      name: "demo-live",
    });

    // 3. click with --observe-after both + stale-frame guards (must write framePath and strip frameBase64)
    const clickRes = await runCli(
      [
        "computer",
        "click",
        "cs-live-1",
        "--nx",
        "0.42",
        "--ny",
        "0.68",
        "--observed-frame-seq",
        "142",
        "--expected-geometry-epoch",
        "4",
        "--observe-after",
        "both",
        "--settle-ms",
        "150",
        "--max-edge",
        "1024",
        "--json",
      ],
      agentEnv,
    );
    expect(clickRes.exitCode, clickRes.stderr).toBe(EXIT_OK);
    expect(clickRes.stdout).not.toContain(fakeObserveBase64);
    expect(clickRes.stdout).not.toContain("frameBase64");
    const clickJson = JSON.parse(clickRes.stdout) as {
      ok: boolean;
      data: { status: string; observe: { frameSeq: number; framePath: string; axDiff: unknown } };
    };
    expect(clickJson.data.status).toBe("confirmed");
    expect(clickJson.data.observe.frameSeq).toBe(145);
    expect(readFileSync(clickJson.data.observe.framePath, "utf8")).toBe(fakeObserveBytes);
    expect(received.at(-1)?.body).toMatchObject({
      observedFrameSeq: 142,
      expectedGeometryEpoch: 4,
      observeAfter: { mode: "both", settleMs: 150, maxEdge: 1024 },
      action: {
        kind: "click",
        nx: 0.42,
        ny: 0.68,
        geometryEpoch: 4,
        observedFrameSeq: 142,
        expectedGeometryEpoch: 4,
      },
    });

    // 4. move, type, key, scroll, drag, act with --observe-after & frame guards
    const moveRes = await runCli(
      [
        "computer",
        "move",
        "cs-live-1",
        "--nx",
        "0.5",
        "--ny",
        "0.25",
        "--observed-frame-seq",
        "145",
        "--expected-geometry-epoch",
        "4",
        "--observe-after",
        "none",
        "--json",
      ],
      agentEnv,
    );
    expect(moveRes.exitCode, moveRes.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toMatchObject({
      observedFrameSeq: 145,
      expectedGeometryEpoch: 4,
      observeAfter: { mode: "none" },
      action: { kind: "pointer_move", nx: 0.5, ny: 0.25, geometryEpoch: 4 },
    });

    const typeRes = await runCli(
      [
        "computer",
        "type",
        "cs-live-1",
        "--text",
        "hello live",
        "--observed-frame-seq",
        "145",
        "--expected-geometry-epoch",
        "4",
        "--observe-after",
        "ax_diff",
        "--settle-ms",
        "80",
        "--json",
      ],
      agentEnv,
    );
    expect(typeRes.exitCode, typeRes.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toMatchObject({
      observeAfter: { mode: "ax_diff", settleMs: 80 },
      action: { kind: "text", text: "hello live", observedFrameSeq: 145, expectedGeometryEpoch: 4 },
    });

    const keyRes = await runCli(
      [
        "computer",
        "key",
        "cs-live-1",
        "--key",
        "Return",
        "--observed-frame-seq",
        "145",
        "--expected-geometry-epoch",
        "4",
        "--observe-after",
        "frame",
        "--max-edge",
        "768",
        "--json",
      ],
      agentEnv,
    );
    expect(keyRes.exitCode, keyRes.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toMatchObject({
      observeAfter: { mode: "frame", maxEdge: 768 },
      action: { kind: "key_press", key: "Return", observedFrameSeq: 145, expectedGeometryEpoch: 4 },
    });

    const scrollRes = await runCli(
      [
        "computer",
        "scroll",
        "cs-live-1",
        "--nx",
        "0.5",
        "--ny",
        "0.5",
        "--dx",
        "0",
        "--dy",
        "-240",
        "--observed-frame-seq",
        "145",
        "--expected-geometry-epoch",
        "4",
        "--observe-after",
        "frame",
        "--json",
      ],
      agentEnv,
    );
    expect(scrollRes.exitCode, scrollRes.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toMatchObject({
      observeAfter: { mode: "frame" },
      action: { kind: "wheel", nx: 0.5, ny: 0.5, dy: -240, geometryEpoch: 4 },
    });

    const dragRes = await runCli(
      [
        "computer",
        "drag",
        "cs-live-1",
        "--nx",
        "0.1",
        "--ny",
        "0.2",
        "--to-nx",
        "0.8",
        "--to-ny",
        "0.7",
        "--observed-frame-seq",
        "145",
        "--expected-geometry-epoch",
        "4",
        "--observe-after",
        "both",
        "--json",
      ],
      agentEnv,
    );
    expect(dragRes.exitCode, dragRes.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toMatchObject({
      observeAfter: { mode: "both" },
      action: { kind: "drag", fromNx: 0.1, fromNy: 0.2, toNx: 0.8, toNy: 0.7, geometryEpoch: 4 },
    });

    const actRes = await runCli(
      [
        "computer",
        "act",
        "cs-live-1",
        "--token",
        "tok-btn-1",
        "--op",
        "click",
        "--observed-frame-seq",
        "145",
        "--expected-geometry-epoch",
        "4",
        "--observe-after",
        "ax_diff",
        "--settle-ms",
        "100",
        "--json",
      ],
      agentEnv,
    );
    expect(actRes.exitCode, actRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(actRes.stdout).data).toMatchObject({
      status: "confirmed",
      observe: { frameSeq: 146, axDiff: { changed: 2 } },
    });
    expect(received.at(-1)?.body).toMatchObject({
      token: "tok-btn-1",
      op: "click",
      geometryEpoch: 4,
      observedFrameSeq: 145,
      expectedGeometryEpoch: 4,
      observeAfter: { mode: "ax_diff", settleMs: 100 },
    });

    // 5. live annotate (single flags + batch --input)
    const annRes = await runCli(
      [
        "computer",
        "live",
        "annotate",
        "cs-live-1",
        "--id",
        "arrow-1",
        "--kind",
        "arrow",
        "--nx",
        "0.6",
        "--ny",
        "0.25",
        "--to-nx",
        "0.72",
        "--to-ny",
        "0.18",
        "--label",
        "Click Export",
        "--color",
        "#ff6b35",
        "--ttl-ms",
        "6000",
        "--replace",
        "--observed-frame-seq",
        "146",
        "--expected-geometry-epoch",
        "4",
        "--json",
      ],
      agentEnv,
    );
    expect(annRes.exitCode, annRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(annRes.stdout).data).toEqual({ ok: true, count: 1, geometryEpoch: 4 });
    expect(received.at(-1)?.body).toEqual({
      annotations: [
        {
          id: "arrow-1",
          kind: "arrow",
          nx: 0.6,
          ny: 0.25,
          toNx: 0.72,
          toNy: 0.18,
          label: "Click Export",
          color: "#ff6b35",
          ttlMs: 6000,
          geometryEpoch: 4,
        },
      ],
      replace: true,
      observedFrameSeq: 146,
      expectedGeometryEpoch: 4,
    });

    const batchAnnFile = join(tmp, "annotations.json");
    writeFileSync(
      batchAnnFile,
      JSON.stringify([
        { id: "c-1", kind: "circle", nx: 0.5, ny: 0.5, ttlMs: 4000 },
        { id: "r-1", kind: "confirm_ring", nx: 0.5, ny: 0.5, confirmTimeoutMs: 1500 },
      ]),
      "utf8",
    );
    const annBatchRes = await runCli(
      ["computer", "annotate", "cs-live-1", "--input", batchAnnFile, "--json"],
      agentEnv,
    );
    expect(annBatchRes.exitCode, annBatchRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(annBatchRes.stdout).data).toEqual({ ok: true, count: 2, geometryEpoch: 4 });

    // 6. live clear (specific IDs + all)
    const clearIdsRes = await runCli(
      ["computer", "live", "clear", "cs-live-1", "--ids", "arrow-1,c-1", "--json"],
      agentEnv,
    );
    expect(clearIdsRes.exitCode, clearIdsRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(clearIdsRes.stdout).data).toEqual({ ok: true, cleared: 2 });
    expect(received.at(-1)).toMatchObject({
      method: "DELETE",
      path: "/api/computer/sessions/cs-live-1/annotations",
      body: { ids: ["arrow-1", "c-1"] },
    });

    const clearAllRes = await runCli(["computer", "annotations-clear", "cs-live-1", "--json"], agentEnv);
    expect(clearAllRes.exitCode, clearAllRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(clearAllRes.stdout).data).toEqual({ ok: true, cleared: 3 });

    // 7. live mode + live handoff-bg
    const modeRes = await runCli(
      [
        "computer",
        "live",
        "mode",
        "cs-live-1",
        "--to",
        "live",
        "--sub-mode",
        "act",
        "--reason",
        "User authorized direct click",
        "--json",
      ],
      agentEnv,
    );
    expect(modeRes.exitCode, modeRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(modeRes.stdout).data).toMatchObject({ mode: "live", liveSubMode: "act" });
    expect(received.at(-1)?.body).toEqual({
      mode: "live",
      liveSubMode: "act",
      reason: "User authorized direct click",
    });

    const handoffBgRes = await runCli(
      [
        "computer",
        "live",
        "handoff-bg",
        "cs-live-1",
        "--target",
        "win:101:202",
        "--reason",
        "Continue QA in background",
        "--json",
      ],
      agentEnv,
    );
    expect(handoffBgRes.exitCode, handoffBgRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(handoffBgRes.stdout).data).toMatchObject({ mode: "background", targetId: "win:101:202" });
    expect(received.at(-1)?.body).toEqual({
      mode: "background",
      targetId: "win:101:202",
      reason: "Continue QA in background",
    });

    // 8. live barge-in
    const bargeRes = await runCli(
      ["computer", "live", "barge-in", "cs-live-1", "--reason", "User spoke", "--json"],
      agentEnv,
    );
    expect(bargeRes.exitCode, bargeRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(bargeRes.stdout).data).toEqual({ ok: true, sessionId: "cs-live-1", paused: true });
    expect(received.at(-1)?.body).toEqual({ reason: "User spoke" });

    // 9. live frame (auto temp file + explicit --output; never leaks raw base64)
    const frameRes = await runCli(["computer", "live", "frame", "cs-live-1", "--max-edge", "1024", "--json"], agentEnv);
    expect(frameRes.exitCode, frameRes.stderr).toBe(EXIT_OK);
    expect(frameRes.stdout).not.toContain(fakeFrameBase64);
    expect(frameRes.stdout).not.toContain("frameBase64");
    const frameData = JSON.parse(frameRes.stdout).data as {
      framePath: string;
      width: number;
      height: number;
      anchor: { frameSeq: number; geometryEpoch: number };
    };
    expect(frameData.anchor.frameSeq).toBe(200);
    expect(frameData.anchor.geometryEpoch).toBe(4);
    expect(readFileSync(frameData.framePath, "utf8")).toBe(fakeFrameBytes);
    expect(received.at(-1)?.path).toBe("/api/computer/sessions/cs-live-1/ai-frame?maxEdge=1024");

    const customOut = join(tmp, "nested", "frame.jpg");
    const frameOutRes = await runCli(["computer", "ai-frame", "cs-live-1", "--output", customOut, "--json"], agentEnv);
    expect(frameOutRes.exitCode, frameOutRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(frameOutRes.stdout).data.framePath).toBe(customOut);
    expect(readFileSync(customOut, "utf8")).toBe(fakeFrameBytes);

    // 10. live telemetry (global & session-scoped)
    const telGlobal = await runCli(["computer", "live", "telemetry", "--limit", "25", "--json"], agentEnv);
    expect(telGlobal.exitCode, telGlobal.stderr).toBe(EXIT_OK);
    expect(JSON.parse(telGlobal.stdout).data.summary).toMatchObject({ count: 1, p50StepMs: 48.5 });
    expect(received.at(-1)?.path).toBe("/api/computer/telemetry?limit=25");

    const telSession = await runCli(
      ["computer", "telemetry", "--session", "cs-live-1", "--limit", "10", "--json"],
      agentEnv,
    );
    expect(telSession.exitCode, telSession.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.path).toBe("/api/computer/sessions/cs-live-1/telemetry?limit=10");

    // 11. live start-loop, loop-status, stop-loop, credentials
    const startLoopRes = await runCli(
      [
        "computer",
        "live",
        "start-loop",
        "cs-live-1",
        "--provider",
        "openai_realtime",
        "--model",
        "gpt-4o-realtime-preview",
        "--voice",
        "alloy",
        "--max-fps",
        "5",
        "--max-edge",
        "1024",
        "--json",
      ],
      agentEnv,
    );
    expect(startLoopRes.exitCode, startLoopRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(startLoopRes.stdout).data).toMatchObject({
      sessionId: "cs-live-1",
      running: true,
      effectiveProvider: "openai_realtime",
      model: "gpt-4o-realtime-preview",
    });
    expect(received.at(-1)).toMatchObject({
      method: "POST",
      path: "/api/computer/sessions/cs-live-1/live-loop/start",
      body: {
        provider: "openai_realtime",
        model: "gpt-4o-realtime-preview",
        voice: "alloy",
        maxFps: 5,
        maxEdge: 1024,
      },
    });

    const loopStatusRes = await runCli(["computer", "live", "loop-status", "cs-live-1", "--json"], agentEnv);
    expect(loopStatusRes.exitCode, loopStatusRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(loopStatusRes.stdout).data).toMatchObject({
      running: true,
      framesSent: 6,
      actionsExecuted: 2,
    });
    expect(received.at(-1)?.path).toBe("/api/computer/sessions/cs-live-1/live-loop");

    const stopLoopRes = await runCli(["computer", "live", "stop-loop", "cs-live-1", "--json"], agentEnv);
    expect(stopLoopRes.exitCode, stopLoopRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(stopLoopRes.stdout).data).toMatchObject({ running: false, state: "idle" });
    expect(received.at(-1)).toMatchObject({
      method: "POST",
      path: "/api/computer/sessions/cs-live-1/live-loop/stop",
    });

    const credsRes = await runCli(["computer", "live", "credentials", "--json"], agentEnv);
    expect(credsRes.exitCode, credsRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(credsRes.stdout).data).toMatchObject({
      preferredProvider: "auto",
      standardFallbackReady: true,
      openai: { configured: true, primaryMasked: "sk-…abcd", source: "vault" },
    });
    expect(received.at(-1)?.path).toBe("/api/computer/live-credentials");
  });

  it("maps computer_live_disabled, live_guide_only, stale_frame_nack, and physical_preempt to canonical exit codes", async () => {
    const mock = await startMockHost((req, pathname) => {
      if (pathname === "/api/computer/sessions" && req.method === "POST") {
        return {
          status: 403,
          body: {
            error: {
              code: "computer_live_disabled",
              message: "Computer Live mode is disabled in Host settings.",
            },
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-1/input" && req.method === "POST") {
        return {
          status: 409,
          body: {
            error: {
              code: "stale_frame_nack",
              message: "Frame anchor 140 was superseded by 145.",
              detail: { observedFrameSeq: 140, latestFrameSeq: 145, expectedGeometryEpoch: 4, currentGeometryEpoch: 4 },
            },
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-2/input" && req.method === "POST") {
        return {
          status: 409,
          body: {
            error: {
              code: "physical_preempt",
              message: "Human moved the physical mouse past 16 px threshold.",
            },
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-live-3/input" && req.method === "POST") {
        return {
          status: 403,
          body: {
            error: {
              code: "live_guide_only",
              message: "Session is in guide sub-mode; actuation is disabled.",
            },
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: pathname } } };
    });

    const agentEnv: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_HOME: mock.home,
      RAMULUS_AGENT_TOKEN: "t".repeat(48),
      RAMULUS_AGENT_ID: "a-1",
    };

    const disabledRes = await runCli(["computer", "live", "open", "display:1", "--json"], agentEnv);
    expect(disabledRes.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(disabledRes.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "computer_live_disabled",
        hint: expect.stringContaining("ComputerSettings.live.enabled"),
      },
    });

    const staleRes = await runCli(
      [
        "computer",
        "click",
        "cs-live-1",
        "--nx",
        "0.5",
        "--ny",
        "0.5",
        "--observed-frame-seq",
        "140",
        "--expected-geometry-epoch",
        "4",
        "--json",
      ],
      agentEnv,
    );
    expect(staleRes.exitCode).toBe(EXIT_CONFLICT);
    expect(JSON.parse(staleRes.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "stale_frame_nack",
        retryable: true,
        detail: { observedFrameSeq: 140, latestFrameSeq: 145 },
        hint: expect.stringContaining("live frame"),
      },
    });

    const preemptRes = await runCli(
      ["computer", "click", "cs-live-2", "--nx", "0.5", "--ny", "0.5", "--epoch", "4", "--json"],
      agentEnv,
    );
    expect(preemptRes.exitCode).toBe(EXIT_CONFLICT);
    expect(JSON.parse(preemptRes.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "physical_preempt",
        retryable: false,
      },
    });

    const guideOnlyRes = await runCli(
      ["computer", "click", "cs-live-3", "--nx", "0.5", "--ny", "0.5", "--epoch", "4", "--json"],
      agentEnv,
    );
    expect(guideOnlyRes.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(guideOnlyRes.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "live_guide_only",
        hint: expect.stringContaining("live mode"),
      },
    });

    // Pinned Agent Mode rejects --host override
    const pinnedRes = await runCli(["computer", "live", "telemetry", "--host", "remote-mac", "--json"], agentEnv);
    expect(pinnedRes.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(pinnedRes.stdout).error.code).toBe("agent_mode_pinned");
  });

  it("rejects malformed live flags locally with exit code 2 without contacting Host", async () => {
    let calls = 0;
    const mock = await startMockHost(() => {
      calls += 1;
      return { body: {} };
    });
    const env: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_HOME: mock.home,
      RAMULUS_AGENT_TOKEN: "t".repeat(48),
    };

    const invalidInvocations: string[][] = [
      ["computer", "open", "display:1", "--mode", "invalid"],
      ["computer", "open", "display:1", "--mode", "background", "--live-sub-mode", "act"],
      ["computer", "live", "open", "display:1", "--sub-mode", "invalid"],
      ["computer", "click", "cs-live-1", "--nx", "0.5", "--ny", "0.5", "--observe-after", "bogus"],
      ["computer", "click", "cs-live-1", "--nx", "0.5", "--ny", "0.5", "--settle-ms", "150"],
      ["computer", "click", "cs-live-1", "--nx", "0.5", "--ny", "0.5", "--observe-after", "frame", "--max-edge", "64"],
      ["computer", "click", "cs-live-1", "--nx", "0.5", "--ny", "0.5", "--observed-frame-seq", "-1"],
      ["computer", "live", "annotate", "cs-live-1", "--kind", "star", "--nx", "0.5", "--ny", "0.5"],
      ["computer", "live", "annotate", "cs-live-1", "--kind", "circle", "--nx", "1.5", "--ny", "0.5"],
      ["computer", "live", "clear", "cs-live-1", "--ids", ",,,"],
      ["computer", "live", "mode", "cs-live-1", "--to", "background", "--sub-mode", "act"],
      ["computer", "live", "frame", "cs-live-1", "--max-edge", "100"],
      ["computer", "live", "telemetry", "--limit", "0"],
      ["computer", "live", "start-loop", "cs-live-1", "--provider", "bogus"],
      ["computer", "live", "start-loop", "cs-live-1", "--max-fps", "99"],
      ["computer", "live", "start-loop", "cs-live-1", "--max-edge", "512"],
    ];

    for (const argv of invalidInvocations) {
      const res = await runCli([...argv, "--json"], env);
      expect(res.exitCode, argv.join(" ")).toBe(EXIT_USAGE);
      expect(JSON.parse(res.stdout).ok, argv.join(" ")).toBe(false);
    }
    expect(calls).toBe(0);
  });
});
