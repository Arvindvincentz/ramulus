import { getEventListeners } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_STREAM_TYPE, encodeBrowserFrame } from "@ramulus/core";
import { launchInSession, listenForSessionLaunches } from "@ramulus/host-service/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost } from "../host.ts";
import {
  type BrowserScreencastFrame,
  DESKTOP_BROWSER_BRIDGE_FILE,
  DesktopBrowserBridgeDriver,
  HeadlessCdpDriver,
  type HeadlessProcessLauncher,
  headlessBrowserEnv,
  isSameLocalHostname,
} from "./driver.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function writeExecutableScript(dir: string, name: string, source: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, `#!${process.execPath}\n${source}\n`, { mode: 0o700 });
  chmodSync(filePath, 0o700);
  return filePath;
}

/**
 * Minimal real-WebSocket CDP stub process that mimics Chrome's `--remote-debugging-port=0`
 * lifecycle (announces `DevTools listening on ws://...`, answers Target/Page/Runtime/Browser CDP calls,
 * and intentionally writes >150 KiB to stdout to prove ignored stdout never stalls `launchInSession`).
 */
function buildFakeChromeScript(): string {
  const wsPkgPath = join(process.cwd(), "node_modules", "ws", "index.js");
  return `
const { WebSocketServer } = require(${JSON.stringify(wsPkgPath)});
const fs = require("node:fs");
const path = require("node:path");

const userDataArg = process.argv.find((a) => a.startsWith("--user-data-dir="));
const userDataDir = userDataArg ? userDataArg.slice("--user-data-dir=".length) : process.cwd();
fs.writeFileSync(
  path.join(userDataDir, "observed-env.json"),
  JSON.stringify({
    electronAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
    nodeChannelFd: process.env.NODE_CHANNEL_FD ?? null,
    nodeChannelMode: process.env.NODE_CHANNEL_SERIALIZATION_MODE ?? null,
    managedInstance: process.env.RAMULUS_MANAGED_INSTANCE_ID ?? null,
    customMarker: process.env.RAMULUS_TEST_MARKER ?? null,
  }),
);

// Flood stdout to verify session launcher does not deadlock when stdout is ignored.
process.stdout.write("N".repeat(160_000) + "\\n");

let currentUrl = "about:blank";
let currentTitle = "Fake Chrome";
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("listening", () => {
  const { port } = wss.address();
  process.stderr.write("\\nDevTools listening on ws://127.0.0.1:" + port + "/devtools/browser/fake-1\\n");
});
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    const reply = (result) => ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
    switch (msg.method) {
      case "Target.createTarget":
        reply({ targetId: "t-1" });
        return;
      case "Target.attachToTarget":
        reply({ sessionId: "s-1" });
        return;
      case "Page.enable":
      case "Runtime.enable":
      case "Network.enable":
      case "Emulation.setDeviceMetricsOverride":
      case "Emulation.setEmulatedMedia":
      case "Target.closeTarget":
        reply({});
        return;
      case "Page.navigate":
        currentUrl = String(msg.params?.url ?? "about:blank");
        currentTitle = "Loaded " + currentUrl;
        reply({ frameId: "f-1" });
        return;
      case "Page.startScreencast":
        if (currentUrl.endsWith("/moving")) {
          ws.send(JSON.stringify({ method: "Page.screencastFrame", sessionId: msg.sessionId,
            params: { data: Buffer.from("live").toString("base64"), sessionId: 9 } }));
        }
        reply({});
        return;
      case "Page.getNavigationHistory":
        reply({ currentIndex: 0, entries: [{ id: 1, url: currentUrl, title: currentTitle }] });
        return;
      case "Runtime.evaluate": {
        const expr = String(msg.params?.expression ?? "");
        if (expr.includes("location.href")) {
          reply({ result: { type: "object", value: { url: currentUrl, title: currentTitle } } });
          return;
        }
        reply({ result: { type: "string", value: "eval:" + expr } });
        return;
      }
      case "Browser.close":
        reply({});
        setTimeout(() => {
          wss.close(() => process.exit(0));
        }, 10);
        return;
      default:
        reply({});
    }
  });
});
process.on("SIGTERM", () => {
  wss.close(() => process.exit(0));
});
`;
}

