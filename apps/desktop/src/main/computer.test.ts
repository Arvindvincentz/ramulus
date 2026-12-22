import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenAtomicIpcServer, probeUnixSocketLiveness } from "@ramulus/host-service/ipc-endpoint";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmbeddedComputerController, resolveDesktopComputerBinary } from "./computer.ts";
import { desktopRuntimeIdentity, resolveDesktopDistribution } from "./distribution.ts";

describe.skipIf(process.platform === "win32")("Desktop embedded Ramulus Computer controller", () => {
  let dir: string;
  let binary: string;
  let log: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ramulus-desktop-computer-"));
    binary = join(dir, "ramulus-computer");
    log = join(dir, "events.log");
    await writeFile(log, "");
    await writeFile(
      binary,
      `#!/bin/sh
printf '%s\\n' "$*" >> "$RAMULUS_TEST_DESKTOP_COMPUTER_LOG"
printf 'ENV:%s:%s:%s\\n' "$RAMULUS_COMPUTER_EMBEDDED" "$RAMULUS_COMPUTER_HOST_BUNDLE_ID" "$RAMULUS_COMPUTER_PARENT_LIVENESS_STDIN" >> "$RAMULUS_TEST_DESKTOP_COMPUTER_LOG"
case "$1" in
  serve)
    trap 'exit 0' TERM INT
    cat >/dev/null
    ;;
  stop)
    exit 0
    ;;
esac
`,
      { mode: 0o700 },
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  it.each([
    ["1.2.3", "dev.ramulus.desktop"],
    ["1.2.3-beta.1", "dev.ramulus.desktop"],
    ["1.2.3-nightly.1", "dev.ramulus.desktop.nightly"],
  ])("passes the %s bundle ID and exposes the socket", async (version, expectedId) => {
    const distribution = resolveDesktopDistribution({ isPackaged: true, version });
    const controller = createEmbeddedComputerController({
      desktopData: dir,
      hostBundleId: desktopRuntimeIdentity(distribution).appId,
      appPath: dir,
      isPackaged: true,
      env: {
        RAMULUS_COMPUTER_HOST_BUNDLE_ID: "stale.bundle",
        PATH: process.env.PATH,
        RAMULUS_COMPUTER_BIN: binary,
        RAMULUS_TEST_DESKTOP_COMPUTER_LOG: log,
      },
    });
    expect(controller.binaryPath).toBe(binary);
    const directMedia = join(dir, "computer-media.sock");
    if (Buffer.byteLength(directMedia, "utf8") <= 96) {
      expect(controller.socketPath).toBe(join(dir, "computer.sock"));
      expect(controller.mediaSocketPath).toBe(directMedia);
    } else {
      expect(controller.socketPath).toMatch(/rc-[0-9a-f]{12}\.sock$/);
      expect(controller.mediaSocketPath).toMatch(/rc-[0-9a-f]{12}-m\.sock$/);
      expect(Buffer.byteLength(controller.mediaSocketPath, "utf8")).toBeLessThanOrEqual(96);
    }
    expect(controller.hostEnv()).toMatchObject({
      RAMULUS_COMPUTER_BIN: binary,
      RAMULUS_COMPUTER_SOCKET: controller.socketPath,
      RAMULUS_COMPUTER_MEDIA_SOCKET: controller.mediaSocketPath,
    });

    await writeFile(controller.mediaSocketPath, "stale");
    expect(controller.isRunning()).toBe(false);
    controller.start();
    expect(controller.isRunning()).toBe(true);
    const deadline = Date.now() + 5_000;
    let lines: string[] = [];
    while (Date.now() < deadline) {
      lines = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
      if (lines.some((line) => line.includes("serve --embedded --socket"))) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(lines.some((line) => line.includes("serve --embedded --socket"))).toBe(true);
    await controller.stop(2_000);
    expect(controller.isRunning()).toBe(false);

    const stopDeadline = Date.now() + 3_000;
    while (Date.now() < stopDeadline) {
      lines = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
      if (lines.some((line) => line.startsWith(`stop --socket ${controller.socketPath} --pid `))) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(lines[0]).toContain("serve --embedded --socket");
    expect(lines[0]).toContain(`--media-socket ${controller.mediaSocketPath}`);
    expect(lines[0]).toContain(`--host-bundle-id ${expectedId} `);
    expect(lines[0]).toContain("--no-permissions-gate");
    expect(lines).toContain(`ENV:1:${expectedId}:1`);
    expect(lines.some((line) => line.startsWith(`stop --socket ${controller.socketPath} --pid `))).toBe(true);
    await rm(controller.socketPath, { force: true });
    await rm(controller.mediaSocketPath, { force: true });
  });

  it("stops stale socket owners before spawning and restarts the embedded daemon cleanly", async () => {
    const controller = createEmbeddedComputerController({
      desktopData: dir,
      hostBundleId: desktopRuntimeIdentity("nightly").appId,
      appPath: dir,
      isPackaged: false,
      env: {
        PATH: process.env.PATH,
        RAMULUS_COMPUTER_BIN: binary,
        RAMULUS_TEST_DESKTOP_COMPUTER_LOG: log,
      },
    });
    await writeFile(controller.socketPath, "stale");
    controller.start();
    expect(controller.isRunning()).toBe(true);
    const deadline = Date.now() + 5_000;
    let lines: string[] = [];
    while (Date.now() < deadline) {
      lines = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
      if (lines.some((line) => line.includes("serve --embedded --socket"))) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(lines[0]).toBe(`stop --socket ${controller.socketPath}`);

    const restarted = await controller.restart(2_000);
    expect(restarted).toBe(true);
    expect(controller.isRunning()).toBe(true);
    await controller.stop(2_000);
    expect(controller.isRunning()).toBe(false);
    lines = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
    expect(lines.filter((line) => line.includes("--host-bundle-id dev.ramulus.desktop.nightly "))).toHaveLength(2);
    expect(lines.filter((line) => line === "ENV:1:dev.ramulus.desktop.nightly:1")).toHaveLength(2);
    await rm(controller.socketPath, { force: true });
    await rm(controller.mediaSocketPath, { force: true });
  });

  it("leaves Host env untouched when no native binary is installed", () => {
    const controller = createEmbeddedComputerController({
      desktopData: dir,
      hostBundleId: desktopRuntimeIdentity("stable").appId,
      appPath: dir,
      isPackaged: false,
      binaryCandidates: [],
      env: {},
    });
    expect(controller.binaryPath).toBeNull();
    expect(controller.hostEnv()).toEqual({});
  });

  it("keeps the bundled filename and uses only the Nightly shim for a development PATH fallback", async () => {
    vi.stubEnv("HOME", dir);
    const options = {
      appPath: join(dir, "apps", "desktop"),
      env: { PATH: dir, RAMULUS_DISTRIBUTION: "nightly" },
      isPackaged: false,
    };
    expect(resolveDesktopComputerBinary(options)).toBeNull();
    const shim = join(dir, "ramulus-computer-nightly");
    await writeFile(shim, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    expect(resolveDesktopComputerBinary(options)).toBe(shim);
    const packaged = { ...options, isPackaged: true, resourcesPath: join(dir, "resources") };
    expect(resolveDesktopComputerBinary(packaged)).toBeNull();
    await mkdir(join(packaged.resourcesPath, "bin"), { recursive: true });
    const bundled = join(packaged.resourcesPath, "bin", "ramulus-computer");
    await writeFile(bundled, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    expect(resolveDesktopComputerBinary(packaged)).toBe(bundled);
  });

  it("discovers staged resources/bin/ramulus-computer during unpackaged dev runs", async () => {
    const stagedDir = join(dir, "resources", "bin");
    await mkdir(stagedDir, { recursive: true });
    const stagedBin = join(stagedDir, "ramulus-computer");
    await writeFile(stagedBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const resolved = resolveDesktopComputerBinary({
      appPath: dir,
      isPackaged: false,
      env: { PATH: "" },
    });
    expect(resolved).toBe(stagedBin);
  });

  it("auto-restarts when the embedded daemon exits unexpectedly and clears owner PID on stop", async () => {
    const crashOnceFlag = join(dir, "crashed-once");
    const flakyBin = join(dir, "ramulus-computer-flaky");
    await writeFile(
      flakyBin,
      `#!/bin/sh
printf '%s\\n' "$*" >> "$RAMULUS_TEST_DESKTOP_COMPUTER_LOG"
case "$1" in
  serve)
    if [ ! -f "${crashOnceFlag}" ]; then
      touch "${crashOnceFlag}"
      exit 1
    fi
    trap 'exit 0' TERM INT
    cat >/dev/null
    ;;
  stop)
    exit 0
    ;;
esac
`,
      { mode: 0o700 },
    );

    const controller = createEmbeddedComputerController({
      desktopData: dir,
      hostBundleId: desktopRuntimeIdentity("stable").appId,
      appPath: dir,
      isPackaged: false,
      restartBaseDelayMs: 40,
      env: {
        PATH: process.env.PATH,
        RAMULUS_COMPUTER_BIN: flakyBin,
        RAMULUS_TEST_DESKTOP_COMPUTER_LOG: log,
      },
    });

    controller.start();
    const ownerPidPath = join(dir, "computer-owner.pid");
    expect(existsSync(ownerPidPath)).toBe(true);
    expect((await readFile(ownerPidPath, "utf8")).trim()).toBe(String(process.pid));

    // Wait for initial crash + automatic watchdog respawn.
    const deadline = Date.now() + 4_000;
    let serveCount = 0;
    while (Date.now() < deadline) {
      const lines = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
      serveCount = lines.filter((line) => line.startsWith("serve --embedded --socket")).length;
      if (serveCount >= 2 && controller.isRunning()) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(serveCount).toBe(2);
    expect(controller.isRunning()).toBe(true);

    await controller.stop(2_000);
    expect(controller.isRunning()).toBe(false);
    expect(existsSync(ownerPidPath)).toBe(false);
    await rm(controller.socketPath, { force: true });
    await rm(controller.mediaSocketPath, { force: true });
  });

  it("refuses to unlink a live control socket before spawn", async () => {
    const controller = createEmbeddedComputerController({
      desktopData: dir,
      hostBundleId: desktopRuntimeIdentity("stable").appId,
      appPath: dir,
      isPackaged: false,
      env: {
        PATH: process.env.PATH,
        RAMULUS_COMPUTER_BIN: binary,
        RAMULUS_TEST_DESKTOP_COMPUTER_LOG: log,
      },
    });
    const liveServer = createServer();
    const liveHandle = await listenAtomicIpcServer({ endpointPath: controller.socketPath, server: liveServer });
    try {
      controller.start();
      // Give the async pre-spawn stop + liveness probe time to settle.
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(await probeUnixSocketLiveness(controller.socketPath)).toBe("live");
      const lines = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
      expect(lines.some((line) => line.startsWith("serve --embedded --socket"))).toBe(false);
    } finally {
      await controller.stop(2_000);
      await liveHandle.close();
      await rm(controller.socketPath, { force: true });
      await rm(controller.mediaSocketPath, { force: true });
    }
  });
});
