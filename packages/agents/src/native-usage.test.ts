import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NativeUsageScanCache, resolveDefaultNativeUsageRoots, scanNativeUsage } from "./native-usage.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "ramulus-native-usage-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("native-usage", () => {
  it("scans Claude, Codex, Pi, Copilot, Gemini, Qwen, and OpenCode usage with streaming deduplication and rate-limit snapshots", async () => {
    const root = await makeTempDir();
    const claudeRoot = join(root, "claude", "projects", "-proj");
    const codexRoot = join(root, "codex", "sessions", "2026", "12", "03");
    const piRoot = join(root, "pi", "sessions", "proj");
    const copilotRoot = join(root, "copilot", "session-state", "sess-cp-1");
    const geminiRoot = join(root, "gemini", "tmp", "hash", "chats");
    const qwenRoot = join(root, "qwen", "projects", "proj");
    const opencodeDb = join(root, "opencode", "opencode.db");
    const agySessionDir = join(
      root,
      "agy",
      "brain",
      "82bdade9-7ba2-4ee2-98ba-bc06e0e90318",
      ".system_generated",
      "logs",
    );
    const agySummaryDb = join(root, "agy", "conversation_summaries.db");

    await Promise.all([
      mkdir(claudeRoot, { recursive: true }),
      mkdir(codexRoot, { recursive: true }),
      mkdir(piRoot, { recursive: true }),
      mkdir(copilotRoot, { recursive: true }),
      mkdir(geminiRoot, { recursive: true }),
      mkdir(qwenRoot, { recursive: true }),
      mkdir(join(root, "opencode"), { recursive: true }),
      mkdir(agySessionDir, { recursive: true }),
    ]);

    // 1. Claude: 2 streaming updates with same message.id must deduplicate to final output_tokens
    await writeFile(
      join(claudeRoot, "cl-1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          sessionId: "cl-sess-1",
          cwd: "/repo/app",
          timestamp: "2026-12-03T10:00:00.000Z",
          message: { role: "user", content: "Fix auth bug" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "cl-sess-1",
          cwd: "/repo/app",
          timestamp: "2026-12-03T10:00:05.000Z",
          message: {
            id: "msg_1",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5_000,
              cache_creation_input_tokens: 400,
              output_tokens: 20,
            },
          },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "cl-sess-1",
          cwd: "/repo/app",
          timestamp: "2026-12-03T10:00:08.000Z",
          message: {
            id: "msg_1",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5_000,
              cache_creation_input_tokens: 400,
              output_tokens: 240,
            },
          },
        }),
      ].join("\n"),
      "utf8",
    );

    // 2. Codex: repeated total_token_usage must not double count; extracts rate_limits
    await writeFile(
      join(codexRoot, "rollout-2026-12-03T11-00-00-11111111-2222-4333-8444-555555555555.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-03T11:00:00.000Z",
          payload: { id: "cx-sess-1", cwd: "/repo/app" },
        }),
        JSON.stringify({
          type: "turn_context",
          timestamp: "2026-12-03T11:00:01.000Z",
          payload: { model: "gpt-6-luna", cwd: "/repo/app" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-03T11:00:02.000Z",
          payload: { type: "user_message", message: "Optimize usage UI" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-03T11:00:10.000Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 10_000,
                cached_input_tokens: 6_000,
                output_tokens: 500,
                reasoning_output_tokens: 120,
                total_tokens: 10_500,
              },
            },
            rate_limits: {
              primary: { used_percent: 42, window_minutes: 300, resets_at: 1_796_400_000 },
              secondary: { used_percent: 70, window_minutes: 10080, resets_at: 1_796_900_000 },
            },
          },
        }),
        // Exact duplicate snapshot should be ignored
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-03T11:00:11.000Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 10_000,
                cached_input_tokens: 6_000,
                output_tokens: 500,
                reasoning_output_tokens: 120,
                total_tokens: 10_500,
              },
            },
          },
        }),
        // Next turn increments total_token_usage -> delta (5000 in, 3000 cached, 200 out)
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-03T11:02:00.000Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 15_000,
                cached_input_tokens: 9_000,
                output_tokens: 700,
                reasoning_output_tokens: 120,
                total_tokens: 15_700,
              },
            },
          },
        }),
      ].join("\n"),
      "utf8",
    );

    // 3. Pi: explicit cost.total + cacheRead
    await writeFile(
      join(piRoot, "pi-1.jsonl"),
      [
        JSON.stringify({ type: "session", id: "pi-sess-1", cwd: "/repo/app", timestamp: "2026-12-03T12:00:00.000Z" }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-03T12:00:05.000Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-haiku-4-5",
            usage: { input: 200, output: 150, cacheRead: 800, cacheWrite: 0, cost: { total: 0.042 } },
          },
        }),
      ].join("\n"),
      "utf8",
    );

    // 4. Copilot CLI
    await writeFile(
      join(copilotRoot, "events.jsonl"),
      [
        JSON.stringify({
          type: "session.start",
          timestamp: "2026-12-03T13:00:00.000Z",
          data: { sessionId: "cp-sess-1", context: { cwd: "/repo/app" } },
        }),
        JSON.stringify({
          type: "session.usage_record",
          timestamp: "2026-12-03T13:00:10.000Z",
          data: {
            usage: {
              model: "gpt-5",
              inputTokens: 4_000,
              outputTokens: 300,
              cacheReadTokens: 1_500,
              cacheWriteTokens: 0,
              cost: 0,
            },
          },
        }),
      ].join("\n"),
      "utf8",
    );

    // 5. Gemini CLI
    await writeFile(
      join(geminiRoot, "session-gem-1.json"),
      JSON.stringify({
        sessionId: "gem-sess-1",
        cwd: "/repo/app",
        messages: [
          { type: "user", content: "Summarize architecture" },
          {
            type: "gemini",
            model: "gemini-2.5-pro",
            timestamp: "2026-12-03T14:00:00.000Z",
            tokens: { input: 3_000, output: 400, cached: 1_000, thoughts: 250, total: 3_650 },
          },
        ],
      }),
      "utf8",
    );

    // 6. Qwen Code
    await writeFile(
      join(qwenRoot, "qw-1.jsonl"),
      JSON.stringify({
        type: "assistant",
        sessionId: "qw-sess-1",
        cwd: "/repo/app",
        timestamp: "2026-12-03T15:00:00.000Z",
        model: "qwen3-coder-plus",
        usageMetadata: {
          promptTokenCount: 2_500,
          candidatesTokenCount: 180,
          thoughtsTokenCount: 50,
          cachedContentTokenCount: 500,
        },
      }),
      "utf8",
    );

    // 7. OpenCode placeholder file + mock read-only SQLite callback
    await writeFile(opencodeDb, "sqlite-placeholder", "utf8");

    // 8. Antigravity (agy) brain transcript + summary metadata DB placeholder
    await writeFile(agySummaryDb, "sqlite-placeholder", "utf8");
    await writeFile(
      join(agySessionDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-03T17:00:00Z",
          content: "<USER_REQUEST>\nFix usage stats\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-03T17:00:05Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 2_190,
          cache_read_tokens: 99_060,
          output_tokens: 3_587,
        }),
      ].join("\n"),
      "utf8",
    );

    // 9. Grok Build (`~/.grok/sessions/<encoded-cwd>/<sid>/usage.json` + `summary.json`)
    const grokSessions = join(root, "grok-sessions");
    const grokSessDir = join(
      grokSessions,
      encodeURIComponent("/repo/grok-app"),
      "01a1e41a-36bb-7e20-9620-1a8f7450492b",
    );
    await mkdir(grokSessDir, { recursive: true });
    await writeFile(
      join(grokSessDir, "summary.json"),
      JSON.stringify({
        info: { id: "01a1e41a-36bb-7e20-9620-1a8f7450492b", cwd: "/repo/grok-app" },
        generated_title: "Grok Build Session",
        current_model_id: "grok-4.6",
      }),
    );
    await writeFile(
      join(grokSessDir, "usage.json"),
      JSON.stringify({
        sessionId: "01a1e41a-36bb-7e20-9620-1a8f7450492b",
        updatedAt: "2026-12-06T12:00:00Z",
        session: {
          inputTokens: 15000,
          outputTokens: 900,
          cachedReadTokens: 10000,
          cacheCreationTokens: 0,
          reasoningTokens: 300,
        },
        turns: [
          {
            turnNumber: 1,
            endedAt: "2026-12-06T12:00:00Z",
            inputTokens: 15000,
            outputTokens: 900,
            cachedReadTokens: 10000,
            cacheCreationTokens: 0,
            reasoningTokens: 300,
            primaryModelId: "grok-4.6",
            modelUsage: {
              "grok-4.6": {
                inputTokens: 15000,
                outputTokens: 900,
                cachedReadTokens: 10000,
                cacheCreationTokens: 0,
                reasoningTokens: 300,
              },
            },
          },
        ],
      }),
    );

    const cache = new NativeUsageScanCache();
    let opencodeSqliteCalls = 0;
    const result = await scanNativeUsage({
      roots: [
        { source: "claude", rootPath: join(root, "claude", "projects") },
        { source: "codex", rootPath: join(root, "codex", "sessions") },
        { source: "pi", rootPath: join(root, "pi", "sessions") },
        { source: "copilot", rootPath: join(root, "copilot", "session-state") },
        { source: "gemini", rootPath: join(root, "gemini", "tmp") },
        { source: "qwen", rootPath: join(root, "qwen", "projects") },
        { source: "opencode", rootPath: opencodeDb },
        { source: "agy", rootPath: join(root, "agy", "brain") },
        { source: "grok", rootPath: grokSessions },
      ],
      cache,
      queryReadOnlySqlite: (dbPath) => {
        if (dbPath === agySummaryDb) {
          return [
            {
              conversation_id: "82bdade9-7ba2-4ee2-98ba-bc06e0e90318",
              title: "Agy Summary Title",
              workspace_uris: JSON.stringify(["file:///repo/app"]),
            },
          ];
        }
        opencodeSqliteCalls += 1;
        return [
          {
            session_id: "oc-sess-1",
            time_created: Date.parse("2026-12-03T16:00:00.000Z"),
            directory: "/repo/app",
            title: "OpenCode refactor",
            data: JSON.stringify({
              role: "assistant",
              providerID: "openai",
              modelID: "gpt-5.2",
              cost: 0,
              time: { created: Date.parse("2026-12-03T16:00:00.000Z") },
              tokens: { input: 1_200, output: 300, reasoning: 100, cache: { read: 800, write: 0 } },
            }),
          },
        ];
      },
    });

    expect(result.sources).toHaveLength(13);
    expect(result.sources.filter((s) => !s.available).map((s) => s.source)).toEqual([
      "kilo",
      "minimax-code",
      "factory-droid",
      "codebuddy",
    ]);

    const bySource = (src: string) => result.records.filter((r) => r.source === src);
    // Claude deduped to 1 message with final outputTokens = 240 and normalized input = 5500
    expect(bySource("claude")).toHaveLength(1);
    expect(bySource("claude")[0]).toMatchObject({
      nativeId: "cl-sess-1",
      inputTokens: 5_500,
      outputTokens: 240,
      cacheReadTokens: 5_000,
      cacheWriteTokens: 400,
    });

    // Codex computed 2 deltas summing to 15_000 input / 700 output / 9_000 cached
    expect(bySource("codex")).toHaveLength(2);
    expect(bySource("codex").reduce((s, r) => s + r.inputTokens, 0)).toBe(15_000);
    expect(bySource("codex").reduce((s, r) => s + r.outputTokens, 0)).toBe(700);
    expect(bySource("codex").reduce((s, r) => s + r.cacheReadTokens, 0)).toBe(9_000);
    expect(result.rateLimits).toHaveLength(1);
    expect(result.rateLimits[0]?.windows.map((w) => w.usedPercent)).toEqual([42, 70]);

    // Pi reported exact cost
    expect(bySource("pi")[0]).toMatchObject({ inputTokens: 1_000, outputTokens: 150, reportedCostUsd: 0.042 });
    // Copilot, Gemini, Qwen, OpenCode all normalized
    expect(bySource("copilot")[0]).toMatchObject({ executor: "copilot", inputTokens: 4_000, outputTokens: 300 });
    expect(bySource("gemini")[0]).toMatchObject({ executor: "gemini", inputTokens: 3_000, reasoningTokens: 250 });
    expect(bySource("qwen")[0]).toMatchObject({ executor: "qwen-code", inputTokens: 2_500, outputTokens: 180 });
    expect(bySource("opencode")[0]).toMatchObject({
      executor: "opencode",
      model: "openai/gpt-5.2",
      inputTokens: 2_000,
      cacheReadTokens: 800,
    });
    expect(bySource("agy")[0]).toMatchObject({
      executor: "agy",
      nativeId: "82bdade9-7ba2-4ee2-98ba-bc06e0e90318",
      title: "Agy Summary Title",
      cwd: "/repo/app",
      model: "gemini-4-neon-xhigh",
      inputTokens: 101_250,
      outputTokens: 3_587,
      cacheReadTokens: 99_060,
      cacheWriteTokens: 0,
    });

    // Second scan hits cache cleanly (OpenCode SQLite runner not re-queried)
    await scanNativeUsage({
      roots: [{ source: "opencode", rootPath: opencodeDb }],
      cache,
      queryReadOnlySqlite: () => {
        opencodeSqliteCalls += 1;
        return [];
      },
    });
    expect(opencodeSqliteCalls).toBe(1);
    // Narrowing windows reuse the same database generation and retain the SQL creation-time boundary.
    const narrowed = await scanNativeUsage({
      roots: [{ source: "opencode", rootPath: opencodeDb }],
      cache,
      sinceMs: Date.parse("2026-12-04T16:00:00.001Z"),
      queryReadOnlySqlite: () => {
        throw new Error("unexpected database query");
      },
    });
    expect(narrowed.records).toHaveLength(0);
    await writeFile(opencodeDb, "updated-sqlite-placeholder");
    await scanNativeUsage({
      roots: [{ source: "opencode", rootPath: opencodeDb }],
      cache,
      queryReadOnlySqlite: () => {
        opencodeSqliteCalls++;
        return [];
      },
    });
    expect(opencodeSqliteCalls).toBe(2);

    // Grok Build parsed per-turn modelUsage + summary.json metadata
    expect(bySource("grok")).toHaveLength(1);
    expect(bySource("grok")[0]).toMatchObject({
      source: "grok",
      executor: "grok",
      nativeId: "01a1e41a-36bb-7e20-9620-1a8f7450492b",
      cwd: "/repo/grok-app",
      title: "Grok Build Session",
      model: "grok-4.6",
      inputTokens: 15000,
      outputTokens: 900,
      cacheReadTokens: 10000,
      reasoningTokens: 300,
    });
  });

  it("resolves GEMINI_CLI_HOME to <home>/.gemini/tmp first and falls back to <home>/tmp when only tmp exists", async () => {
    const root = await makeTempDir();

    // 1. Default without GEMINI_CLI_HOME uses <HOME>/.gemini/tmp
    const defaultRoots = resolveDefaultNativeUsageRoots({ HOME: root });
    expect(defaultRoots.find((r) => r.source === "gemini")?.rootPath).toBe(join(root, ".gemini", "tmp"));

    // 2. When GEMINI_CLI_HOME is set and neither exists yet, prefers <GEMINI_CLI_HOME>/.gemini/tmp
    const freshHome = join(root, "fresh-gemini-home");
    const freshRoots = resolveDefaultNativeUsageRoots({ HOME: root, GEMINI_CLI_HOME: freshHome });
    expect(freshRoots.find((r) => r.source === "gemini")?.rootPath).toBe(join(freshHome, ".gemini", "tmp"));

    // 3. When <GEMINI_CLI_HOME>/.gemini/tmp exists, scans it and extracts Gemini usage
    const nestedHome = join(root, "nested-gemini-home");
    const nestedChats = join(nestedHome, ".gemini", "tmp", "hash1", "chats");
    await mkdir(nestedChats, { recursive: true });
    await mkdir(join(nestedHome, "tmp"), { recursive: true });
    await writeFile(
      join(nestedChats, "session-nested.json"),
      JSON.stringify({
        sessionId: "gem-nested-1",
        cwd: "/repo/nested",
        messages: [
          { type: "user", content: "Check nested home" },
          {
            type: "gemini",
            model: "gemini-2.5-pro",
            timestamp: "2026-12-03T14:00:00.000Z",
            tokens: { input: 1_200, output: 150, cached: 200, thoughts: 50 },
          },
        ],
      }),
      "utf8",
    );
    const nestedRoots = resolveDefaultNativeUsageRoots({ HOME: root, GEMINI_CLI_HOME: nestedHome });
    expect(nestedRoots.find((r) => r.source === "gemini")?.rootPath).toBe(join(nestedHome, ".gemini", "tmp"));

    const nestedScan = await scanNativeUsage({
      roots: nestedRoots.filter((r) => r.source === "gemini"),
    });
    expect(nestedScan.records).toHaveLength(1);
    expect(nestedScan.records[0]).toMatchObject({ nativeId: "gem-nested-1", inputTokens: 1_200, outputTokens: 150 });

    // 4. Fallback: when only <GEMINI_CLI_HOME>/tmp exists (legacy direct .gemini override), falls back to tmp
    const directHome = join(root, "direct-gemini-dir");
    const directChats = join(directHome, "tmp", "hash2", "chats");
    await mkdir(directChats, { recursive: true });
    await writeFile(
      join(directChats, "session-direct.json"),
      JSON.stringify({
        sessionId: "gem-direct-1",
        cwd: "/repo/direct",
        messages: [
          { type: "user", content: "Check direct fallback" },
          {
            type: "gemini",
            model: "gemini-2.5-pro",
            timestamp: "2026-12-03T15:00:00.000Z",
            tokens: { input: 900, output: 100 },
          },
        ],
      }),
      "utf8",
    );
    const directRoots = resolveDefaultNativeUsageRoots({ HOME: root, GEMINI_CLI_HOME: directHome });
    expect(directRoots.find((r) => r.source === "gemini")?.rootPath).toBe(join(directHome, "tmp"));

    const directScan = await scanNativeUsage({
      roots: directRoots.filter((r) => r.source === "gemini"),
    });
    expect(directScan.records).toHaveLength(1);
    expect(directScan.records[0]).toMatchObject({ nativeId: "gem-direct-1", inputTokens: 900, outputTokens: 100 });
  });
});