it("discovers the default Desktop bridge only in the selected product home", async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-browser-home-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home);
  cleanups.push(() => {
    vi.unstubAllEnvs();
  });
  const fetch = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  cleanups.push(() => {
    vi.unstubAllGlobals();
  });

  const writeMarker = (profile: string) => {
    const directory = join(home, profile, "desktop");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, DESKTOP_BROWSER_BRIDGE_FILE),
      JSON.stringify({ url: "http://127.0.0.1:12345", token: profile }),
    );
  };
  writeMarker(".ramulus");
  const nightly = new DesktopBrowserBridgeDriver({ env: { RAMULUS_DISTRIBUTION: "nightly" } });
  expect(await nightly.isAvailable()).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  writeMarker(".ramulus-nightly");
  expect(await nightly.isAvailable()).toBe(true);
  expect(fetch).toHaveBeenCalledWith(
    "http://127.0.0.1:12345/health",
    expect.objectContaining({
      headers: { authorization: "Bearer .ramulus-nightly" },
    }),
  );
});

it("does not open a Desktop stream after disconnect or retain an abort listener if the bridge fails", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ramulus-subscribe-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, DESKTOP_BROWSER_BRIDGE_FILE),
    JSON.stringify({ url: "http://127.0.0.1:12345", token: "test" }),
  );
  const driver = new DesktopBrowserBridgeDriver({ desktopDataDir: directory, env: {} });
  const fetch = vi.fn().mockRejectedValue(new Error("bridge offline"));
  vi.stubGlobal("fetch", fetch);
  cleanups.push(() => {
    vi.unstubAllGlobals();
  });
  const subscribe = (signal: AbortSignal) => driver.subscribeScreencast("br", {}, () => true, signal);
  await expect(subscribe(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).not.toHaveBeenCalled();
  const controller = new AbortController();
  await expect(subscribe(controller.signal)).rejects.toThrow("bridge offline");
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("reconciles an in-flight display change and retries ambiguous failures only on active frames", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ramulus-rates-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, DESKTOP_BROWSER_BRIDGE_FILE),
    JSON.stringify({ url: "http://127.0.0.1:12345", token: "test" }),
  );
  const driver = new DesktopBrowserBridgeDriver({ desktopDataDir: directory, env: {} });
  let input!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(c) {
      input = c;
    },
  });
  let respond!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(body, { headers: { "content-type": BROWSER_STREAM_TYPE } }))
    .mockReturnValueOnce(pending)
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValue(new Response(null));
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  vi.stubGlobal("fetch", fetch);
  cleanups.push(() => {
    now.mockRestore();
    vi.unstubAllGlobals();
  });
  let hz: 60 | 90 | 120 = 120;
  const accept = vi.fn(() => true);
  const close = await driver.subscribeScreencast("br", { displayHz: () => hz }, accept);
  const send = () => input.enqueue(encodeBrowserFrame(new Uint8Array([1]), 200, 100));
  const rates = () => fetch.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body).displayHz);
  try {
    send();
    await vi.waitFor(() => expect(rates()).toEqual([120]));
    hz = 60;
    respond(new Response(null));
    await vi.waitFor(() => expect(rates()).toEqual([120, 60]));
    send();
    await vi.waitFor(() => expect(accept).toHaveBeenCalledTimes(2));
    expect(rates()).toEqual([120, 60]);
    now.mockReturnValue(2001);
    hz = 90;
    send();
    await vi.waitFor(() => expect(rates()).toEqual([120, 60, 90]));
    send();
    await vi.waitFor(() => expect(accept).toHaveBeenCalledTimes(4));
    expect(rates()).toEqual([120, 60, 90]);
  } finally {
    close();
  }
});

