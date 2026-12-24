import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VOICE_TERMS } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";
import { EXIT_AUTH, EXIT_OK } from "../framework/envelope.ts";

const cleanups: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function config(terms: Array<{ term: string; aliases?: string[]; pronunciation?: string }>) {
  return {
    sttProvider: "auto",
    terms,
    activeModelId: "sensevoice-small-int8",
    language: "auto",
    mirror: "official",
    ttsEnabled: true,
    ttsProvider: "edge_neural",
    ttsRate: 1,
    ttsEdgeVoice: "auto",
    ttsLocalModelId: "kokoro-int8-multi-lang-v1_1",
    ttsLocalSpeakerId: 3,
    ttsVoice: null,
  };
}

function status(terms: Array<{ term: string; aliases?: string[]; pronunciation?: string }>) {
  return {
    config: config(terms),
    extendedVocabulary: true,
    models: [],
    ttsModels: [],
    sherpaRuntime: {
      installed: true,
      installing: false,
      managed: true,
      version: "test",
      asrPath: "/tmp/asr",
      ttsPath: "/tmp/tts",
      progressPercent: 100,
      error: null,
    },
    whisperCliAvailable: false,
    whisperCliPath: null,
    sherpaAvailable: true,
    sherpaTtsAvailable: true,
    modelsDir: "/tmp/models",
  };
}

async function startVoiceHost() {
  const home = mkdtempSync(join(tmpdir(), "ramulus-cli-voice-"));
  tempDirs.push(home);
  mkdirSync(join(home, "host"), { recursive: true });
  writeFileSync(join(home, "host", "token"), "operator-token\n", "utf8");
  let terms: Array<{ term: string; aliases?: string[]; pronunciation?: string }> = [{ term: "Ramulus" }];
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method: req.method ?? "GET", path: url.pathname, body });
    if (url.pathname === "/api/voice/status" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(status(terms)));
      return;
    }
    if (url.pathname === "/api/voice/config" && req.method === "PUT") {
      terms = (body as { terms?: typeof terms }).terms ?? [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(config(terms)));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { home, baseUrl: `http://127.0.0.1:${port}`, requests };
}

describe("voice CLI vocabulary maintenance", () => {
  it("lists, appends, removes, clears, and resets Host terms through the operator API", async () => {
    const host = await startVoiceHost();
    const env = { RAMULUS_HOME: host.home, RAMULUS_HOST_URL: host.baseUrl, RAMULUS_LOCALE: "en" };

    const add = await runCli(["voice", "terms", "add", "Pi", "--pronunciation", "P I", "--json"], env);
    expect(add.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(add.stdout).data.added).toEqual({ term: "Pi", pronunciation: "P I" });

    const list = await runCli(["voice", "terms", "--json"], env);
    expect(list.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(list.stdout).data.terms).toEqual([{ term: "Ramulus" }, { term: "Pi", pronunciation: "P I" }]);

    const remove = await runCli(["voice", "terms", "remove", "Ramulus", "--json"], env);
    expect(remove.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(remove.stdout).data.removed).toEqual({ term: "Ramulus" });

    const clear = await runCli(["voice", "terms", "clear", "--json"], env);
    expect(clear.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(clear.stdout).data.terms).toEqual([]);

    const reset = await runCli(["voice", "terms", "reset", "--json"], env);
    expect(reset.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(reset.stdout).data.terms).toEqual(DEFAULT_VOICE_TERMS);
    expect(host.requests.filter((request) => request.path === "/api/voice/config")).toHaveLength(4);
  });

  it("rejects voice vocabulary commands in Pinned Agent Mode", async () => {
    const result = await runCli(["voice", "terms", "--json"], {
      RAMULUS_HOST_URL: "http://127.0.0.1:4317",
      RAMULUS_AGENT_TOKEN: "a".repeat(48),
      RAMULUS_AGENT_ID: "agent-1",
      RAMULUS_WORKSPACE_ID: "workspace-1",
    });
    expect(result.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(result.stdout).error.code).toBe("operator_required");
  });

  it("adds comma-separated aliases and renders them while keeping JSON typed", async () => {
    const host = await startVoiceHost();
    const env = { RAMULUS_HOME: host.home, RAMULUS_HOST_URL: host.baseUrl, RAMULUS_LOCALE: "en" };
    const add = await runCli(
      [
        "voice",
        "terms",
        "add",
        "Magpie",
        "--alias",
        "Mac泰, Megpie，麦派",
        "--alias",
        "Mac Pie",
        "--pronunciation",
        "Mag pie",
      ],
      env,
    );
    expect(add.exitCode).toBe(EXIT_OK);
    expect(add.stdout).toContain("Magpie [Mac泰, Megpie, 麦派, Mac Pie] = Mag pie");
    const json = await runCli(["voice", "terms", "--json"], env);
    expect(JSON.parse(json.stdout).data.terms).toEqual([
      { term: "Ramulus" },
      { term: "Magpie", aliases: ["Mac泰", "Megpie", "麦派", "Mac Pie"], pronunciation: "Mag pie" },
    ]);
  });

  it("omits aliases when the alias flag contains no values", async () => {
    const host = await startVoiceHost();
    const env = { RAMULUS_HOME: host.home, RAMULUS_HOST_URL: host.baseUrl, RAMULUS_LOCALE: "en" };
    const add = await runCli(["voice", "terms", "add", "OAuth", "--alias", " , ，", "--json"], env);
    expect(add.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(add.stdout).data.added).toEqual({ term: "OAuth" });
  });
});
