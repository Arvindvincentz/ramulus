import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAgentAdapters, resolveDefaultNativeUsageRoots, scanNativeUsage } from "@ramulus/agents";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queryReadOnlySqlite } from "../storage/readonly-sqlite.ts";

describe("Native metadata discovery for ACP sessions", () => {
  let home: string;
  let cwd: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "acp-sessions-"));
    cwd = join(home, "repo");
    mkdirSync(cwd);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });
  function adapter(id: string) {
    const result = createAgentAdapters({ env: { HOME: home, PATH: "" } }).find((a) => a.id === id);
    if (!result) throw new Error(id);
    return result;
  }
  function db(path: string, init: (db: Database.Database) => void) {
    mkdirSync(dirname(path), { recursive: true });
    const handle = new Database(path);
    try {
      init(handle);
    } finally {
      handle.close();
    }
  }
  const opts = { scope: "workspace", queryReadOnlySqlite } as const;
  it("reads Kilo, Cline and MiniMax metadata without launching the CLI, respecting workspace and parent filters", async () => {
    const roots = resolveDefaultNativeUsageRoots({ HOME: home });
    db(roots.find((r) => r.source === "kilo")!.rootPath, (handle) => {
      handle.exec(
        "CREATE TABLE session (id TEXT,directory TEXT,title TEXT,time_updated INTEGER,parent_id TEXT,time_archived INTEGER,time_created INTEGER DEFAULT 0); CREATE TABLE message (session_id TEXT, time_created INTEGER,data TEXT)",
      );
      const insert = handle.prepare(
        "INSERT INTO session(id,directory,title,time_updated,parent_id,time_archived) VALUES(?,?,?,?,?,?)",
      );
      insert.run("parent", cwd, "Kilo session", 120, null, null);
      insert.run("child", cwd, "Kilo child", 220, "parent", null);
      insert.run("old", cwd, "Archived", 97, null, 120);
      insert.run("other", join(home, "other"), "Other", 210, null, null);
      handle.prepare("INSERT INTO message VALUES(?,?,?)").run(
        "parent",
        1730000000000,
        JSON.stringify({
          role: "assistant",
          modelID: "example",
          tokens: { input: 20, output: 11, reasoning: 2, cache: { read: 6, write: 3 } },
        }),
      );
    });
    db(roots.find((r) => r.source === "minimax-code")!.rootPath, (handle) => {
      handle.exec(
        "CREATE TABLE local_runtime_sessions (session_id TEXT,workspace_dir TEXT,title TEXT,updated_at_ms INTEGER,archived INTEGER,visibility TEXT,parent_session_id TEXT,session_kind TEXT); CREATE TABLE local_runtime_token_usage (id INTEGER,session_id TEXT,ts INTEGER,model TEXT,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,cost_usd REAL)",
      );
      const insert = handle.prepare("INSERT INTO local_runtime_sessions VALUES(?,?,?,?,0,?,NULL,?)");
      insert.run("mvs_a", cwd, "MiniMax session", 140, "visible", "conversation");
      insert.run("mvs_b", cwd, "MiniMax hidden", 155, "hidden", "conversation");
      insert.run("mvs_c", cwd, "MiniMax cron", 177, "visible", "cron");
      handle.exec("INSERT INTO local_runtime_token_usage VALUES(1,'mvs_a',1730000000000,'model',10,11,1,12,3,0.12)");
    });
    db(join(home, ".cline/data/db/sessions.db"), (handle) => {
      handle.exec(
        "CREATE TABLE sessions (session_id TEXT, cwd TEXT, metadata_json TEXT, prompt TEXT, updated_at TEXT, is_subagent INTEGER,parent_session_id TEXT)",
      );
      handle
        .prepare("INSERT INTO sessions VALUES('cline-1',?,?,?,'2026-11-05T12:00:00Z',0,NULL)")
        .run(cwd, JSON.stringify({ title: "Cline session" }), "prompt");
    });
    for (const [id, title] of [
      ["kilo", "Kilo session"],
      ["minimax-code", "MiniMax session"],
      ["cline", "Cline session"],
    ] as const) {
      const a = adapter(id);
      expect(await a.listNativeSessions?.(cwd, opts)).toMatchObject([{ title, cwd, executor: id }]);
      expect(await a.listNativeSessions?.(join(cwd, "another"), opts)).toEqual([]);
      expect(await a.listNativeSessions?.(cwd, { ...opts, signal: AbortSignal.abort() })).toEqual([]);
    }
    const usage = await scanNativeUsage({ roots, queryReadOnlySqlite });
    expect(usage.records).toHaveLength(2);
    expect(usage.records.find((r) => r.executor === "kilo")).toMatchObject({
      nativeId: "parent",
      inputTokens: 29,
      outputTokens: 11,
      cwd,
    });
    expect(usage.records.find((r) => r.executor === "minimax-code")).toMatchObject({
      nativeId: "mvs_a",
      inputTokens: 25,
      cacheReadTokens: 12,
      reasoningTokens: 1,
      cwd,
      reportedCostUsd: 0.12,
    });
  });
  it("counts only new assistant messages generated after a Kilo fork", async () => {
    const root = resolveDefaultNativeUsageRoots({ HOME: home }).find((r) => r.source === "kilo")!;
    db(root.rootPath, (handle) => {
      handle.exec(
        "CREATE TABLE session (id TEXT,directory TEXT,title TEXT,time_created INTEGER); CREATE TABLE message(session_id TEXT,time_created INTEGER,data TEXT)",
      );
      const session = handle.prepare("INSERT INTO session VALUES(?,?,?,?)");
      session.run("original", cwd, "Original", 1730000000000);
      session.run("forked", cwd, "Fork", 1730000002000);
      const message = handle.prepare("INSERT INTO message VALUES(?,?,?)");
      const inherited = JSON.stringify({ role: "assistant", modelID: "example", tokens: { input: 20, output: 11 } });
      message.run("original", 1730000001000, inherited);
      message.run("forked", 1730000001000, inherited);
      message.run(
        "forked",
        1730000003000,
        JSON.stringify({ role: "assistant", modelID: "example", tokens: { input: 8, output: 5 } }),
      );
    });
    const usage = await scanNativeUsage({ roots: [root], queryReadOnlySqlite });
    expect(usage.records.map((r) => [r.nativeId, r.inputTokens, r.outputTokens])).toEqual([
      ["original", 20, 11],
      ["forked", 8, 5],
    ]);
  });

  it("lists scoped Gemini and CodeBuddy sessions and deduplicates usage updates without leaking a different workspace", async () => {
    const folder = join(home, ".gemini/tmp/project/chats");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "session-one.jsonl"),
      [
        { sessionId: "s-gem", directories: [cwd] },
        { type: "user", id: "q", content: [{ text: "User prompt" }] },
        { type: "gemini", id: "r1", tokens: { input: 1, output: 1 } },
        { type: "gemini", id: "r1", tokens: { input: 14, output: 6 } },
        { type: "gemini", id: "r2", tokens: { input: 65, output: 5 } },
        { $rewindTo: "r2" },
        { $set: { summary: "Confirmed title" } },
      ]
        .map((d) => JSON.stringify(d))
        .join("\n"),
    );
    writeFileSync(
      join(folder, "session-other.json"),
      JSON.stringify({ sessionId: "other", cwd: join(home, "other"), summary: "Other project" }),
    );
    const buddy = join(home, ".codebuddy/projects/root");
    mkdirSync(buddy, { recursive: true });
    writeFileSync(
      join(buddy, "s-buddy.jsonl"),
      [
        { sessionId: "s-buddy", type: "user", message: { content: "Question" }, cwd },
        {
          sessionId: "s-buddy",
          type: "assistant",
          message: { id: "a", usage: { input_tokens: 12, output_tokens: 3 } },
        },
        { type: "custom-title", customTitle: "CodeBuddy title" },
      ]
        .map((d) => JSON.stringify(d))
        .join("\n"),
    );
    expect(await adapter("gemini").listNativeSessions?.(cwd, opts)).toMatchObject([
      { nativeId: "s-gem", title: "Confirmed title", cwd },
    ]);
    expect(await adapter("codebuddy").listNativeSessions?.(cwd, opts)).toMatchObject([
      { nativeId: "s-buddy", title: "CodeBuddy title", cwd },
    ]);
    const settings = join(home, ".factory/sessions");
    mkdirSync(settings, { recursive: true });
    writeFileSync(
      join(settings, "s-droid.settings.json"),
      JSON.stringify({
        model: "example",
        tokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, cacheCreationTokens: 2, thinkingTokens: 1 },
      }),
    );
    writeFileSync(join(settings, "s-droid.jsonl"), JSON.stringify({ type: "session_start", cwd }));
    const records = (await scanNativeUsage({ env: { HOME: home } })).records;
    expect(records).toHaveLength(3);
    expect(records.find((r) => r.source === "gemini")).toMatchObject({
      nativeId: "s-gem",
      inputTokens: 14,
      outputTokens: 6,
      cwd,
    });
    expect(records.find((r) => r.source === "codebuddy")).toMatchObject({
      nativeId: "s-buddy",
      inputTokens: 12,
      outputTokens: 3,
      cwd,
    });
    expect(records.find((r) => r.source === "factory-droid")).toMatchObject({
      nativeId: "s-droid",
      inputTokens: 16,
      outputTokens: 5,
      reasoningTokens: 1,
      cwd,
    });
  });
});