it("reuses validated Desktop packets and corrects missing viewport metadata before forwarding", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ramulus-packets-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, DESKTOP_BROWSER_BRIDGE_FILE),
    JSON.stringify({ url: "http://127.0.0.1:12345", token: "test" }),
  );
  const driver = new DesktopBrowserBridgeDriver({ desktopDataDir: directory, env: {} });
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 0, 30, 0, 40, 1, 0xff, 0xd9]);
  const a = encodeBrowserFrame(jpeg, 80, 60);
  const b = encodeBrowserFrame(jpeg, 0, 0);
  const bytes = new Uint8Array([42, ...a, ...b, 43]);
  const body = new ReadableStream({
    start(c) {
      c.enqueue(bytes.subarray(1, -1));
      c.close();
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { headers: { "content-type": BROWSER_STREAM_TYPE } })),
  );
  cleanups.push(() => {
    vi.unstubAllGlobals();
  });
  const frames: BrowserScreencastFrame[] = [];
  const close = await driver.subscribeScreencast("br", {}, (f) => {
    frames.push(f);
    return true;
  });
  try {
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames[0]).toMatchObject({
      width: 40,
      height: 30,
      viewportWidth: 80,
      viewportHeight: 60,
      jpeg,
      jpegPacket: a,
    });
    expect(frames[0]?.jpegPacket?.buffer).toBe(bytes.buffer);
    expect(frames[1]).toMatchObject({ width: 40, height: 30, viewportWidth: 40, viewportHeight: 30, jpeg });
    expect(frames[1]?.jpegPacket).toBeUndefined();
  } finally {
    close();
  }
});

