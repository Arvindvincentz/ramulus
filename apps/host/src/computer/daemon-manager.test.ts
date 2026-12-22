import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchInSession, listenForSessionLaunches } from "@ramulus/host-service/runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ComputerProcessLauncher,
  createHostComputerDaemonManager,
  DESKTOP_COMPUTER_OWNER_PID_FILE,
  resolveCanonicalComputerSocketPaths,
} from "./daemon-manager.ts";

describe.skipIf(process.platform === "win32")("HostComputerDaemonManager", () => {
  let dir: string;
  let desktopDir: string;
  let binary: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ramulus-host-comp-"));
    desktopDir = join(dir, "desktop");
    binary = join(dir, "ramulus-computer");
    await writeFile(
      binary,
      `#!${process.execPath}
const net = require("node:net");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "stop") process.exit(0);
const sockIdx = args.indexOf("--socket");
const sock = sockIdx >= 0 ? args[sockIdx + 1] : null;
if (!sock) process.exit(1);
try { fs.unlinkSync(sock); } catch {}
const server = net.createServer((c) => c.end());
server.listen(sock);
const shutdown = () => {
  server.close(() => {
    try { fs.unlinkSync(sock); } catch {}
    process.exit(0);
  });
};
process.stdin.resume();
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
`,
      { mode: 0o700 },
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  it("spawns a fallback embedded daemon on the canonical socket when Desktop is absent and cleans up on stop", async () => {
    const manager = createHostComputerDaemonManager({
      home: dir,
      desktopDir,
      env: { RAMULUS_COMPUTER_BIN: binary },
    });
    const expected = resolveCanonicalComputerSocketPaths(desktopDir);
    expect(manager.socketPath).toBe(expected.socketPath);
    expect(manager.isOwnedByHost()).toBe(false);

    try {
      const ok = await manager.ensureRunning();
      expect(ok).toBe(true);
      expect(manager.isOwnedByHost()).toBe(true);
    } finally {
      await manager.stop(2_000);
      await rm(manager.socketPath, { force: true });
      await rm(manager.mediaSocketPath, { force: true });
    }
    expect(manager.isOwnedByHost()).toBe(false);
  });

  it("yields ownership without spawning when a live Desktop owner PID marker is present", async () => {
    await import("node:fs/promises").then((fs) => fs.mkdir(desktopDir, { recursive: true }));
    await writeFile(join(desktopDir, DESKTOP_COMPUTER_OWNER_PID_FILE), `${process.pid}\n`);

    const manager = createHostComputerDaemonManager({
      home: dir,
      desktopDir,
      env: { RAMULUS_COMPUTER_BIN: binary },
    });
    const ok = await manager.ensureRunning(AbortSignal.timeout(250));
    expect(ok).toBe(false);
    expect(manager.isOwnedByHost()).toBe(false);
    await manager.stop();
  });

  it("reuses an already-listening socket without spawning a duplicate daemon", async () => {
    const paths = resolveCanonicalComputerSocketPaths(desktopDir);
    await import("node:fs/promises").then((fs) => fs.mkdir(desktopDir, { recursive: true }));
    const existing = createServer((c) => c.end());
    await new Promise<void>((resolve) => existing.listen(paths.socketPath, resolve));
    try {
      const manager = createHostComputerDaemonManager({
        home: dir,
        desktopDir,
        env: { RAMULUS_COMPUTER_BIN: binary },
      });
      const ok = await manager.ensureRunning();
      expect(ok).toBe(true);
      expect(manager.isOwnedByHost()).toBe(false);
      await manager.stop();
    } finally {
      await new Promise<void>((resolve) => existing.close(() => resolve()));
      await rm(paths.socketPath, { force: true });
    }
  });

  it("keeps Unix computer socket paths within macOS sun_path budget (<= 96 bytes) even under long desktopDir and TMPDIR", () => {
    const prevTmp = process.env.TMPDIR;
    process.env.TMPDIR = "/var/tmp/ramulus-dev/verification/super-long-nested-temp-directory-name-for-socket/tmp";
    try {
      const longDesktopDir = "/var/tmp/ramulus-dev/verification/super-long-nested-home-directory-for-socket/desktop";
      const paths = resolveCanonicalComputerSocketPaths(longDesktopDir, "darwin");
      expect(Buffer.byteLength(paths.socketPath, "utf8")).toBeLessThanOrEqual(96);
      expect(Buffer.byteLength(paths.mediaSocketPath, "utf8")).toBeLessThanOrEqual(96);
      expect(paths.mediaSocketPath.startsWith("/tmp/rc-")).toBe(true);
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }
  });

  it("handles concurrent stop() during ensureRunning() without leaking an orphan daemon", async () => {
    const manager = createHostComputerDaemonManager({
      home: dir,
      desktopDir,
      env: { RAMULUS_COMPUTER_BIN: binary },
    });
    const startPromise = manager.ensureRunning();
    const stopPromise = manager.stop(2_000);
    await Promise.all([startPromise, stopPromise]);
    expect(manager.isOwnedByHost()).toBe(false);
    await rm(manager.socketPath, { force: true });
    await rm(manager.mediaSocketPath, { force: true });
  });

  it("spawns via macOS session launcher and recycles a stale-session daemon when a new session attaches", async () => {
    const markerFile = join(dir, "computer-launches.jsonl");
    const envAwareBinary = join(dir, "ramulus-computer-env");
    await writeFile(
      envAwareBinary,
      `#!${process.execPath}
const net = require("node:net");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "stop") process.exit(0);
const sockIdx = args.indexOf("--socket");
const sock = sockIdx >= 0 ? args[sockIdx + 1] : null;
if (!sock) process.exit(1);
fs.appendFileSync(${JSON.stringify(markerFile)}, JSON.stringify({
  pid: process.pid,
  tag: process.env.SESSION_TAG ?? "direct",
  hostBundleId: process.env.RAMULUS_COMPUTER_HOST_BUNDLE_ID ?? null,
  electronAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
  nodeChannelFd: process.env.NODE_CHANNEL_FD ?? null,
}) + "\\n");
try { fs.unlinkSync(sock); } catch {}
const server = net.createServer((c) => c.end());
server.listen(sock);
const shutdown = () => {
  server.close(() => {
    try { fs.unlinkSync(sock); } catch {}
    process.exit(0);
  });
};
process.stdin.resume();
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
`,
      { mode: 0o700 },
    );

    const server = await listenForSessionLaunches();
    const manager = createHostComputerDaemonManager({
      home: dir,
      desktopDir,
      env: {
        RAMULUS_COMPUTER_BIN: envAwareBinary,
        RAMULUS_COMPUTER_HOST_BUNDLE_ID: "stale.bundle",
        ELECTRON_RUN_AS_NODE: "1",
        NODE_CHANNEL_FD: "3",
      },
    });
    let launcherInvocations = 0;
    const launcher: ComputerProcessLauncher = (spec) => {
      launcherInvocations += 1;
      return launchInSession(server.endpoint, {
        ...spec,
        env: { ...spec.env, SESSION_TAG: "aqua-18abf" },
      });
    };

    try {
      // 1. Initially starts directly (representing an older Host login session).
      expect(await manager.ensureRunning()).toBe(true);
      expect(manager.isOwnedByHost()).toBe(true);
      expect(launcherInvocations).toBe(0);

      // 2. Attach new macOS login-session launcher: stale-session daemon recycles into the new session.
      manager.setSessionLauncher(launcher, "18abf");
      expect(await manager.ensureRunning()).toBe(true);
      expect(manager.isOwnedByHost()).toBe(true);
      expect(launcherInvocations).toBeGreaterThanOrEqual(1);

      const records = (await import("node:fs/promises").then((fs) => fs.readFile(markerFile, "utf8")))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              pid: number;
              tag: string;
              hostBundleId: string | null;
              electronAsNode: string | null;
              nodeChannelFd: string | null;
            },
        );
      expect(records).toHaveLength(2);
      expect(records.map((record) => record.hostBundleId)).toEqual([null, null]);
      expect(records[0]).toMatchObject({ tag: "direct", electronAsNode: null, nodeChannelFd: null });
      expect(records[1]).toMatchObject({ tag: "aqua-18abf", electronAsNode: null, nodeChannelFd: null });
      expect(records[1]?.pid).not.toBe(records[0]?.pid);
    } finally {
      await manager.stop(2_000);
      server.close();
      await rm(manager.socketPath, { force: true });
      await rm(manager.mediaSocketPath, { force: true });
    }
    expect(manager.isOwnedByHost()).toBe(false);
  });

  it("recycles cleanly when setSessionLauncher arrives while ensureRunning() is still in flight", async () => {
    const inflightDir = await mkdtemp(join(tmpdir(), "rm-cdm-inflight-"));
    const inflightDesktopDir = join(inflightDir, "desktop");
    await mkdir(inflightDesktopDir, { recursive: true });
    const markerFile = join(inflightDir, "inflight-starts.log");
    const slowBinary = join(inflightDir, "slow-ramulus-computer");
    // Delays binding the socket by 350ms on the first (direct) launch so setSessionLauncher arrives mid-flight.
    await writeFile(
      slowBinary,
      `#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
const args = process.argv.slice(2);
if (args[0] === "stop") process.exit(0);
const idx = args.indexOf("--socket");
const sock = args[idx + 1];
const tag = process.env.SESSION_TAG || "direct";
fs.appendFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ pid: process.pid, tag }) + "\\n");
try { fs.unlinkSync(sock); } catch {}
const server = net.createServer((c) => c.end());
const delayMs = tag === "direct" ? 350 : 20;
const timer = setTimeout(() => {
  server.listen(sock);
}, delayMs);
const shutdown = () => {
  clearTimeout(timer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.stdin.resume();
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
`,
      { mode: 0o700 },
    );

    const server = await listenForSessionLaunches();
    const manager = createHostComputerDaemonManager({
      home: inflightDir,
      desktopDir: inflightDesktopDir,
      env: { RAMULUS_COMPUTER_BIN: slowBinary },
    });
    const launcher: ComputerProcessLauncher = (spec) =>
      launchInSession(server.endpoint, {
        ...spec,
        env: { ...spec.env, SESSION_TAG: "aqua-midflight" },
      });

    try {
      // Kick off initial ensureRunning() in the old session, then hand off session 120ms later mid-flight.
      const initialRun = manager.ensureRunning();
      await new Promise((r) => setTimeout(r, 120));
      manager.setSessionLauncher(launcher, "19abc");
      await initialRun;
      // Second ensureRunning() awaits any queued recycle and confirms live socket in the new session.
      expect(await manager.ensureRunning()).toBe(true);
      expect(manager.isOwnedByHost()).toBe(true);

      const records = (await readFile(markerFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { pid: number; tag: string });
      expect(records.length).toBeGreaterThanOrEqual(2);
      expect(records[0]?.tag).toBe("direct");
      expect(records.at(-1)?.tag).toBe("aqua-midflight");
      // The stale old-session child must be dead (never stranded).
      expect(() => process.kill(records[0]!.pid, 0)).toThrow(/ESRCH/);
    } finally {
      await manager.stop(2_000);
      server.close();
      await rm(manager.socketPath, { force: true });
      await rm(manager.mediaSocketPath, { force: true });
      await rm(inflightDir, { recursive: true, force: true });
    }
  });
});
