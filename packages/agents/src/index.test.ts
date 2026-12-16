import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCapabilities } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { createAgentAdapters, publishManagedBinary } from "./index.ts";
import { startOptions } from "./testing/harness.ts";

describe("createAgentAdapters", () => {
  it("returns the registered adapters with valid capability declarations", () => {
    const adapters = createAgentAdapters({ env: { PATH: "/nonexistent" } });
    expect(adapters.map((a) => [a.id, a.name, a.protocol])).toEqual([
      ["codex", "Codex", "app-server JSON-RPC"],
      ["claude", "Claude Code", "stream-json"],
      ["agy", "Antigravity", "ACP"],
      ["pi", "Pi", "RPC"],
      ["opencode", "OpenCode", "ACP"],
      ["gemini", "Gemini CLI", "ACP"],
      ["grok", "Grok Build", "ACP"],
      ["copilot", "GitHub Copilot CLI", "ACP"],
      ["kiro", "Kiro", "ACP"],
      ["kimi", "Kimi Code", "ACP"],
      ["codebuddy", "CodeBuddy", "ACP"],
      ["hermes", "Hermes Agent", "ACP"],
      ["cline", "Cline", "ACP"],
      ["omp", "Oh My Pi", "ACP"],
      ["goose", "Goose", "ACP"],
      ["devin", "Devin", "ACP"],
      ["qoder", "Qoder", "ACP"],
      ["deepseek-harness", "DeepSeek Harness", "ACP"],
      ["kilo", "Kilo", "ACP"],
      ["factory-droid", "Factory Droid", "ACP"],
      ["minimax-code", "MiniMax Code", "ACP"],
    ]);
    for (const adapter of adapters) expect(() => AgentCapabilities.parse(adapter.capabilities())).not.toThrow();
  });

  it("probes every adapter as not-installed without throwing when no CLI is on PATH", async () => {
    const results = await Promise.all(createAgentAdapters({ env: { PATH: "/nonexistent" } }).map((a) => a.probe()));
    expect(results).toHaveLength(21);
    expect(results.every((r) => r.status === "not-installed")).toBe(true);
  });

  it.skipIf(process.platform === "win32").each([
    ["codex", "codex"],
    ["claude", "claude"],
    ["opencode", "acp"],
    ["gemini", "acp"],
    ["pi", "pi"],
  ])(
    "picks the published %s binary for probe, start and resume",
    async (id, fixture) => {
      const managedRoot = await realpath(await mkdtemp(join(tmpdir(), "ramulus-adapter-selection-")));
      try {
        const directory = join(managedRoot, id);
        await mkdir(directory);
        const fixtureUrl = new URL(`../fixtures/fake-${fixture}.mjs`, import.meta.url).href;
        const publish = async (version: string) => {
          const stage = await mkdtemp(join(directory, "version-"));
          const binary = join(stage, "agent.mjs");
          const log = join(stage, "frames.jsonl");
          await writeFile(
            binary,
            `#!/usr/bin/env node\nprocess.env.FAKE_VERSION = ${JSON.stringify(version)};\n` +
              `process.env.FAKE_LOG = ${JSON.stringify(log)};\nawait import(${JSON.stringify(fixtureUrl)});\n`,
            { mode: 0o700 },
          );
          await publishManagedBinary(managedRoot, id, version, binary);
          return { binary, log };
        };

        const env = { PATH: join(managedRoot, "empty-path") };
        const adapter = createAgentAdapters({ env, managedRoot }).find((entry) => entry.id === id);
        if (!adapter) throw new Error(`Missing adapter ${id}`);
        const first = await publish("1.0.0");
        expect(await adapter.probe()).toMatchObject({ status: "ready", version: "1.0.0", binary: first.binary });

        const options = startOptions(managedRoot, { permissionMode: "auto" });
        const started = await adapter.start(options);
        const ref = started.nativeRef();
        await started.close();
        if (!ref) throw new Error(`Missing native reference for ${id}`);
        const previousLog = await readFile(first.log, "utf8");

        const second = await publish("1.0.1");
        const resumed = await adapter.resume(ref, options);
        try {
          expect(resumed.nativeRef()).toEqual(ref);
          expect(await readFile(second.log, "utf8")).not.toBe("");
          expect(await readFile(first.log, "utf8")).toBe(previousLog);
        } finally {
          await resumed.close();
        }
        expect(await adapter.probe()).toMatchObject({ status: "ready", version: "1.0.1", binary: second.binary });
        expect(env.PATH).toBe(join(managedRoot, "empty-path"));
      } finally {
        await rm(managedRoot, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
