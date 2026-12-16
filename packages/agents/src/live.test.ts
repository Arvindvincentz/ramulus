// Opt-in handshake checks against the installed CLIs: RAMULUS_LIVE_AGENTS=1.
// They read versions, login reports and model catalogs, and run ACP initialization.
// ACP catalog discovery uses a disposable native session. These checks send no prompts.
import { Readable, Writable } from "node:stream";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Readiness } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { geminiConfig, opencodeConfig } from "./acp.ts";
import { additionalAcpAgents } from "./acp-agents.ts";
import { createAgentAdapters } from "./index.ts";
import { AgentProcess, resolveBinary } from "./internal/process.ts";

const live = process.env.RAMULUS_LIVE_AGENTS === "1";

describe.skipIf(!live)("live handshake (RAMULUS_LIVE_AGENTS=1)", () => {
  for (const adapter of createAgentAdapters()) {
    const timeout = Math.max(60_000, (adapter.probeTimeoutMs ?? 0) + 5_000);
    it(`probes ${adapter.id}`, { timeout }, async () => {
      const readiness = Readiness.parse(await adapter.probe());
      console.info(
        `[live] ${adapter.id}: ${readiness.status} ${readiness.version ?? "-"} models=${readiness.models.length}` +
          (readiness.message ? ` (${readiness.message})` : ""),
      );
      expect(["ready", "needs-login", "not-installed"]).toContain(readiness.status);
      if (readiness.status === "ready" && ["agy", "deepseek-harness", "grok", "omp"].includes(adapter.id)) {
        expect(readiness.models.length).toBeGreaterThan(0);
      }
    });
  }

  for (const config of [opencodeConfig, geminiConfig, ...additionalAcpAgents]) {
    it(`initializes ${config.id} over ACP`, { timeout: 60_000 }, async () => {
      const binary = await resolveBinary(config.id, config.command, process.env);
      if (!binary) return;
      const proc = new AgentProcess(binary, config.args, { cwd: process.cwd(), env: process.env });
      const conn = client({ name: "ramulus" }).connect(
        ndJsonStream(
          Writable.toWeb(proc.child.stdin) as WritableStream<Uint8Array>,
          Readable.toWeb(proc.child.stdout) as ReadableStream<Uint8Array>,
        ),
      );
      try {
        const init = await conn.agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "ramulus", version: "0.0.0" },
        });
        console.info(
          `[live] ${config.id} ACP: protocol=${init.protocolVersion} agent=${JSON.stringify(init.agentInfo)} ` +
            `caps=${JSON.stringify(init.agentCapabilities)}`,
        );
        expect(init.protocolVersion).toBe(1);
      } finally {
        conn.close();
        await proc.terminate();
      }
    });
  }
});
