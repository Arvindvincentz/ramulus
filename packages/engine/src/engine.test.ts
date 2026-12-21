import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, type ResolvedAttachment, SkillDiscoveryEntry, SlashCommand } from "@ramulus/core";
import { McpClientPool } from "@ramulus/mcp-client";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  createEngineAdapter,
  type EngineProviderConfig,
  engineCapabilities,
  formatAttachmentsForEngine,
  formatMentionsForEngine,
  inspectBuiltInSystemPrompt,
  resolveAssistantMode,
  shouldUseProgressiveSkills,
} from "./index.ts";
import { sanitizePythonPackages } from "./python-tool.ts";
import { BUILTIN_TOOL_DEFINITIONS, engineToolKind, executeEngineTool, toolRequiresPermission } from "./tools.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

const SAMPLE_SHA = "a".repeat(64);
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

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

describe("@ramulus/engine Wave 2 generalization", () => {
  it("exposes fileAttachment capability and all general-purpose built-in tools", () => {
    expect(engineCapabilities.fileAttachment).toBe(true);
    expect(engineCapabilities.attachments).toEqual({ images: true, files: true });

    const toolNames = BUILTIN_TOOL_DEFINITIONS.map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining(["web_search", "fetch_url", "run_python", "generate_image", "grep_search"]),
    );

    expect(engineToolKind("web_search")).toBe("search");
    expect(engineToolKind("fetch_url")).toBe("fetch");
    expect(engineToolKind("run_python")).toBe("execute");
    expect(engineToolKind("generate_image")).toBe("write");

    expect(toolRequiresPermission("web_search", { query: "weather" }, "/tmp", "auto")).toBe(false);
    expect(toolRequiresPermission("fetch_url", { url: "https://example.com" }, "/tmp", "auto")).toBe(false);
    expect(toolRequiresPermission("web_search", { query: "weather" }, "/tmp", "ask")).toBe(true);
    expect(toolRequiresPermission("fetch_url", { url: "https://example.com" }, "/tmp", "ask")).toBe(true);
    expect(toolRequiresPermission("run_python", { code: "print(1)" }, "/tmp", "auto")).toBe(true);
    expect(toolRequiresPermission("run_python", { code: "print(1)" }, "/tmp", "full")).toBe(false);
  });

  it("supports dual-mode system prompting (general vs coding auto-detection and explicit override)", async () => {
    const plainDir = await mkdtemp(join(tmpdir(), "ramulus-mode-general-"));
    const gitDir = await mkdtemp(join(tmpdir(), "ramulus-mode-coding-"));
    cleanups.push(() => rm(plainDir, { recursive: true, force: true }));
    cleanups.push(() => rm(gitDir, { recursive: true, force: true }));
    await mkdir(join(gitDir, ".git"));

    expect(resolveAssistantMode({ cwd: plainDir })).toBe("general");
    expect(resolveAssistantMode({ cwd: gitDir })).toBe("coding");
    expect(resolveAssistantMode({ cwd: gitDir, assistantMode: "general" })).toBe("general");
    expect(resolveAssistantMode({ cwd: plainDir, assistantMode: "coding" })).toBe("coding");

    const generalPrompt = buildSystemPrompt({
      cwd: plainDir,
      model: null,
      effort: null,
      permissionMode: "auto",
    });
    expect(generalPrompt).toMatch(/everyday knowledge-work/i);
    expect(generalPrompt).toContain("web_search");
    expect(generalPrompt).toContain("run_python");

    const codingPrompt = buildSystemPrompt({
      cwd: gitDir,
      model: null,
      effort: null,
      permissionMode: "auto",
    });
    expect(codingPrompt).toMatch(/coding agent/i);
  });

  it("formats non-image document attachments cleanly within a 48,000-char turn budget", () => {
    const shortAtt: ResolvedAttachment = {
      id: "att_1",
      kind: "file",
      name: "summary.csv",
      mime: "text/csv",
      size: 120,
      sha256: SAMPLE_SHA,
      filePath: "/data/attachments/summary.csv",
      extractedSummary: "3 rows, 2 columns",
      extractedText: "month,revenue\nJan,100\nFeb,150",
    };
    const hugeAtt: ResolvedAttachment = {
      id: "att_2",
      kind: "file",
      name: "annual-report.pdf",
      mime: "application/pdf",
      size: 512_000,
      sha256: SAMPLE_SHA,
      filePath: "/data/attachments/annual-report.pdf",
      extractedSummary: "45 pages",
      pageCount: 45,
      extractedText: "X".repeat(60_000),
    };

    const formatted = formatAttachmentsForEngine([shortAtt, hugeAtt]);
    expect(formatted).toContain(
      "[Attached Document: summary.csv (id: att_1, text/csv, 120 bytes, 3 rows, 2 columns) | Path: /data/attachments/summary.csv]",
    );
    expect(formatted).toContain("month,revenue\nJan,100\nFeb,150");
    expect(formatted).toContain(
      "[Attached Document: annual-report.pdf (id: att_2, application/pdf, 512000 bytes, 45 pages) | Path: /data/attachments/annual-report.pdf]",
    );
    expect(formatted).toContain(
      'Use read_attachment_section with attachment_id="att_2" (or run_python on "/data/attachments/annual-report.pdf") for full deep reads.',
    );
    // Budget enforcement keeps total injected payload tightly bounded (~48k + headers)
    expect(formatted.length).toBeLessThan(49_500);
  });

  it("delivers native PDF document parts to Anthropic and Gemini (<= 4 MB) alongside extracted text", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-pdf-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-pdf-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const pdfPath = join(workspace, "invoice.pdf");
    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "utf8");
    await writeFile(pdfPath, pdfBytes);

    let anthropicBody: Record<string, unknown> | null = null;
    let geminiBody: Record<string, unknown> | null = null;

    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;

      if (req.url?.includes("/v1/messages")) {
        anthropicBody = body;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Anthropic read PDF" },
          })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 5 },
          })}\n\n`,
        );
        res.end();
        return;
      }

      if (req.url?.includes(":streamGenerateContent")) {
        geminiBody = body;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Gemini read PDF" }] } }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const providers: EngineProviderConfig[] = [
      {
        id: "anthropic",
        provider: "anthropic",
        kind: "anthropic",
        label: "Mock Anthropic",
        source: "host_vault",
        apiKey: "ant-key",
        baseUrl: `http://127.0.0.1:${addr.port}`,
        defaultModels: ["claude-sonnet-4-5"],
      },
      {
        id: "gemini",
        provider: "google",
        kind: "gemini",
        label: "Mock Gemini",
        source: "host_vault",
        apiKey: "gem-key",
        baseUrl: `http://127.0.0.1:${addr.port}`,
        defaultModels: ["gemini-2.5-pro"],
      },
    ];

    const pdfAttachment: ResolvedAttachment = {
      id: "att_pdf",
      kind: "file",
      name: "invoice.pdf",
      mime: "application/pdf",
      size: pdfBytes.byteLength,
      sha256: SAMPLE_SHA,
      filePath: pdfPath,
      extractedSummary: "1 page",
      extractedText: "Invoice #1042 — Total $1,250.00",
    };

    const adapter = createEngineAdapter({ dataDir, resolveProviders: async () => providers });

    // 1. Anthropic receives native `document` block + extracted text
    const antSession = await adapter.start({
      cwd: workspace,
      model: "anthropic/claude-sonnet-4-5",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => antSession.close());
    const antIter = antSession.events()[Symbol.asyncIterator]();
    await antIter.next(); // session.ref
    await antSession.send({ text: "Summarize invoice", mentions: [], attachments: [pdfAttachment] });
    await collectUntil(antIter, (e) => e.type === "turn.done");

    const antMsgs = (anthropicBody as { messages?: Array<{ content: Array<Record<string, unknown>> }> } | null)
      ?.messages;
    const antBlocks = antMsgs?.[0]?.content ?? [];
    expect(antBlocks).toContainEqual({
      type: "document",
      title: "invoice.pdf",
      source: { type: "base64", media_type: "application/pdf", data: pdfBytes.toString("base64") },
    });
    const antTextBlock = antBlocks.find((b) => b.type === "text");
    expect(String(antTextBlock?.text ?? "")).toContain("Invoice #1042");

    // 2. Gemini receives native `inlineData` PDF part + extracted text
    const gemSession = await adapter.start({
      cwd: workspace,
      model: "gemini/gemini-2.5-pro",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => gemSession.close());
    const gemIter = gemSession.events()[Symbol.asyncIterator]();
    await gemIter.next(); // session.ref
    await gemSession.send({ text: "Summarize invoice", mentions: [], attachments: [pdfAttachment] });
    await collectUntil(gemIter, (e) => e.type === "turn.done");

    const gemContents = (geminiBody as { contents?: Array<{ parts: Array<Record<string, unknown>> }> } | null)
      ?.contents;
    const gemParts = gemContents?.[0]?.parts ?? [];
    expect(gemParts).toContainEqual({
      inlineData: { mimeType: "application/pdf", data: pdfBytes.toString("base64") },
    });
    expect(String(gemParts[0]?.text ?? "")).toContain("Invoice #1042");

    // 3. Oversized PDF (> 4 MB) skips native base64 document part while still delivering extracted text
    anthropicBody = null;
    const oversizedPdf: ResolvedAttachment = {
      ...pdfAttachment,
      id: "att_big_pdf",
      name: "huge.pdf",
      size: 5 * 1024 * 1024,
      extractedText: "Extracted text from huge PDF",
    };
    const bigSession = await adapter.start({
      cwd: workspace,
      model: "anthropic/claude-sonnet-4-5",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => bigSession.close());
    const bigIter = bigSession.events()[Symbol.asyncIterator]();
    await bigIter.next();
    await bigSession.send({ text: "Summarize big pdf", mentions: [], attachments: [oversizedPdf] });
    await collectUntil(bigIter, (e) => e.type === "turn.done");
    const bigBlocks =
      (anthropicBody as { messages?: Array<{ content: Array<Record<string, unknown>> }> } | null)?.messages?.[0]
        ?.content ?? [];
    expect(bigBlocks.some((b) => b.type === "document")).toBe(false);
    expect(String(bigBlocks.find((b) => b.type === "text")?.text ?? "")).toContain("Extracted text from huge PDF");
  });

  it("classifies HTTP 429 provider responses as retryable rate_limited error events", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-429-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-429-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const server = createServer((_req, res) => {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "15" });
      res.end(JSON.stringify({ error: { message: "Rate limit exceeded" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const adapter = createEngineAdapter({
      dataDir,
      resolveProviders: async () => [
        {
          id: "openai",
          provider: "openai",
          kind: "openai-compatible",
          label: "Mock OpenAI",
          source: "host_vault",
          apiKey: "test-key",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "openai/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());

    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref
    await session.send({ text: "hi", mentions: [] });
    const events = await collectUntil(iter, (e) => e.type === "error" || e.type === "turn.done");
    const errEvent = events.find((e) => e.type === "error");
    expect(errEvent).toMatchObject({ type: "error", code: "rate_limited", retryable: true });
    if (errEvent?.type === "error") {
      expect(errEvent.message).toContain("15");
    }
  });

  it("supports rg-backed grep_search with clean pure-Node fallback when rg is unavailable", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-grep-ws-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    await mkdir(join(workspace, "notes"), { recursive: true });
    await writeFile(join(workspace, "notes", "budget.txt"), "Q1: 100\nQ2: UNIQUE_NEEDLE_42\nQ3: 300\n", "utf8");

    const mcpPool = new McpClientPool();
    const signal = new AbortController().signal;

    // 1. With current PATH (uses rg when installed)
    const rgRes = await executeEngineTool(
      "grep_search",
      { query: "UNIQUE_NEEDLE_42" },
      { cwd: workspace, env: process.env, mcpPool, signal, permissionMode: "auto" },
    );
    expect(rgRes.isError).toBe(false);
    expect(rgRes.output).toContain("notes/budget.txt:2: Q2: UNIQUE_NEEDLE_42");

    // 2. With empty PATH (forces pure-Node recursiveSearch fallback)
    const fallbackRes = await executeEngineTool(
      "grep_search",
      { query: "UNIQUE_NEEDLE_42" },
      { cwd: workspace, env: { PATH: "" }, mcpPool, signal, permissionMode: "auto" },
    );
    expect(fallbackRes.isError).toBe(false);
    expect(fallbackRes.output).toContain("notes/budget.txt:2: Q2: UNIQUE_NEEDLE_42");

    // Context records must not consume the match limit.
    await writeFile(join(workspace, "context.txt"), "before\nhit\nmiddle\nhit\nafter\n", "utf8");
    const withContext = await executeEngineTool(
      "grep_search",
      { query: "hit", glob: "context.txt", max_results: 2, context_lines: 1 },
      { cwd: workspace, env: process.env, mcpPool, signal },
    );
    expect(withContext.output).toContain("context.txt:4: hit");
    expect(withContext.output).not.toContain("matches truncated");
    const bounded = await executeEngineTool(
      "grep_search",
      { query: "hit", max_results: 1 },
      { cwd: workspace, env: process.env, mcpPool, signal },
    );
    expect(bounded.output).toContain("matches truncated at 1");
    expect(bounded.output).not.toContain("context.txt:4:");
  });

  it("invokes onBeforeMutateFile before write_file, edit_file, and generate_image mutate disk", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-mutate-ws-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const hooksSeen: Array<{ absPath: string; cwd: string; sessionId: string; prevContent: string | null }> = [];
    const onBeforeMutateFile = async (absPath: string, ctx: { cwd: string; sessionId: string }) => {
      const prevContent = await readFile(absPath, "utf8").catch(() => null);
      hooksSeen.push({ absPath, cwd: ctx.cwd, sessionId: ctx.sessionId, prevContent });
    };

    const mcpPool = new McpClientPool();
    const signal = new AbortController().signal;
    const provider: EngineProviderConfig = {
      id: "openai",
      provider: "openai",
      kind: "openai-compatible",
      label: "Mock Image Provider",
      source: "host_vault",
      apiKey: "test-key",
      baseUrl: "https://images.example/v1",
    };

    const baseOpts = {
      cwd: workspace,
      env: process.env,
      mcpPool,
      signal,
      sessionId: "eng-test-hook",
      permissionMode: "auto" as const,
      providers: [provider],
      activeProvider: provider,
      onBeforeMutateFile,
      fetch: (async (input) => {
        expect(String(input)).toBe("https://images.example/v1/images/generations");
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof globalThis.fetch,
    };

    // 1. write_file
    const wRes = await executeEngineTool("write_file", { path: "doc.md", content: "v1" }, baseOpts);
    expect(wRes.isError).toBe(false);
    expect(hooksSeen[0]).toEqual({
      absPath: join(workspace, "doc.md"),
      cwd: workspace,
      sessionId: "eng-test-hook",
      prevContent: null,
    });

    // 2. edit_file — hook must observe "v1" BEFORE "v2" is written
    const eRes = await executeEngineTool("edit_file", { path: "doc.md", old_text: "v1", new_text: "v2" }, baseOpts);
    expect(eRes.isError).toBe(false);
    expect(hooksSeen[1]).toEqual({
      absPath: join(workspace, "doc.md"),
      cwd: workspace,
      sessionId: "eng-test-hook",
      prevContent: "v1",
    });
    expect(await readFile(join(workspace, "doc.md"), "utf8")).toBe("v2");

    // 3. generate_image — invokes hook and rejects workspace escape
    const imgRes = await executeEngineTool(
      "generate_image",
      { prompt: "A warm sunrise over mountains", output_path: "assets/sunrise.png", size: "1536x1024" },
      baseOpts,
    );
    expect(imgRes.isError).toBe(false);
    expect(imgRes.output).toContain("assets/sunrise.png");
    expect(hooksSeen[2]?.absPath).toBe(join(workspace, "assets", "sunrise.png"));
    expect((await readFile(join(workspace, "assets", "sunrise.png"))).equals(Buffer.from(TINY_PNG_B64, "base64"))).toBe(
      true,
    );

    const escapeImg = await executeEngineTool(
      "generate_image",
      { prompt: "escape", output_path: "../outside.png" },
      baseOpts,
    );
    expect(escapeImg.isError).toBe(true);
    expect(escapeImg.output).toMatch(/must stay inside the workspace/i);
  });

  it("sanitizes run_python package specifiers and records newly created workspace files", async () => {
    expect(sanitizePythonPackages(["pandas>=2.0", "python-docx", "openpyxl==3.1.5"])).toEqual({
      ok: true,
      packages: ["pandas>=2.0", "python-docx", "openpyxl==3.1.5"],
    });
    expect(sanitizePythonPackages(["--index-url=https://evil.test"]).ok).toBe(false);
    expect(sanitizePythonPackages(["pandas; rm -rf /"]).ok).toBe(false);
    expect(sanitizePythonPackages(["git+https://github.com/evil/repo"]).ok).toBe(false);

    const workspace = await mkdtemp(join(tmpdir(), "ramulus-py-ws-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const mcpPool = new McpClientPool();
    const res = await executeEngineTool(
      "run_python",
      {
        code: 'from pathlib import Path\nPath("chart-data.txt").write_text("42", encoding="utf-8")\nprint("py-done")',
        timeout_sec: 20,
      },
      { cwd: workspace, env: process.env, mcpPool, signal: new AbortController().signal, permissionMode: "auto" },
    );
    expect(res.isError).toBe(false);
    expect(res.output).toContain("py-done");
    expect(res.output).toContain("chart-data.txt");
    expect(res.locations.some((loc) => loc.path.endsWith("chart-data.txt"))).toBe(true);
    expect(await readFile(join(workspace, "chart-data.txt"), "utf8")).toBe("42");
  });

  it("wires EngineAdapterOptions.onBeforeMutateFile and custom fetch through EngineSession turns", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-hooks-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-hooks-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const mutated: Array<{ absPath: string; sessionId: string }> = [];
    let step = 0;

    const customFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("html.duckduckgo.com")) {
        return new Response(
          '<a class="result__a" href="https://example.org/ramulus">Ramulus Fact</a><a class="result__snippet">Verified via mock fetch.</a>',
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      if (url.endsWith("/chat/completions")) {
        step += 1;
        if (step === 1) {
          const sse = [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "tc_search",
                        type: "function",
                        function: { name: "web_search", arguments: JSON.stringify({ query: "ramulus" }) },
                      },
                      {
                        index: 1,
                        id: "tc_write",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "notes.md", content: "ok" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        const sse = [
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "All done with search and write." }, finish_reason: "stop" }],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const adapter = createEngineAdapter({
      dataDir,
      env: {},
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
      onBeforeMutateFile: (absPath, ctx) => {
        mutated.push({ absPath, sessionId: ctx.sessionId });
      },
      fetch: customFetch,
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
    await session.send({ text: "Search and take a note", mentions: [] });
    const events = await collectUntil(iter, (e) => e.type === "turn.done");

    // In auto mode, web_search and workspace write_file run without prompting
    expect(events.some((e) => e.type === "permission.requested")).toBe(false);
    expect(
      events.some((e) => e.type === "tool.done" && e.callId === "tc_search" && e.output?.includes("Ramulus Fact")),
    ).toBe(true);
    expect(mutated).toEqual([{ absPath: join(workspace, "notes.md"), sessionId: session.nativeRef()?.nativeId }]);
    expect(await readFile(join(workspace, "notes.md"), "utf8")).toBe("ok");
  });

  it("supports built-in native spawn_subagent with isolated child streaming and depth guard", async () => {
    expect(engineCapabilities.subagents).toBe(true);
    expect(engineCapabilities.nativeSubagents).toBe(true);
    expect(BUILTIN_TOOL_DEFINITIONS.map((t) => t.name)).toContain("spawn_subagent");
    expect(engineToolKind("spawn_subagent")).toBe("agent");
    expect(toolRequiresPermission("spawn_subagent", { title: "Audit", prompt: "Inspect" }, "/tmp", "ask")).toBe(false);

    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-sub-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-sub-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    await writeFile(join(workspace, "hello.txt"), "engine subagent witness");

    let calls = 0;
    const customFetch: typeof fetch = async (_input, init) => {
      calls++;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content?: unknown }>;
      };
      const sysPrompt = String(body.messages?.[0]?.content ?? "");
      const isChild = sysPrompt.includes("You are a delegated native subagent");

      if (!isChild && calls === 1) {
        // Parent turn 1: invoke spawn_subagent
        const sse = [
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc_spawn_1",
                      type: "function",
                      function: {
                        name: "spawn_subagent",
                        arguments: JSON.stringify({
                          title: "Read witness file",
                          role: "researcher",
                          prompt: "Read hello.txt and report its contents.",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }

      if (isChild && calls === 2) {
        // Child turn 1: invoke read_file on hello.txt
        const sse = [
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc_child_read",
                      type: "function",
                      function: {
                        name: "read_file",
                        arguments: JSON.stringify({ path: "hello.txt" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }

      if (isChild) {
        // Child turn 2: final answer
        const sse = [
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "Witness says: engine subagent witness" }, finish_reason: "stop" }],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }

      // Parent turn 2: summarize subagent result
      const sse = [
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "Subagent verified hello.txt." }, finish_reason: "stop" }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const adapter = createEngineAdapter({
      dataDir,
      env: {},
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
      fetch: customFetch,
    });

    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-6-luna",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());

    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref
    await session.send({ text: "Delegate reading hello.txt", mentions: [] });
    const events = await collectUntil(iter, (e) => e.type === "turn.done");

    const started = events.find((e) => e.type === "subagent.started");
    expect(started).toMatchObject({
      type: "subagent.started",
      subagentId: "tc_spawn_1",
      parentToolCallId: "tc_spawn_1",
      title: "Read witness file",
      role: "researcher",
      prompt: "Read hello.txt and report its contents.",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool.started",
        callId: "tc_child_read",
        subagentId: "tc_spawn_1",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "text.delta",
        subagentId: "tc_spawn_1",
        delta: "Witness says: engine subagent witness",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "subagent.done",
        subagentId: "tc_spawn_1",
        status: "completed",
        output: "Witness says: engine subagent witness",
      }),
    );
  });

  it("supports native titles via generateTitle, setTitle, resume session.title, and offline renameNativeSession", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-title-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-title-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    let calls = 0;
    const customFetch: typeof globalThis.fetch = async () => {
      calls += 1;
      const content = calls === 1 ? "Fixed the lock contention in db.ts." : '"Fix SQLite Lock Contention"\nExtra note';
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const adapter = createEngineAdapter({
      dataDir,
      env: {},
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
      fetch: customFetch,
    });
    expect(adapter.capabilities()).toMatchObject({ nativeTitles: true, renameNativeSession: true });

    const session = await adapter.start({
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref

    await session.send({ text: "Fix SQLite WAL lock contention", mentions: [] });
    await collectUntil(iter, (e) => e.type === "turn.done");

    // 1. On-demand native title generation sanitizes and persists into SessionStore.
    const generated = await session.generateTitle?.(
      "Fix SQLite WAL lock contention",
      "Fixed the lock contention in db.ts.",
    );
    expect(generated).toBe("Fix SQLite Lock Contention");
    const ref = session.nativeRef()!;
    expect((await adapter.listNativeSessions?.(workspace))?.[0]?.title).toBe("Fix SQLite Lock Contention");

    // 2. Live setTitle updates SessionStore.
    expect(await session.setTitle?.("Live Renamed Engine Session")).toBe(true);
    expect((await adapter.listNativeSessions?.(workspace))?.[0]?.title).toBe("Live Renamed Engine Session");
    await session.close();

    // 3. Offline renameNativeSession updates SessionStore without starting a session.
    expect(await adapter.renameNativeSession?.(ref, "Offline Renamed Engine Session", workspace)).toBe(true);
    expect((await adapter.listNativeSessions?.(workspace))?.[0]?.title).toBe("Offline Renamed Engine Session");

    // 4. Resuming emits session.title with the persisted title.
    const resumed = await adapter.resume(ref, {
      cwd: workspace,
      model: "mock/gpt-4.1",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => resumed.close());
    const rIter = resumed.events()[Symbol.asyncIterator]();
    const firstEvents = [await rIter.next(), await rIter.next()].map((r) => r.value);
    expect(firstEvents).toContainEqual({
      type: "session.title",
      title: "Offline Renamed Engine Session",
      source: "native",
    });
  });

  it.each(["coding", "general"] as const)(
    "keeps visual prompts and tools aligned with adopted Skills in %s mode",
    (assistantMode) => {
      const opts = { cwd: tmpdir(), assistantMode };
      const visual = {
        kind: "skill",
        name: "ramulus-genui",
        description: "Visual replies",
        source: "builtin",
        text: "# Render a chart",
      } as const;
      const enabled = inspectBuiltInSystemPrompt({ ...opts, library: { skills: [visual] } });
      expect(enabled.toolNames).toContain("create_genui");
      expect(enabled.basePromptText).toContain("call create_genui");
      expect(enabled.skillCatalogText).toContain("ramulus-genui");
      expect(enabled.skillCatalogText).not.toContain(visual.text);
      const off = inspectBuiltInSystemPrompt({ ...opts, library: { skills: [] } });
      expect(off.toolNames).not.toContain("create_genui");
      expect(off.basePromptText).not.toContain("create_genui");
      expect(inspectBuiltInSystemPrompt(opts).toolNames).toContain("create_genui");
    },
  );

  it("always includes L0 instructions and renders built-in skills progressively without pushing small user skills out of inline mode", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-engine-skills-ws-"));
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-engine-skills-data-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const builtinSkills = [
      {
        kind: "skill" as const,
        name: "ramulus-core",
        description: "Ramulus identity and CLI recovery",
        text: "SECRET_BUILTIN_CORE_BODY_NEVER_INLINED",
        references: { "exit-codes.md": "Exit 6 = outcome_unknown" },
        source: "builtin" as const,
      },
      {
        kind: "skill" as const,
        name: "ramulus-worktree",
        description: "Worktree topology and cleanup",
        text: "SECRET_BUILTIN_WORKTREE_BODY_NEVER_INLINED",
        source: "builtin" as const,
      },
      {
        kind: "skill" as const,
        name: "ramulus-plans",
        description: "Scheduled plans and runs",
        text: "SECRET_BUILTIN_PLANS_BODY_NEVER_INLINED",
        source: "builtin" as const,
      },
      {
        kind: "skill" as const,
        name: "ramulus-spec",
        description: "Spec planning boundary",
        text: "SECRET_BUILTIN_SPEC_BODY_NEVER_INLINED",
        source: "builtin" as const,
      },
    ];
    const smallUserSkill = {
      kind: "skill" as const,
      name: "team-conventions",
      description: "Team PR conventions",
      text: "ALWAYS_INLINE_SMALL_USER_SKILL_BODY",
      source: "library" as const,
    };

    const library = {
      directory: dataDir,
      instructions: "Ramulus L0 Environment Guidance: workspace demo (git:main).",
      l0Bootstrap: "Ramulus L0 Environment Guidance: workspace demo (git:main).",
      guidanceScenario: "default" as const,
      skills: [...builtinSkills, smallUserSkill],
      servers: [],
      hooks: [],
    };

    // 4 built-in skills + 1 small user skill MUST NOT trigger progressive mode for user skills.
    expect(shouldUseProgressiveSkills(library)).toBe(false);

    const prompt = buildSystemPrompt({
      cwd: workspace,
      model: null,
      effort: null,
      permissionMode: "auto",
      library,
    });
    // L0 instructions are always included.
    expect(prompt).toContain("Ramulus L0 Environment Guidance: workspace demo (git:main).");
    // Built-in skills render in compact progressive catalog mode — NEVER dumped inline.
    expect(prompt).toContain("## Ramulus Environment Skills (call `load_skill` on demand)");
    expect(prompt).toContain("- `ramulus-core`: Ramulus identity and CLI recovery [references: exit-codes.md]");
    expect(prompt).not.toContain("SECRET_BUILTIN_CORE_BODY_NEVER_INLINED");
    expect(prompt).not.toContain("SECRET_BUILTIN_WORKTREE_BODY_NEVER_INLINED");
    // Small user skill remains inline!
    expect(prompt).toContain("## Skill: team-conventions");
    expect(prompt).toContain("ALWAYS_INLINE_SMALL_USER_SKILL_BODY");

    // Enabling user skillRouter switches user skills to progressive catalog while honoring routerPolicy: "direct".
    const routedPrompt = buildSystemPrompt({
      cwd: workspace,
      model: null,
      effort: null,
      permissionMode: "auto",
      library: {
        ...library,
        skillRouter: { enabled: true, generateSlashStubs: true },
        skills: [
          ...builtinSkills,
          smallUserSkill,
          {
            kind: "skill" as const,
            name: "pinned-direct",
            description: "Pinned direct rule",
            text: "PINNED_DIRECT_USER_BODY",
            source: "library" as const,
            routerPolicy: "direct" as const,
          },
        ],
      },
    });
    expect(routedPrompt).toContain("## Ramulus Environment Skills (call `load_skill` on demand)");
    expect(routedPrompt).toContain(
      "## Available Skills (call `load_skill` on demand before applying a matching skill)",
    );
    expect(routedPrompt).not.toContain("ALWAYS_INLINE_SMALL_USER_SKILL_BODY");
    expect(routedPrompt).toContain("PINNED_DIRECT_USER_BODY");

    // Mentioning a built-in skill inlines its full text even when shouldUseProgressiveSkills(library) is false.
    const mentionBuiltIn = formatMentionsForEngine(
      { text: "check receipt", mentions: [{ kind: "skill", ref: "ramulus-core", label: "ramulus-core" }] },
      library,
    );
    expect(mentionBuiltIn).toContain("## Requested Skill: ramulus-core");
    expect(mentionBuiltIn).toContain("SECRET_BUILTIN_CORE_BODY_NEVER_INLINED");

    // Mentioning an already-inline small user skill does not duplicate its body.
    const mentionSmallUser = formatMentionsForEngine(
      { text: "review pr", mentions: [{ kind: "skill", ref: "team-conventions", label: "team-conventions" }] },
      library,
    );
    expect(mentionSmallUser).toContain("[Active Skills Requested: team-conventions");
    expect(mentionSmallUser).not.toContain("## Requested Skill: team-conventions");

    // Runtime check: load_skill is registered even with ONLY built-in skills, resolves synthetic `ramulus-env`,
    // and loads built-in text + references.
    const capturedRequests: Array<{
      tools?: Array<{ function?: { name?: string } }>;
      messages?: Array<{ role: string; content: string }>;
    }> = [];
    let step = 0;
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      step += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        tools?: Array<{ function?: { name?: string } }>;
        messages?: Array<{ role: string; content: string }>;
      };
      capturedRequests.push(body);
      if (step === 1) {
        return new Response(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_load_env_router",
                      type: "function",
                      function: { name: "load_skill", arguments: '{"name":"ramulus-env"}' },
                    },
                    {
                      index: 1,
                      id: "call_load_builtin",
                      type: "function",
                      function: { name: "load_skill", arguments: '{"name":"ramulus-core"}' },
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
      const toolOut = (body.messages ?? [])
        .filter((m) => m.role === "tool")
        .map((m) => m.content)
        .join("\n");
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: toolOut }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const adapter = createEngineAdapter({
      dataDir,
      fetch: mockFetch,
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
      library: { ...library, skills: builtinSkills },
    });
    cleanups.push(() => session.close());
    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref

    await session.send({ text: "Check Ramulus core skill", mentions: [] });
    const events = await collectUntil(iter, (e) => e.type === "turn.done");

    const systemContent = (capturedRequests[0]?.messages ?? [])
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n");
    expect(systemContent).toContain("Capability routing:");
    expect(systemContent).toContain("ramulus-core");
    expect(systemContent).not.toContain("ramulus-browser");
    expect(systemContent).not.toContain("ramulus-computer");

    const toolNames = (capturedRequests[0]?.tools ?? []).map((t) => t.function?.name);
    expect(toolNames).toContain("load_skill");
    expect(toolNames).not.toContain("create_genui");
    expect(systemContent).not.toMatch(/\bgenui\b|create_genui/i);
    const finalText = events
      .filter((e): e is Extract<AgentEvent, { type: "text.done" }> => e.type === "text.done")
      .map((e) => e.text)
      .join("");
    expect(finalText).toContain("# Ramulus Environment Skills Index (`ramulus-env`)");
    expect(finalText).not.toContain("ramulus-browser");
    expect(finalText).not.toContain("ramulus-computer");
    expect(finalText).not.toMatch(/\bgenui\b|create_genui/i);
    expect(finalText).toContain("SECRET_BUILTIN_CORE_BODY_NEVER_INLINED");
    expect(finalText).toContain("Available references: exit-codes.md");
  });

  it("preserves browser_capture url and selector metadata alongside image bytes", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-capture-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-capture-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const capturePath = join(workspace, "capture.png");
    await writeFile(capturePath, Buffer.from(TINY_PNG_B64, "base64"));

    const browserCapture: ResolvedAttachment = {
      id: "att_cap_1",
      kind: "browser_capture",
      name: "pricing-hero.png",
      mime: "image/png",
      size: Buffer.from(TINY_PNG_B64, "base64").byteLength,
      sha256: SAMPLE_SHA,
      filePath: capturePath,
      url: "https://example.com/pricing",
      selector: "#hero-cta",
    };
    const plainImage: ResolvedAttachment = {
      id: "att_img_plain",
      kind: "image",
      name: "plain.png",
      mime: "image/png",
      size: Buffer.from(TINY_PNG_B64, "base64").byteLength,
      sha256: SAMPLE_SHA,
      filePath: capturePath,
    };

    expect(formatAttachmentsForEngine([browserCapture])).toBe(
      "[Captured image context: pricing-hero.png · https://example.com/pricing · selector: #hero-cta]",
    );
    expect(formatAttachmentsForEngine([plainImage])).toBe("");

    let capturedUserContent: unknown = null;
    const adapter = createEngineAdapter({
      dataDir,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        capturedUserContent = body.messages.find((m) => m.role === "user")?.content ?? null;
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Inspected hero CTA." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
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
    await session.send({ text: "Check button contrast", mentions: [], attachments: [browserCapture] });
    await collectUntil(iter, (e) => e.type === "turn.done");

    expect(Array.isArray(capturedUserContent)).toBe(true);
    const parts = capturedUserContent as Array<Record<string, unknown>>;
    const textPart = parts.find((p) => p.type === "text");
    const imgPart = parts.find((p) => p.type === "image_url") as { image_url?: { url?: string } } | undefined;
    expect(String(textPart?.text ?? "")).toContain(
      "[Captured image context: pricing-hero.png · https://example.com/pricing · selector: #hero-cta]",
    );
    expect(String(textPart?.text ?? "")).toContain("Check button contrast");
    expect(imgPart?.image_url?.url).toBe(`data:image/png;base64,${TINY_PNG_B64}`);
  });

  it("exposes adopted skills via adapter.listCommands() and session.listDiscoveredSkills()", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-cmd-skills-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-cmd-skills-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const adapter = createEngineAdapter({
      dataDir,
      resolveProviders: async () => [],
    });

    // Without library options, listCommands returns [] cleanly.
    expect(await adapter.listCommands?.(workspace)).toEqual([]);

    const library = {
      directory: dataDir,
      instructions: "",
      guidanceScenario: "default" as const,
      servers: [],
      hooks: [],
      skills: [
        {
          kind: "skill" as const,
          name: "ramulus-core",
          description: "Built-in identity skill",
          text: "Built-in body",
          source: "builtin" as const,
        },
        {
          kind: "skill" as const,
          name: "release-check",
          description: "Run release checklist",
          text: "Release steps",
          source: "library" as const,
          argumentHint: "[version]",
          linkedDir: "/skills/release-check",
        },
        {
          kind: "skill" as const,
          name: "manual-only",
          description: "Explicitly user-invoked skill",
          text: "Manual steps",
          source: "library" as const,
          disableModelInvocation: true,
        },
        {
          kind: "skill" as const,
          name: "model-only",
          description: "Hidden from slash menu",
          text: "Model-only steps",
          source: "bundled" as const,
          userInvocable: false,
        },
      ],
    };

    // adapter.listCommands exposes adopted user-invocable non-builtin skills as valid SlashCommand entries.
    const commands = (await adapter.listCommands?.(workspace, { library })) ?? [];
    expect(commands.map((c) => c.name)).toEqual(["release-check", "manual-only"]);
    for (const cmd of commands) {
      expect(() => SlashCommand.parse(cmd)).not.toThrow();
    }
    expect(commands[0]).toMatchObject({
      id: "library:skill:release-check",
      name: "release-check",
      description: "Run release checklist",
      argumentHint: "[version]",
      source: "library_skill",
      execution: "structured_skill",
      scope: "library",
      behavior: "insert_chip",
    });

    // session.listDiscoveredSkills returns all adopted skills with accurate enabled/scope/nativePath metadata.
    const session = await adapter.start({
      cwd: workspace,
      model: null,
      effort: null,
      permissionMode: "auto",
      library,
    });
    cleanups.push(() => session.close());

    const discovered = (await session.listDiscoveredSkills?.()) ?? [];
    for (const entry of discovered) {
      expect(() => SkillDiscoveryEntry.parse(entry)).not.toThrow();
    }
    expect(discovered).toEqual([
      { name: "ramulus-core", nativePath: null, scope: "builtin", enabled: true },
      { name: "release-check", nativePath: "/skills/release-check", scope: "library", enabled: true },
      { name: "manual-only", nativePath: null, scope: "library", enabled: false },
      { name: "model-only", nativePath: null, scope: "bundled", enabled: true },
    ]);

    // Remains readable after session.close()
    await session.close();
    expect(await session.listDiscoveredSkills?.()).toEqual(discovered);
  });
});
