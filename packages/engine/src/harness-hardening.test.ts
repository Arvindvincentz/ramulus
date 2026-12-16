import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, libraryNativeHookEvent, type ResolvedAttachment } from "@ramulus/core";
import { McpClientPool } from "@ramulus/mcp-client";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  createEngineAdapter,
  DEFAULT_HOOK_TIMEOUT_SEC,
  EngineSessionStore,
  engineCapabilities,
  hookMatchesSessionStart,
  MAX_HOOK_TIMEOUT_SEC,
  resolveHookTimeoutMs,
  sanitizeMessageHistory,
  splitMessagesForCompaction,
} from "./index.ts";
import {
  estimateTurnCostUsd,
  inferModelEfforts,
  listProviderModels,
  sanitizeGeminiSchema,
  toAnthropicMessages,
  toGeminiContents,
  toOpenAiMessages,
} from "./providers.ts";
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  isSensitiveHostPath,
  stripSensitiveEnv,
  wrapSandboxedCommand,
} from "./sandbox.ts";
import { computePermissionGrant, executeEngineTool } from "./tools.ts";
import { runWebSearch } from "./web-tools.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const SAMPLE_SHA = "b".repeat(64);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function collectUntil(
  iter: AsyncIterator<AgentEvent>,
  predicate: (e: AgentEvent) => boolean,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  while (true) {
    const next = await iter.next();
    if (next.done) break;
    events.push(next.value);
    if (predicate(next.value)) break;
  }
  return events;
}