describe.skipIf(process.platform === "win32")("HeadlessCdpDriver & macOS session launcher", { timeout: 15_000 }, () => {
  it("shares a quiet page seed, skips screenshots once CDP sends a frame and cancels the last waiter", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-cast-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const browser = writeExecutableScript(root, "fake-chrome", buildFakeChromeScript());
    const driver = new HeadlessCdpDriver({ dataDir: root, env: { ...process.env, RAMULUS_BROWSER_BIN: browser } });
    cleanups.push(() => driver.shutdown());
    const screenshot = vi.spyOn(driver, "screenshot").mockResolvedValue({
      base64: Buffer.from("seed").toString("base64"),
      mime: "image/jpeg",
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    const subscribe = (signal?: AbortSignal) => {
      const frames: Uint8Array[] = [];
      return driver
        .subscribeScreencast(
          "br",
          {},
          (frame) => {
            if (frame.jpeg) frames.push(frame.jpeg);
            return true;
          },
          signal,
        )
        .then((close) => ({ frames, close }));
    };
    await driver.ensureSession("br", { profileId: "cast", url: "http://127.0.0.1:4173/still" });
    const [a, b] = await Promise.all([subscribe(), subscribe()]);
    await vi.waitFor(() => expect(a.frames).toHaveLength(1));
    expect(a.frames[0]).toBe(b.frames[0]);
    expect(a.frames[0]?.toString()).toBe("seed");
    expect(screenshot).toHaveBeenCalledOnce();
    a.close();
    b.close();
    const controller = new AbortController();
    const unused = await subscribe(controller.signal);
    controller.abort();
    unused.close();
    await driver.navigate("br", "http://127.0.0.1:4173/moving");
    const [c, d] = await Promise.all([subscribe(), subscribe()]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(unused.frames).toHaveLength(0);
    expect(c.frames[0]?.toString()).toBe("live");
    expect(c.frames[0]).toBe(d.frames[0]);
    expect(screenshot).toHaveBeenCalledOnce();
    c.close();
    d.close();
  });

  it("lets Snap discover the systemd user bus only for a virtual desktop with a user bus", () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-bus-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const env = {
      XDG_RUNTIME_DIR: root,
      DISPLAY: ":93",
      XAUTHORITY: join(root, "Xauthority"),
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/private-bus",
      RAMULUS_VIRTUAL_DESKTOP: "1",
    };
    const snap = "/snap/bin/chromium";
    expect(headlessBrowserEnv(snap, env).DBUS_SESSION_BUS_ADDRESS).toBe(env.DBUS_SESSION_BUS_ADDRESS);
    writeFileSync(join(root, "bus"), "");
    const child = headlessBrowserEnv(snap, env);
    expect(child.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(child.RAMULUS_VIRTUAL_DESKTOP).toBeUndefined();
    expect(child).toMatchObject({ XDG_RUNTIME_DIR: root, DISPLAY: env.DISPLAY, XAUTHORITY: env.XAUTHORITY });
    expect(headlessBrowserEnv("/usr/bin/chromium", env).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/tmp/private-bus");
    expect(headlessBrowserEnv(snap, { ...env, RAMULUS_VIRTUAL_DESKTOP: undefined }).DBUS_SESSION_BUS_ADDRESS).toBe(
      env.DBUS_SESSION_BUS_ADDRESS,
    );
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/tmp/private-bus");
  });

  it("discovers newly installed browsers and refreshes a removed executable", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-install-browser-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const browser = join(root, "chromium");
    const driver = new HeadlessCdpDriver({ dataDir: root, env: { RAMULUS_BROWSER_BIN: browser } });
    const systemBrowser = driver.executablePath();
    writeFileSync(browser, "#!/bin/sh\n", { mode: 0o644 });
    expect(driver.executablePath(true)).toBe(systemBrowser);
    chmodSync(browser, 0o755);
    if (systemBrowser === null) expect(await driver.isAvailable()).toBe(true);
    expect(driver.executablePath(true)).toBe(browser);
    rmSync(browser);
    expect(driver.executablePath(true)).toBe(systemBrowser);
  });

  it("launches headless Chrome through an installed macOS session launcher, strips internal env, and shuts down cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-headless-sess-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const fakeChrome = writeExecutableScript(root, "fake-chrome", buildFakeChromeScript());

    const server = await listenForSessionLaunches();
    cleanups.push(() => server.close());

    let launcherCalls = 0;
    const launcher: HeadlessProcessLauncher = (spec) => {
      launcherCalls += 1;
      expect(spec.args).toContain("--disable-optimization-guide-model-downloads-for-benchmarking");
      expect(spec.args).not.toContain("--disable-component-update");
      expect(spec.input).toBe(false);
      expect(spec.output).toBe(false);
      return launchInSession(server.endpoint, spec);
    };

    const driver = new HeadlessCdpDriver({
      dataDir: root,
      env: {
        ...process.env,
        RAMULUS_BROWSER_BIN: fakeChrome,
        RAMULUS_TEST_MARKER: "from-driver-env",
        ELECTRON_RUN_AS_NODE: "1",
        NODE_CHANNEL_FD: "3",
        NODE_CHANNEL_SERIALIZATION_MODE: "json",
        RAMULUS_MANAGED_INSTANCE_ID: "inst-123",
      },
    });
    cleanups.push(() => driver.shutdown());
    driver.setSessionLauncher(launcher);

    const nav = await driver.ensureSession("br-1", {
      profileId: "default",
      url: "http://127.0.0.1:4173/demo",
    });
    expect(launcherCalls).toBe(1);
    expect(nav.url).toBe("http://127.0.0.1:4173/demo");
    expect(nav.title).toBe("Loaded http://127.0.0.1:4173/demo");
    expect(driver.hasLiveSession("br-1")).toBe(true);

    const evalRes = await driver.evaluate("br-1", "1 + 1");
    expect(evalRes).toEqual({ ok: true, value: "eval:1 + 1", type: "string" });

    const observedEnv = JSON.parse(
      await import("node:fs/promises").then((fs) =>
        fs.readFile(join(root, "browser-profiles", "default", "observed-env.json"), "utf8"),
      ),
    );
    expect(observedEnv).toEqual({
      electronAsNode: null,
      nodeChannelFd: null,
      nodeChannelMode: null,
      managedInstance: null,
      customMarker: "from-driver-env",
    });

    await driver.closeSession("br-1");
    expect(driver.hasLiveSession("br-1")).toBe(false);
  });

  it("reports signal and stderr diagnostics when headless browser aborts or exits early", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-headless-crash-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const sigabrtBin = writeExecutableScript(
      root,
      "crash-sigabrt",
      `process.stderr.write("HIServices RegisterApplication failed: 0x8d\\n");
setTimeout(() => process.kill(process.pid, "SIGABRT"), 20);`,
    );
    const driverAbort = new HeadlessCdpDriver({
      dataDir: root,
      env: { ...process.env, RAMULUS_BROWSER_BIN: sigabrtBin },
    });
    cleanups.push(() => driverAbort.shutdown());

    await expect(driverAbort.ensureSession("br-abort", { profileId: "p-abort" })).rejects.toThrow(
      /Headless browser exited early \(code=null, signal=SIGABRT\):.*HIServices RegisterApplication failed: 0x8d/,
    );

    const exit21Bin = writeExecutableScript(
      root,
      "exit-21",
      `process.stderr.write("Failed to create SingletonLock: profile in use\\n");
process.exit(21);`,
    );
    const driver21 = new HeadlessCdpDriver({
      dataDir: root,
      env: { ...process.env, RAMULUS_BROWSER_BIN: exit21Bin },
    });
    cleanups.push(() => driver21.shutdown());

    await expect(driver21.ensureSession("br-21", { profileId: "p-21" })).rejects.toThrow(
      /Headless browser exited early \(code=21\):.*Failed to create SingletonLock/,
    );
  });

  it("rejects pre-aborted signals without spawning or leaking unhandled rejections and cleans .local-drifted SingletonLock", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-headless-lock-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const fakeChrome = writeExecutableScript(root, "fake-chrome", buildFakeChromeScript());

    const driver = new HeadlessCdpDriver({
      dataDir: root,
      env: { ...process.env, RAMULUS_BROWSER_BIN: fakeChrome },
    });
    cleanups.push(() => driver.shutdown());

    const aborted = new AbortController();
    aborted.abort(new Error("caller canceled before spawn"));
    await expect(driver.ensureSession("br-aborted", { profileId: "never-spawn" }, aborted.signal)).rejects.toThrow(
      "caller canceled before spawn",
    );
    expect(existsSync(join(root, "browser-profiles", "never-spawn"))).toBe(false);

    // Seed a stale SingletonLock with `.local` hostname suffix drift and an unreachable PID.
    const profileDir = join(root, "browser-profiles", "drifted");
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const baseHost = hostname().replace(/\.local$/i, "");
    const alternateHost = hostname().endsWith(".local") ? baseHost : `${baseHost}.local`;
    symlinkSync(`${alternateHost}-99999999`, join(profileDir, "SingletonLock"));
    symlinkSync("stale", join(profileDir, "SingletonSocket"));

    await driver.ensureSession("br-drifted", { profileId: "drifted" });
    expect(() => lstatSync(join(profileDir, "SingletonLock"))).toThrow();
    expect(() => lstatSync(join(profileDir, "SingletonSocket"))).toThrow();
    await driver.closeSession("br-drifted");

    // A live-PID SingletonLock must NEVER be removed.
    const liveProfileDir = join(root, "browser-profiles", "live-lock");
    mkdirSync(liveProfileDir, { recursive: true, mode: 0o700 });
    symlinkSync(`${alternateHost}-${process.pid}`, join(liveProfileDir, "SingletonLock"));
    await driver.ensureSession("br-live-lock", { profileId: "live-lock" });
    expect(readlinkSync(join(liveProfileDir, "SingletonLock"))).toBe(`${alternateHost}-${process.pid}`);
    await driver.closeSession("br-live-lock");
  });

  it("clears live state when the session launcher disconnects mid-run and recovers on a fresh launcher", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-headless-disconnect-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const fakeChrome = writeExecutableScript(root, "fake-chrome", buildFakeChromeScript());

    const server1 = await listenForSessionLaunches();
    cleanups.push(() => server1.close());
    const server2 = await listenForSessionLaunches();
    cleanups.push(() => server2.close());

    const driver = new HeadlessCdpDriver({
      dataDir: root,
      env: { ...process.env, RAMULUS_BROWSER_BIN: fakeChrome },
      sessionLauncher: (spec) => launchInSession(server1.endpoint, spec),
    });
    cleanups.push(() => driver.shutdown());

    await driver.ensureSession("br-drop", { profileId: "default", url: "http://127.0.0.1:4173/v1" });
    expect(driver.hasLiveSession("br-drop")).toBe(true);

    // Tear down launcher 1 mid-run: driver must clean up cleanly without throwing an unhandled error.
    server1.close();
    await expect.poll(() => driver.hasLiveSession("br-drop"), { timeout: 3_000 }).toBe(false);

    // Re-point to launcher 2 and verify clean recovery.
    driver.setSessionLauncher((spec) => launchInSession(server2.endpoint, spec));
    const recovered = await driver.ensureSession("br-drop", {
      profileId: "default",
      url: "http://127.0.0.1:4173/v2",
    });
    expect(recovered.url).toBe("http://127.0.0.1:4173/v2");
    expect(driver.hasLiveSession("br-drop")).toBe(true);
  });

  it("fails over existing sessions from Desktop bridge to headless CDP in BrowserCoordinator when Desktop exits", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-browser-failover-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const desktopDir = join(root, "desktop");
    const hostDir = join(root, "host");
    mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });

    const fakeChrome = writeExecutableScript(root, "fake-chrome", buildFakeChromeScript());

    const bridgeToken = "bridge-tok-failover";
    const bridgeServer = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/session/ensure") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            url: "http://127.0.0.1:5173/app",
            title: "Desktop Tab",
            canGoBack: false,
            canGoForward: false,
            loading: false,
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, value: "desktop-eval", type: "string" }));
    });
    await new Promise<void>((resolve) => bridgeServer.listen(0, "127.0.0.1", resolve));
    const bridgePort = (bridgeServer.address() as AddressInfo).port;
    let bridgeClosed = false;
    const closeBridge = async () => {
      if (bridgeClosed) return;
      bridgeClosed = true;
      await new Promise<void>((resolve) => bridgeServer.close(() => resolve()));
      rmSync(join(desktopDir, DESKTOP_BROWSER_BRIDGE_FILE), { force: true });
    };
    cleanups.push(closeBridge);

    writeFileSync(
      join(desktopDir, DESKTOP_BROWSER_BRIDGE_FILE),
      JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${bridgePort}`, token: bridgeToken }),
    );

    const desktopDriver = new DesktopBrowserBridgeDriver({ desktopDataDir: desktopDir, env: {} });
    const headlessDriver = new HeadlessCdpDriver({
      dataDir: hostDir,
      env: { ...process.env, RAMULUS_BROWSER_BIN: fakeChrome },
    });
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: root,
        dataDir: hostDir,
        runtimesDir: join(root, "runtimes"),
        spacesDir: join(root, "spaces"),
        personalDir: join(root, "spaces", "Personal"),
        webDist: "",
        hostName: "Test Mac",
      },
      {
        adapters: [],
        browserDrivers: { desktopBridge: desktopDriver, headlessDriver },
        ptyHolder: { mode: "off" },
        agentHolder: { mode: "off" },
      },
    );
    cleanups.push(() => host.close());

    const operator = { kind: "local-operator" as const, actorId: "local-operator" };
    const session = await host.browser.openSession({ url: "http://127.0.0.1:5173/app", name: "failover" }, operator);
    expect(session.backend).toBe("desktop_bridge");

    const beforeEval = await host.browser.evaluate(session.id, "before", operator);
    expect(beforeEval.value).toBe("desktop-eval");

    // Simulate Ramulus Desktop closing while the browser session stays open.
    await closeBridge();

    // Next operation must transparently fail over to headless_cdp instead of staying wedged on Desktop bridge errors.
    const afterEval = await host.browser.evaluate(session.id, "after", operator);
    expect(afterEval).toEqual({ ok: true, value: "eval:after", type: "string" });
    expect(host.browser.getSession(session.id, operator).backend).toBe("headless_cdp");
  });

  it("maps headless Chrome launch crashes in runWithLiveDriver to HTTP 503 browser_unavailable with signal diagnostics", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-browser-503-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const hostDir = join(root, "host");
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });
    const sigabrtBin = writeExecutableScript(
      root,
      "crash-sigabrt",
      `process.stderr.write("HIServices RegisterApplication failed\\n");
setTimeout(() => process.kill(process.pid, "SIGABRT"), 20);`,
    );

    const desktopDriver = new DesktopBrowserBridgeDriver({ desktopDataDir: join(root, "desktop"), env: {} });
    const headlessDriver = new HeadlessCdpDriver({
      dataDir: hostDir,
      env: { ...process.env, RAMULUS_BROWSER_BIN: sigabrtBin },
    });
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: root,
        dataDir: hostDir,
        runtimesDir: join(root, "runtimes"),
        spacesDir: join(root, "spaces"),
        personalDir: join(root, "spaces", "Personal"),
        webDist: "",
        hostName: "Test Mac",
      },
      {
        adapters: [],
        browserDrivers: { desktopBridge: desktopDriver, headlessDriver },
        ptyHolder: { mode: "off" },
        agentHolder: { mode: "off" },
      },
    );
    cleanups.push(() => host.close());

    const operator = { kind: "local-operator" as const, actorId: "local-operator" };
    const session = await host.browser.openSession({ url: "http://127.0.0.1:5173/app", name: "sigabrt-503" }, operator);
    await expect(host.browser.evaluate(session.id, "1+1", operator)).rejects.toMatchObject({
      status: 503,
      code: "browser_unavailable",
      message: expect.stringMatching(/signal=SIGABRT.*HIServices RegisterApplication failed/),
    });
  });

  it("self-heals immediately when CDP WebSocket drops before child exit and keeps concurrent callers safe on abort", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-cdp-drop-race-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const wsPkgPath = join(process.cwd(), "node_modules", "ws", "index.js");
    // Fake Chrome that intentionally closes its CDP WebSocket on "DROP_CDP" while keeping the process alive for 500ms
    // (reproducing the exact CDP-close-before-child-exit race seen on SIGKILL / OOM kills).
    const dropScript = writeExecutableScript(
      root,
      "drop-cdp-chrome",
      `
const { WebSocketServer } = require(${JSON.stringify(wsPkgPath)});
const fs = require("node:fs");
const path = require("node:path");
const userDataArg = process.argv.find((a) => a.startsWith("--user-data-dir="));
const userDataDir = userDataArg ? userDataArg.slice("--user-data-dir=".length) : process.cwd();
fs.appendFileSync(path.join(userDataDir, "pids.log"), String(process.pid) + "\\n");

let currentUrl = "about:blank";
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("listening", () => {
  const { port } = wss.address();
  // Slight startup delay so concurrent caller-A abort overlaps active launch.
  setTimeout(() => {
    process.stderr.write("\\nDevTools listening on ws://127.0.0.1:" + port + "/devtools/browser/race-1\\n");
  }, 120);
});
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    const reply = (result) => ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
    switch (msg.method) {
      case "Target.createTarget": reply({ targetId: "t-1" }); return;
      case "Target.attachToTarget": reply({ sessionId: "s-1" }); return;
      case "Page.navigate":
        currentUrl = String(msg.params?.url ?? "about:blank");
        reply({ frameId: "f-1" });
        return;
      case "Page.getNavigationHistory":
        reply({ currentIndex: 0, entries: [{ id: 1, url: currentUrl, title: "Race" }] });
        return;
      case "Runtime.evaluate": {
        const expr = String(msg.params?.expression ?? "");
        if (expr === "DROP_CDP") {
          ws.close();
          // Deliberately linger 500ms before exiting so child exit lags well behind CDP close.
          setTimeout(() => wss.close(() => process.exit(0)), 500);
          return;
        }
        if (expr.includes("location.href")) {
          reply({ result: { type: "object", value: { url: currentUrl, title: "Race" } } });
          return;
        }
        reply({ result: { type: "string", value: "pid:" + process.pid + ":" + expr } });
        return;
      }
      case "Browser.close":
        reply({});
        setTimeout(() => wss.close(() => process.exit(0)), 10);
        return;
      default:
        reply({});
    }
  });
});
process.on("SIGTERM", () => wss.close(() => process.exit(0)));
`,
    );

    const driver = new HeadlessCdpDriver({
      dataDir: root,
      env: { ...process.env, RAMULUS_BROWSER_BIN: dropScript },
    });
    cleanups.push(() => driver.shutdown());

    // 1. Concurrent launch: caller A aborts mid-launch while caller B must succeed on the shared launch.
    const acA = new AbortController();
    const pA = driver.ensureSession("br-a", { profileId: "race", url: "http://127.0.0.1:4173/a" }, acA.signal);
    const pB = driver.ensureSession("br-b", { profileId: "race", url: "http://127.0.0.1:4173/b" });
    setTimeout(() => acA.abort(new Error("caller-A-canceled")), 30);
    await expect(pA).rejects.toThrow("caller-A-canceled");
    await expect(pB).resolves.toMatchObject({ url: "http://127.0.0.1:4173/b" });

    // 2. Drop CDP WebSocket while process lingers alive for 500ms: driver must mark session dead immediately and respawn cleanly!
    const before = await driver.evaluate("br-b", "alive");
    await expect(driver.evaluate("br-b", "DROP_CDP")).rejects.toThrow(/CDP connection closed/);
    expect(driver.hasLiveSession("br-b")).toBe(false);

    // Immediately re-attach (long before the 500ms lingering child exits) — must spawn a fresh process!
    await driver.ensureSession("br-b", { profileId: "race", url: "http://127.0.0.1:4173/b" });
    const after = await driver.evaluate("br-b", "alive");
    expect(after.value).not.toBe(before.value);
    expect(String(after.value)).toMatch(/^pid:\d+:alive$/);
  });

  it("aborts a hung Chrome launch promptly on shutdown() and reaps the spawned child", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-browser-shutdown-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const pidFile = join(root, "hung.pid");
    const hungBin = writeExecutableScript(
      root,
      "hung-chrome",
      `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);`,
    );

    const driver = new HeadlessCdpDriver({
      dataDir: root,
      env: { ...process.env, RAMULUS_BROWSER_BIN: hungBin },
    });

    const launchPromise = driver.ensureSession("br-hung", { profileId: "hung", url: "http://127.0.0.1:4173/" });
    // Wait until the hung child process actually starts and writes its PID.
    await expect.poll(() => existsSync(pidFile), { timeout: 5_000 }).toBe(true);
    const childPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    const startedAt = Date.now();
    await driver.shutdown();
    const elapsedMs = Date.now() - startedAt;

    await expect(launchPromise).rejects.toThrow(/shut down during launch/i);
    // Must abort immediately instead of stalling for the 12s DevTools startup timeout.
    expect(elapsedMs).toBeLessThan(3_000);
    expect(() => process.kill(childPid, 0)).toThrow(/ESRCH/);
  });

  it("cleans up persisted session and returns 503 browser_unavailable when an Agent openSession hits SIGABRT", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-browser-agent-503-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const hostDir = join(root, "host");
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });
    const sigabrtBin = writeExecutableScript(
      root,
      "agent-crash-sigabrt",
      `process.stderr.write("HIServices RegisterApplication failed\\n");
