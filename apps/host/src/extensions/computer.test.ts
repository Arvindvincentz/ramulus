import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { launchInSession, listenForSessionLaunches } from "@ramulus/host-service/runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistentIpcClient } from "../computer/ipc-client.ts";
import {
  type ComputerExtensionOptions,
  computerPermissionsGuidance,
  createComputerExtension,
  defaultBinaryCandidates,
  resolveExecutableComputerBinary,
} from "./computer.ts";

const STATUS_OPEN = JSON.stringify({
  running: true,
  socket: "/private/computer.sock",
  pid: 4242,
  tool_calls: "open",
  platform: "macos",
  version: "0.1.0",
});

const GRANTS_HOST = {
  daemon_running: true,
  source: { attribution: "host", responsible_executable: "/private/Ramulus.app" },
  accessibility: true,
  screen_recording: true,
};

type Response = { stdout?: string; stderr?: string; code?: number; wait?: boolean };

describe.skipIf(process.platform === "win32")("Ramulus Computer readiness", () => {
  let directory: string;
  let log: string;
  let binary: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "ramulus-computer-"));
    log = join(directory, "calls.jsonl");
    binary = join(directory, "ramulus-computer");
    await writeFile(log, "");
    await writeFile(
      binary,
      `#!/bin/sh
log_call() { printf '%s|%s\\n' "$$" "$*" >> "$RAMULUS_TEST_COMPUTER_LOG"; }
case "$*" in
  --version)
    log_call "$@"
    printf '%s' "$RAMULUS_TEST_VERSION_OUT"
    exit "$RAMULUS_TEST_VERSION_CODE"
    ;;
  status*--json)
    if [ "$RAMULUS_TEST_STATUS_WAIT" = true ]; then trap '' TERM; fi
    log_call "$@"
    printf '%s' "$RAMULUS_TEST_STATUS_OUT"
    printf '%s' "$RAMULUS_TEST_STATUS_ERR" >&2
    if [ "$RAMULUS_TEST_STATUS_WAIT" = true ]; then
      exec "$RAMULUS_TEST_COMPUTER_NODE" -e 'setInterval(() => {}, 1000)' ramulus-computer-probe-test
    fi
    exit "$RAMULUS_TEST_STATUS_CODE"
    ;;
  permissions*status*--json)
    log_call "$@"
    printf '%s' "$RAMULUS_TEST_PERMISSIONS_OUT"
    ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o700 },
    );
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function extension(responses: Record<string, Response> = {}, options: ComputerExtensionOptions = {}) {
    const version = responses["--version"] ?? { stdout: "ramulus-computer 0.1.0\n" };
    const status = responses.status ?? { stdout: STATUS_OPEN };
    const permissions = responses.permissions ?? { stdout: JSON.stringify(GRANTS_HOST) };
    return createComputerExtension({
      platform: "darwin",
      timeoutMs: 5_000,
      binaryCandidates: [],
      ...options,
      env: {
        PATH: [directory, dirname(process.execPath)].join(delimiter),
        RAMULUS_TEST_COMPUTER_LOG: log,
        RAMULUS_TEST_COMPUTER_NODE: process.execPath,
        RAMULUS_TEST_VERSION_OUT: version.stdout ?? "",
        RAMULUS_TEST_VERSION_CODE: String(version.code ?? 0),
        RAMULUS_TEST_STATUS_OUT: status.stdout ?? "",
        RAMULUS_TEST_STATUS_ERR: status.stderr ?? "",
        RAMULUS_TEST_STATUS_WAIT: String(status.wait ?? false),
        RAMULUS_TEST_STATUS_CODE: String(status.code ?? 0),
        RAMULUS_TEST_PERMISSIONS_OUT: permissions.stdout ?? "",
        ...options.env,
      },
    });
  }

  async function calls(): Promise<{ args: string[]; pid: number }[]> {
    const lines = (await readFile(log, "utf8")).trim();
    if (!lines) return [];
    return lines.split("\n").map((line) => {
      const [pid, command = ""] = line.split("|");
      return { pid: Number(pid), args: command.split(" ") };
    });
  }

  async function waitForStatusCall() {
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      const [, status] = await calls();
      if (status) return status;
      await delay(25);
    }
    throw new Error("The fake status process did not start");
  }

  it("probes macOS embedded host attribution and forwards RAMULUS_COMPUTER_SOCKET", async () => {
    const computer = extension({}, { env: { RAMULUS_COMPUTER_SOCKET: "/tmp/ramulus-embedded.sock" } });
    expect(computer.manifest).toMatchObject({
      id: "computer",
      name: "Ramulus Computer",
      kind: "computer",
      contractVersion: 1,
    });
    expect(computer.endpointInfo?.()).toMatchObject({
      controlSocket: "/tmp/ramulus-embedded.sock",
      mediaSocket: "/tmp/ramulus-embedded.sock.media",
      platform: "darwin",
    });
    await expect(computer.probe(new AbortController().signal)).resolves.toEqual({
      status: "ready",
      version: "0.1.0",
      message: null,
    });
    expect((await calls()).map(({ args }) => args)).toEqual([
      ["--version"],
      ["status", "--socket", "/tmp/ramulus-embedded.sock", "--json"],
      ["permissions", "status", "--socket", "/tmp/ramulus-embedded.sock", "--json"],
    ]);
  });

  it("supports Windows and Linux natively without requiring macOS TCC permissions", async () => {
    for (const platform of ["linux", "win32"] as const) {
      await writeFile(log, "");
      const computer = extension({}, { platform, env: { RAMULUS_COMPUTER_BIN: binary } });
      expect(computer.endpointInfo?.().platform).toBe(platform);
      await expect(computer.probe(new AbortController().signal)).resolves.toEqual({
        status: "ready",
        version: "0.1.0",
        message: null,
      });
      expect((await calls()).map(({ args }) => args)).toEqual([["--version"], ["status", "--json"]]);
    }
  });

  it("prioritizes packaged Resources/bin sibling when Host runs from Resources/host/main.mjs", () => {
    const fakeHostUrl = pathToFileURL("/Applications/Ramulus.app/Contents/Resources/host/main.mjs").href;
    expect(defaultBinaryCandidates("darwin", {}, fakeHostUrl)[0]).toBe(
      "/Applications/Ramulus.app/Contents/Resources/bin/ramulus-computer",
    );
    expect(defaultBinaryCandidates("win32", {}, fakeHostUrl)[0]).toMatch(
      /Resources[/\\]bin[/\\]ramulus-computer\.exe$/,
    );
  });

  it("only uses the selected distribution's Computer command on PATH", async () => {
    const env = { PATH: directory, RAMULUS_DISTRIBUTION: "nightly" };
    expect(resolveExecutableComputerBinary(env, "darwin", [])).toBeNull();
    const probe = extension({}, { env });
    expect((await probe.probe(new AbortController().signal)).status).toBe("not-installed");
    expect(await calls()).toEqual([]);

    const nightly = join(directory, "ramulus-computer-nightly");
    await writeFile(nightly, await readFile(binary), { mode: 0o700 });
    expect(resolveExecutableComputerBinary(env, "darwin", [])).toBe(nightly);
    expect((await probe.probe(new AbortController().signal)).status).toBe("ready");
    for (const channel of ["stable", "beta"]) {
      expect(resolveExecutableComputerBinary({ ...env, RAMULUS_DISTRIBUTION: channel }, "darwin", [])).toBe(binary);
    }
    expect(resolveExecutableComputerBinary({ ...env, RAMULUS_COMPUTER_BIN: binary }, "darwin", [])).toBe(binary);
  });

  it("honors RAMULUS_COMPUTER_BIN override precedence over PATH", async () => {
    const missing = extension({}, { env: { RAMULUS_COMPUTER_BIN: join(directory, "missing-bin") } });
    await expect(missing.probe(new AbortController().signal)).resolves.toEqual({
      status: "not-installed",
      version: null,
      message: "The Ramulus Computer executable could not be found.",
    });
    expect(await calls()).toEqual([]);

    const custom = join(directory, "custom-ramulus-computer");
    await rename(binary, custom);
    const computer = extension({}, { env: { RAMULUS_COMPUTER_BIN: custom } });
    await expect(computer.probe(new AbortController().signal)).resolves.toMatchObject({ status: "ready" });
  });

  it("reports unsupported on unsupported platforms and rejects unrecognized binaries", async () => {
    const unsupported = extension({}, { platform: "freebsd" });
    await expect(unsupported.probe(new AbortController().signal)).resolves.toMatchObject({
      status: "unsupported",
      version: null,
    });

    const foreign = extension({ "--version": { stdout: "other-driver 1.0.0\n" } });
    await expect(foreign.probe(new AbortController().signal)).resolves.toEqual({
      status: "unsupported",
      version: null,
      message: "The configured executable is not a supported Ramulus Computer build.",
    });
  });

  it.each([
    { stdout: JSON.stringify({ ...GRANTS_HOST, source: { attribution: "driver-daemon" } }), status: "ready" },
    { stdout: JSON.stringify({ ...GRANTS_HOST, accessibility: false }), status: "permissions-required" },
    { stdout: JSON.stringify({ ...GRANTS_HOST, screen_recording: false }), status: "permissions-required" },
    { stdout: JSON.stringify({ ...GRANTS_HOST, source: { attribution: "caller" } }), status: "unavailable" },
    { stdout: "{broken private diagnostic", status: "unavailable" },
  ])("maps macOS permission reply to $status without leaking raw output", async ({ stdout, status }) => {
    const computer = extension({ permissions: { stdout } });
    const result = await computer.probe(new AbortController().signal);
    expect(result).toMatchObject({ status, version: "0.1.0" });
    expect(result.message ?? "").not.toContain("private");
  });

  it("reports platform-accurate permissions guidance when daemon reports permissions_pending", async () => {
    const pendingStatus = {
      status: { stdout: JSON.stringify({ running: true, tool_calls: "permissions_pending" }) },
    };

    const mac = extension(pendingStatus, { platform: "darwin" });
    const macResult = await mac.probe(new AbortController().signal);
    expect(macResult).toEqual({
      status: "permissions-required",
      version: "0.1.0",
      message: computerPermissionsGuidance("darwin"),
    });
    expect(macResult.message).toMatch(/macOS.*Accessibility.*Screen Recording/i);
    expect((await calls()).map(({ args }) => args)).toEqual([["--version"], ["status", "--json"]]);

    await writeFile(log, "");
    const win = extension(pendingStatus, { platform: "win32", env: { RAMULUS_COMPUTER_BIN: binary } });
    const winResult = await win.probe(new AbortController().signal);
    expect(winResult).toEqual({
      status: "permissions-required",
      version: "0.1.0",
      message: computerPermissionsGuidance("win32"),
    });
    expect(winResult.message).toMatch(/Windows Graphics Capture.*UI Automation/i);
    expect(winResult.message).toMatch(/elevated|Administrator|UIA/i);
    expect(winResult.message).not.toMatch(/macOS/i);

    await writeFile(log, "");
    const linux = extension(pendingStatus, { platform: "linux", env: { RAMULUS_COMPUTER_BIN: binary } });
    const linuxResult = await linux.probe(new AbortController().signal);
    expect(linuxResult).toEqual({
      status: "permissions-required",
      version: "0.1.0",
      message: computerPermissionsGuidance("linux"),
    });
    expect(linuxResult.message).toMatch(/X11.*Wayland.*xdg-desktop-portal.*ScreenCast.*RemoteDesktop/i);
    expect(linuxResult.message).toMatch(/AT-SPI/i);
    expect(linuxResult.message).not.toMatch(/macOS/i);
  });

  it("uses PersistentIpcClient without spawning subprocesses when connected and falls back when disconnected", async () => {
    const fakeIpc = {
      socketPath: "/tmp/v2.sock",
      mediaSocketPath: "/tmp/v2.sock.media",
      isConnected: vi.fn(() => true),
      helloInfo: vi.fn(() => ({
        version: "0.2.0",
        protocolVersion: 2,
        platform: "darwin",
        arch: "arm64",
        encoders: ["videotoolbox"],
        capabilities: { pointerShape: true, backgroundInput: true },
      })),
      hello: vi.fn(async () => ({
        version: "0.2.0",
        protocolVersion: 2,
        platform: "darwin",
        arch: "arm64",
        encoders: ["videotoolbox"],
        capabilities: { pointerShape: true, backgroundInput: true },
      })),
      permissionsStatus: vi.fn(async () => ({
        accessibility: true,
        screen_recording: true,
      })),
    } as unknown as PersistentIpcClient;

    const computer = extension({}, { ipcClient: fakeIpc });
    expect(computer.endpointInfo?.()).toMatchObject({
      controlSocket: "/tmp/v2.sock",
      mediaSocket: "/tmp/v2.sock.media",
      encoders: ["videotoolbox"],
    });
    await expect(computer.probe(new AbortController().signal)).resolves.toEqual({
      status: "ready",
      version: "0.2.0",
      message: null,
    });
    expect(await calls()).toEqual([]); // Zero CLI spawns!

    (fakeIpc.permissionsStatus as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      accessibility: false,
      screen_recording: true,
    });
    await expect(computer.probe(new AbortController().signal)).resolves.toMatchObject({
      status: "permissions-required",
      version: "0.2.0",
    });

    // Disconnected falls back to CLI probing
    (fakeIpc.isConnected as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await expect(computer.probe(new AbortController().signal)).resolves.toEqual({
      status: "ready",
      version: "0.1.0",
      message: null,
    });
    expect((await calls()).length).toBeGreaterThan(0);
  });

  it.each(["abort", "close", "timeout"] as const)(
    "reaps the in-flight probe CLI on %s",
    async (stop) => {
      const timeoutMs = 8_000;
      const computer = extension({ status: { wait: true } }, { timeoutMs });
      const controller = new AbortController();
      if (stop === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const probe = computer.probe(controller.signal);
      try {
        const started = await waitForStatusCall();
        if (stop === "abort") controller.abort(new Error("private abort"));
        if (stop === "close") await computer.close?.();
        if (stop === "timeout") vi.advanceTimersByTime(timeoutMs);
        await expect(probe).resolves.toEqual({
          status: "unavailable",
          version: "0.1.0",
          message: stop === "timeout" ? "Ramulus Computer probe timed out." : "Ramulus Computer probe was canceled.",
        });
        expect(() => process.kill(started.pid, 0)).toThrow(/ESRCH/);
      } finally {
        if (stop === "timeout") vi.useRealTimers();
        await computer.close?.();
      }
    },
    12_000,
  );

  it("routes fallback CLI probes through the macOS session launcher when installed", async () => {
    const server = await listenForSessionLaunches();
    let launchCount = 0;
    const computer = extension(
      {},
      {
        getSessionLauncher: () => (spec) => {
          launchCount += 1;
          return launchInSession(server.endpoint, spec);
        },
      },
    );
    const missing = createComputerExtension({
      platform: "darwin",
      timeoutMs: 5_000,
      binaryCandidates: [],
      env: { RAMULUS_COMPUTER_BIN: join(directory, "no-such-ramulus-computer") },
      getSessionLauncher: () => (spec) => launchInSession(server.endpoint, spec),
    });
    try {
      await expect(computer.probe(AbortSignal.timeout(5_000))).resolves.toEqual({
        status: "ready",
        version: "0.1.0",
        message: null,
      });
      expect(launchCount).toBe(3);

      await expect(missing.probe(AbortSignal.timeout(5_000))).resolves.toEqual({
        status: "not-installed",
        version: null,
        message: "The Ramulus Computer executable could not be found.",
      });
    } finally {
      await computer.close?.();
      await missing.close?.();
      server.close();
    }
  });
});