describe("@ramulus/engine deep harness hardening", () => {
  it.each([false, true])("handles ask_user replies and explicit skip (skip=%s)", async (skip) => {
    const dataDir = await makeTempDir("ramulus-ask-data-");
    const workspace = await makeTempDir("ramulus-ask-ws-");

    let step = 0;
    const seenMessages: Array<Array<{ role: string; content: unknown }>> = [];
    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      seenMessages.push(body.messages);
      step += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (step === 1) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_q1",
                      type: "function",
                      function: {
                        name: "ask_user",
                        arguments: JSON.stringify({
                          questions: [
                            {
                              id: "db",
                              header: "Database",
                              prompt: "Which database do you prefer?",
                              options: [{ label: "SQLite" }, { label: "PostgreSQL" }],
                            },
                          ],
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
        );
      } else {
        const lastTool = body.messages.at(-1);
        res.write(
          `data: ${JSON.stringify({
            choices: [
              { delta: { content: `Proceeding with ${String(lastTool?.content ?? "")}` }, finish_reason: "stop" },
            ],
          })}\n\n`,
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;

    const adapter = createEngineAdapter({
      dataDir,
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        },
      ],
    });
    expect(engineCapabilities.questions).toBe(true);
    expect(engineCapabilities.skillInjectionMode).toBe("builtin");

    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref

    await session.send({ text: "Set up persistence", mentions: [] });
    const qEvents = await collectUntil(iter, (e) => e.type === "question.requested");
    const qReq = qEvents.find((e) => e.type === "question.requested");
    expect(qReq?.type).toBe("question.requested");
    if (qReq?.type !== "question.requested") throw new Error("Expected question.requested");
    expect(qReq.questions[0]?.id).toBe("db");
    expect(qReq.questions[0]?.options.map((o) => o.label)).toEqual(["SQLite", "PostgreSQL"]);

    expect(qReq.skipPolicy).toBe("individual");
    await session.answer(
      qReq.requestId,
      skip ? { kind: "question", answers: null } : { kind: "question", answers: { db: ["SQLite"] } },
    );
    const rest = await collectUntil(iter, (e) => e.type === "turn.done");
    expect(rest.some((e) => e.type === "text.done" && e.text.includes(skip ? "skipped" : "SQLite"))).toBe(true);
  });

  it("closes dangling toolCalls on deny_stop / cancel so subsequent turns never send corrupt tool history", async () => {
    const dataDir = await makeTempDir("ramulus-cancel-data-");
    const workspace = await makeTempDir("ramulus-cancel-ws-");

    let reqNo = 0;
    const seenRequests: Array<Array<{ role: string; tool_call_id?: string; tool_calls?: Array<{ id: string }> }>> = [];
    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; tool_call_id?: string; tool_calls?: Array<{ id: string }> }>;
      };
      seenRequests.push(body.messages);
      reqNo += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (reqNo === 1) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc_a",
                      type: "function",
                      function: { name: "run_command", arguments: '{"command":"echo 1"}' },
                    },
                    {
                      index: 1,
                      id: "tc_b",
                      type: "function",
                      function: { name: "run_command", arguments: '{"command":"echo 2"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Recovered cleanly" }, finish_reason: "stop" }] })}\n\n`,
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;

    const adapter = createEngineAdapter({
      dataDir,
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "ask",
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next();

    await session.send({ text: "Run two commands", mentions: [] });
    const permEvents = await collectUntil(iter, (e) => e.type === "permission.requested");
    const perm = permEvents.find((e) => e.type === "permission.requested");
    if (perm?.type !== "permission.requested") throw new Error("Expected permission request");
    expect(perm.riskView?.actionKind).toBe("run_command");

    // Deny and stop on first command -> BOTH tc_a and tc_b must get closed tool results!
    await session.answer(perm.requestId, { kind: "permission", optionId: "deny_stop" });
    const done1 = await collectUntil(iter, (e) => e.type === "turn.done");
    expect(done1.at(-1)).toMatchObject({ type: "turn.done", status: "interrupted" });

    // Next turn MUST send tool messages matching both tc_a and tc_b before the new user prompt
    await session.send({ text: "Never mind, just answer", mentions: [] });
    const done2 = await collectUntil(iter, (e) => e.type === "turn.done");
    expect(done2.some((e) => e.type === "text.done" && e.text.includes("Recovered cleanly"))).toBe(true);

    const turn2Msgs = seenRequests[1] ?? [];
    const toolIds = turn2Msgs.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(toolIds).toEqual(["tc_a", "tc_b"]);
  });

  it("preserves tool-call pairing and lossless disk history across non-destructive compact() and fork(fromTurnIndex)", async () => {
    const dataDir = await makeTempDir("ramulus-compact-data-");
    const workspace = await makeTempDir("ramulus-compact-ws-");
    const store = new EngineSessionStore(dataDir);

    // Verify pure helpers never split inside assistant(toolCalls) -> tool pairs
    const split = splitMessagesForCompaction(
      [
        { role: "user", text: "turn 1", timestamp: 1, turnIndex: 1 },
        {
          role: "assistant",
          text: "",
          toolCalls: [{ id: "c1", name: "list_files", argumentsJson: "{}" }],
          timestamp: 2,
          turnIndex: 1,
        },
        { role: "tool", toolCallId: "c1", name: "list_files", content: "a.txt", timestamp: 3, turnIndex: 1 },
        { role: "assistant", text: "done 1", timestamp: 4, turnIndex: 1 },
        { role: "user", text: "turn 2", timestamp: 5, turnIndex: 2 },
        {
          role: "assistant",
          text: "",
          toolCalls: [
            { id: "c2", name: "read_file", argumentsJson: '{"path":"a.txt"}' },
            { id: "c3", name: "read_file", argumentsJson: '{"path":"b.txt"}' },
          ],
          timestamp: 6,
          turnIndex: 2,
        },
        { role: "tool", toolCallId: "c2", name: "read_file", content: "1: a", timestamp: 7, turnIndex: 2 },
        { role: "tool", toolCallId: "c3", name: "read_file", content: "1: b", timestamp: 8, turnIndex: 2 },
        { role: "assistant", text: "done 2", timestamp: 9, turnIndex: 2 },
        { role: "user", text: "turn 3", timestamp: 10, turnIndex: 3 },
        { role: "assistant", text: "done 3", timestamp: 11, turnIndex: 3 },
      ],
      1,
    );
    expect(split).not.toBeNull();
    expect(split?.keepRecent[0]?.role).toBe("user");
    expect(split?.keepRecent[0]?.role === "user" ? split.keepRecent[0].text : "").toBe("turn 3");

    // Verify sanitizeMessageHistory repairs dangling toolCalls and removes orphan tools
    const repaired = sanitizeMessageHistory([
      { role: "tool", toolCallId: "orphan", name: "read_file", content: "junk", timestamp: 1 },
      { role: "user", text: "hi", timestamp: 2 },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "tc_missing", name: "run_command", argumentsJson: '{"command":"ls"}' }],
        timestamp: 3,
      },
      { role: "user", text: "next", timestamp: 4 },
    ]);
    expect(repaired.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);

    // End-to-end non-destructive compact preserves full history + fork(fromTurnIndex: 1)
    let callNo = 0;
    const customFetch: typeof globalThis.fetch = async (_input, init) => {
      callNo += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
      const text = body.messages.some((m) => String(m.content).includes("User: Turn 1"))
        ? "Summary of Turn 1 and Turn 2."
        : `Reply #${callNo}`;
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const adapter = createEngineAdapter({
      dataDir,
      fetch: customFetch,
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next();

    for (const txt of ["Turn 1", "Turn 2", "Turn 3"]) {
      await session.send({ text: txt, mentions: [] });
      await collectUntil(iter, (e) => e.type === "turn.done");
    }

    await session.compact?.();
    const compactEvs = await collectUntil(iter, (e) => e.type === "context.compacted");
    expect(compactEvs[0]).toMatchObject({ type: "context.compacted", summary: "Summary of Turn 1 and Turn 2." });

    const ref = session.nativeRef()!;
    // Full lossless history is preserved on disk
    const history = await adapter.readNativeHistory?.(ref, workspace);
    expect(history?.map((t) => t.userText)).toEqual(["Turn 1", "Turn 2", "Turn 3"]);

    // Active loaded context starts with the compaction summary, while allMessages retains every turn
    const loaded = await store.load(ref.nativeId);
    expect(loaded?.messages[0]?.role).toBe("user");
    expect(loaded?.messages[0]?.role === "user" ? loaded.messages[0].text : "").toContain(
      "[Compacted context summary]",
    );
    expect(loaded?.allMessages.filter((m) => m.role === "user").length).toBe(3);

    // Forking at historical turn 1 still works after compaction!
    const forked = await adapter.fork?.(ref, {
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
      fromTurnIndex: 1,
    });
    const forkedHistory = await adapter.readNativeHistory?.(forked!.nativeRef()!, workspace);
    expect(forkedHistory?.map((t) => t.userText)).toEqual(["Turn 1"]);
    await forked?.close();
  });

  it("inspects built-in system prompt, skill catalog, and tool schemas from single source of truth, and supports single-turn manual compact + short-history rejection", async () => {
    const { inspectBuiltInSystemPrompt } = await import("./index.ts");
    const inspected = inspectBuiltInSystemPrompt({
      cwd: "/tmp/demo-repo",
      assistantMode: "coding",
      hasMcpServers: true,
      library: {
        skills: [
          {
            kind: "skill",
            name: "ramulus-core",
            description: "Core CLI contract",
            text: "# Core",
            source: "builtin",
          },
        ],
        subagents: [{ name: "researcher", description: "Read-only research worker", text: "Inspect files." }],
      },
    });
    expect(inspected.mode).toBe("coding");
    expect(inspected.basePromptText).toContain("/tmp/demo-repo");
    expect(inspected.skillCatalogText).toContain("ramulus-core");
    expect(inspected.subagentRolesText).toContain("researcher");
    expect(inspected.toolNames).toContain("read_file");
    expect(inspected.toolNames).toContain("load_skill");
    expect(inspected.toolNames).toContain("mcp_read_resource");
    expect(inspected.toolSchemasTokens).toBeGreaterThan(100);

    // Manual compact on empty / tiny history rejects with invalid_request; long single-turn history compacts and emits usage.
    const dataDir = await makeTempDir("ramulus-compact-single-data-");
    const workspace = await makeTempDir("ramulus-compact-single-ws-");
    let call = 0;
    const customFetch: typeof fetch = async () => {
      call += 1;
      const payload =
        call === 1
          ? "Short reply."
          : call === 2
            ? `Detailed analysis: ${"architecture details and verification notes. ".repeat(80)}`
            : "Compact summary of the detailed single-turn analysis.";
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: payload }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const adapter = createEngineAdapter({
      dataDir,
      fetch: customFetch,
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next();

    // 0-turn compact -> invalid_request
    await expect(session.compact?.()).rejects.toMatchObject({ code: "invalid_request" });

    // Tiny 1-turn conversation -> still too short, rejects honestly
    await session.send({ text: "hi", mentions: [] });
    await collectUntil(iter, (e) => e.type === "turn.done");
    await expect(session.compact?.()).rejects.toMatchObject({ code: "invalid_request" });

    // Long 2nd turn -> compacts cleanly, emits context.compacted THEN usage(scope:'context')
    await session.send({ text: "Give a long analysis", mentions: [] });
    await collectUntil(iter, (e) => e.type === "turn.done");
    await session.compact?.("keep architecture");
    const ev1 = (await iter.next()).value;
    const ev2 = (await iter.next()).value;
    expect(ev1).toMatchObject({
      type: "context.compacted",
      summary: "Compact summary of the detailed single-turn analysis.",
    });
    expect(ev2).toMatchObject({ type: "usage", scope: "context" });
  });

  it("flushes tail steer() input received during final text streaming instead of silently dropping it", async () => {
    const dataDir = await makeTempDir("ramulus-steer-data-");
    const workspace = await makeTempDir("ramulus-steer-ws-");

    let reqNo = 0;
    const releaseBox: { fn: (() => void) | null } = { fn: null };
    let notifyFirstStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      notifyFirstStarted = r;
    });

    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Array<{ content: string }> };
      reqNo += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (reqNo === 1) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "First reply" }, finish_reason: "stop" }] })}\n\n`,
        );
        notifyFirstStarted();
        await new Promise<void>((r) => {
          releaseBox.fn = r;
        });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      const sawSteer = body.messages.some((m) => String(m.content).includes("Also add footer"));
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: sawSteer ? "Handled steered footer" : "Missed steer" }, finish_reason: "stop" }] })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;

    const adapter = createEngineAdapter({
      dataDir,
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next();

    await session.send({ text: "Write intro", mentions: [] });
    await startedPromise;
    await session.steer?.({ text: "Also add footer", mentions: [] });
    releaseBox.fn?.();

    const events = await collectUntil(iter, (e) => e.type === "turn.done");
    expect(events.some((e) => e.type === "text.done" && e.text.includes("Handled steered footer"))).toBe(true);
    expect(reqNo).toBe(2);
  });

  it("fixes edit_file $ replacement corruption, rejects ambiguous edits, and supports atomic multi-edits, glob/delete/move/read_image/read_attachment_section", async () => {
    const workspace = await makeTempDir("ramulus-tools-ws-");
    const mcpPool = new McpClientPool();
    const signal = new AbortController().signal;
    const mutated: string[] = [];

    const opts = {
      cwd: workspace,
      env: process.env,
      mcpPool,
      signal,
      permissionMode: "auto" as const,
      onBeforeMutateFile: (absPath: string) => {
        mutated.push(absPath);
      },
    };

    // 1. edit_file preserves $&, $$, $1 verbatim (no String.prototype.replace pattern expansion!)
    await writeFile(join(workspace, "code.ts"), 'const a = "PLACEHOLDER";\nconst b = "OTHER";\n', "utf8");
    const specialEdit = await executeEngineTool(
      "edit_file",
      { path: "code.ts", old_text: '"PLACEHOLDER"', new_text: '"$& $$ $1 $\' $`"' },
      opts,
    );
    expect(specialEdit.isError).toBe(false);
    expect(await readFile(join(workspace, "code.ts"), "utf8")).toContain('const a = "$& $$ $1 $\' $`";');

    // 2. Ambiguous edit rejected unless replace_all: true
    await writeFile(join(workspace, "dup.txt"), "foo\nbar\nfoo\n", "utf8");
    const ambig = await executeEngineTool("edit_file", { path: "dup.txt", old_text: "foo", new_text: "baz" }, opts);
    expect(ambig.isError).toBe(true);
    expect(ambig.output).toMatch(/Ambiguous edit/i);
    await writeFile(join(workspace, "multi.txt"), "foo\nbar\n".repeat(11));
    const multi = await executeEngineTool(
      "edit_file",
      { path: "multi.txt", old_text: "foo\nbar", new_text: "$&" },
      opts,
    );
    expect(multi.output).toContain("11 locations (lines 1, 3, 5, 7, 9, 11, 13, 15)");
    await executeEngineTool(
      "edit_file",
      { path: "multi.txt", old_text: "foo\nbar", new_text: "$&", replace_all: true },
      opts,
    );
    expect(await readFile(join(workspace, "multi.txt"), "utf8")).toBe("$&\n".repeat(11));

    const replaceAll = await executeEngineTool(
      "edit_file",
      { path: "dup.txt", old_text: "foo", new_text: "baz", replace_all: true },
      opts,
    );
    expect(replaceAll.isError).toBe(false);
    expect(await readFile(join(workspace, "dup.txt"), "utf8")).toBe("baz\nbar\nbaz\n");

    // 3. Atomic multi-edit fails without partial write if second edit misses
    const atomicFail = await executeEngineTool(
      "edit_file",
      {
        path: "dup.txt",
        edits: [
          { old_text: "bar", new_text: "qux" },
          { old_text: "DOES_NOT_EXIST", new_text: "nope" },
        ],
      },
      opts,
    );
    expect(atomicFail.isError).toBe(true);
    expect(await readFile(join(workspace, "dup.txt"), "utf8")).toBe("baz\nbar\nbaz\n");

    // 4. glob_files + regex grep_search
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(workspace, "src", "alpha.ts"), "export const ALPHA_123 = true;\n", "utf8");
    const globRes = await executeEngineTool("glob_files", { pattern: "**/*.ts" }, opts);
    expect(globRes.isError).toBe(false);
    expect(globRes.output).toContain("src/alpha.ts");

    const regexGrep = await executeEngineTool(
      "grep_search",
      { query: "alpha_\\d+", regex: true, case_sensitive: false, glob: "*.ts" },
      opts,
    );
    expect(regexGrep.isError).toBe(false);
    expect(regexGrep.output).toContain("ALPHA_123");

    // 5. read_file detects binary and reports truncation footers
    const pngPath = join(workspace, "chart.png");
    await writeFile(pngPath, Buffer.from(TINY_PNG_B64, "base64"));
    const binRead = await executeEngineTool("read_file", { path: "chart.png" }, opts);
    expect(binRead.isError).toBe(true);
    expect(binRead.output).toMatch(/binary.*read_image/i);

    const imgRead = await executeEngineTool("read_image", { path: "chart.png" }, opts);
    expect(imgRead.isError).toBe(false);
    expect(imgRead.images?.[0]?.mimeType).toBe("image/png");
    expect(imgRead.images?.[0]?.base64).toBe(TINY_PNG_B64);

    // 6. move_file & delete_file trigger onBeforeMutateFile checkpoint hook
    mutated.length = 0;
    const mvRes = await executeEngineTool("move_file", { source: "dup.txt", destination: "renamed.txt" }, opts);
    expect(mvRes.isError).toBe(false);
    expect(mutated).toEqual([join(workspace, "dup.txt"), join(workspace, "renamed.txt")]);

    mutated.length = 0;
    const delRes = await executeEngineTool("delete_file", { path: "renamed.txt" }, opts);
    expect(delRes.isError).toBe(false);
    expect(mutated).toEqual([join(workspace, "renamed.txt")]);

    // 7. read_attachment_section paginates & searches full extracted text without workspace escape
    const longAtt: ResolvedAttachment = {
      id: "att_report",
      kind: "file",
      name: "q4-report.pdf",
      mime: "application/pdf",
      size: 2048,
      sha256: SAMPLE_SHA,
      extractedText: `${"Intro text. ".repeat(500)}TARGET_REVENUE_999M${" Tail text.".repeat(500)}`,
    };
    const searchAtt = await executeEngineTool(
      "read_attachment_section",
      { attachment_id: "att_report", query: "TARGET_REVENUE_999M" },
      { ...opts, attachments: [longAtt] },
    );
    expect(searchAtt.isError).toBe(false);
    expect(searchAtt.output).toContain("TARGET_REVENUE_999M");

    const sliceAtt = await executeEngineTool(
      "read_attachment_section",
      { name: "q4-report.pdf", offset: 0, limit: 600 },
      { ...opts, attachments: [longAtt] },
    );
    expect(sliceAtt.isError).toBe(false);
    expect(sliceAtt.output).toContain("offset=600");
  });

  it("validates Anthropic prompt caching + thinking effort, Gemini multi-tool batching + thoughtSignature + schema sanitization, OpenAI efforts + cost + retry", async () => {
    // 1. Anthropic: prompt caching + thinking signature replay + role merging + tool images
    const antMsgs = toAnthropicMessages(
      [
        { role: "user", text: "Check image", timestamp: 1 },
        {
          role: "assistant",
          text: "",
          reasoning: "Thinking...",
          reasoningSignature: "sig_abc",
          toolCalls: [{ id: "tu_1", name: "read_image", argumentsJson: '{"path":"a.png"}' }],
          timestamp: 2,
        },
        {
          role: "tool",
          toolCallId: "tu_1",
          name: "read_image",
          content: "Loaded",
          images: [{ mimeType: "image/png", base64: TINY_PNG_B64 }],
          timestamp: 3,
        },
        { role: "user", text: "Steered note", timestamp: 4 },
      ],
      { enablePromptCache: true },
    );
    // tool_result and steered user message are merged into one user turn (alternating roles preserved!)
    expect(antMsgs).toHaveLength(3);
    expect(antMsgs[1]).toMatchObject({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Thinking...", signature: "sig_abc" },
        { type: "tool_use", id: "tu_1", name: "read_image", input: { path: "a.png" } },
      ],
    });
    const lastUserBlocks = (antMsgs[2] as { content: Array<Record<string, unknown>> }).content;
    expect(lastUserBlocks[0]?.type).toBe("tool_result");
    expect(Array.isArray(lastUserBlocks[0]?.content)).toBe(true);
    expect(lastUserBlocks.at(-1)?.cache_control).toEqual({ type: "ephemeral" });

    // 2. Gemini: multiple tool results merged into ONE user turn + thoughtSignature preserved + schema sanitized
    const gemContents = toGeminiContents([
      { role: "user", text: "Read two files", timestamp: 1 },
      {
        role: "assistant",
        text: "",
        toolCalls: [
          { id: "g1", name: "read_file", argumentsJson: '{"path":"a.ts"}', thoughtSignature: "gem_sig_1" },
          { id: "g2", name: "read_file", argumentsJson: '{"path":"b.ts"}' },
        ],
        timestamp: 2,
      },
      { role: "tool", toolCallId: "g1", name: "read_file", content: "A", timestamp: 3 },
      { role: "tool", toolCallId: "g2", name: "read_file", content: "B", timestamp: 4 },
    ]);
    expect(gemContents).toHaveLength(3);
    const modelParts = (gemContents[1] as { parts: Array<Record<string, unknown>> }).parts;
    expect(modelParts[0]?.thoughtSignature).toBe("gem_sig_1");
    const toolTurnParts = (gemContents[2] as { parts: Array<Record<string, unknown>> }).parts;
    expect(toolTurnParts).toHaveLength(2);
    expect(toolTurnParts[0]).toMatchObject({ functionResponse: { name: "read_file", response: { output: "A" } } });
    expect(toolTurnParts[1]).toMatchObject({ functionResponse: { name: "read_file", response: { output: "B" } } });

    const sanitized = sanitizeGeminiSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: ["string", "null"], default: "foo" },
        mode: { anyOf: [{ type: "string", const: "fast" }, { type: "null" }] },
      },
    });
    expect(sanitized.$schema).toBeUndefined();
    expect(sanitized.additionalProperties).toBeUndefined();
    expect((sanitized.properties as Record<string, Record<string, unknown>>).name).toEqual({
      type: "string",
      nullable: true,
    });
    expect((sanitized.properties as Record<string, Record<string, unknown>>).mode).toEqual({
      type: "string",
      enum: ["fast"],
      nullable: true,
    });

    // 3. OpenAI: tool images produce follow-up user turn & preserve reasoning_content on non-OpenAI gateways
    const oaiMsgs = toOpenAiMessages(
      "sys",
      [
        { role: "user", text: "inspect", timestamp: 1 },
        {
          role: "assistant",
          text: "",
          reasoning: "Need chart",
          toolCalls: [{ id: "c1", name: "read_image", argumentsJson: '{"path":"c.png"}' }],
          timestamp: 2,
        },
        {
          role: "tool",
          toolCallId: "c1",
          name: "read_image",
          content: "ok",
          images: [{ mimeType: "image/png", base64: TINY_PNG_B64 }],
          timestamp: 3,
        },
      ],
      { preserveReasoningContent: true },
    );
    expect(oaiMsgs[2]?.reasoning_content).toBe("Need chart");
    expect(oaiMsgs[4]?.role).toBe("user");
    expect(Array.isArray(oaiMsgs[4]?.content)).toBe(true);

    // 4. Reasoning effort catalog inference & cost estimation
    const models = await listProviderModels(
      {
        id: "magpie",
        provider: "openai",
        kind: "openai-compatible",
        label: "Magpie",
        source: "native_store",
        apiKey: "",
        baseUrl: "http://127.0.0.1:9999/v1",
        defaultModels: ["codex/gpt-6-luna", "plain-model"],
      },
      new AbortController().signal,
      async () => new Response("err", { status: 500 }),
    );
    expect(models[0]?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(models[1]?.efforts).toEqual([]);
    expect(estimateTurnCostUsd("claude-sonnet-4-5", { inputTokens: 1000, outputTokens: 500 })).toBeGreaterThan(0);
  });

  it("runs parallel read-only tools & parallel read-only subagents with usage rollup and granular session permissions", async () => {
    const dataDir = await makeTempDir("ramulus-par-data-");
    const workspace = await makeTempDir("ramulus-par-ws-");
    await writeFile(join(workspace, "a.txt"), "alpha", "utf8");
    await writeFile(join(workspace, "b.txt"), "beta", "utf8");

    // Verify granular permission grants never over-widen shell chains or outside-workspace writes
    expect(computePermissionGrant("run_command", { command: "git status" }, workspace)).toMatchObject({
      key: "cmd:git status",
    });
    expect(computePermissionGrant("run_command", { command: "git status && rm -rf /" }, workspace)).toBeNull();
    expect(computePermissionGrant("run_command", { command: "sudo rm -rf /tmp/x" }, workspace)).toBeNull();
    expect(computePermissionGrant("write_file", { path: "inside.txt" }, workspace)?.key).toBe(
      "tool:write_file:workspace",
    );
    expect(computePermissionGrant("write_file", { path: "/tmp/outside.txt" }, workspace)?.key).not.toBe(
      "tool:write_file:workspace",
    );

    // Parallel subagents test + read-only tool scoping + usage rollup
    let subagentInFlight = 0;
    let maxSubagentConcurrency = 0;
    const seenChildTools: string[][] = [];

    const customFetch: typeof globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
        tools?: Array<{ function: { name: string } }>;
      };
      const sys = body.messages[0]?.content ?? "";
      const isChild = sys.includes("delegated native subagent");

      if (isChild) {
        seenChildTools.push((body.tools ?? []).map((t) => t.function.name));
        subagentInFlight += 1;
        maxSubagentConcurrency = Math.max(maxSubagentConcurrency, subagentInFlight);
        await new Promise((r) => setTimeout(r, 40));
        subagentInFlight -= 1;
        return new Response(
          [
            `data: ${JSON.stringify({ choices: [{ delta: { content: "Subagent finding ok" }, finish_reason: "stop" }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 55, completion_tokens: 15 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      const hasToolRes = body.messages.some((m) => m.role === "tool");
      if (!hasToolRes) {
        return new Response(
          [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "sub_1",
                        type: "function",
                        function: {
                          name: "spawn_subagent",
                          arguments: JSON.stringify({ title: "Sub 1", role: "researcher", prompt: "Inspect a.txt" }),
                        },
                      },
                      {
                        index: 1,
                        id: "sub_2",
                        type: "function",
                        function: {
                          name: "spawn_subagent",
                          arguments: JSON.stringify({ title: "Sub 2", role: "reviewer", prompt: "Inspect b.txt" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Merged both subagents" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const adapter = createEngineAdapter({
      dataDir,
      fetch: customFetch,
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next();

    await session.send({ text: "Research in parallel", mentions: [] });
    const events = await collectUntil(iter, (e) => e.type === "turn.done");

    expect(maxSubagentConcurrency).toBe(2);
    expect(seenChildTools).toHaveLength(2);
    // researcher / reviewer roles automatically run read-only (no write_file or run_command!)
    for (const toolNames of seenChildTools) {
      expect(toolNames).toContain("read_file");
      expect(toolNames).not.toContain("write_file");
      expect(toolNames).not.toContain("run_command");
    }
    // Child usage rolled up to parent usage events
    expect(events.some((e) => e.type === "usage" && e.inputTokens === 55)).toBe(true);
    expect(events.filter((e) => e.type === "subagent.done" && e.status === "completed")).toHaveLength(2);
  });

  it("executes Library Hooks (before-tool block + after-tool note), progressive Skills (load_skill), and cascades web_search fallback", async () => {
    expect(libraryNativeHookEvent("ramulus", "before-tool")).toBe("PreToolUse");
    expect(libraryNativeHookEvent("ramulus", "after-tool")).toBe("PostToolUse");
    expect(libraryNativeHookEvent("ramulus", "session-start")).toBe("SessionStart");

    const dataDir = await makeTempDir("ramulus-hooks-skills-data-");
    const workspace = await makeTempDir("ramulus-hooks-skills-ws-");
    await writeFile(join(workspace, "AGENTS.md"), "Always follow strict repo guidelines.", "utf8");

    const skills = [
      {
        kind: "skill" as const,
        name: "alpha-skill",
        description: "Alpha workflow",
        text: "Full alpha body instructions",
        references: { "guide.md": "Deep reference guide content" },
      },
      { kind: "skill" as const, name: "beta-skill", description: "Beta workflow", text: "Beta body" },
      { kind: "skill" as const, name: "gamma-skill", description: "Gamma workflow", text: "Gamma body" },
      { kind: "skill" as const, name: "delta-skill", description: "Delta workflow", text: "Delta body" },
    ];

    const prompt = buildSystemPrompt({
      cwd: workspace,
      model: null,
      effort: null,
      permissionMode: "auto",
      assistantMode: "coding",
      library: {
        instructions: "",
        guidanceScenario: "default",
        skills,
        servers: [],
        hooks: [],
        directory: dataDir,
      },
    });
    // Progressive disclosure (>3 skills): catalog listed without dumping full body, plus AGENTS.md auto-loaded
    expect(prompt).toContain("load_skill");
    expect(prompt).not.toContain("Full alpha body instructions");
    expect(prompt).toContain("Always follow strict repo guidelines.");

    // Hook blocking before-tool + load_skill on demand
    let step = 0;
    const customFetch: typeof globalThis.fetch = async (_input, init) => {
      step += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
      if (step === 1) {
        return new Response(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "c_skill",
                      type: "function",
                      function: { name: "load_skill", arguments: '{"name":"alpha-skill","reference":"guide.md"}' },
                    },
                    {
                      index: 1,
                      id: "c_blocked",
                      type: "function",
                      function: { name: "write_file", arguments: '{"path":"forbidden.txt","content":"nope"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      const toolTexts = body.messages
        .filter((m) => m.role === "tool")
        .map((m) => m.content)
        .join(" || ");
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: toolTexts }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const adapter = createEngineAdapter({
      dataDir,
      fetch: customFetch,
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
      library: {
        instructions: "",
        guidanceScenario: "default",
        skills,
        servers: [],
        hooks: [
          {
            id: "hk_block_write",
            hook: {
              kind: "hook",
              name: "guard-write",
              event: "before-tool",
              matcher: "Write",
              command: 'echo "Blocked by policy" >&2; exit 2',
              timeout: 10,
            },
          },
        ],
        directory: dataDir,
      },
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next();

    await session.send({ text: "Check skill and write", mentions: [] });
    const evs = await collectUntil(iter, (e) => e.type === "turn.done");
    const finalDone = evs.find((e) => e.type === "text.done");
    expect(finalDone?.type === "text.done" ? finalDone.text : "").toContain("Deep reference guide content");
    expect(finalDone?.type === "text.done" ? finalDone.text : "").toContain("Blocked by policy");

    // Web search cascades from failing Tavily -> DuckDuckGo fallback
    const ddgHtml =
      '<a class="result__a" href="https://example.org/fallback">Fallback Hit</a><a class="result__snippet">Recovered via DDG.</a>';
    const searchRes = await runWebSearch("cascade test", {
      env: { TAVILY_API_KEY: "tvly-exhausted" },
      signal: new AbortController().signal,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("api.tavily.com")) return new Response("quota exceeded", { status: 429 });
        return new Response(ddgHtml, { status: 200, headers: { "content-type": "text/html" } });
      },
    });
    expect(searchRes.provider).toBe("duckduckgo");
    expect(searchRes.results[0]?.title).toBe("Fallback Hit");
    expect(searchRes.fallbackNote).toMatch(/Tavily HTTP 429/i);
  });

  it("hardens sandbox env stripping, sensitive paths, network isolation, fail-closed requireSandbox, and compact image JSONL persistence", async () => {
    const fakeHome = await makeTempDir("ramulus-sb-hard-home-");
    const ws = await makeTempDir("ramulus-sb-hard-ws-");
    const dataDir = await makeTempDir("ramulus-img-jsonl-data-");

    // Expanded sensitive host paths & env stripping
    expect(isSensitiveHostPath(join(fakeHome, ".npmrc"), { HOME: fakeHome }, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".git-credentials"), { HOME: fakeHome }, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".docker", "config.json"), { HOME: fakeHome }, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".config", "gh", "hosts.yml"), { HOME: fakeHome }, "darwin")).toBe(true);

    const stripped = stripSensitiveEnv({
      PATH: "/usr/bin",
      RAMULUS_AGENT_TOKEN: "keep-me",
      GITHUB_TOKEN: "ghp_secret",
      DEEPSEEK_API_KEY: "ds_secret",
      CUSTOM_PROVIDER_SECRET_KEY: "custom_secret",
    });
    expect(stripped.RAMULUS_AGENT_TOKEN).toBe("keep-me");
    expect(stripped.GITHUB_TOKEN).toBeUndefined();
    expect(stripped.DEEPSEEK_API_KEY).toBeUndefined();
    expect(stripped.CUSTOM_PROVIDER_SECRET_KEY).toBeUndefined();

    // Network isolation flags
    const sbNoNet = buildSeatbeltProfile({ cwd: ws, env: { HOME: fakeHome }, allowNetwork: false });
    expect(sbNoNet).toContain("(deny network*)");
    const bwrapNoNet = buildBwrapArgs({
      command: "/bin/sh",
      args: ["-c", "echo 1"],
      cwd: ws,
      env: { HOME: fakeHome },
      allowNetwork: false,
    });
    expect(bwrapNoNet).toContain("--unshare-net");

    // Fail-closed requireSandbox rejects missing bwrap on Linux
    await expect(
      wrapSandboxedCommand({
        command: "/bin/sh",
        args: ["-c", "echo 1"],
        cwd: ws,
        env: { PATH: "", RAMULUS_ENGINE_REQUIRE_SANDBOX: "1" },
        permissionMode: "auto",
        platform: "linux",
      }),
    ).rejects.toThrow(/bwrap/i);

    // Compact JSONL persistence for large (> 256 KiB) image attachment: history reader NEVER skips the turn!
    const largeImgPath = join(ws, "big-screen.png");
    await writeFile(largeImgPath, Buffer.alloc(240 * 1024, 0x89));
    let seenImageBase64Len = 0;
    const adapter = createEngineAdapter({
      dataDir,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        const userContent = body.messages.find((m) => m.role === "user")?.content;
        if (Array.isArray(userContent)) {
          const imgPart = userContent.find((p: Record<string, unknown>) => p.type === "image_url") as
            | { image_url?: { url?: string } }
            | undefined;
          seenImageBase64Len = imgPart?.image_url?.url?.length ?? 0;
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Saw big screenshot" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspaceSafe(ws),
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next();

    await session.send({
      text: "Analyze this large screenshot",
      mentions: [],
      attachments: [
        {
          id: "att_big_img",
          kind: "image",
          name: "big-screen.png",
          mime: "image/png",
          size: 240 * 1024,
          sha256: SAMPLE_SHA,
          filePath: largeImgPath,
        },
      ],
    });
    await collectUntil(iter, (e) => e.type === "turn.done");
    expect(seenImageBase64Len).toBeGreaterThan(300_000);

    // History page MUST retain the user turn without triggering truncatedLargeFile!
    const page = await adapter.readNativeHistoryPage?.(session.nativeRef()!, ws, { limit: 10 });
    expect(page?.truncatedLargeFile).toBe(false);
    expect(page?.turns[0]?.userText).toBe("Analyze this large screenshot");
  });

  it("verifies Anthropic thinking signature + prompt caching, Gemini thoughtSignature + multi-tool SSE, retry on 503, idle timeout, malformed tool JSON self-correction, streaming run_command, and crash-safe load", async () => {
    const dataDir = await makeTempDir("ramulus-proto-e2e-data-");
    const workspace = await makeTempDir("ramulus-proto-e2e-ws-");
    await writeFile(join(workspace, "hello.txt"), "world", "utf8");

    // 1. Anthropic end-to-end: effort -> thinking + cache_control + signature_delta replay + costUsd
    const antBodies: Array<Record<string, unknown>> = [];
    let antCall = 0;
    const antFetch: typeof globalThis.fetch = async (_input, init) => {
      antCall += 1;
      antBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (antCall === 1) {
        // First request fails with transient 503 -> must auto-retry!
        return new Response("overloaded", { status: 503 });
      }
      if (antCall === 2) {
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Inspecting file" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_part_1" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "_part_2" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_badjson", name: "read_file" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{invalid json" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } })}\n\n`,
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 120 } } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Corrected after parse error." } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } })}\n\n`,
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const antAdapter = createEngineAdapter({
      dataDir,
      fetch: antFetch,
      resolveProviders: async () => [
        {
          id: "ant",
          provider: "anthropic",
          kind: "anthropic",
          label: "Anthropic",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://api.anthropic.com",
        },
      ],
    });
    const antSession = await antAdapter.start({
      cwd: workspace,
      model: "ant/claude-sonnet-4-5",
      effort: "medium",
      permissionMode: "auto",
    });
    cleanups.push(() => antSession.close());
    const antIter = antSession.events()[Symbol.asyncIterator]();
    await antIter.next();

    await antSession.send({ text: "Check hello.txt", mentions: [] });
    const antEvents = await collectUntil(antIter, (e) => e.type === "turn.done");
    expect(antCall).toBe(3); // 1 (503) + 1 retry (tool_use) + 1 (final)
    expect(antBodies[1]?.thinking).toEqual({ type: "enabled", budget_tokens: 8192 });
    expect(Array.isArray(antBodies[1]?.system)).toBe(true);
    const antTools = antBodies[1]?.tools as Array<Record<string, unknown>>;
    expect(antTools.at(-1)?.cache_control).toEqual({ type: "ephemeral" });

    // Step 2 replayed thinking block with combined signature AND sent JSON parse error tool_result!
    const step2Msgs = antBodies[2]?.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(step2Msgs[1]?.content[0]).toEqual({
      type: "thinking",
      thinking: "Inspecting file",
      signature: "sig_part_1_part_2",
    });
    expect(String(step2Msgs[2]?.content[0]?.content ?? "")).toMatch(/Invalid JSON arguments/i);
    expect(antEvents.some((e) => e.type === "usage" && typeof e.costUsd === "number" && e.costUsd > 0)).toBe(true);

    // 2. Streaming run_command emits tool.updated deltas
    const deltas: string[] = [];
    const cmdRes = await executeEngineTool(
      "run_command",
      { command: 'printf "line1\\n"; sleep 0.05; printf "line2\\n"', timeout_sec: 15 },
      {
        cwd: workspace,
        env: process.env,
        mcpPool: new McpClientPool(),
        signal: new AbortController().signal,
        permissionMode: "auto",
        onOutputDelta: async (d) => {
          await new Promise((resolve) => setImmediate(resolve));
          deltas.push(d);
        },
      },
    );
    expect(cmdRes.isError).toBe(false);
    expect(deltas.join("")).toContain("line1");
    expect(deltas.join("")).toContain("line2");

    // 3. Crash-safe store.load() survives partial corrupt trailing line & atomic rewrite preserves metadata
    const store = new EngineSessionStore(dataDir);
    await store.create("eng-crash-safe", workspace);
    await store.append("eng-crash-safe", { role: "user", text: "Good line", timestamp: 1000, turnIndex: 1 });
    await writeFile(
      join(dataDir, "engine-sessions", "eng-crash-safe.jsonl"),
      `${await readFile(join(dataDir, "engine-sessions", "eng-crash-safe.jsonl"), "utf8")}{"type":"msg","broken`,
      "utf8",
    );
    const recovered = await store.load("eng-crash-safe");
    expect(recovered?.messages).toHaveLength(1);
    expect(recovered?.messages[0]?.role === "user" ? recovered.messages[0].text : "").toBe("Good line");

    const origCreatedAt = recovered!.header.createdAt;
    await store.rewrite("eng-crash-safe", workspace, recovered!.messages, { title: "Preserved Title" });
    await store.rewrite("eng-crash-safe", workspace, recovered!.messages);
    const afterRewrite = await store.load("eng-crash-safe");
    expect(afterRewrite?.header.createdAt).toBe(origCreatedAt);
    expect(afterRewrite?.header.title).toBe("Preserved Title");
  });

  it("handles resilient degraded MCP startup, multimodal MCP images, MCP resources, and SSE idle stall timeout", async () => {
    const dataDir = await makeTempDir("ramulus-mcp-resilient-data-");
    const workspace = await makeTempDir("ramulus-mcp-resilient-ws-");

    // Spin up a mock Streamable HTTP MCP server returning serverInfo.instructions, a resource, and an image tool result
    const mcpServer: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.method === "initialize") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              serverInfo: { name: "mock-mcp", version: "1.0.0" },
              instructions: "Always check mock-mcp docs first.",
              capabilities: { tools: {}, resources: {} },
            },
          }),
        );
        return;
      }
      if (body.method === "tools/list") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "snap", description: "Capture screenshot", inputSchema: { type: "object", properties: {} } },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === "tools/call") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [
                { type: "text", text: "Captured viewport." },
                { type: "image", mimeType: "image/png", data: TINY_PNG_B64 },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === "resources/list") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { resources: [{ uri: "memo://status", name: "status", mimeType: "text/plain" }] },
          }),
        );
        return;
      }
      if (body.method === "resources/read") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { contents: [{ type: "text", text: "ALL_SYSTEMS_GREEN" }] },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
    });
    await new Promise<void>((r) => mcpServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => mcpServer.close(() => r())));
    const mcpPort = (mcpServer.address() as { port: number }).port;

    let step = 0;
    const capturedBodies: Array<Record<string, unknown>> = [];
    const adapter = createEngineAdapter({
      dataDir,
      streamIdleTimeoutMs: 120,
      maxRetries: 0,
      fetch: async (_input, init) => {
        step += 1;
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        if (step === 1) {
          return new Response(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "mc_1",
                        type: "function",
                        function: { name: "mcp__healthy__snap", arguments: "{}" },
                      },
                      {
                        index: 1,
                        id: "mc_2",
                        type: "function",
                        function: {
                          name: "mcp_read_resource",
                          arguments: '{"server":"healthy","uri":"memo://status"}',
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Saw MCP image and resource" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });

    // Session MUST open even though `broken` MCP server fails to connect!
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "full",
      library: {
        instructions: "",
        guidanceScenario: "default",
        skills: [],
        hooks: [],
        directory: dataDir,
        servers: [
          {
            name: "broken",
            server: {
              transport: "http",
              url: "http://127.0.0.1:1/unreachable",
              bearerTokenEnv: null,
              startupTimeoutSec: 1,
            },
          },
          {
            name: "healthy",
            server: { transport: "http", url: `http://127.0.0.1:${mcpPort}/mcp`, bearerTokenEnv: null },
          },
        ],
      },
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next();

    await session.send({ text: "Take screenshot and read resource", mentions: [] });
    await collectUntil(iter, (e) => e.type === "turn.done");

    const sysPrompt = String((capturedBodies[0]?.messages as Array<{ content: string }>)?.[0]?.content ?? "");
    expect(sysPrompt).toContain("Always check mock-mcp docs first.");
    expect(sysPrompt).toContain("broken");

    const step2Msgs = capturedBodies[1]?.messages as Array<{ role: string; content: unknown }>;
    // OpenAI adapter received the MCP image via follow-up multimodal user message AND the resource text!
    expect(JSON.stringify(step2Msgs)).toContain("ALL_SYSTEMS_GREEN");
    expect(JSON.stringify(step2Msgs)).toContain(TINY_PNG_B64);
  });

  it("enforces before-tool and after-tool Library Hooks symmetrically inside subagents and isolates subagent usage from parent context gauge", async () => {
    const dataDir = await makeTempDir("ramulus-sub-hooks-data-");
    const workspace = await makeTempDir("ramulus-sub-hooks-ws-");
    await writeFile(join(workspace, "allowed.txt"), "safe content", "utf8");

    const childSeenTools: string[] = [];
    const customFetch: typeof globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages[0]?.content ?? "";
      const isChild = sys.includes("delegated native subagent");

      if (isChild) {
        const toolResults = body.messages.filter((m) => m.role === "tool").map((m) => m.content);
        if (toolResults.length === 0) {
          // Child step 1: attempt one blocked write_file and one allowed read_file
          return new Response(
            [
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "sub_tc_write",
                          type: "function",
                          function: {
                            name: "write_file",
                            arguments: JSON.stringify({ path: "secret.txt", content: "blocked" }),
                          },
                        },
                        {
                          index: 1,
                          id: "sub_tc_read",
                          type: "function",
                          function: {
                            name: "read_file",
                            arguments: JSON.stringify({ path: "allowed.txt" }),
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 77, completion_tokens: 22 } })}\n\n`,
              "data: [DONE]\n\n",
            ].join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        childSeenTools.push(...toolResults);
        return new Response(
          [
            `data: ${JSON.stringify({ choices: [{ delta: { content: toolResults.join(" || ") }, finish_reason: "stop" }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 99, completion_tokens: 11 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      const hasToolRes = body.messages.some((m) => m.role === "tool");
      if (!hasToolRes) {
        // Parent step 1: report 12,000 parent input tokens and spawn a non-readonly subagent on a different model
        return new Response(
          [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "sub_hook_1",
                        type: "function",
                        function: {
                          name: "spawn_subagent",
                          arguments: JSON.stringify({
                            title: "Worker",
                            role: "implementer",
                            read_only: false,
                            model: "mock/gemini-2.5-pro",
                            prompt: "Write secret.txt and read allowed.txt.",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12_000, completion_tokens: 150 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      return new Response(
        [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Parent finished." }, finish_reason: "stop" }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12_500, completion_tokens: 80 } })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const adapter = createEngineAdapter({
      dataDir,
      fetch: customFetch,
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/claude-sonnet-4-5",
      effort: null,
      permissionMode: "auto",
      library: {
        directory: dataDir,
        instructions: "",
        guidanceScenario: "default",
        skills: [],
        servers: [],
        hooks: [
          {
            id: "hk_sub_block_write",
            hook: {
              kind: "hook",
              name: "sub-guard-write",
              event: "before-tool",
              matcher: "Write",
              command: 'echo "Subagent write blocked" >&2; exit 2',
              timeout: 10,
            },
          },
          {
            id: "hk_sub_after_read",
            hook: {
              kind: "hook",
              name: "sub-audit-read",
              event: "after-tool",
              matcher: "Read",
              command: 'echo "SUBAGENT_AFTER_HOOK_NOTE"',
              timeout: 10,
            },
          },
        ],
      },
    });
    cleanups.push(() => session.close());

    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref
    await session.send({ text: "Run subagent with hooks", mentions: [] });
    const events = await collectUntil(iter, (e) => e.type === "turn.done");

    // 1. Subagent write_file was blocked by before-tool hook (file never created on disk)
    await expect(readFile(join(workspace, "secret.txt"), "utf8")).rejects.toThrow();
    const blockedDone = events.find(
      (e): e is Extract<AgentEvent, { type: "tool.done" }> =>
        e.type === "tool.done" && e.callId === "sub_tc_write" && e.subagentId === "sub_hook_1",
    );
    expect(blockedDone?.status).toBe("failed");
    expect(blockedDone?.output).toContain("Subagent write blocked");

    // 2. Subagent read_file executed and received after-tool hook note in both tool.done and child LLM history
    const readDone = events.find(
      (e): e is Extract<AgentEvent, { type: "tool.done" }> =>
        e.type === "tool.done" && e.callId === "sub_tc_read" && e.subagentId === "sub_hook_1",
    );
    expect(readDone?.status).toBe("completed");
    expect(readDone?.output).toContain("safe content");
    expect(readDone?.output).toContain("[Hook sub-audit-read] SUBAGENT_AFTER_HOOK_NOTE");
    expect(childSeenTools.join("\n")).toContain("Subagent write blocked");
    expect(childSeenTools.join("\n")).toContain("SUBAGENT_AFTER_HOOK_NOTE");

    // 3. Subagent usage events use scope: "turn" with parent contextTokens preserved and contextWindow: null
    const usageEvents = events.filter((e): e is Extract<AgentEvent, { type: "usage" }> => e.type === "usage");
    const childUsage = usageEvents.filter((u) => u.inputTokens === 77 || u.inputTokens === 99);
    expect(childUsage).toHaveLength(2);
    for (const cu of childUsage) {
      expect(cu.scope).toBe("turn");
      expect(cu.contextTokens).toBe(12_000);
      expect(cu.contextWindow).toBeNull();
    }
    const parentFinalUsage = usageEvents.find((u) => u.inputTokens === 12_500);
    expect(parentFinalUsage?.scope).toBeUndefined();
    expect(parentFinalUsage?.contextWindow).toBe(200_000);
  });

  it("exposes xhigh/max thinking efforts for Anthropic and Gemini models and passes run_python code to classifyApprovalRisk", async () => {
    // 1. Thinking effort inference matches anthropicThinkingBudget & geminiThinkingBudget
    expect(inferModelEfforts("anthropic", "claude-sonnet-4-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(inferModelEfforts("anthropic", "claude-3-haiku")).toEqual([]);
    expect(inferModelEfforts("gemini", "gemini-2.5-pro")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(inferModelEfforts("gemini", "gemini-2.0-flash")).toEqual([]);
    expect(inferModelEfforts("openai-compatible", "codex/gpt-6-luna")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(inferModelEfforts("openai-compatible", "codex/gpt-6.1-terra")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(inferModelEfforts("openai-compatible", "gpt-5")).toEqual(["low", "medium", "high"]);

    const antModels = await listProviderModels(
      {
        id: "ant",
        provider: "anthropic",
        kind: "anthropic",
        label: "Anthropic",
        source: "host_vault",
        apiKey: "k",
        baseUrl: "https://api.anthropic.com",
        defaultModels: ["claude-opus-4-1"],
      },
      new AbortController().signal,
      async () => new Response("not found", { status: 404 }),
    );
    expect(antModels[0]?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);

    const gemModels = await listProviderModels(
      {
        id: "gem",
        provider: "google",
        kind: "gemini",
        label: "Gemini",
        source: "host_vault",
        apiKey: "k",
        baseUrl: "https://generativelanguage.googleapis.com",
        defaultModels: ["gemini-2.5-pro"],
      },
      new AbortController().signal,
      async () => new Response("not found", { status: 404 }),
    );
    expect(gemModels[0]?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);

    // 2. run_python approval risk classification evaluates the Python code
    const dataDir = await makeTempDir("ramulus-py-risk-data-");
    const workspace = await makeTempDir("ramulus-py-risk-ws-");
    let step = 0;
    const adapter = createEngineAdapter({
      dataDir,
      fetch: async () => {
        step += 1;
        if (step === 1) {
          return new Response(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "py_danger",
                        type: "function",
                        function: {
                          name: "run_python",
                          arguments: JSON.stringify({ code: 'import os\nos.system("rm -rf /tmp/demo")' }),
                        },
                      },
                      {
                        index: 1,
                        id: "py_safe",
                        type: "function",
                        function: {
                          name: "run_python",
                          arguments: JSON.stringify({ code: "print(2 + 2)" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());

    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref
    await session.send({ text: "Run two python snippets", mentions: [] });

    const perm1Evs = await collectUntil(iter, (e) => e.type === "permission.requested");
    const perm1 = perm1Evs.find((e) => e.type === "permission.requested");
    if (perm1?.type !== "permission.requested") throw new Error("Expected dangerous run_python permission");
    expect(perm1.riskView?.riskTier).toBe("high_risk");
    expect(perm1.riskView?.actionKind).toBe("run_command");
    expect(perm1.riskView?.command).toContain("rm -rf /tmp/demo");
    await session.answer(perm1.requestId, { kind: "permission", optionId: "deny" });

    const perm2Evs = await collectUntil(iter, (e) => e.type === "permission.requested");
    const perm2 = perm2Evs.find((e) => e.type === "permission.requested");
    if (perm2?.type !== "permission.requested") throw new Error("Expected safe run_python permission");
    expect(perm2.riskView?.riskTier).toBe("execute");
    expect(perm2.riskView?.actionKind).toBe("run_command");
    expect(perm2.riskView?.command).toBe("print(2 + 2)");
    await session.answer(perm2.requestId, { kind: "permission", optionId: "deny" });
    await collectUntil(iter, (e) => e.type === "turn.done");
  });

  it("honors session-start matchers across startup/resume/fork and respects the 3600s hook timeout cap", async () => {
    // 1. Timeout cap matches @ramulus/core schema (1..3600s, default 30s)
    expect(DEFAULT_HOOK_TIMEOUT_SEC).toBe(30);
    expect(MAX_HOOK_TIMEOUT_SEC).toBe(3_600);
    expect(resolveHookTimeoutMs(undefined)).toBe(30_000);
    expect(resolveHookTimeoutMs(0)).toBe(1_000);
    expect(resolveHookTimeoutMs(15)).toBe(15_000);
    expect(resolveHookTimeoutMs(600)).toBe(600_000);
    expect(resolveHookTimeoutMs(3_600)).toBe(3_600_000);
    expect(resolveHookTimeoutMs(9_999)).toBe(3_600_000);

    // 2. Matcher unit assertions
    expect(hookMatchesSessionStart("", "startup")).toBe(true);
    expect(hookMatchesSessionStart("*", "resume")).toBe(true);
    expect(hookMatchesSessionStart("startup", "startup")).toBe(true);
    expect(hookMatchesSessionStart("startup", "resume")).toBe(false);
    expect(hookMatchesSessionStart("resume|fork", "fork")).toBe(true);
    expect(hookMatchesSessionStart("resume, compact", "startup")).toBe(false);

    // 3. End-to-end session-start matcher filtering across start(), resume(), and fork()
    const dataDir = await makeTempDir("ramulus-sess-hook-data-");
    const workspace = await makeTempDir("ramulus-sess-hook-ws-");
    const capturedSystemPrompts: string[] = [];

    const adapter = createEngineAdapter({
      dataDir,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
        capturedSystemPrompts.push(String(body.messages[0]?.content ?? ""));
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
      resolveProviders: async () => [
        {
          id: "mock",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock",
          source: "host_vault",
          apiKey: "k",
          baseUrl: "https://mock.local/v1",
        },
      ],
    });

    const library = {
      directory: dataDir,
      instructions: "",
      guidanceScenario: "default" as const,
      skills: [],
      servers: [],
      hooks: [
        {
          id: "hk_start_only",
          hook: {
            kind: "hook" as const,
            name: "only-startup",
            event: "session-start" as const,
            matcher: "startup",
            command: 'echo "STARTUP_MARKER"',
            timeout: 600,
          },
        },
        {
          id: "hk_resume_only",
          hook: {
            kind: "hook" as const,
            name: "only-resume",
            event: "session-start" as const,
            matcher: "resume",
            command: 'echo "RESUME_MARKER"',
            timeout: 600,
          },
        },
        {
          id: "hk_fork_only",
          hook: {
            kind: "hook" as const,
            name: "only-fork",
            event: "session-start" as const,
            matcher: "fork",
            command: 'echo "FORK_MARKER"',
            timeout: 600,
          },
        },
        {
          id: "hk_all_starts",
          hook: {
            kind: "hook" as const,
            name: "any-start",
            event: "session-start" as const,
            matcher: "",
            command: 'echo "ALL_START_MARKER"',
            timeout: 600,
          },
        },
      ],
    };

    const baseOpts = { cwd: workspace, model: "mock/gpt-4.1", effort: null, permissionMode: "auto" as const, library };

    // Startup session
    const s1 = await adapter.start(baseOpts);
    cleanups.push(() => s1.close());
    const it1 = s1.events()[Symbol.asyncIterator]();
    await it1.next();
    await s1.send({ text: "hello", mentions: [] });
    await collectUntil(it1, (e) => e.type === "turn.done");
    const ref = s1.nativeRef()!;
    await s1.close();

    expect(capturedSystemPrompts[0]).toContain("STARTUP_MARKER");
    expect(capturedSystemPrompts[0]).toContain("ALL_START_MARKER");
    expect(capturedSystemPrompts[0]).not.toContain("RESUME_MARKER");
    expect(capturedSystemPrompts[0]).not.toContain("FORK_MARKER");

    // Resumed session
    const s2 = await adapter.resume(ref, baseOpts);
    cleanups.push(() => s2.close());
    const it2 = s2.events()[Symbol.asyncIterator]();
    await it2.next();
    await s2.send({ text: "again", mentions: [] });
    await collectUntil(it2, (e) => e.type === "turn.done");
    await s2.close();

    expect(capturedSystemPrompts[1]).toContain("RESUME_MARKER");
    expect(capturedSystemPrompts[1]).toContain("ALL_START_MARKER");
    expect(capturedSystemPrompts[1]).not.toContain("STARTUP_MARKER");
    expect(capturedSystemPrompts[1]).not.toContain("FORK_MARKER");

    // Forked session
    const s3 = await adapter.fork!(ref, baseOpts);
    cleanups.push(() => s3.close());
    const it3 = s3.events()[Symbol.asyncIterator]();
    await it3.next();
    await s3.send({ text: "branch", mentions: [] });
    await collectUntil(it3, (e) => e.type === "turn.done");
    await s3.close();

    expect(capturedSystemPrompts[2]).toContain("FORK_MARKER");
    expect(capturedSystemPrompts[2]).toContain("ALL_START_MARKER");
    expect(capturedSystemPrompts[2]).not.toContain("STARTUP_MARKER");
    expect(capturedSystemPrompts[2]).not.toContain("RESUME_MARKER");
  });
});

function workspaceSafe(p: string): string {
  return p;
}
