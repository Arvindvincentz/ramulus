import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createClaudeAdapter } from "./claude.ts";
import { createCodexAdapter } from "./codex.ts";
import { MAX_LINE_BYTES } from "./internal/bounded-jsonl.ts";
import {
  discoverDiskNativeSessions,
  extractDiskNativeSessionIncremental,
  LARGE_HISTORY_FULL_SCAN_MAX_BYTES,
  readDiskNativeHistoryPage,
  resolveDefaultNativeRoots,
} from "./native-history.ts";
import { createPiAdapter } from "./pi.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "ramulus-native-history-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("native-history", () => {
  it("resolves default and overridden native roots from env", () => {
    const defaults = resolveDefaultNativeRoots({ HOME: "/users/alice" });
    expect(defaults).toEqual([
      { executor: "claude", rootDir: "/users/alice/.claude/projects", profileName: null },
      { executor: "codex", rootDir: "/users/alice/.codex", profileName: null },
      { executor: "pi", rootDir: "/users/alice/.pi/agent/sessions", profileName: null },
      { executor: "grok", rootDir: "/users/alice/.grok/sessions", profileName: null },
    ]);

    const overridden = resolveDefaultNativeRoots({
      HOME: "/users/alice",
      CLAUDE_CONFIG_DIR: "/custom/claude",
      CODEX_HOME: "/custom/codex",
      PI_CODING_AGENT_DIR: "/custom/pi",
      GROK_HOME: "/custom/grok",
    });
    expect(overridden).toEqual([
      { executor: "claude", rootDir: "/custom/claude/projects", profileName: null },
      { executor: "codex", rootDir: "/custom/codex", profileName: null },
      { executor: "pi", rootDir: "/custom/pi/sessions", profileName: null },
      { executor: "grok", rootDir: "/custom/grok/sessions", profileName: null },
    ]);
  });

  it("discovers, extracts, redacts, and paginates Claude sessions while skipping sidechains, tmp files, and broken symlinks", async () => {
    const root = await makeTempDir();
    const claudeDir = join(root, "claude-config");
    const projectsRoot = join(claudeDir, "projects");
    // Intentionally lossy slug that cannot be inverted back to the real path with underscores/dots.
    const projectSlugDir = join(projectsRoot, "-Users-alice-my-app-v2");
    await mkdir(projectSlugDir, { recursive: true });

    const realCwd = "/Users/alice/my_app.v2";
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const sessionFile = join(projectSlugDir, `${sessionId}.jsonl`);
    const sidechainOnlyFile = join(projectSlugDir, "sidechain-only.jsonl");
    const tmpFile = join(projectSlugDir, "draft.jsonl.tmp.123");
    const brokenLink = join(projectSlugDir, "broken.jsonl");

    const claudeLines = [
      JSON.stringify({
        type: "user",
        isSidechain: true,
        sessionId,
        cwd: realCwd,
        gitBranch: "feat/history",
        timestamp: "2026-11-20T10:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "Sidechain warmup prompt to ignore" }] },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        gitBranch: "feat/history",
        timestamp: "2026-11-20T10:01:00.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Fix SQLite lock timeout using Bearer secret_token_12345" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        gitBranch: "feat/history",
        timestamp: "2026-11-20T10:01:05.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "thinking", thinking: "Inspecting storage/db.ts busy_timeout" },
            {
              type: "tool_use",
              id: "tu_1",
              name: "Edit",
              input: { file_path: "src/storage/db.ts", old_string: "timeout: 100", new_string: "timeout: 5000" },
            },
            { type: "text", text: "\x1b[32mUpdated\x1b[0m busy_timeout with key sk-ant-api03-abcdefghij123456" },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:01:06.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "Edit succeeded", is_error: false }],
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:02:00.000Z",
        message: { role: "user", content: "Run tests now" },
      }),
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:02:04.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "tool_use", id: "tu_2", name: "Bash", input: { command: "pnpm test" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:02:08.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_2", content: "Test failed: EBUSY", is_error: true }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:02:10.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Found EBUSY on wal checkpoint." }],
        },
      }),
    ];

    await writeFile(sessionFile, `${claudeLines.join("\n")}\n`, "utf8");
    await writeFile(
      sidechainOnlyFile,
      `${JSON.stringify({
        type: "user",
        isSidechain: true,
        sessionId: "side-only",
        cwd: realCwd,
        message: { role: "user", content: "pure sidechain" },
      })}\n`,
      "utf8",
    );
    await writeFile(tmpFile, '{"type":"user","message":{"content":"temp"}}\n', "utf8");
    await symlink(join(projectSlugDir, "does-not-exist.jsonl"), brokenLink).catch(() => {});

    const discovered = await discoverDiskNativeSessions([
      { executor: "claude", rootDir: projectsRoot, profileName: "work" },
    ]);
    expect(discovered).toHaveLength(1);
    const discoveredClaude = discovered[0];
    if (!discoveredClaude) throw new Error("Expected Claude session");
    expect(discoveredClaude).toMatchObject({
      executor: "claude",
      nativeId: sessionId,
      cwd: realCwd,
      branch: "feat/history",
      model: "claude-sonnet-4-6",
      turnCount: 2,
      profileName: "work",
      sourceKind: "disk_jsonl",
    });
    expect(discoveredClaude.title).toContain("Fix SQLite lock timeout");
    expect(discoveredClaude.title).not.toContain("secret_token_12345");
    expect(discoveredClaude.title).not.toContain("Sidechain");

    const extracted = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sessionId,
      filePath: sessionFile,
      existingSession: discoveredClaude,
    });
    expect(extracted.parseStatus).toBe("ok");
    expect(extracted.truncatedIndex).toBe(false);
    expect(extracted.session).toMatchObject({
      turnCount: 2,
      model: "claude-sonnet-4-6",
      hasDiff: true,
      hasTool: true,
      hasError: true,
      modifiedFiles: ["src/storage/db.ts"],
    });
    expect(extracted.docs.some((d) => d.field === "user" && d.content.includes("[REDACTED]"))).toBe(true);
    expect(extracted.docs.some((d) => d.field === "assistant" && d.content.includes("Updated busy_timeout"))).toBe(
      true,
    );
    expect(extracted.docs.some((d) => d.field === "assistant" && d.content.includes("sk-ant-"))).toBe(false);
    expect(extracted.docs.some((d) => d.field === "tool" && d.meta.includes("src/storage/db.ts"))).toBe(true);
    expect(extracted.docs.some((d) => d.field === "error" && d.content.includes("EBUSY"))).toBe(true);
    expect(extracted.docs.some((d) => d.field === "reasoning" && d.aux.includes("busy_timeout"))).toBe(true);

    // Adapter readNativeHistory & readNativeHistoryPage use bounded disk reader (never spawning CLI).
    const claudeAdapter = createClaudeAdapter({ env: { PATH: "/nonexistent", CLAUDE_CONFIG_DIR: claudeDir } });
    const turns = (await claudeAdapter.readNativeHistory?.({ executor: "claude", nativeId: sessionId }, realCwd)) ?? [];
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      turnIndex: 1,
      model: "claude-sonnet-4-6",
      reasoningText: "Inspecting storage/db.ts busy_timeout",
    });
    expect(turns[0]?.tools?.[0]).toMatchObject({
      toolKind: "edit",
      status: "completed",
      files: ["src/storage/db.ts"],
    });
    expect(turns[1]?.tools?.[0]).toMatchObject({ toolKind: "execute", status: "failed" });

    const page = await claudeAdapter.readNativeHistoryPage?.({ executor: "claude", nativeId: sessionId }, realCwd, {
      limit: 1,
    });
    expect(page?.totalTurns).toBe(2);
    expect(page?.hasMore).toBe(true);
    expect(page?.oldestTurnIndex).toBe(2);
    expect(page?.turns).toHaveLength(1);
    expect(page?.turns[0]?.userText).toBe("Run tests now");
  });

  it("discovers Codex sessions via session_index.jsonl + sessions + archived_sessions, skips oversized blobs, and runs zero processes", async () => {
    const root = await makeTempDir();
    const codexHome = join(root, "codex-home");
    const dayDir = join(codexHome, "sessions", "2026", "11", "20");
    const archivedDir = join(codexHome, "archived_sessions");
    await mkdir(dayDir, { recursive: true });
    await mkdir(archivedDir, { recursive: true });

    const id1 = "01a1e4b3-d62f-7202-a89d-82ab79636eae";
    const id2 = "01a1e4b7-51a1-7810-bcd7-bda4a2dd2048";
    const cwd1 = join(root, "repo-alpha");
    const cwd2 = join(root, "repo-beta");
    await mkdir(cwd1, { recursive: true });
    await mkdir(cwd2, { recursive: true });

    // Append-only index where id1 is renamed in a later line.
    await writeFile(
      join(codexHome, "session_index.jsonl"),
      `${[
        JSON.stringify({ id: id1, thread_name: "Initial draft title", updated_at: "2026-11-20T08:00:00Z" }),
        JSON.stringify({ id: id1, thread_name: "Refactor History FTS5 Indexer", updated_at: "2026-11-20T09:00:00Z" }),
      ].join("\n")}\n`,
      "utf8",
    );

    const oversizedBlobLine = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_huge",
        output: "B".repeat(MAX_LINE_BYTES + 64 * 1024),
      },
    });

    const rollout1 = join(dayDir, `rollout-2026-11-20T08-00-00-${id1}.jsonl`);
    const rollout1Lines = [
      JSON.stringify({
        timestamp: "2026-11-20T08:00:00.000Z",
        type: "session_meta",
        payload: {
          id: id1,
          session_id: id1,
          cwd: cwd1,
          timestamp: "2026-11-20T08:00:00.000Z",
          git: { branch: "main" },
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:00:01.000Z",
        type: "turn_context",
        payload: { cwd: cwd1, model: "gpt-6-luna", effort: "high" },
      }),
      // Bootstrap synthetic AGENTS.md + environment_context message that MUST be skipped.
      JSON.stringify({
        timestamp: "2026-11-20T08:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>..." },
            { type: "input_text", text: "<environment_context><cwd>/repo</cwd></environment_context>" },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:00:03.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Add trigram search to history indexer" }],
        },
      }),
      // Duplicate event_msg for the same turn should not double-count.
      JSON.stringify({
        timestamp: "2026-11-20T08:00:03.100Z",
        type: "event_msg",
        payload: { type: "user_message", message: "Add trigram search to history indexer" },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:00:05.000Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Checking SQLite FTS5 trigram options" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:00:06.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call_patch",
          name: "apply_patch",
          input:
            "*** Begin Patch\n*** Update File: apps/host/src/storage/db.ts\n@@\n+CREATE VIRTUAL TABLE conv_fts\n*** End Patch",
        },
      }),
      oversizedBlobLine,
      JSON.stringify({
        timestamp: "2026-11-20T08:00:08.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Added conv_fts trigram table in db.ts." }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:05:00.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Verify tests after oversized line" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:05:05.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "All tests pass cleanly." }],
        },
      }),
    ];
    await writeFile(rollout1, `${rollout1Lines.join("\n")}\n`, "utf8");

    const rollout2 = join(archivedDir, `rollout-2026-11-19T12-00-00-${id2}.jsonl`);
    await writeFile(
      rollout2,
      `${[
        JSON.stringify({
          timestamp: "2026-11-19T12:00:00.000Z",
          type: "session_meta",
          payload: { id: id2, cwd: cwd2, timestamp: "2026-11-19T12:00:00.000Z" },
        }),
        JSON.stringify({
          timestamp: "2026-11-19T12:00:02.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Archived thread without index entry" },
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    // Ensure rollout1 has newer mtime than rollout2.
    await utimes(rollout2, new Date("2026-11-19T12:00:00Z"), new Date("2026-11-19T12:00:00Z"));
    await utimes(rollout1, new Date("2026-11-20T09:00:00Z"), new Date("2026-11-20T09:00:00Z"));

    const discovered = await discoverDiskNativeSessions([{ executor: "codex", rootDir: codexHome }]);
    expect(discovered).toHaveLength(2);
    expect(discovered[0]).toMatchObject({
      executor: "codex",
      nativeId: id1,
      title: "Refactor History FTS5 Indexer",
      cwd: cwd1,
      branch: "main",
      model: "gpt-6-luna",
    });
    expect(discovered[1]).toMatchObject({
      executor: "codex",
      nativeId: id2,
      title: "Archived thread without index entry",
      cwd: cwd2,
    });

    // Incremental extraction skips the >256 KiB blob line and still indexes both turns!
    const firstCodex = discovered[0];
    if (!firstCodex) throw new Error("Expected Codex session");
    const extracted = await extractDiskNativeSessionIncremental({
      executor: "codex",
      nativeId: id1,
      filePath: rollout1,
      existingSession: firstCodex,
    });
    expect(extracted.parseStatus).toBe("partial"); // skippedOversizedLines = 1
    expect(extracted.session).toMatchObject({
      title: "Refactor History FTS5 Indexer",
      turnCount: 2,
      hasDiff: true,
      hasTool: true,
      modifiedFiles: ["apps/host/src/storage/db.ts"],
    });
    expect(extracted.docs.filter((d) => d.field === "user").map((d) => d.content)).toEqual([
      "Add trigram search to history indexer",
      "Verify tests after oversized line",
    ]);

    // Codex adapter works completely disk-first with PATH="/nonexistent" (proves zero subprocess!).
    const codexAdapter = createCodexAdapter({ env: { PATH: "/nonexistent", CODEX_HOME: codexHome } });
    const listed = (await codexAdapter.listNativeSessions?.(cwd1)) ?? [];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ nativeId: id1, title: "Refactor History FTS5 Indexer" });

    const page = await codexAdapter.readNativeHistoryPage?.({ executor: "codex", nativeId: id1 }, cwd1, { limit: 10 });
    expect(page?.totalTurns).toBe(2);
    expect(page?.truncatedLargeFile).toBe(false);
    expect(page?.turns[0]).toMatchObject({
      turnIndex: 1,
      userText: "Add trigram search to history indexer",
      assistantText: "Added conv_fts trigram table in db.ts.",
      reasoningText: "Checking SQLite FTS5 trigram options",
      runtimeModel: { model: "gpt-6-luna", effort: "high" },
      model: "gpt-6-luna",
    });
    expect(page?.turns[0]?.tools?.[0]).toMatchObject({
      toolKind: "edit",
      files: ["apps/host/src/storage/db.ts"],
    });
    expect(page?.turns[1]?.userText).toBe("Verify tests after oversized line");
    expect(page?.turns[1]?.runtimeModel).toBeUndefined();
  });

  it("discovers, extracts, and paginates Pi sessions without spawning pi --mode rpc", async () => {
    const root = await makeTempDir();
    const piDir = join(root, "pi-agent");
    const piProjectDir = join(piDir, "sessions", "--repo-gamma--");
    await mkdir(piProjectDir, { recursive: true });

    const cwd = join(root, "repo-gamma");
    await mkdir(cwd, { recursive: true });
    const piId = "01a20291-fe26-739c-a4bd-553768bd2c94";
    const piFile = join(piProjectDir, `2026-11-22T09-24-11-944Z_${piId}.jsonl`);

    const piLines = [
      JSON.stringify({ type: "session", version: 3, id: piId, timestamp: "2026-11-22T09:24:11.944Z", cwd }),
      JSON.stringify({
        type: "model_change",
        id: "m1",
        parentId: null,
        timestamp: "2026-11-22T09:24:11.950Z",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
      }),
      JSON.stringify({
        type: "message",
        id: "sys1",
        timestamp: "2026-11-22T09:24:12.000Z",
        message: { role: "system", content: "System instructions" },
      }),
      JSON.stringify({
        type: "message",
        id: "u1",
        timestamp: "2026-11-22T09:24:13.000Z",
        message: { role: "user", content: [{ type: "text", text: "Optimize Pi session discovery" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        timestamp: "2026-11-22T09:24:18.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-4-6",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Reading packages/agents/src/pi.ts" },
            {
              type: "toolCall",
              id: "tc1",
              name: "edit",
              arguments: { path: "packages/agents/src/pi.ts", oldText: "rpc", newText: "disk" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "tr1",
        timestamp: "2026-11-22T09:24:19.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "edit",
          isError: false,
          content: [{ type: "text", text: "Edited packages/agents/src/pi.ts" }],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "a2",
        timestamp: "2026-11-22T09:24:20.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-4-6",
          stopReason: "stop",
          content: [{ type: "text", text: "Switched Pi history reading to disk-first." }],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u2",
        timestamp: "2026-11-22T09:25:00.000Z",
        message: { role: "user", content: "Stop mid-run" },
      }),
      JSON.stringify({
        type: "message",
        id: "a3",
        timestamp: "2026-11-22T09:25:02.000Z",
        message: {
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text: "Partial reply" }],
        },
      }),
    ];
    await writeFile(piFile, `${piLines.join("\n")}\n`, "utf8");

    const discovered = await discoverDiskNativeSessions([{ executor: "pi", rootDir: join(piDir, "sessions") }]);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      executor: "pi",
      nativeId: piId,
      cwd,
      model: "anthropic/claude-opus-4-6",
      title: "Optimize Pi session discovery",
      turnCount: 2,
    });

    const piAdapter = createPiAdapter({ env: { PATH: "/nonexistent", PI_CODING_AGENT_DIR: piDir } });
    const listed = (await piAdapter.listNativeSessions?.(cwd)) ?? [];
    expect(listed).toHaveLength(1);
    expect(listed[0]?.nativeId).toBe(piId);

    const page = await piAdapter.readNativeHistoryPage?.({ executor: "pi", nativeId: piId }, cwd);
    expect(page?.totalTurns).toBe(2);
    expect(page?.turns[0]).toMatchObject({
      turnIndex: 1,
      userText: "Optimize Pi session discovery",
      assistantText: "Switched Pi history reading to disk-first.",
      reasoningText: "Reading packages/agents/src/pi.ts",
      model: "anthropic/claude-opus-4-6",
      status: "completed",
    });
    expect(page?.turns[0]?.tools?.[0]).toMatchObject({
      toolKind: "edit",
      files: ["packages/agents/src/pi.ts"],
      status: "completed",
    });
    expect(page?.turns[1]).toMatchObject({
      turnIndex: 2,
      userText: "Stop mid-run",
      assistantText: "Partial reply",
      status: "interrupted",
    });
  });

  it("supports incremental byte-offset re-indexing, file-truncation reset, and maxIndexBytes chunking", async () => {
    const root = await makeTempDir();
    const filePath = join(root, "inc-claude.jsonl");
    const sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const initialLines = [
      JSON.stringify({
        type: "user",
        sessionId: sid,
        cwd: "/work/app",
        timestamp: "2026-11-25T10:00:00.000Z",
        message: { role: "user", content: "Turn one question" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        timestamp: "2026-11-25T10:00:05.000Z",
        message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Turn one answer" }] },
      }),
      JSON.stringify({
        type: "user",
        sessionId: sid,
        timestamp: "2026-11-25T10:01:00.000Z",
        message: { role: "user", content: "Turn two question" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        timestamp: "2026-11-25T10:01:05.000Z",
        message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Turn two answer" }] },
      }),
    ];
    await writeFile(filePath, `${initialLines.join("\n")}\n`, "utf8");

    const pass1 = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: 0,
    });
    expect(pass1.parseStatus).toBe("ok");
    expect(pass1.session.turnCount).toBe(2);
    expect(pass1.docs.map((d) => [d.turnIndex, d.field, d.content])).toEqual([
      [1, "user", "Turn one question"],
      [1, "assistant", "Turn one answer"],
      [2, "user", "Turn two question"],
      [2, "assistant", "Turn two answer"],
    ]);

    // Append turn 3 and resume from pass1.nextOffset — only turn 3 docs are emitted!
    const appendedLines = [
      JSON.stringify({
        type: "user",
        sessionId: sid,
        timestamp: "2026-11-25T10:02:00.000Z",
        message: { role: "user", content: "Turn three incremental" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        timestamp: "2026-11-25T10:02:04.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            {
              type: "tool_use",
              id: "t3",
              name: "Write",
              input: { file_path: "src/new.ts", content: "export const x = 1;" },
            },
            { type: "text", text: "Created src/new.ts" },
          ],
        },
      }),
    ];
    await appendFile(filePath, `${appendedLines.join("\n")}\n`, "utf8");

    const pass2 = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: pass1.nextOffset,
      existingSession: pass1.session,
    });
    expect(pass2.parseStatus).toBe("ok");
    expect(pass2.nextOffset).toBeGreaterThan(pass1.nextOffset);
    expect(pass2.session.turnCount).toBe(3);
    expect(pass2.session.hasDiff).toBe(true);
    expect(pass2.session.modifiedFiles).toEqual(["src/new.ts"]);
    expect(pass2.docs.every((d) => d.turnIndex === 3)).toBe(true);
    expect(pass2.docs.some((d) => d.field === "user" && d.content === "Turn three incremental")).toBe(true);
    expect(pass2.docs.some((d) => d.field === "tool" && d.meta.includes("src/new.ts"))).toBe(true);

    // Budgeted pass via maxIndexBytes truncates cleanly and resumes to completion.
    const budgetedPass1 = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: 0,
      maxIndexBytes: 380,
    });
    expect(budgetedPass1.truncatedIndex).toBe(true);
    expect(budgetedPass1.parseStatus).toBe("partial");
    expect(budgetedPass1.nextOffset).toBeGreaterThan(0);

    const budgetedPass2 = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: budgetedPass1.nextOffset,
      existingSession: budgetedPass1.session,
    });
    expect(budgetedPass2.truncatedIndex).toBe(false);
    expect(budgetedPass2.session.turnCount).toBe(3);

    // Rewriting the file smaller than pass2.nextOffset automatically resets to offset 0.
    await writeFile(filePath, `${initialLines[0]}\n${initialLines[1]}\n`, "utf8");
    const resetPass = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: pass2.nextOffset,
      existingSession: pass2.session,
    });
    expect(resetPass.session.turnCount).toBe(1);
    expect(resetPass.docs.map((d) => d.turnIndex)).toEqual([1, 1]);
  });

  it("paginates multi-turn sessions in reverse and bounds preview on >8 MiB large files", async () => {
    const root = await makeTempDir();
    const multiFile = join(root, "multi-turn.jsonl");
    const multiLines: string[] = [
      JSON.stringify({ type: "session", id: "pi-multi", cwd: "/work/multi", timestamp: "2026-11-26T00:00:00Z" }),
    ];
    for (let i = 1; i <= 12; i += 1) {
      multiLines.push(
        JSON.stringify({
          type: "message",
          timestamp: `2026-11-26T00:${String(i).padStart(2, "0")}:00.000Z`,
          message: { role: "user", content: `Prompt ${i}` },
        }),
        JSON.stringify({
          type: "message",
          timestamp: `2026-11-26T00:${String(i).padStart(2, "0")}:10.000Z`,
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Reply ${i}` }] },
        }),
      );
    }
    await writeFile(multiFile, `${multiLines.join("\n")}\n`, "utf8");

    const page1 = await readDiskNativeHistoryPage({
      executor: "pi",
      nativeId: "pi-multi",
      filePath: multiFile,
      limit: 4,
    });
    expect(page1).toMatchObject({ totalTurns: 12, hasMore: true, oldestTurnIndex: 9, truncatedLargeFile: false });
    expect(page1.turns.map((t) => t.turnIndex)).toEqual([9, 10, 11, 12]);

    const oldest1 = page1.oldestTurnIndex;
    if (oldest1 === null) throw new Error("Expected oldestTurnIndex on page 1");
    const page2 = await readDiskNativeHistoryPage({
      executor: "pi",
      nativeId: "pi-multi",
      filePath: multiFile,
      beforeTurn: oldest1,
      limit: 4,
    });
    expect(page2).toMatchObject({ totalTurns: 12, hasMore: true, oldestTurnIndex: 5 });
    expect(page2.turns.map((t) => t.turnIndex)).toEqual([5, 6, 7, 8]);

    const oldest2 = page2.oldestTurnIndex;
    if (oldest2 === null) throw new Error("Expected oldestTurnIndex on page 2");
    const page3 = await readDiskNativeHistoryPage({
      executor: "pi",
      nativeId: "pi-multi",
      filePath: multiFile,
      beforeTurn: oldest2,
      limit: 10,
    });
    expect(page3).toMatchObject({ totalTurns: 12, hasMore: false, oldestTurnIndex: 1 });
    expect(page3.turns.map((t) => t.turnIndex)).toEqual([1, 2, 3, 4]);

    // Large >8 MiB Codex rollout uses bounded head+tail preview with truncatedLargeFile: true.
    const hugeFile = join(root, "rollout-2026-11-26T00-00-00-99999999-9999-4999-8999-999999999999.jsonl");
    const chunks: string[] = [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "99999999-9999-4999-8999-999999999999", cwd: "/work/huge", timestamp: "2026-11-26T00:00:00Z" },
      }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-luna" } }),
    ];
    const fillerText = "x".repeat(8000);
    // ~9 MiB of earlier turns.
    for (let i = 0; i < 1120; i += 1) {
      chunks.push(
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `old-${i}-${fillerText}` }],
          },
        }),
      );
    }
    chunks.push(
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Latest question on huge file" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Latest answer on huge file" }],
        },
      }),
    );
    await writeFile(hugeFile, `${chunks.join("\n")}\n`, "utf8");

    const startMs = Date.now();
    const hugePage = await readDiskNativeHistoryPage({
      executor: "codex",
      nativeId: "99999999-9999-4999-8999-999999999999",
      filePath: hugeFile,
      limit: 5,
    });
    const elapsedMs = Date.now() - startMs;

    expect(hugePage.truncatedLargeFile).toBe(true);
    expect(hugePage.sourceBytes).toBeGreaterThan(LARGE_HISTORY_FULL_SCAN_MAX_BYTES);
    expect(hugePage.turns.at(-1)).toMatchObject({
      userText: "Latest question on huge file",
      assistantText: "Latest answer on huge file",
      model: "gpt-6-luna",
    });
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("resolves tail native titles for Claude, Pi, and Codex across discovery, incremental extraction, and readDiskNativeHistoryPage", async () => {
    const root = await makeTempDir();
    const cwd = join(root, "ws");
    await mkdir(cwd, { recursive: true });
    const realCwd = await realpath(cwd);

    // 1. Claude large transcript (> 128 KiB) with summary, ai-title, and custom-title appended at the tail.
    const claudeDir = join(root, "claude-tail");
    const claudeProj = join(claudeDir, "projects", realCwd.replaceAll(/[^a-zA-Z0-9-]/g, "-"));
    await mkdir(claudeProj, { recursive: true });
    const claudeId = "claude-tail-title-1";
    const claudeFile = join(claudeProj, `${claudeId}.jsonl`);
    const claudeLines = [
      JSON.stringify({
        type: "user",
        cwd: realCwd,
        sessionId: claudeId,
        message: { role: "user", content: "Initial Claude question" },
      }),
      ...Array.from({ length: 40 }, (_, i) =>
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: `padding-${i}-${"a".repeat(3500)}` }] },
        }),
      ),
      JSON.stringify({ type: "summary", summary: "Summary Fallback Title" }),
      JSON.stringify({ type: "ai-title", aiTitle: "AI Generated Title" }),
      JSON.stringify({ type: "custom-title", customTitle: "User Custom Claude Title" }),
    ];
    await writeFile(claudeFile, `${claudeLines.join("\n")}\n`, "utf8");

    const claudeDiscovered = await discoverDiskNativeSessions([
      { executor: "claude", rootDir: join(claudeDir, "projects") },
    ]);
    expect(claudeDiscovered.find((s) => s.nativeId === claudeId)?.title).toBe("User Custom Claude Title");
    const claudeExtracted = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: claudeId,
      filePath: claudeFile,
    });
    expect(claudeExtracted.session.title).toBe("User Custom Claude Title");
    const claudePage = await readDiskNativeHistoryPage({
      executor: "claude",
      nativeId: claudeId,
      filePath: claudeFile,
    });
    expect(claudePage.title).toBe("User Custom Claude Title");

    // 2. Pi large transcript (> 128 KiB) where a later tail session_info rename overrides the head name.
    const piDir = join(root, "pi-tail");
    const piSessions = join(piDir, "sessions", "encoded-ws");
    await mkdir(piSessions, { recursive: true });
    const piId = "pi-tail-title-1";
    const piFile = join(piSessions, `2026-12-04_${piId}.jsonl`);
    const piLines = [
      JSON.stringify({ type: "session", id: piId, cwd: realCwd, timestamp: "2026-12-04T00:00:00.000Z" }),
      JSON.stringify({ type: "session_info", name: "Old Pi Head Name", timestamp: "2026-12-04T00:00:01.000Z" }),
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "Start Pi task" }] },
        timestamp: "2026-12-04T00:00:02.000Z",
      }),
      ...Array.from({ length: 40 }, (_, i) =>
        JSON.stringify({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: `pi-pad-${i}-${"b".repeat(3500)}` }] },
          timestamp: "2026-12-04T00:01:00.000Z",
        }),
      ),
      JSON.stringify({ type: "session_info", name: "Latest Pi Tail Name", timestamp: "2026-12-04T00:02:00.000Z" }),
    ];
    await writeFile(piFile, `${piLines.join("\n")}\n`, "utf8");

    const piDiscovered = await discoverDiskNativeSessions([{ executor: "pi", rootDir: piSessions }]);
    expect(piDiscovered.find((s) => s.nativeId === piId)?.title).toBe("Latest Pi Tail Name");
    const piPage = await readDiskNativeHistoryPage({ executor: "pi", nativeId: piId, filePath: piFile });
    expect(piPage.title).toBe("Latest Pi Tail Name");

    // 3. Codex readDiskNativeHistoryPage reads thread_name from session_index.jsonl.
    const codexHome = join(root, "codex-title-home");
    const codexDay = join(codexHome, "sessions", "2026", "12", "04");
    await mkdir(codexDay, { recursive: true });
    const codexId = "01a1e4b3-d62f-7202-a89d-82ab79636999";
    await writeFile(
      join(codexHome, "session_index.jsonl"),
      `${JSON.stringify({ id: codexId, thread_name: "Codex Indexed Thread Title", updated_at: "2026-12-04T01:00:00Z" })}\n`,
      "utf8",
    );
    const codexFile = join(codexDay, `rollout-2026-12-04T01-00-00-${codexId}.jsonl`);
    await writeFile(
      codexFile,
      `${[
        JSON.stringify({
          type: "session_meta",
          payload: { id: codexId, cwd: realCwd, timestamp: "2026-12-04T01:00:00Z" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Hello codex" }] },
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    const codexPage = await readDiskNativeHistoryPage({
      executor: "codex",
      nativeId: codexId,
      filePath: codexFile,
      env: { CODEX_HOME: codexHome },
    });
    expect(codexPage.title).toBe("Codex Indexed Thread Title");

    // 4. Grok Build disk discovery, incremental extraction, and pagination from ~/.grok/sessions/<encoded-cwd>/<sid>/
    const grokHome = join(root, "grok-home");
    const grokSid = "01a1e41a-36bb-7e20-9620-1a8f7450492b";
    const grokSessDir = join(grokHome, "sessions", encodeURIComponent(realCwd), grokSid);
    await mkdir(grokSessDir, { recursive: true });
    await writeFile(
      join(grokSessDir, "summary.json"),
      JSON.stringify({
        info: { id: grokSid, cwd: realCwd },
        generated_title: "Grok Build Refactor Plan",
        current_model_id: "grok-4.6",
        created_at: "2026-12-06T10:00:00Z",
        updated_at: "2026-12-06T10:05:00Z",
        next_trace_turn: 1,
      }),
    );
    const grokUpdates = join(grokSessDir, "updates.jsonl");
    await writeFile(
      grokUpdates,
      `${[
        JSON.stringify({
          timestamp: 1796551200,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "Refactor the ACP adapter" },
              _meta: { modelId: "grok-4.6", promptIndex: 0 },
            },
          },
        }),
        JSON.stringify({
          timestamp: 1796551202,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking registry." } },
          },
        }),
        JSON.stringify({
          timestamp: 1796551203,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-grok-1",
              title: "Edit acp-agents.ts",
              kind: "edit",
              rawInput: { path: "packages/agents/src/acp-agents.ts" },
              _meta: { "x.ai/tool": { name: "search_replace", kind: "edit" } },
            },
          },
        }),
        JSON.stringify({
          timestamp: 1796551205,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done " } },
          },
        }),
        JSON.stringify({
          timestamp: 1796551206,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "refactoring!" } },
          },
        }),
        JSON.stringify({
          timestamp: 1796551207,
          method: "_x.ai/session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
          },
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    const grokDiscovered = await discoverDiskNativeSessions([
      { executor: "grok", rootDir: join(grokHome, "sessions") },
    ]);
    expect(grokDiscovered).toHaveLength(1);
    expect(grokDiscovered[0]).toMatchObject({
      executor: "grok",
      nativeId: grokSid,
      cwd: realCwd,
      title: "Grok Build Refactor Plan",
      model: "grok-4.6",
    });
    const grokPage = await readDiskNativeHistoryPage({
      executor: "grok",
      nativeId: grokSid,
      cwd: realCwd,
      env: { GROK_HOME: grokHome },
    });
    expect(grokPage.title).toBe("Grok Build Refactor Plan");
    expect(grokPage.turns).toHaveLength(1);
    expect(grokPage.turns[0]).toMatchObject({
      userText: "Refactor the ACP adapter",
      assistantText: "Done refactoring!",
      reasoningText: "Checking registry.",
      status: "completed",
    });
    expect(grokPage.turns[0]?.tools?.[0]?.toolKind).toBe("edit");
  });

  it("classifies expanded tool names accurately and narrows MCP detection", async () => {
    const root = await makeTempDir();
    const claudeFile = join(root, "tool-kinds.jsonl");
    const toolUses = [
      { id: "t1", name: "powershell", input: { command: "Get-ChildItem" } },
      { id: "t2", name: "BashOutput", input: {} },
      { id: "t3", name: "KillShell", input: {} },
      { id: "t4", name: "Monitor", input: {} },
      { id: "t5", name: "TaskOutput", input: {} },
      { id: "t6", name: "TaskStop", input: {} },
      { id: "t7", name: "repl", input: {} },
      { id: "t8", name: "write_stdin", input: {} },
      { id: "t9", name: "ToolSearch", input: { query: "calendar" } },
      { id: "t10", name: "WebSearch", input: { query: "ramulus" } },
      { id: "t11", name: "web_search", input: { query: "vitest" } },
      { id: "t12", name: "NotebookRead", input: { notebook_path: "nb.ipynb" } },
      { id: "t13", name: "view_image", input: { path: "img.png" } },
      { id: "t14", name: "subagent", input: {} },
      { id: "t15", name: "delegate", input: {} },
      { id: "t16", name: "spawn_agent", input: {} },
      { id: "t17", name: "spawn_subagent", input: {} },
      { id: "t18", name: "invoke_subagent", input: {} },
      { id: "t19", name: "fetch_content", input: { url: "https://example.com" } },
      { id: "t20", name: "mcp__github__list", input: {} },
      { id: "t21", name: "mcp_docs", input: {} },
      { id: "t22", name: "mcp.slack", input: {} },
      { id: "t23", name: "mcp:linear", input: {} },
      { id: "t24", name: "read_mcp_resource", input: {} },
      { id: "t25", name: "list_mcp_resources", input: {} },
      { id: "t26", name: "icmp_probe", input: {} },
    ];
    await writeFile(
      claudeFile,
      `${[
        JSON.stringify({
          type: "user",
          sessionId: "tk-1",
          cwd: "/work",
          message: { role: "user", content: "Check tools" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "tk-1",
          message: { role: "assistant", content: toolUses.map((u) => ({ type: "tool_use", ...u })) },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const page = await readDiskNativeHistoryPage({ executor: "claude", nativeId: "tk-1", filePath: claudeFile });
    const kinds = (page.turns[0]?.tools ?? []).map((t) => t.toolKind);
    expect(kinds).toEqual([
      "execute",
      "execute",
      "execute",
      "execute",
      "execute",
      "execute",
      "execute",
      "execute",
      "search",
      "search",
      "search",
      "read",
      "read",
      "agent",
      "agent",
      "agent",
      "agent",
      "agent",
      "fetch",
      "mcp",
      "mcp",
      "mcp",
      "mcp",
      "mcp",
      "mcp",
      "other",
    ]);
  });

  it("parses Codex item_completed, local_shell_call_output, web_search_call, object diffs, patch tool, dedups Turn 2+, and filters subagent rollouts", async () => {
    const root = await makeTempDir();
    const codexHome = join(root, "codex");
    const dayDir = join(codexHome, "sessions", "2026", "12", "10");
    await mkdir(dayDir, { recursive: true });

    const mainId = "11111111-1111-4111-8111-111111111111";
    const subId = "22222222-2222-4222-8222-222222222222";
    const mainFile = join(dayDir, `rollout-2026-12-10T10-00-00-${mainId}.jsonl`);
    const subFile = join(dayDir, `rollout-2026-12-10T10-01-00-${subId}.jsonl`);

    await writeFile(
      mainFile,
      `${[
        JSON.stringify({ type: "session_meta", payload: { id: mainId, cwd: "/repo/codex", source: "cli" } }),
        // Turn 1: response_item + event_msg duplicate
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Turn one prompt" }] },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Turn one prompt" } }),
        // response_item function_call deduplicated & refined by event_msg item_completed CommandExecution
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_cmd_1",
            name: "shell_command",
            arguments: JSON.stringify({ command: "rg -n token src/auth.ts" }),
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "CommandExecution",
              id: "call_cmd_1",
              command: "rg -n token src/auth.ts",
              parsed_cmd: [{ type: "search", query: "token", path: "src/auth.ts" }],
              aggregated_output: "src/auth.ts:12:token",
              exit_code: 0,
            },
          },
        }),
        // Standalone item_completed: read CommandExecution, FileChange, ImageView, McpToolCall, Extension search & fetch
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "CommandExecution",
              id: "cmd_read_1",
              command: "cat README.md",
              parsed_cmd: [{ type: "read", path: "README.md" }],
              exit_code: 0,
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "FileChange",
              id: "fc_1",
              status: "completed",
              changes: [{ path: "src/auth.ts", kind: "update", diff: "-old\n+new" }],
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "ImageView", id: "img_1", path: "docs/arch.png" } },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "McpToolCall",
              id: "mcp_1",
              server: "linear",
              tool: "list_issues",
              result: { content: [{ type: "text", text: "3 issues" }] },
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: { type: "Extension", id: "ext_search", query: "codex protocol" },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: { type: "Extension", id: "ext_fetch", action: { type: "openPage", url: "https://example.com/spec" } },
          },
        }),
        // local_shell_call + local_shell_call_output failure
        JSON.stringify({
          type: "response_item",
          payload: { type: "local_shell_call", call_id: "lsh_1", action: { command: ["pnpm", "test"] } },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "local_shell_call_output", call_id: "lsh_1", output: "Exit code: 1\nFAIL src/a.test.ts" },
        }),
        // web_search_call: queries[] -> search, openPage -> fetch
        JSON.stringify({
          type: "response_item",
          payload: { type: "web_search_call", id: "ws_1", action: { type: "search", queries: ["alpha", "beta"] } },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "web_search_call",
            id: "ws_2",
            action: { type: "openPage", url: "https://docs.example.com" },
          },
        }),
        // object-typed patch call
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            call_id: "patch_obj_1",
            name: "patch",
            input: {
              patch:
                "*** Begin Patch\n*** Update File: src/patch-target.ts\n@@\n+export const ok = true;\n*** End Patch",
            },
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reply one" }] },
        }),
        // Turn 2 & Turn 3: both response_item + event_msg must NOT double-count in discoverCodexTarget!
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Turn two prompt" }] },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Turn two prompt" } }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reply two" }] },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Turn three prompt" }] },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Turn three prompt" } }),
      ].join("\n")}\n`,
      "utf8",
    );

    // Subagent rollout must be filtered out during discovery
    await writeFile(
      subFile,
      `${[
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: subId,
            cwd: "/repo/codex",
            source: { subagent: { thread_spawn: { parent_thread_id: mainId } } },
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Subagent task" }] },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const discovered = await discoverDiskNativeSessions([{ executor: "codex", rootDir: codexHome }]);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.nativeId).toBe(mainId);
    expect(discovered[0]?.turnCount).toBe(3);

    const page = await readDiskNativeHistoryPage({ executor: "codex", nativeId: mainId, filePath: mainFile });
    expect(page.totalTurns).toBe(3);
    const tools = page.turns[0]?.tools ?? [];
    // Deduplication: call_cmd_1 should appear ONCE, refined to "search" with src/auth.ts!
    expect(tools.filter((t) => t.title.includes("rg -n token"))).toHaveLength(1);
    expect(tools[0]).toMatchObject({ toolKind: "search", files: ["src/auth.ts"], status: "completed" });
    expect(tools.find((t) => t.title.includes("cat README.md"))).toMatchObject({
      toolKind: "read",
      files: ["README.md"],
    });
    expect(tools.find((t) => t.toolKind === "edit" && t.files.includes("src/auth.ts"))).toBeDefined();
    expect(tools.find((t) => t.toolKind === "read" && t.files.includes("docs/arch.png"))).toBeDefined();
    expect(tools.find((t) => t.toolKind === "mcp" && t.title === "linear.list_issues")).toMatchObject({
      outputPreview: "3 issues",
    });
    expect(tools.find((t) => t.toolKind === "search" && t.title.includes("codex protocol"))).toBeDefined();
    expect(tools.find((t) => t.toolKind === "fetch" && t.title.includes("https://example.com/spec"))).toBeDefined();
    expect(tools.find((t) => t.title === "pnpm test")).toMatchObject({
      toolKind: "execute",
      status: "failed",
      outputPreview: "Exit code: 1\nFAIL src/a.test.ts",
    });
    expect(tools.find((t) => t.toolKind === "search" && t.title.includes("alpha · beta"))).toBeDefined();
    expect(tools.find((t) => t.toolKind === "fetch" && t.title.includes("https://docs.example.com"))).toBeDefined();
    expect(tools.find((t) => t.files.includes("src/patch-target.ts"))).toMatchObject({ toolKind: "edit" });

    const extracted = await extractDiskNativeSessionIncremental({
      executor: "codex",
      nativeId: mainId,
      filePath: mainFile,
    });
    expect(extracted.session.hasDiff).toBe(true);
    expect(extracted.session.hasError).toBe(true);
    expect(extracted.session.modifiedFiles).toEqual(expect.arrayContaining(["src/auth.ts", "src/patch-target.ts"]));
    expect(extracted.docs.some((d) => d.field === "tool" && d.content.includes("export const ok = true;"))).toBe(true);
    expect(extracted.docs.some((d) => d.field === "tool" && d.content.includes("-old\n+new"))).toBe(true);
  });

  it("skips Claude isMeta/isCompactSummary user entries, extracts MultiEdit & NotebookEdit diffs, and records assistant API errors", async () => {
    const root = await makeTempDir();
    const projectsRoot = join(root, "claude", "projects");
    const projDir = join(projectsRoot, "-work-app");
    await mkdir(projDir, { recursive: true });
    const sid = "claude-meta-err-1";
    const filePath = join(projDir, `${sid}.jsonl`);

    await writeFile(
      filePath,
      `${[
        JSON.stringify({
          type: "user",
          isMeta: true,
          sessionId: sid,
          cwd: "/work/app",
          message: { role: "user", content: "Synthetic meta caveat must be ignored" },
        }),
        JSON.stringify({
          type: "user",
          isCompactSummary: true,
          sessionId: sid,
          cwd: "/work/app",
          message: { role: "user", content: "Compaction summary must not become title or turn" },
        }),
        JSON.stringify({
          type: "user",
          sessionId: sid,
          cwd: "/work/app",
          message: { role: "user", content: "Real first user prompt" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: sid,
          message: {
            role: "assistant",
            model: "claude-opus-4-6",
            content: [
              {
                type: "tool_use",
                id: "me1",
                name: "MultiEdit",
                input: {
                  file_path: "src/app.ts",
                  edits: [
                    { old_string: "const a = 1", new_string: "const a = 2" },
                    { old_string: "const b = 3", new_string: "const b = 4" },
                  ],
                },
              },
              {
                type: "tool_use",
                id: "nb1",
                name: "NotebookEdit",
                input: { notebook_path: "analysis.ipynb", new_source: "print('updated cell')" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId: sid,
          cwd: "/work/app",
          message: { role: "user", content: "Trigger API error" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: sid,
          isApiErrorMessage: true,
          error: "rate_limit",
          message: {
            role: "assistant",
            model: "claude-opus-4-6",
            content: [{ type: "text", text: "API Error: 429 rate limit exceeded" }],
          },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const discovered = await discoverDiskNativeSessions([{ executor: "claude", rootDir: projectsRoot }]);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      nativeId: sid,
      title: "Real first user prompt",
      preview: "Real first user prompt",
      turnCount: 2,
    });

    const extracted = await extractDiskNativeSessionIncremental({ executor: "claude", nativeId: sid, filePath });
    expect(extracted.session.turnCount).toBe(2);
    expect(extracted.session.hasDiff).toBe(true);
    expect(extracted.session.hasError).toBe(true);
    expect(extracted.session.modifiedFiles).toEqual(expect.arrayContaining(["src/app.ts", "analysis.ipynb"]));
    expect(
      extracted.docs.some(
        (d) => d.field === "tool" && d.content.includes("+ const a = 2") && d.content.includes("+ const b = 4"),
      ),
    ).toBe(true);
    expect(extracted.docs.some((d) => d.field === "tool" && d.content.includes("+ print('updated cell')"))).toBe(true);
    expect(
      extracted.docs.some((d) => d.field === "error" && d.meta === "rate_limit" && d.content.includes("429")),
    ).toBe(true);

    const page = await readDiskNativeHistoryPage({ executor: "claude", nativeId: sid, filePath });
    expect(page.totalTurns).toBe(2);
    expect(page.turns[0]?.userText).toBe("Real first user prompt");
    expect(page.turns[1]?.status).toBe("failed");
  });

  it("reconstructs Pi active branch tree, handles context_edit/compaction/branch_summary/bashExecution/edits[], and expands >32 KiB discovery head", async () => {
    const root = await makeTempDir();
    const piSessions = join(root, "pi", "sessions", "proj");
    await mkdir(piSessions, { recursive: true });
    const piId = "pi-tree-1";
    const piFile = join(piSessions, `2026-12-10_${piId}.jsonl`);

    await writeFile(
      piFile,
      `${[
        JSON.stringify({ type: "session", version: 3, id: piId, cwd: "/repo/pi", timestamp: "2026-12-10T10:00:00Z" }),
        JSON.stringify({
          type: "model_change",
          id: "m1",
          parentId: null,
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
        }),
        JSON.stringify({
          type: "message",
          id: "u1",
          parentId: "m1",
          message: { role: "user", content: "Root prompt" },
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          parentId: "u1",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Root answer" }] },
        }),
        // Abandoned branch off a1
        JSON.stringify({
          type: "message",
          id: "u_dead",
          parentId: "a1",
          message: { role: "user", content: "Abandoned branch prompt" },
        }),
        JSON.stringify({
          type: "message",
          id: "a_dead",
          parentId: "u_dead",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Abandoned answer" }] },
        }),
        // Active branch off a1 with branch_summary, compaction, bashExecution, Pi 1.10 edits[], and context_edit
        JSON.stringify({
          type: "branch_summary",
          id: "bs1",
          parentId: "a1",
          fromId: "a_dead",
          summary: "Dropped dead path",
        }),
        JSON.stringify({
          type: "message",
          id: "u_drop",
          parentId: "bs1",
          message: { role: "user", content: "Will be deleted by context_edit" },
        }),
        JSON.stringify({ type: "context_edit", id: "ce1", parentId: "u_drop", deletedIds: ["u_drop"] }),
        JSON.stringify({
          type: "message",
          id: "u2",
          parentId: "ce1",
          message: { role: "user", content: "Active branch prompt" },
        }),
        JSON.stringify({
          type: "message",
          id: "bash1",
          parentId: "u2",
          message: { role: "bashExecution", command: "git status -s", output: " M src/pi.ts", exitCode: 0 },
        }),
        JSON.stringify({
          type: "message",
          id: "a2",
          parentId: "bash1",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [
              {
                type: "toolCall",
                id: "tc_edits",
                name: "edit",
                arguments: {
                  path: "src/pi.ts",
                  edits: [
                    { oldText: "foo()", newText: "bar()" },
                    { oldText: "oldVar", newText: "newVar" },
                  ],
                },
              },
              { type: "text", text: "Applied multi-edit cleanly." },
            ],
          },
        }),
        JSON.stringify({ type: "compaction", id: "cmp1", parentId: "a2", summary: "Compacted earlier context" }),
      ].join("\n")}\n`,
      "utf8",
    );

    const discovered = await discoverDiskNativeSessions([{ executor: "pi", rootDir: piSessions }]);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      nativeId: piId,
      title: "Root prompt",
      turnCount: 2, // Root prompt + Active branch prompt (abandoned + context_edit deleted excluded!)
    });

    const page = await readDiskNativeHistoryPage({ executor: "pi", nativeId: piId, filePath: piFile });
    expect(page.totalTurns).toBe(2);
    expect(page.turns.map((t) => t.userText)).toEqual(["Root prompt", "Active branch prompt"]);
    expect(page.turns[0]?.assistantText).toContain("[Branch summary]\nDropped dead path");
    expect(page.turns[1]?.assistantText).toContain("[Context compacted]\nCompacted earlier context");
    expect(page.turns[1]?.tools?.[0]).toMatchObject({
      toolKind: "execute",
      title: "git status -s",
      outputPreview: "M src/pi.ts",
      status: "completed",
    });
    expect(page.turns[1]?.tools?.[1]).toMatchObject({ toolKind: "edit", files: ["src/pi.ts"] });

    const extracted = await extractDiskNativeSessionIncremental({ executor: "pi", nativeId: piId, filePath: piFile });
    expect(extracted.session.turnCount).toBe(2);
    expect(extracted.docs.some((d) => d.content.includes("Abandoned"))).toBe(false);
    expect(extracted.docs.some((d) => d.content.includes("Will be deleted"))).toBe(false);
    expect(
      extracted.docs.some((d) => d.field === "tool" && d.content.includes("+ bar()") && d.content.includes("+ newVar")),
    ).toBe(true);

    // Expanded 128 KiB head fallback recovers firstUserPrompt after >32 KiB prelude
    const piPreludeId = "pi-prelude-1";
    const piPreludeFile = join(piSessions, `2026-12-11_${piPreludeId}.jsonl`);
    const preludeLines = [
      JSON.stringify({ type: "session", version: 3, id: piPreludeId, cwd: "/repo/pi-prelude" }),
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({ type: "custom", id: `pad-${i}`, data: "P".repeat(3500) }),
      ),
      JSON.stringify({
        type: "message",
        id: "u_after_prelude",
        message: { role: "user", content: "Found past 32 KiB" },
      }),
    ];
    await writeFile(piPreludeFile, `${preludeLines.join("\n")}\n`, "utf8");
    const discoveredPrelude = await discoverDiskNativeSessions([{ executor: "pi", rootDir: piSessions }]);
    expect(discoveredPrelude.find((s) => s.nativeId === piPreludeId)).toMatchObject({
      title: "Found past 32 KiB",
      turnCount: 1,
    });
  });

  it("handles Grok write/mcp/agent tool kinds, tool_call_update diffs/files, and returns null turnCount on head-truncated large files", async () => {
    const root = await makeTempDir();
    const grokHome = join(root, "grok");
    const grokSid = "grok-upd-1";
    const grokSessDir = join(grokHome, "sessions", encodeURIComponent("/repo/grok"), grokSid);
    await mkdir(grokSessDir, { recursive: true });
    const grokUpdates = join(grokSessDir, "updates.jsonl");

    await writeFile(
      grokUpdates,
      `${[
        JSON.stringify({
          timestamp: 1796551200,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Update files via Grok" } },
          },
        }),
        JSON.stringify({
          timestamp: 1796551201,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "tool_call", toolCallId: "g1", title: "Create file", kind: "write", rawInput: {} },
          },
        }),
        JSON.stringify({
          timestamp: 1796551202,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "g1",
              status: "completed",
              locations: [{ path: "src/created.ts" }],
              content: [
                { type: "diff", path: "src/created.ts", oldText: "", newText: "export const created = 1;" },
                { type: "content", content: { type: "text", text: "Wrote src/created.ts" } },
              ],
            },
          },
        }),
        JSON.stringify({
          timestamp: 1796551203,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "tool_call", toolCallId: "g2", title: "Linear", kind: "mcp", rawInput: {} },
          },
        }),
        JSON.stringify({
          timestamp: 1796551204,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "tool_call", toolCallId: "g3", title: "Reviewer", kind: "agent", rawInput: {} },
          },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const grokExtracted = await extractDiskNativeSessionIncremental({
      executor: "grok",
      nativeId: grokSid,
      filePath: grokUpdates,
    });
    expect(grokExtracted.session.hasDiff).toBe(true);
    expect(grokExtracted.session.modifiedFiles).toContain("src/created.ts");
    expect(
      grokExtracted.docs.some((d) => d.field === "tool" && d.content.includes("+ export const created = 1;")),
    ).toBe(true);

    const grokPage = await readDiskNativeHistoryPage({ executor: "grok", nativeId: grokSid, filePath: grokUpdates });
    expect(grokPage.turns[0]?.tools?.map((t) => t.toolKind)).toEqual(["write", "mcp", "agent"]);
    expect(grokPage.turns[0]?.tools?.[0]).toMatchObject({
      files: ["src/created.ts"],
      outputPreview: "Wrote src/created.ts",
    });

    // Large head-truncated files (> 128 KiB) must honestly report turnCount: null across Claude, Codex, and Pi!
    const largeClaudeDir = join(root, "large-claude", "projects", "-work");
    const largeCodexDir = join(root, "large-codex", "sessions", "2026", "12", "10");
    const largePiDir = join(root, "large-pi", "sessions", "proj");
    await mkdir(largeClaudeDir, { recursive: true });
    await mkdir(largeCodexDir, { recursive: true });
    await mkdir(largePiDir, { recursive: true });
    const bigPad = "z".repeat(4000);

    await writeFile(
      join(largeClaudeDir, "lc-1.jsonl"),
      `${[
        JSON.stringify({ type: "user", sessionId: "lc-1", cwd: "/work", message: { role: "user", content: "Turn 1" } }),
        ...Array.from({ length: 40 }, () =>
          JSON.stringify({
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: bigPad }] },
          }),
        ),
      ].join("\n")}\n`,
      "utf8",
    );
    await writeFile(
      join(largeCodexDir, "rollout-2026-12-10T00-00-00-33333333-3333-4333-8333-333333333333.jsonl"),
      `${[
        JSON.stringify({ type: "session_meta", payload: { id: "33333333-3333-4333-8333-333333333333", cwd: "/work" } }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Turn 1" }] },
        }),
        ...Array.from({ length: 40 }, () =>
          JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: bigPad }] },
          }),
        ),
      ].join("\n")}\n`,
      "utf8",
    );
    await writeFile(
      join(largePiDir, "2026-12-10_lp-1.jsonl"),
      `${[
        JSON.stringify({ type: "session", id: "lp-1", cwd: "/work" }),
        JSON.stringify({ type: "message", message: { role: "user", content: "Turn 1" } }),
        ...Array.from({ length: 40 }, () =>
          JSON.stringify({
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: bigPad }] },
          }),
        ),
      ].join("\n")}\n`,
      "utf8",
    );

    const largeDiscovered = await discoverDiskNativeSessions([
      { executor: "claude", rootDir: join(root, "large-claude", "projects") },
      { executor: "codex", rootDir: join(root, "large-codex") },
      { executor: "pi", rootDir: largePiDir },
    ]);
    expect(largeDiscovered.find((s) => s.nativeId === "lc-1")?.turnCount).toBeNull();
    expect(largeDiscovered.find((s) => s.nativeId === "33333333-3333-4333-8333-333333333333")?.turnCount).toBeNull();
    expect(largeDiscovered.find((s) => s.nativeId === "lp-1")?.turnCount).toBeNull();
  });

  it("classifies Codex array CommandExecution, exec_command_begin, and local_shell_call via classifyCodexCommand without file:// leaks", async () => {
    const root = await makeTempDir();
    const codexHome = join(root, "codex");
    const dayDir = join(codexHome, "sessions", "2026", "12", "14");
    await mkdir(dayDir, { recursive: true });

    const sid = "44444444-4444-4444-8444-444444444444";
    const filePath = join(dayDir, `rollout-2026-12-14T10-00-00-${sid}.jsonl`);

    await writeFile(
      filePath,
      `${[
        JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: "/repo/codex", source: "cli" } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Inspect skills and code" }],
          },
        }),
        // 1. Array command with $RAMULUS_SKILLS_DIR + file:// cwd + unknown parsed_cmd -> classified as read
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "CommandExecution",
              id: "call_skill_read",
              command: [
                "/bin/zsh",
                "-lc",
                "cat \"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md\" && printf '\\n---\\n' && cat SOUL.md",
              ],
              cwd: "file:///repo/codex",
              parsed_cmd: [{ type: "unknown", cmd: 'cat "$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"' }],
              exit_code: 0,
            },
          },
        }),
        // 2. exec_command_begin with array command and file:// URI path -> classified as search without file: prefix
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "exec_command_begin",
            call_id: "call_begin_search",
            command: ["/bin/zsh", "-lc", "rg -n 'MAGIC_TOKEN' src/"],
            cwd: "file:///repo/codex",
            parsed_cmd: [{ type: "search", query: "MAGIC_TOKEN", path: "file:///repo/codex/src" }],
          },
        }),
        // 3. Array command invoking $RAMULUS_CLI_BIN in word 0 -> stays execute with clean unwrapped title
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "CommandExecution",
              id: "call_cli_exec",
              command: ["/bin/zsh", "-lc", '"$RAMULUS_CLI_BIN" context --json'],
              cwd: "file:///repo/codex",
              parsed_cmd: [{ type: "unknown", cmd: '"$RAMULUS_CLI_BIN" context --json' }],
              exit_code: 0,
            },
          },
        }),
        // 4. local_shell_call with array shell wrapper -> classified as read
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "local_shell_call",
            call_id: "call_local_read",
            action: { command: ["/bin/zsh", "-lc", "cat src/beta.ts"], working_directory: "file:///repo/codex" },
          },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const page = await readDiskNativeHistoryPage({ executor: "codex", nativeId: sid, filePath });
    const tools = page.turns[0]?.tools ?? [];

    expect(tools.find((t) => t.title.includes("$RAMULUS_SKILLS_DIR"))).toMatchObject({
      toolKind: "read",
      title: "cat \"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md\" && printf '\\n---\\n' && cat SOUL.md",
      files: ["$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md", "SOUL.md"],
    });
    expect(tools.find((t) => t.title === "rg -n 'MAGIC_TOKEN' src/")).toMatchObject({
      toolKind: "search",
      files: ["src"],
    });
    expect(tools.find((t) => t.title === '"$RAMULUS_CLI_BIN" context --json')).toMatchObject({
      toolKind: "execute",
      files: [],
    });
    expect(tools.find((t) => t.title === "cat src/beta.ts")).toMatchObject({
      toolKind: "read",
      files: ["src/beta.ts"],
    });
    // Zero file: URI leaks in any tool title or extracted file path
    for (const tool of tools) {
      expect(tool.title).not.toContain("file:");
      for (const f of tool.files) {
        expect(f).not.toContain("file:");
      }
    }
  });

  it("strips injected Ramulus prompt envelopes from discovered disk titles across Claude, Codex, Pi, and Grok", async () => {
    const root = await makeTempDir();
    const claudeProjects = join(root, "claude", "projects", "-repo");
    const codexHome = join(root, "codex");
    const codexDay = join(codexHome, "sessions", "2026", "12", "15");
    const piDir = join(root, "pi", "sessions", "--repo--");
    const grokDir = join(root, "grok", "sessions", encodeURIComponent("/repo/app"), "grok-injected");
    await Promise.all([
      mkdir(claudeProjects, { recursive: true }),
      mkdir(codexDay, { recursive: true }),
      mkdir(piDir, { recursive: true }),
      mkdir(grokDir, { recursive: true }),
    ]);

    const injectedUserPrompt =
      "<ramulus-library-context>\n## Ramulus Environment\n- Env: Host This Mac\n</ramulus-library-context>\n\nFix OAuth token refresh timeout";

    // Claude: first user message starts with <ramulus-library-context>
    const claudeId = "55555555-5555-4555-8555-555555555555";
    await writeFile(
      join(claudeProjects, `${claudeId}.jsonl`),
      `${JSON.stringify({
        type: "user",
        sessionId: claudeId,
        cwd: "/repo/app",
        timestamp: "2026-12-15T10:00:00.000Z",
        message: { role: "user", content: injectedUserPrompt },
      })}\n`,
      "utf8",
    );

    // Codex: session_index.jsonl has an injected prompt title -> rejected, falls back to clean user text
    const codexId = "66666666-6666-4666-8666-666666666666";
    await writeFile(
      join(codexHome, "session_index.jsonl"),
      `${JSON.stringify({
        id: codexId,
        thread_name: "<ramulus-library-context> ## Ramulus Environment",
        updated_at: "2026-12-15T10:00:05.000Z",
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(codexDay, `rollout-2026-12-15T10-00-00-${codexId}.jsonl`),
      `${[
        JSON.stringify({ type: "session_meta", payload: { id: codexId, cwd: "/repo/app" } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: injectedUserPrompt }],
          },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    // Pi: session_info has an injected name -> rejected, falls back to clean first user text
    const piId = "77777777-7777-4777-8777-777777777777";
    await writeFile(
      join(piDir, `2026-12-15T10-00-00-000Z_${piId}.jsonl`),
      `${[
        JSON.stringify({
          type: "session",
          version: 3,
          id: piId,
          timestamp: "2026-12-15T10:00:00.000Z",
          cwd: "/repo/app",
        }),
        JSON.stringify({ type: "session_info", name: "## Ramulus Environment - Env: Host This Mac" }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-15T10:00:01.000Z",
          message: { role: "user", content: injectedUserPrompt },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    // Grok: summary.json has an injected generated_title -> rejected, falls back to clean user_message_chunk
    await writeFile(
      join(grokDir, "summary.json"),
      JSON.stringify({
        info: { id: "grok-injected", cwd: "/repo/app" },
        generated_title: "## Ramulus Environment",
        created_at: "2026-12-15T10:00:00.000Z",
        updated_at: "2026-12-15T10:00:02.000Z",
      }),
      "utf8",
    );
    await writeFile(
      join(grokDir, "updates.jsonl"),
      `${JSON.stringify({
        method: "session/update",
        params: {
          sessionId: "grok-injected",
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: injectedUserPrompt },
          },
        },
      })}\n`,
      "utf8",
    );

    const discovered = await discoverDiskNativeSessions([
      { executor: "claude", rootDir: join(root, "claude", "projects") },
      { executor: "codex", rootDir: codexHome },
      { executor: "pi", rootDir: join(root, "pi", "sessions") },
      { executor: "grok", rootDir: join(root, "grok", "sessions") },
    ]);

    const byExecutor = new Map(discovered.map((s) => [s.executor, s]));
    expect(byExecutor.get("claude")?.title).toBe("Fix OAuth token refresh timeout");
    expect(byExecutor.get("codex")?.title).toBe("Fix OAuth token refresh timeout");
    expect(byExecutor.get("pi")?.title).toBe("Fix OAuth token refresh timeout");
    expect(byExecutor.get("grok")?.title).toBe("Fix OAuth token refresh timeout");
  });
});
