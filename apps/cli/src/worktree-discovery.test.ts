import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type HostWorktreeDiscoverySettings,
  type WorktreeDiscoverySnapshot,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";
import * as connections from "./framework/client.ts";
import { EXIT_OK } from "./framework/envelope.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function startMockDiscoveryServer() {
  const home = mkdtempSync(join(tmpdir(), "ramulus-cli-wt-disc-"));
  mkdirSync(join(home, "host"), { recursive: true });
  writeFileSync(join(home, "host", "token"), "tok-test\n");
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));

  let settings: HostWorktreeDiscoverySettings = {
    ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
    mode: "suggest",
    includeDetached: false,
  };
  const putPayloads: Array<Record<string, unknown>> = [];
  const commands: Array<Record<string, unknown>> = [];
  const discoverySnapshot = (): WorktreeDiscoverySnapshot => ({
    settings,
    projects: [
      {
        projectId: "p-1",
        hostId: "h-1",
        candidates: [
          {
            path: "/work/wt-a",
            branch: "feat/a",
            headCommit: "abc1234",
            primary: false,
            detached: false,
            locked: false,
            repoKey: "1111222233334444",
            sourceWorkspaceId: "w-main",
            sourceWorkspaceName: "main",
            suggestedName: "feat/a",
            updatedAt: 1_700_000_000_000,
          },
          {
            path: "/work/wt-b",
            branch: "feat/b",
            headCommit: "def5678",
            primary: false,
            detached: false,
            locked: false,
            repoKey: "1111222233334444",
            sourceWorkspaceId: "w-main",
            sourceWorkspaceName: "main",
            suggestedName: "feat/b",
            updatedAt: 1_700_000_000_000,
          },
        ],
        ignored: [],
        prunableCount: 0,
        repoCount: 1,
        watchingCount: 1,
        autoAdoptedCount: 0,
        autoAdoptCapped: false,
        scannedAt: 1_700_000_000_000,
        scanDurationMs: 0.4,
      },
    ],
    scannedAt: 1_700_000_000_000,
    scanDurationMs: 0.4,
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (url.pathname === "/api/worktrees/discovery" && req.method === "GET") {
        return send(200, discoverySnapshot());
      }
      if (url.pathname === "/api/host/worktree-discovery" && req.method === "GET") {
        return send(200, settings);
      }
      if (url.pathname === "/api/host/worktree-discovery" && req.method === "PUT" && body) {
        putPayloads.push(body);
        const { adoptExisting: _adoptExisting, ...rest } = body;
        settings = rest as unknown as HostWorktreeDiscoverySettings;
        return send(200, settings);
      }
      if (url.pathname === "/api/commands" && req.method === "POST" && body) {
        commands.push(body);
        return send(200, {
          commandId: body.commandId,
          status: "accepted",
          result:
            body.type === "worktree.adoptBatch"
              ? { adoptedWorkspaceIds: "w-a,w-b", skippedAlreadyRegistered: "" }
              : { projectId: "p-1", mode: "auto", autoAdoptedCount: "0" },
          error: null,
          at: Date.now(),
        });
      }
      return send(404, { error: { code: "not_found", message: "not found" } });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, home, commands, putPayloads };
}

describe("CLI worktree auto-discovery commands", () => {
  it("sends remote drive paths, UNC shares and POSIX paths without adding the CLI working directory", async () => {
    const mock = await startMockDiscoveryServer();
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };
    const target = await connections.openLocalClient(env);
    const remote = vi.spyOn(connections, "resolveSingleTarget").mockResolvedValue({ ...target, local: false });
    try {
      const drive = "D:\\工作区\\new repo";
      const share = "\\\\NAS\\projects\\topic";
      const calls = [
        ["workspace", "add", drive],
        ["worktree", "create", "topic", "--workspace", "w-main", "--path", share],
        ["workspace", "add", "/srv/other"],
        ["worktree", "discovery-config", "--ignore", drive],
        ["worktree", "discovery-config", "--unignore", "d:/工作区/NEW REPO/"],
      ];
      for (const args of calls) {
        const result = await runCli([...args, "--json"], env);
        expect(result.exitCode, result.stderr).toBe(EXIT_OK);
      }
      expect(mock.commands.map((c) => c.path)).toEqual([drive, share, "/srv/other"]);
      expect(mock.putPayloads.map((p) => p.ignoredPaths)).toEqual([[drive], []]);
    } finally {
      remote.mockRestore();
      target.close();
    }
  });

  it("links and clears a worktree without sending a prompt or transferring the session", async () => {
    const mock = await startMockDiscoveryServer();
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };
    const args = ["worktree", "link", "w-topic"];
    expect((await runCli([...args, "--agent", "a-source", "--json"], env)).exitCode).toBe(EXIT_OK);
    expect((await runCli([...args, "--clear", "--json"], env)).exitCode).toBe(EXIT_OK);
    expect((await runCli([...args, "--agent", "a-source", "--clear"], env)).exitCode).not.toBe(EXIT_OK);
    expect(mock.commands).toMatchObject([
      { type: "worktree.linkAgent", workspaceId: "w-topic", agentId: "a-source" },
      { type: "worktree.linkAgent", workspaceId: "w-topic", agentId: null },
    ]);
  });

  it("runs worktree discover, unified Host discovery-config, and adopt-batch --all-discovered", async () => {
    const mock = await startMockDiscoveryServer();
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };

    const disc = await runCli(["worktree", "discover", "--json"], env);
    expect(disc.exitCode).toBe(EXIT_OK);
    const discJson = JSON.parse(disc.stdout) as { data: WorktreeDiscoverySnapshot };
    expect(discJson.data.projects[0]?.candidates).toHaveLength(2);
    expect(discJson.data.settings).toMatchObject({ mode: "suggest", includeDetached: false });

    const hostCfg = await runCli(
      [
        "worktree",
        "discovery-config",
        "--mode",
        "auto",
        "--detached",
        "on",
        "--no-adopt-existing",
        "--ignore",
        "/work/wt-old",
        "--json",
      ],
      env,
    );
    expect(hostCfg.exitCode).toBe(EXIT_OK);
    const hostCfgJson = JSON.parse(hostCfg.stdout) as { data: HostWorktreeDiscoverySettings };
    expect(hostCfgJson.data.mode).toBe("auto");
    expect(hostCfgJson.data.includeDetached).toBe(true);
    expect(hostCfgJson.data.ignoredPaths).toEqual([resolve("/work/wt-old")]);
    expect(mock.putPayloads[0]).toMatchObject({
      mode: "auto",
      includeDetached: true,
      adoptExisting: false,
      ignoredPaths: [resolve("/work/wt-old")],
    });

    const adopt = await runCli(["worktree", "adopt-batch", "--project", "p-1", "--all-discovered", "--json"], env);
    expect(adopt.exitCode).toBe(EXIT_OK);
    expect(mock.commands[0]).toMatchObject({
      type: "worktree.adoptBatch",
      projectId: "p-1",
      items: [
        { sourceWorkspaceId: "w-main", path: "/work/wt-a", name: "feat/a" },
        { sourceWorkspaceId: "w-main", path: "/work/wt-b", name: "feat/b" },
      ],
    });

    const reset = await runCli(["worktree", "discovery-config", "--reset", "--no-adopt-existing", "--json"], env);
    expect(reset.exitCode).toBe(EXIT_OK);
    expect(mock.putPayloads.at(-1)?.adoptExisting).toBe(false);
    expect(JSON.parse(reset.stdout).data).toEqual({
      mode: "auto",
      watchLive: true,
      includeDetached: true,
      ignoredPaths: [],
    });
  });
});
