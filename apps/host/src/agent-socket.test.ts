import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createFakeAdapter, fakeText } from "@ramulus/agents";
import { IpcEndpointOccupiedError, probeUnixSocketLiveness } from "@ramulus/host-service/ipc-endpoint";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAgentSocketPath, startAgentSocketServer } from "./agent-socket.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = join(import.meta.dirname, "..", "..", "cli", "src", "main.ts");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function runCli(args: string[], env: Record<string, string>) {
  try {
    const res = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      env: { PATH: process.env.PATH ?? "", ...env },
      timeout: 20_000,
    });
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

function udsHttpRequest(
  socketPath: string,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        socketPath,
        method: opts.method ?? "GET",
        path,
        headers: { host: "127.0.0.1", ...(opts.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.once("error", rejectReq);
    req.end(opts.body);
  });
}

describe("Host Agent Unix socket & CLI UDS transport", () => {
  it("resolves short dataDir directly, hashes long paths below sun_path limit, and returns null on win32", () => {
    expect(resolveAgentSocketPath("/tmp/ramulus-short", "darwin")).toBe("/tmp/ramulus-short/agent.sock");
    expect(resolveAgentSocketPath("C:\\ramulus", "win32")).toBeNull();
    if (process.platform !== "win32") {
      const longDir = `/tmp/${"very-long-segment/".repeat(7)}host`;
      const resolved = resolveAgentSocketPath(longDir);
      expect(resolved).not.toBeNull();
      if (!resolved) throw new Error("expected socket path");
      expect(Buffer.byteLength(resolved, "utf8")).toBeLessThanOrEqual(96);
      expect(resolved).toMatch(/\/a-[0-9a-f]{12}\.sock$/);
    }
  });

  it("serves scoped Ramulus-Agent CLI requests & SSE over 0o600 UDS while rejecting non-agent callers", async () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-agent-sock-"));
    const home = join(root, "home");
    const dataDir = join(home, "host");
    const wsDir = join(root, "workspace");
    mkdirSync(wsDir, { recursive: true });

    const adapter = createFakeAdapter({
      id: "codex",
      turns: [fakeText("m1", "done")],
    });
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "uds-host",
        dataDir,
        home,
        personalDir: join(home, "personal"),
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false },
    );
    await host.executors.refresh();

    const sockPath = resolveAgentSocketPath(dataDir);
    if (!sockPath) throw new Error("expected agent socket path");
    const agentApp = createApp(host, { agentSocket: true });
    const sockServer = await startAgentSocketServer(sockPath, (req, ctx) => agentApp.fetch(req, ctx));
    host.setAgentSocketPath(sockServer.socketPath);

    cleanups.push(async () => {
      await sockServer.close();
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    // Socket file must be owner-only (0o600).
    expect(statSync(sockPath).mode & 0o777).toBe(0o600);

    const ws = host.repo.workspaces()[0];
    if (!ws) throw new Error("expected default workspace");
    const now = Date.now();
    const agent = {
      id: "a-uds-worker",
      workspaceId: ws.id,
      title: "UDS worker",
      executor: "codex" as const,
      model: null,
      effort: null,
      permissionMode: "auto" as const,
      parentId: null,
      forkOf: null,
      profile: null,
      suite: null,
      coordinationId: "a-uds-worker",
      assignmentId: null,
      state: "idle" as const,
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: now,
      updatedAt: now,
    };
    host.repo.write(() => {
      host.repo.saveAgent(agent);
    });

    // envForAgent must publish RAMULUS_HOST_SOCKET.
    const agentEnv = host.agentAccess.envForAgent(agent.id);
    if (!agentEnv) throw new Error("expected agentEnv");
    expect(agentEnv.RAMULUS_HOST_SOCKET).toBe(sockPath);

    // 1. Non-agent requests must fail closed on the agent socket.
    expect((await udsHttpRequest(sockPath, "/api/snapshot")).status).toBe(403);
    expect(
      (await udsHttpRequest(sockPath, "/api/snapshot", { headers: { authorization: `Bearer ${host.token}` } })).status,
    ).toBe(403);
    expect(
      (
        await udsHttpRequest(sockPath, "/api/host/invitations", {
          method: "POST",
          headers: {
            authorization: `Ramulus-Agent ${agentEnv.RAMULUS_AGENT_TOKEN}`,
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await udsHttpRequest(sockPath, "/api/agents/a-uds-worker/context", {
          headers: { authorization: `Ramulus-Agent ${"x".repeat(48)}` },
        })
      ).status,
    ).toBe(401);
    expect((await udsHttpRequest(sockPath, "/")).status).toBe(404);

    // 2. Real `ramulus` CLI works exclusively over RAMULUS_HOST_SOCKET even when RAMULUS_HOST_URL is unreachable!
    const cliEnv: Record<string, string> = {
      ...agentEnv,
      RAMULUS_HOST_URL: "http://127.0.0.1:1",
      HOME: home,
    };
    const ctxRes = await runCli(["context", "--json"], cliEnv);
    expect(ctxRes.exitCode, `${ctxRes.stdout}\n${ctxRes.stderr}`).toBe(0);
    const ctxJson = JSON.parse(ctxRes.stdout) as { ok: boolean; data: { actor: { kind: string; agentId: string } } };
    expect(ctxJson.ok).toBe(true);
    expect(ctxJson.data.actor).toMatchObject({ kind: "agent", agentId: agent.id });

    // 3. Mutating `agent report` and `receipt get` succeed cleanly over UDS.
    const reportRes = await runCli(
      ["agent", "report", "--status", "done", "--summary", "pwd verified over uds", "--json"],
      cliEnv,
    );
    expect(reportRes.exitCode, `${reportRes.stdout}\n${reportRes.stderr}`).toBe(0);
    const reportJson = JSON.parse(reportRes.stdout) as {
      ok: boolean;
      receipt: { commandId: string };
      data: { reportId: string };
    };
    expect(reportJson.ok).toBe(true);
    expect(reportJson.data.reportId).toMatch(/^rep-/);

    const receiptRes = await runCli(["receipt", "get", reportJson.receipt.commandId, "--json"], cliEnv);
    expect(receiptRes.exitCode, `${receiptRes.stdout}\n${receiptRes.stderr}`).toBe(0);
    expect((JSON.parse(receiptRes.stdout) as { ok: boolean }).ok).toBe(true);

    // 4. `ramulus agent wait` (which reads snapshot + SSE stream over UDS) resolves cleanly on an idle agent.
    const waitRes = await runCli(["agent", "wait", agent.id, "--timeout", "5", "--json"], cliEnv);
    expect(waitRes.exitCode, `${waitRes.stdout}\n${waitRes.stderr}`).toBe(0);
    expect((JSON.parse(waitRes.stdout) as { ok: boolean }).ok).toBe(true);

    // 5. Competing start against live socket fails closed without disturbing incumbent;
    // closing transitions endpoint to dead (without unlinking canonical path) so a replacement takes over cleanly.
    await expect(startAgentSocketServer(sockPath, (req, ctx) => agentApp.fetch(req, ctx))).rejects.toThrow(
      IpcEndpointOccupiedError,
    );
    expect(await probeUnixSocketLiveness(sockPath)).toBe("live");

    await sockServer.close();
    expect(await probeUnixSocketLiveness(sockPath)).toBe("dead");

    const replacement = await startAgentSocketServer(sockPath, (req, ctx) => agentApp.fetch(req, ctx));
    cleanups.push(() => replacement.close());
    expect(await probeUnixSocketLiveness(sockPath)).toBe("live");
    // Late close on the retired handle must not disturb the replacement listener.
    await sockServer.close();
    expect(await probeUnixSocketLiveness(sockPath)).toBe("live");
  }, 15_000);
});