setTimeout(() => process.kill(process.pid, "SIGABRT"), 20);`,
    );

    const desktopDriver = new DesktopBrowserBridgeDriver({ desktopDataDir: join(root, "desktop"), env: {} });
    const headlessDriver = new HeadlessCdpDriver({
      dataDir: hostDir,
      env: { ...process.env, RAMULUS_BROWSER_BIN: sigabrtBin },
    });
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: root,
        dataDir: hostDir,
        runtimesDir: join(root, "runtimes"),
        spacesDir: join(root, "spaces"),
        personalDir: join(root, "spaces", "Personal"),
        webDist: "",
        hostName: "Test Mac",
      },
      {
        adapters: [],
        browserDrivers: { desktopBridge: desktopDriver, headlessDriver },
        ptyHolder: { mode: "off" },
        agentHolder: { mode: "off" },
      },
    );
    cleanups.push(() => host.close());

    const agentActor = {
      kind: "agent" as const,
      actorId: "agent:a-test-503",
      agentPrincipal: {
        agentId: "a-test-503",
        hostId: host.hostId,
        workspaceId: "w-test",
        projectId: "p-test",
        rootAgentId: "a-test-503",
        parentAgentId: null,
        permissionMode: "auto" as const,
        readOnly: false,
        depth: 0,
        allowedPeerHostIds: [] as string[],
        scopeFence: null,
        suiteName: null,
        profileName: null,
      },
    };
    await expect(
      host.browser.openSession({ url: "http://127.0.0.1:5173/app", name: "agent-crash" }, agentActor),
    ).rejects.toMatchObject({
      status: 503,
      code: "browser_unavailable",
      message: expect.stringMatching(/signal=SIGABRT.*HIServices RegisterApplication failed/),
    });
    // Failed autonomous open must not leak a zombie persisted session.
    expect(host.browser.listSessions()).toHaveLength(0);
    expect(isSameLocalHostname("MacBook-Pro.local", "macbook-pro")).toBe(true);
    expect(isSameLocalHostname("other-host.local", "macbook-pro.local")).toBe(false);
  });
});
