// Integration tests for the isolated acceptance harness (`scripts/accept-env.ts`).
// Verifies safety gates (no in-repo root, no port 4317), outer Ramulus env stripping,
// inner-ramulus CLI shim isolation, Git workspace seeding, Host restart persistence,
// and clean teardown with/without --keep-artifacts.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const acceptScript = resolve(repoRoot, "scripts/accept-env.ts");
const mobileAcceptScript = resolve(repoRoot, "scripts/accept-mobile.ts");

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

const POISONED_OUTER_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  RAMULUS_AGENT_TOKEN: "outer-agent-token-must-be-stripped",
  RAMULUS_AGENT_ID: "a-outer-poison",
  RAMULUS_HOST_SOCKET: "/nonexistent/outer-ramulus-host.sock",
  RAMULUS_HOST_URL: "http://127.0.0.1:4317",
  RAMULUS_HOST_PORT: "4317",
  RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN: "outer-bridge-secret",
  RAMULUS_COMPUTER_SOCKET: "/nonexistent/outer-computer.sock",
  RAMULUS_RELAY_URL: "wss://outer-relay.invalid",
  RAMULUS_LAN_ORIGIN: "http://192.0.2.99:4317",
};

async function runNode(
  scriptPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 90_000,
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd: repoRoot,
      env,
      timeout: timeoutMs,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

async function runBin(binPath: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<ExecResult> {
  const isCmd = process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(binPath);
  try {
    const { stdout, stderr } = await execFileAsync(
      isCmd ? "cmd.exe" : binPath,
      isCmd ? ["/d", "/s", "/c", binPath, ...args] : args,
      {
        cwd: repoRoot,
        env,
        timeout: 30_000,
      },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

describe("pnpm accept:env harness", () => {
  const testRoot = mkdtempSync(join(tmpdir(), "ramulus-accept-test-"));

  afterAll(async () => {
    await runNode(acceptScript, ["down", "--all", "--root", testRoot, "--json"], POISONED_OUTER_ENV);
    rmSync(testRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("refuses --root inside the Git repository and refuses port 4317", { timeout: 20_000 }, async () => {
    const inRepo = await runNode(
      acceptScript,
      ["up", "--name", "bad-root", "--mode", "host-only", "--root", join(repoRoot, ".tmp-bad-accept"), "--json"],
      POISONED_OUTER_ENV,
    );
    expect(inRepo.code).not.toBe(0);
    const inRepoJson = JSON.parse(inRepo.stdout) as { ok: boolean; error: string };
    expect(inRepoJson.ok).toBe(false);
    expect(inRepoJson.error).toContain("Refusing --root inside the Git repository");

    const badPort = await runNode(
      acceptScript,
      ["up", "--name", "bad-port", "--mode", "host-only", "--host-port", "4317", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(badPort.code).not.toBe(0);
    const badPortJson = JSON.parse(badPort.stdout) as { ok: boolean; error: string };
    expect(badPortJson.ok).toBe(false);
    expect(badPortJson.error).toContain("4317");
  });

  it("boots an isolated Host under poisoned outer Agent env, runs inner-ramulus, survives restart-host, and tears down cleanly", {
    timeout: 120_000,
  }, async () => {
    const up = await runNode(
      acceptScript,
      [
        "up",
        "--name",
        "suite-core",
        "--mode",
        "host-only",
        "--seed",
        "git-worktree",
        "--ttl",
        "5m",
        "--root",
        testRoot,
        "--json",
      ],
      POISONED_OUTER_ENV,
    );
    expect(up.code, up.stderr || up.stdout).toBe(0);
    const started = JSON.parse(up.stdout) as {
      ok: boolean;
      reused: boolean;
      name: string;
      hostPort: number;
      hostUrl: string;
      rootDir: string;
      artifactsDir: string;
      innerCli: string;
      workspaceId: string | null;
      workspacePath: string | null;
      pids: { host: number | null; watchdog: number | null };
      logs: { host: string };
    };
    expect(started.ok).toBe(true);
    expect(started.reused).toBe(false);
    expect(started.hostPort).not.toBe(4317);
    expect(started.workspaceId).toBeTruthy();
    expect(started.workspacePath && existsSync(join(started.workspacePath, ".git"))).toBe(true);
    expect(existsSync(started.innerCli)).toBe(true);

    // Verify git-worktree seed created both main and feat/demo branches.
    const branchCheck = await runBin("git", ["branch", "--list", "feat/demo"], {
      ...process.env,
      GIT_DIR: join(started.workspacePath ?? "", ".git"),
    });
    expect(branchCheck.stdout).toContain("feat/demo");

    // Status reports live Host health.
    const statusRes = await runNode(
      acceptScript,
      ["status", "--name", "suite-core", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      ok: boolean;
      environments: { health: { hostAlive: boolean; hostHealthy: boolean } };
    };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.environments.health.hostAlive).toBe(true);
    expect(statusJson.environments.health.hostHealthy).toBe(true);

    // Direct inner-ramulus shim talks to the isolated Host even with poisoned outer RAMULUS_AGENT_TOKEN.
    const innerList = await runBin(started.innerCli, ["workspace", "list", "--json"], POISONED_OUTER_ENV);
    expect(innerList.code, innerList.stderr || innerList.stdout).toBe(0);
    const workspacesBefore = JSON.parse(innerList.stdout) as {
      ok: boolean;
      data: Array<{ id: string; name: string }>;
    };
    expect(workspacesBefore.ok).toBe(true);
    expect(workspacesBefore.data.some((w) => w.id === started.workspaceId && w.name === "accept-suite-core")).toBe(
      true,
    );

    // `accept:env cli` subcommand also talks cleanly to the isolated Host.
    const cliViaHarness = await runNode(
      acceptScript,
      ["cli", "--name", "suite-core", "--root", testRoot, "--", "workspace", "list", "--json"],
      POISONED_OUTER_ENV,
    );
    expect(cliViaHarness.code, cliViaHarness.stderr || cliViaHarness.stdout).toBe(0);
    const workspacesViaHarness = JSON.parse(cliViaHarness.stdout) as {
      ok: boolean;
      data: Array<{ id: string }>;
    };
    expect(workspacesViaHarness.data.some((w) => w.id === started.workspaceId)).toBe(true);

    // `--reuse` returns the running environment without respawning.
    const reused = await runNode(
      acceptScript,
      ["up", "--name", "suite-core", "--mode", "host-only", "--reuse", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(reused.code).toBe(0);
    const reusedJson = JSON.parse(reused.stdout) as {
      ok: boolean;
      reused: boolean;
      hostPort: number;
      pids: { host: number | null };
    };
    expect(reusedJson.reused).toBe(true);
    expect(reusedJson.hostPort).toBe(started.hostPort);
    expect(reusedJson.pids.host).toBe(started.pids.host);

    // `restart-host` respawns Host on the same port and SQLite preserves the workspace.
    const restartRes = await runNode(
      acceptScript,
      ["restart-host", "--name", "suite-core", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(restartRes.code, restartRes.stderr || restartRes.stdout).toBe(0);
    const restarted = JSON.parse(restartRes.stdout) as {
      ok: boolean;
      previousPid: number;
      pid: number;
      hostUrl: string;
    };
    expect(restarted.ok).toBe(true);
    expect(restarted.pid).not.toBe(restarted.previousPid);
    expect(restarted.hostUrl).toBe(started.hostUrl);

    const innerAfterRestart = await runBin(started.innerCli, ["workspace", "list", "--json"], POISONED_OUTER_ENV);
    expect(innerAfterRestart.code).toBe(0);
    const workspacesAfter = JSON.parse(innerAfterRestart.stdout) as {
      ok: boolean;
      data: Array<{ id: string }>;
    };
    expect(workspacesAfter.data.some((w) => w.id === started.workspaceId)).toBe(true);

    // Drop a sentinel artifact, then tear down with --keep-artifacts.
    const artifactFile = join(started.artifactsDir, "proof.txt");
    writeFileSync(artifactFile, "kept\n", "utf8");
    const down = await runNode(
      acceptScript,
      ["down", "--name", "suite-core", "--keep-artifacts", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(down.code).toBe(0);
    const downJson = JSON.parse(down.stdout) as { ok: boolean; stopped: string[]; keepArtifacts: boolean };
    expect(downJson.ok).toBe(true);
    expect(downJson.stopped).toEqual(["suite-core"]);
    expect(existsSync(artifactFile)).toBe(true);
    expect(existsSync(started.logs.host)).toBe(true);
    expect(existsSync(join(started.rootDir, "home"))).toBe(false);
    expect(existsSync(join(started.rootDir, "bin"))).toBe(false);
    expect(existsSync(join(started.rootDir, "accept-state.json"))).toBe(false);
  });

  it("boots an isolated multi-host + local Relay topology, auto-pairs peer-1, restarts peer/relay independently, and cleans up", {
    timeout: 150_000,
  }, async () => {
    const up = await runNode(
      acceptScript,
      [
        "up",
        "--name",
        "multi-suite",
        "--mode",
        "multi-host",
        "--peers",
        "1",
        "--relay",
        "--no-web",
        "--seed",
        "workspace",
        "--ttl",
        "5m",
        "--root",
        testRoot,
        "--json",
      ],
      POISONED_OUTER_ENV,
    );
    expect(up.code, up.stderr || up.stdout).toBe(0);
    const started = JSON.parse(up.stdout) as {
      ok: boolean;
      mode: string;
      hostPort: number;
      innerCli: string;
      rootDir: string;
      relay: { port: number; url: string; secretFile: string; pid: number | null } | null;
      peers: Array<{
        alias: string;
        hostPort: number;
        hostUrl: string;
        innerCli: string;
        workspaceId: string | null;
        hostId: string | null;
        paired: boolean;
        pid: number | null;
      }>;
      pids: { host: number | null; relay: number | null };
    };
    expect(started.ok).toBe(true);
    expect(started.mode).toBe("multi-host");
    expect(started.relay).toBeTruthy();
    expect(started.relay?.port).not.toBe(4318);
    expect(started.relay?.secretFile && existsSync(started.relay.secretFile)).toBe(true);
    expect(up.stdout).not.toContain("masterSecret");
    expect(started.peers).toHaveLength(1);
    const peer1 = started.peers[0];
    expect(peer1?.alias).toBe("peer-1");
    expect(peer1?.paired).toBe(true);
    expect(peer1?.hostId).toBeTruthy();
    expect(peer1?.hostPort).not.toBe(started.hostPort);

    // Primary lists peer-1 and passes live peer connectivity test.
    const peerListRes = await runBin(started.innerCli, ["host", "peer", "list", "--json"], POISONED_OUTER_ENV);
    expect(peerListRes.code, peerListRes.stderr || peerListRes.stdout).toBe(0);
    const peerListJson = JSON.parse(peerListRes.stdout) as {
      ok: boolean;
      data: Array<{ hostId: string; alias: string; enabled: boolean }>;
    };
    expect(peerListJson.data.some((p) => p.hostId === peer1?.hostId && p.alias === "peer-1" && p.enabled)).toBe(true);

    const peerTestRes = await runBin(
      started.innerCli,
      ["host", "peer", "test", peer1?.hostId ?? "", "--json"],
      POISONED_OUTER_ENV,
    );
    expect(peerTestRes.code, peerTestRes.stderr || peerTestRes.stdout).toBe(0);
    const peerTestJson = JSON.parse(peerTestRes.stdout) as { ok: boolean; data: { ok: boolean } };
    expect(peerTestJson.data.ok).toBe(true);

    // Targeted `accept:env cli --target peer-1` reaches peer-1 directly.
    const peerWsRes = await runNode(
      acceptScript,
      ["cli", "--name", "multi-suite", "--target", "peer-1", "--root", testRoot, "--", "workspace", "list", "--json"],
      POISONED_OUTER_ENV,
    );
    expect(peerWsRes.code, peerWsRes.stderr || peerWsRes.stdout).toBe(0);
    const peerWsJson = JSON.parse(peerWsRes.stdout) as {
      ok: boolean;
      data: Array<{ id: string; name: string }>;
    };
    expect(peerWsJson.data.some((w) => w.id === peer1?.workspaceId && w.name === "accept-multi-suite-peer-1")).toBe(
      true,
    );

    // Restart ONLY peer-1, then restart ONLY relay.
    const restartPeer = await runNode(
      acceptScript,
      ["restart-host", "--name", "multi-suite", "--target", "peer-1", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(restartPeer.code, restartPeer.stderr || restartPeer.stdout).toBe(0);
    const restartedPeerJson = JSON.parse(restartPeer.stdout) as {
      ok: boolean;
      target: string;
      previousPid: number;
      pid: number;
    };
    expect(restartedPeerJson.target).toBe("peer-1");
    expect(restartedPeerJson.pid).not.toBe(restartedPeerJson.previousPid);

    const restartRelay = await runNode(
      acceptScript,
      ["restart-host", "--name", "multi-suite", "--target", "relay", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(restartRelay.code, restartRelay.stderr || restartRelay.stdout).toBe(0);
    const restartedRelayJson = JSON.parse(restartRelay.stdout) as {
      ok: boolean;
      target: string;
      previousPid: number;
      pid: number;
    };
    expect(restartedRelayJson.target).toBe("relay");
    expect(restartedRelayJson.pid).not.toBe(restartedRelayJson.previousPid);

    // Status reports primary, peer-1, and relay all healthy.
    const statusRes = await runNode(
      acceptScript,
      ["status", "--name", "multi-suite", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      ok: boolean;
      environments: {
        health: {
          hostHealthy: boolean;
          relayHealthy: boolean;
          peers: Array<{ alias: string; alive: boolean; healthy: boolean }>;
        };
      };
    };
    expect(statusJson.environments.health.hostHealthy).toBe(true);
    expect(statusJson.environments.health.relayHealthy).toBe(true);
    expect(statusJson.environments.health.peers).toEqual([{ alias: "peer-1", alive: true, healthy: true }]);

    // Teardown stops all processes and removes rootDir.
    const downRes = await runNode(
      acceptScript,
      ["down", "--name", "multi-suite", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(downRes.code).toBe(0);
    expect(existsSync(started.rootDir)).toBe(false);
  });

  it("runs one-command smoke sweep covering Dev H5 proxy WS guard, live fault injection + recovery, and Host restart", {
    timeout: 150_000,
  }, async () => {
    const smokeRes = await runNode(
      acceptScript,
      ["smoke", "--name", "suite-smoke", "--skip-screenshots", "--root", testRoot, "--json"],
      POISONED_OUTER_ENV,
    );
    expect(smokeRes.code, smokeRes.stderr || smokeRes.stdout).toBe(0);
    const smoke = JSON.parse(smokeRes.stdout) as {
      ok: boolean;
      name: string;
      checks: {
        innerCli: { ok: boolean };
        wsProxy: { ok: boolean; sameOriginWs: number; evilOriginWs: number };
        faultInjection: {
          ok: boolean;
          offlineHttp: number;
          offlineWs: number;
          recoveredHttp: number;
          recoveredWs: number;
        };
        restartPersistence: { ok: boolean };
        visualMatrix: { status: string; ok: boolean };
      };
    };
    expect(smoke.ok).toBe(true);
    expect(smoke.checks.innerCli.ok).toBe(true);
    expect(smoke.checks.wsProxy).toEqual({ ok: true, sameOriginWs: 101, evilOriginWs: 403 });
    expect(smoke.checks.faultInjection).toEqual({
      ok: true,
      offlineHttp: 503,
      offlineWs: 503,
      recoveredHttp: 200,
      recoveredWs: 101,
    });
    expect(smoke.checks.restartPersistence.ok).toBe(true);
    expect(smoke.checks.visualMatrix.status).toBe("skipped");
  });
});

describe("pnpm accept:mobile CLI contract", () => {
  it("reports doctor/devices JSON cleanly, advertises CDP WebView commands, and rejects invalid platforms", {
    timeout: 90_000,
  }, async () => {
    const help = await runNode(mobileAcceptScript, ["--help"], process.env);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("webview-eval");
    expect(help.stdout).toContain("webview-console");

    const doctor = await runNode(mobileAcceptScript, ["doctor", "--json"], process.env);
    expect(doctor.code, doctor.stderr || doctor.stdout).toBe(0);
    const docJson = JSON.parse(doctor.stdout) as {
      ok: boolean;
      android: { ready: boolean; avds: string[] };
      ios: { ready: boolean; simulators: unknown[] };
    };
    expect(docJson.ok).toBe(true);
    expect(typeof docJson.android.ready).toBe("boolean");
    expect(Array.isArray(docJson.android.avds)).toBe(true);
    expect(typeof docJson.ios.ready).toBe("boolean");
    expect(Array.isArray(docJson.ios.simulators)).toBe(true);

    const devices = await runNode(mobileAcceptScript, ["devices", "--json"], process.env);
    expect(devices.code).toBe(0);
    const devJson = JSON.parse(devices.stdout) as { ok: boolean; devices: unknown[] };
    expect(devJson.ok).toBe(true);
    expect(Array.isArray(devJson.devices)).toBe(true);

    const invalid = await runNode(mobileAcceptScript, ["boot", "--platform", "webos", "--json"], process.env);
    expect(invalid.code).not.toBe(0);
    const errJson = JSON.parse(invalid.stdout) as { ok: boolean; error: string };
    expect(errJson.ok).toBe(false);
    expect(errJson.error).toContain("android");
  });
});
