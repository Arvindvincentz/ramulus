import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { ComputerLoopTelemetryEntry, ComputerRoutes } from "@ramulus/core";
import { McpClientPool } from "@ramulus/mcp-client";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMPUTER_ACTION_KINDS,
  COMPUTER_ACTION_TOOL_NAME,
  createDirectComputerTransport,
  executeComputerAction,
  hasDirectComputerContext,
} from "./computer-tool.ts";
import { createEngineAdapter } from "./index.ts";
import { executeEngineTool, toolBlockedInReadOnly, toolRequiresPermission } from "./tools.ts";

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  connection: string | undefined;
  body: unknown;
}

interface MockHostServer {
  baseUrl: string;
  requests: RecordedRequest[];
  telemetryRequests: RecordedRequest[];
  socketConnectionCount: () => number;
  setHandler: (fn: (req: RecordedRequest) => { status?: number; json?: unknown }) => void;
  close: () => Promise<void>;
}

const TINY_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString(
  "base64",
);

async function startMockHostServer(): Promise<MockHostServer> {
  const requests: RecordedRequest[] = [];
  const telemetryRequests: RecordedRequest[] = [];
  let connectionCount = 0;
  let handler: (req: RecordedRequest) => { status?: number; json?: unknown } = () => ({
    status: 200,
    json: { status: "confirmed" },
  });

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody: unknown;
      if (rawBody.trim()) {
        try {
          parsedBody = JSON.parse(rawBody) as unknown;
        } catch {
          parsedBody = rawBody;
        }
      }
      const record: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        connection: typeof req.headers.connection === "string" ? req.headers.connection : undefined,
        body: parsedBody,
      };
      if (record.url.endsWith("/telemetry")) {
        telemetryRequests.push(record);
        res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      requests.push(record);
      const out = handler(record);
      res.writeHead(out.status ?? 200, { "content-type": "application/json", connection: "keep-alive" });
      res.end(JSON.stringify(out.json ?? { ok: true }));
    });
  });

  server.keepAliveTimeout = 30_000;
  server.on("connection", () => {
    connectionCount += 1;
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    requests,
    telemetryRequests,
    socketConnectionCount: () => connectionCount,
    setHandler(fn) {
      handler = fn;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

const activeServers: MockHostServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Direct Computer Tool (#T7 — computer_action)", () => {
  it("invokes Host over persistent HTTP keep-alive with Ramulus-Agent auth header and posts non-blocking telemetry", async () => {
    const mock = await startMockHostServer();
    activeServers.push(mock);

    const sessionId = "cs_live_42";
    const token = "agent-secret-token-xyz";
    const observedTelemetry: ComputerLoopTelemetryEntry[] = [];

    mock.setHandler((req) => {
      if (req.url === ComputerRoutes.input(sessionId)) {
        return {
          status: 200,
          json: {
            status: "confirmed",
            observe: {
              frameSeq: 12,
              geometryEpoch: 3,
              timingsUs: { captureUs: 3200, blackoutUs: 450, encodeUs: 1900 },
            },
          },
        };
      }
      return { status: 200, json: { ok: true } };
    });

    const env: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_AGENT_TOKEN: token,
      RAMULUS_AGENT_ID: "ag_1",
      RAMULUS_COMPUTER_SESSION_ID: sessionId,
    };

    expect(hasDirectComputerContext(env)).toBe(true);
    expect(hasDirectComputerContext({})).toBe(false);

    const transport = createDirectComputerTransport({ baseUrl: mock.baseUrl, token });

    // Execute two sequential actions on the persistent transport and verify keep-alive connection reuse.
    const r1 = await executeComputerAction(
      {
        action: "click",
        nx: 0.42,
        ny: 0.58,
        observedFrameSeq: 11,
        expectedGeometryEpoch: 3,
        observeAfter: { mode: "ax_diff", settleMs: 40 },
      },
      {
        env,
        signal: new AbortController().signal,
        directComputerTransport: transport,
        onTelemetry: (entry) => observedTelemetry.push(entry),
      },
    );

    const r2 = await executeComputerAction(
      {
        action: "type",
        text: "hello ramulus",
        observedFrameSeq: 12,
        expectedGeometryEpoch: 3,
      },
      {
        env,
        signal: new AbortController().signal,
        directComputerTransport: transport,
        onTelemetry: (entry) => observedTelemetry.push(entry),
      },
    );

    // Give background non-blocking telemetry a brief tick to arrive at mock server.
    await new Promise((r) => setTimeout(r, 30));

    expect(r1.isError).toBe(false);
    expect(r2.isError).toBe(false);
    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[0]?.url).toBe(ComputerRoutes.input(sessionId));
    expect(mock.requests[0]?.authorization).toBe(`Ramulus-Agent ${token}`);
    expect(mock.requests[0]?.connection?.toLowerCase()).toBe("keep-alive");
    expect(mock.requests[0]?.body).toMatchObject({
      observedFrameSeq: 11,
      expectedGeometryEpoch: 3,
      observeAfter: { mode: "ax_diff", settleMs: 40 },
      action: {
        kind: "click",
        nx: 0.42,
        ny: 0.58,
        button: "left",
        clickCount: 1,
        geometryEpoch: 3,
        observedFrameSeq: 11,
        expectedGeometryEpoch: 3,
      },
    });
    expect(mock.requests[1]?.body).toMatchObject({
      action: { kind: "text", text: "hello ramulus", observedFrameSeq: 12, expectedGeometryEpoch: 3 },
    });

    // Keep-alive reuses sockets across the 4 total requests (2 actions + 2 non-blocking telemetry posts).
    const totalRequests = mock.requests.length + mock.telemetryRequests.length;
    expect(totalRequests).toBeGreaterThanOrEqual(4);
    expect(mock.socketConnectionCount()).toBeLessThan(totalRequests);

    // Telemetry posted non-blockingly to ComputerRoutes.sessionTelemetry(sessionId)
    expect(observedTelemetry).toHaveLength(2);
    expect(ComputerLoopTelemetryEntry.safeParse(observedTelemetry[0]).success).toBe(true);
    expect(observedTelemetry[0]).toMatchObject({
      sessionId,
      agentId: "ag_1",
      actionKind: "click",
      outcome: "ok",
      captureUs: 3200,
      blackoutUs: 450,
      encodeUs: 1900,
    });
    expect(mock.telemetryRequests.length).toBeGreaterThanOrEqual(2);
    expect(mock.telemetryRequests[0]?.url).toBe(ComputerRoutes.sessionTelemetry(sessionId));
    expect(mock.telemetryRequests[0]?.authorization).toBe(`Ramulus-Agent ${token}`);
  });

  it("attaches observeAfter masked 1024px frame as inline EngineImagePart in the same tool_result (zero second read_image turn)", async () => {
    const mock = await startMockHostServer();
    activeServers.push(mock);

    const sessionId = "cs_inline_1";
    mock.setHandler(() => ({
      status: 200,
      json: {
        status: "confirmed",
        observe: {
          frameSeq: 77,
          captureTsUs: 1_760_000_000_000_000,
          geometryEpoch: 5,
          width: 1024,
          height: 640,
          mimeType: "image/jpeg",
          frameBase64: TINY_JPEG_B64,
          axDiff: { changed: 1 },
          timingsUs: { captureUs: 4000, blackoutUs: 500, encodeUs: 2400 },
        },
      },
    }));

    // 1. Direct tool call verification
    const directRes = await executeComputerAction(
      {
        sessionId,
        action: "click",
        nx: 0.5,
        ny: 0.5,
        observedFrameSeq: 76,
        expectedGeometryEpoch: 5,
        observeAfter: { mode: "frame", settleMs: 60, maxEdge: 1024 },
      },
      {
        env: { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_AGENT_TOKEN: "tok-inline" },
        signal: new AbortController().signal,
        postTelemetry: false,
      },
    );

    expect(directRes.isError).toBe(false);
    expect(directRes.images).toHaveLength(1);
    expect(directRes.images?.[0]).toMatchObject({
      mimeType: "image/jpeg",
      base64: TINY_JPEG_B64,
      name: "computer-cs_inline_1-f77.jpg",
    });
    // Raw base64 must be stripped from text output while keeping structured frame metadata
    expect(directRes.output).not.toContain(TINY_JPEG_B64);
    const parsedOut = JSON.parse(directRes.output) as {
      ok: boolean;
      observe: { frameSeq: number; width: number; height: number; frameAttachedInline: boolean };
    };
    expect(parsedOut.ok).toBe(true);
    expect(parsedOut.observe.frameSeq).toBe(77);
    expect(parsedOut.observe.width).toBe(1024);
    expect(parsedOut.observe.frameAttachedInline).toBe(true);

    // 2. End-to-end EngineSession verification with Anthropic Messages provider:
    // Step 1: Model calls `computer_action` with observeAfter={mode:"frame"}.
    // Step 2: Provider immediately receives the image block inside the SAME `tool_result` without any `read_image` call!
    const dataDir = mkdtempSync(join(tmpdir(), "ramulus-engine-ct-data-"));
    const cwd = mkdtempSync(join(tmpdir(), "ramulus-engine-ct-ws-"));
    tempDirs.push(dataDir, cwd);

    const providerPayloads: Array<Record<string, unknown>> = [];
    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(mock.baseUrl)) {
        return globalThis.fetch(input, init);
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      providerPayloads.push(body);
      if (providerPayloads.length === 1) {
        // Verify computer_action tool was auto-registered
        const tools = (body.tools ?? []) as Array<{ name: string }>;
        expect(tools.some((t) => t.name === COMPUTER_ACTION_TOOL_NAME)).toBe(true);
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 100 } } })}`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_comp_1", name: "computer_action" } })}`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ sessionId, action: "click", nx: 0.5, ny: 0.5, observeAfter: { mode: "frame", maxEdge: 1024 } }) } })}`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } })}`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
        ].join("\n\n");
        return new Response(`${sse}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 150 } } })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Clicked and verified inline frame 77." } })}`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } })}`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
      ].join("\n\n");
      return new Response(`${sse}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const adapter = createEngineAdapter({
      dataDir,
      fetch: customFetch,
      env: { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_AGENT_TOKEN: "tok-e2e" },
      resolveProviders: async () => [
        {
          id: "anthropic",
          provider: "anthropic",
          kind: "anthropic",
          label: "Anthropic Mock",
          source: "host_env",
          apiKey: "test-anthropic-key",
          baseUrl: "https://mock.anthropic.local",
        },
      ],
    });

    const session = await adapter.start({
      cwd,
      permissionMode: "auto",
      model: "anthropic/claude-sonnet-4-5",
      effort: null,
    });

    const turnDone = new Promise<void>((resolve) => {
      void (async () => {
        for await (const ev of session.events()) {
          if (ev.type === "turn.done" || ev.type === "error") {
            resolve();
            break;
          }
        }
      })();
    });

    await session.send({ text: "Click the center button and inspect the screen.", mentions: [] });
    await turnDone;
    await session.close();

    expect(providerPayloads).toHaveLength(2);
    const secondMessages = providerPayloads[1]?.messages as Array<{
      role: string;
      content: Array<{
        type: string;
        tool_use_id?: string;
        content?: Array<{ type: string; source?: { data?: string; media_type?: string } }>;
      }>;
    }>;
    const toolResultBlock = secondMessages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .find((b) => b.type === "tool_result" && b.tool_use_id === "tu_comp_1");
    expect(toolResultBlock).toBeDefined();
    expect(Array.isArray(toolResultBlock?.content)).toBe(true);
    const imageBlock = toolResultBlock?.content?.find((part) => part.type === "image");
    expect(imageBlock?.source?.media_type).toBe("image/jpeg");
    expect(imageBlock?.source?.data).toBe(TINY_JPEG_B64);
  });

  it("propagates stale_frame_nack, computer_live_disabled, and physical_preempt errors cleanly", async () => {
    const mock = await startMockHostServer();
    activeServers.push(mock);

    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_AGENT_TOKEN: "tok-err" };

    const scenarios: Array<{
      status: number;
      code: string;
      message: string;
      detail?: Record<string, unknown>;
      args: Record<string, unknown>;
    }> = [
      {
        status: 409,
        code: "stale_frame_nack",
        message: "Frame sequence 10 is stale (current 14)",
        detail: { observedFrameSeq: 10, currentFrameSeq: 14 },
        args: { sessionId: "cs_1", action: "click", nx: 0.2, ny: 0.3, observedFrameSeq: 10, expectedGeometryEpoch: 2 },
      },
      {
        status: 403,
        code: "computer_live_disabled",
        message: "Computer Live mode is disabled in Host settings",
        args: {
          sessionId: "cs_1",
          action: "annotate",
          annotations: [{ id: "a1", kind: "circle", nx: 0.5, ny: 0.5 }],
        },
      },
      {
        status: 409,
        code: "physical_preempt",
        message: "Human moved the physical mouse pointer (>16px); agent actuation paused",
        detail: { deltaPx: 42 },
        args: { sessionId: "cs_1", action: "type", text: "abc" },
      },
    ];

    for (const sc of scenarios) {
      mock.setHandler(() => ({
        status: sc.status,
        json: {
          error: {
            code: sc.code,
            message: sc.message,
            ...(sc.detail ? { detail: sc.detail } : {}),
          },
        },
      }));

      const res = await executeComputerAction(sc.args, {
        env,
        signal: new AbortController().signal,
        postTelemetry: false,
      });

      expect(res.isError).toBe(true);
      expect(res.errorCode).toBe(sc.code);
      const parsed = JSON.parse(res.output) as {
        ok: boolean;
        status: number;
        error: { code: string; message: string; detail?: Record<string, unknown>; nextAction?: string };
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.status).toBe(sc.status);
      expect(parsed.error.code).toBe(sc.code);
      expect(parsed.error.message).toBe(sc.message);
      expect(parsed.error.nextAction).toBeTruthy();
      if (sc.detail) expect(parsed.error.detail).toEqual(sc.detail);
    }
  });

  it("enforces readOnly mode by blocking all mutating actions while permitting inspect", async () => {
    const mock = await startMockHostServer();
    activeServers.push(mock);

    mock.setHandler((req) => ({
      status: 200,
      json: { revision: 9, elements: [{ token: "el_1", role: "button", title: "Save" }], path: req.url },
    }));

    const cwd = mkdtempSync(join(tmpdir(), "ramulus-engine-ro-"));
    tempDirs.push(cwd);
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_AGENT_TOKEN: "tok-ro" };

    // Permission / read-only helpers
    expect(toolBlockedInReadOnly("computer_action", { action: "inspect" })).toBe(false);
    expect(toolBlockedInReadOnly("computer_action", { action: "click" })).toBe(true);
    expect(toolBlockedInReadOnly("computer_action")).toBe(true);
    expect(toolRequiresPermission("computer_action", { action: "inspect" }, cwd, "read-only")).toBe(false);
    expect(toolRequiresPermission("computer_action", { action: "click" }, cwd, "read-only")).toBe(true);
    expect(toolRequiresPermission("computer_action", { action: "click" }, cwd, "auto")).toBe(false);
    expect(toolRequiresPermission("computer_action", { action: "click" }, cwd, "ask")).toBe(true);

    // Every mutating action must be blocked locally without hitting the Host server
    const mutatingSamples: Array<Record<string, unknown>> = [
      { sessionId: "cs_ro", action: "click", nx: 0.5, ny: 0.5 },
      { sessionId: "cs_ro", action: "double_click", nx: 0.5, ny: 0.5 },
      { sessionId: "cs_ro", action: "right_click", nx: 0.5, ny: 0.5 },
      { sessionId: "cs_ro", action: "type", text: "secret" },
      { sessionId: "cs_ro", action: "key", key: "Return" },
      { sessionId: "cs_ro", action: "scroll", dy: -120 },
      { sessionId: "cs_ro", action: "drag", fromNx: 0.1, fromNy: 0.1, toNx: 0.2, toNy: 0.2 },
      { sessionId: "cs_ro", action: "move", nx: 0.3, ny: 0.4 },
      { sessionId: "cs_ro", action: "batch", steps: [{ op: "wait", ms: 10 }] },
      { sessionId: "cs_ro", action: "annotate", annotations: [{ id: "a", kind: "circle", nx: 0.1, ny: 0.1 }] },
      { sessionId: "cs_ro", action: "clear_annotations" },
      { sessionId: "cs_ro", action: "handoff_bg", reason: "transfer" },
    ];
    expect(mutatingSamples.length).toBe(COMPUTER_ACTION_KINDS.length - 1);

    for (const sample of mutatingSamples) {
      const blocked = await executeComputerAction(sample, {
        env,
        signal: new AbortController().signal,
        readOnly: true,
        postTelemetry: false,
      });
      expect(blocked.isError).toBe(true);
      expect(blocked.errorCode).toBe("read_only_denied");
    }
    expect(mock.requests).toHaveLength(0);

    // `inspect` is permitted via executeEngineTool even in permissionMode="read-only"
    const inspectRes = await executeEngineTool(
      "computer_action",
      { sessionId: "cs_ro", action: "inspect", screenshot: "none", maxElements: 100 },
      {
        cwd,
        env,
        mcpPool: new McpClientPool(),
        signal: new AbortController().signal,
        permissionMode: "read-only",
        postTelemetry: false,
      },
    );
    expect(inspectRes.isError).toBe(false);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.url).toBe(ComputerRoutes.inspect("cs_ro"));
  });

  it("dispatches all action routes accurately (AX act, batch, annotate, clear_annotations, handoff_bg, key/hotkey, drag, scroll, move)", async () => {
    const mock = await startMockHostServer();
    activeServers.push(mock);

    const sessionId = "cs_routes";
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_AGENT_TOKEN: "tok-routes" };
    const transport = createDirectComputerTransport({ baseUrl: mock.baseUrl, token: "tok-routes" });

    const calls: Array<{ args: Record<string, unknown>; expectedMethod: string; expectedPath: string }> = [
      {
        args: { sessionId, action: "click", token: "ax_btn_1" },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.act(sessionId),
      },
      {
        args: { sessionId, action: "double_click", nx: 0.25, ny: 0.75, geometryEpoch: 2 },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.input(sessionId),
      },
      {
        args: { sessionId, action: "right_click", nx: 0.4, ny: 0.4, geometryEpoch: 2 },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.input(sessionId),
      },
      {
        args: { sessionId, action: "move", nx: 0.1, ny: 0.9, geometryEpoch: 2 },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.input(sessionId),
      },
      {
        args: { sessionId, action: "drag", fromNx: 0.1, fromNy: 0.2, toNx: 0.8, toNy: 0.7, geometryEpoch: 2 },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.input(sessionId),
      },
      {
        args: { sessionId, action: "scroll", nx: 0.5, ny: 0.5, dx: 0, dy: -240, smooth: true, geometryEpoch: 2 },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.input(sessionId),
      },
      {
        args: { sessionId, action: "key", keys: ["meta", "k"] },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.input(sessionId),
      },
      {
        args: { sessionId, action: "batch", steps: [{ kind: "click", nx: 0.5, ny: 0.5 }] },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.batch(sessionId),
      },
      {
        args: {
          sessionId,
          action: "annotate",
          replace: true,
          annotations: [{ id: "ann_1", kind: "arrow", nx: 0.2, ny: 0.2, toNx: 0.5, toNy: 0.5, label: "Click here" }],
        },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.annotations(sessionId),
      },
      {
        args: { sessionId, action: "clear_annotations", ids: ["ann_1"], reason: "done" },
        expectedMethod: "DELETE",
        expectedPath: ComputerRoutes.annotations(sessionId),
      },
      {
        args: { sessionId, action: "handoff_bg", targetId: "win:42:99", reason: "long_running_qa" },
        expectedMethod: "POST",
        expectedPath: ComputerRoutes.modeTransfer(sessionId),
      },
    ];

    for (const [idx, item] of calls.entries()) {
      const res = await executeComputerAction(item.args, {
        env,
        signal: new AbortController().signal,
        directComputerTransport: transport,
        postTelemetry: false,
      });
      expect(res.isError).toBe(false);
      expect(mock.requests[idx]?.method).toBe(item.expectedMethod);
      expect(mock.requests[idx]?.url).toBe(item.expectedPath);
    }
  });

  it("meets non-inference step latency benchmark (< 50ms against local mock Host)", async () => {
    const mock = await startMockHostServer();
    activeServers.push(mock);

    mock.setHandler(() => ({
      status: 200,
      json: {
        status: "confirmed",
        observe: {
          frameSeq: 100,
          geometryEpoch: 1,
          width: 1024,
          height: 640,
          mimeType: "image/jpeg",
          frameBase64: TINY_JPEG_B64,
        },
      },
    }));

    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_AGENT_TOKEN: "tok-bench" };
    const transport = createDirectComputerTransport({ baseUrl: mock.baseUrl, token: "tok-bench" });

    // Warm up single TCP connection
    await executeComputerAction(
      { sessionId: "cs_bench", action: "click", nx: 0.5, ny: 0.5, observeAfter: { mode: "frame" } },
      { env, signal: new AbortController().signal, directComputerTransport: transport, postTelemetry: false },
    );

    const stepLatenciesMs: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = await executeComputerAction(
        {
          sessionId: "cs_bench",
          action: "click",
          nx: 0.1 + i * 0.05,
          ny: 0.5,
          observedFrameSeq: 100 + i,
          expectedGeometryEpoch: 1,
          observeAfter: { mode: "frame", maxEdge: 1024 },
        },
        { env, signal: new AbortController().signal, directComputerTransport: transport, postTelemetry: false },
      );
      const elapsed = performance.now() - t0;
      expect(res.isError).toBe(false);
      expect(res.images).toHaveLength(1);
      stepLatenciesMs.push(elapsed);
    }

    const avgMs = stepLatenciesMs.reduce((a, b) => a + b, 0) / stepLatenciesMs.length;
    const maxMs = Math.max(...stepLatenciesMs);
    expect(avgMs).toBeLessThan(50);
    expect(maxMs).toBeLessThan(50);
    // All 11 sequential requests (1 warmup + 10 benchmark steps) reuse the persistent keep-alive pool (<= 2 sockets).
    expect(mock.socketConnectionCount()).toBeLessThanOrEqual(2);
  });
});
