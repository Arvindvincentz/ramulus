#!/usr/bin/env node
// Real Electron Desktop boot & preload smoke test (`scripts/ci/smoke-electron.mjs`).
// Launches the built `apps/desktop/out/main/index.js` binary pinned to an isolated `accept:env`
// Host, attaches to its Chromium DevTools endpoint, verifies preload IPC exposure (`window.ramulusDesktop`),
// renderer DOM mount, and zero uncaught exceptions / console errors, then tears down cleanly.
// On headless Linux CI, invoke under `xvfb-run -a node scripts/ci/smoke-electron.mjs ...`.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DESKTOP_DIR = resolve(REPO_ROOT, "apps/desktop");
const MAIN_ENTRY = resolve(DESKTOP_DIR, "out/main/index.js");
const PRELOAD_ENTRY = resolve(DESKTOP_DIR, "out/preload/index.cjs");
const RENDERER_ENTRY = resolve(DESKTOP_DIR, "out/renderer/index.html");

function parseArgs(argv) {
  const opts = {
    root: join(tmpdir(), "ramulus-electron-smoke"),
    name: `electron-${Date.now().toString(36)}`,
    screenshot: null,
    json: false,
    timeoutMs: 45_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") opts.root = resolve(argv[++i]);
    else if (arg === "--name") opts.name = argv[++i];
    else if (arg === "--screenshot") opts.screenshot = resolve(argv[++i]);
    else if (arg === "--timeout-ms") opts.timeoutMs = Number(argv[++i]) || opts.timeoutMs;
    else if (arg === "--json") opts.json = true;
    else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/ci/smoke-electron.mjs [--root <dir>] [--name <slug>] [--screenshot <png>] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function findElectronBinary() {
  const binName = process.platform === "win32" ? "electron.cmd" : "electron";
  const local = resolve(DESKTOP_DIR, "node_modules/.bin", binName);
  if (existsSync(local)) return local;
  const rootBin = resolve(REPO_ROOT, "node_modules/.bin", binName);
  if (existsSync(rootBin)) return rootBin;
  throw new Error("Electron binary not found. Run `pnpm install` first.");
}

function buildSanitizedEnv(baseEnv, overrides) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k.startsWith("RAMULUS_") || k === "ELECTRON_RUN_AS_NODE" || k === "ELECTRON_RENDERER_URL") continue;
    env[k] = v;
  }
  return { ...env, ...overrides };
}

async function runElectronSmoke(opts) {
  for (const file of [MAIN_ENTRY, PRELOAD_ENTRY, RENDERER_ENTRY]) {
    if (!existsSync(file)) {
      throw new Error(`Built Desktop artifact missing: ${file}. Run \`pnpm --filter @ramulus/desktop build\` first.`);
    }
  }
  const electronBin = findElectronBinary();
  mkdirSync(opts.root, { recursive: true });

  const envRaw = execFileSync(
    process.execPath,
    [
      "scripts/accept-env.ts",
      "up",
      "--name",
      opts.name,
      "--root",
      opts.root,
      "--mode",
      "host-only",
      "--seed",
      "workspace",
      "--ttl",
      "10m",
      "--json",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 },
  );
  const envState = JSON.parse(envRaw);
  const startedAt = Date.now();
  let proc = null;
  let ws = null;
  let keepArtifacts = false;

  try {
    const childEnv = buildSanitizedEnv(process.env, {
      RAMULUS_HOME: envState.homeDir,
      RAMULUS_SPACES_DIR: envState.spacesDir,
      RAMULUS_HOST_PORT: String(envState.hostPort),
      RAMULUS_HOST_URL: envState.hostUrl,
      RAMULUS_COMPUTER_AUTOSTART: "0",
      RAMULUS_VAULT_FILE_ONLY: "1",
      RAMULUS_SKIP_SHELL_ENV: "1",
      TMPDIR: envState.tmpDir,
    });

    const electronArgs = [
      MAIN_ENTRY,
      "--remote-debugging-port=0",
      "--disable-gpu",
      ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    ];

    proc = spawn(electronBin, electronArgs, {
      cwd: DESKTOP_DIR,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderrBuf = "";
    let stdoutBuf = "";
    proc.stdout?.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
    });

    const devToolsPort = await new Promise((resolvePort, rejectPort) => {
      const timer = setTimeout(() => {
        rejectPort(new Error(`Timed out waiting for Electron DevTools port (${stderrBuf.slice(-500)})`));
      }, 25_000);
      const onData = (chunk) => {
        stderrBuf += chunk.toString("utf8");
        const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
        if (match?.[1]) {
          clearTimeout(timer);
          resolvePort(Number(match[1]));
        }
      };
      proc.stderr?.on("data", onData);
      proc.once("exit", (code, signal) => {
        clearTimeout(timer);
        rejectPort(
          new Error(
            `Electron exited before DevTools became ready (code=${code} signal=${signal}): ${stderrBuf.slice(-600)}`,
          ),
        );
      });
    });

    // Wait for main BrowserWindow page target (`index.html`) to appear in `/json/list`.
    let pageWsUrl = null;
    const targetDeadline = Date.now() + 20_000;
    while (Date.now() < targetDeadline) {
      const res = await fetch(`http://127.0.0.1:${devToolsPort}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const match = targets.find(
          (t) =>
            t.type === "page" &&
            typeof t.webSocketDebuggerUrl === "string" &&
            typeof t.url === "string" &&
            t.url.includes("index.html"),
        );
        if (match) {
          pageWsUrl = match.webSocketDebuggerUrl;
          break;
        }
      }
      await delay(200);
    }
    if (!pageWsUrl) {
      throw new Error(`Electron BrowserWindow renderer page did not appear within 20s (${stderrBuf.slice(-400)})`);
    }

    const socket = new WebSocket(pageWsUrl);
    ws = socket;
    const exceptions = [];
    const consoleErrors = [];
    let nextId = 1;
    const pending = new Map();

    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error("Timed out connecting to Electron CDP WebSocket")), 10_000);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolveOpen();
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        rejectOpen(new Error("Electron CDP WebSocket error"));
      });
    });

    socket.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number") {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
          else entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown" && msg.params) {
        const det = msg.params.exceptionDetails;
        exceptions.push(det?.exception?.description ?? det?.text ?? "uncaught exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const text = (msg.params.args ?? [])
          .map((a) => a.description ?? (a.value !== undefined ? String(a.value) : ""))
          .filter(Boolean)
          .join(" ");
        consoleErrors.push(text || "console.error");
      } else if (msg.method === "Log.entryAdded" && msg.params?.entry?.level === "error") {
        consoleErrors.push(msg.params.entry.text ?? "browser log error");
      }
    });

    const cdp = (method, params = {}) =>
      new Promise((resolveCmd, rejectCmd) => {
        const id = nextId;
        nextId += 1;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectCmd(new Error(`Electron CDP ${method} timed out`));
        }, 15_000);
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolveCmd(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            rejectCmd(err);
          },
        });
        socket.send(JSON.stringify({ id, method, params }));
      });

    await cdp("Runtime.enable");
    await cdp("Log.enable");

    let probe = { mounted: false, preloadBridge: false, title: "", rootLen: 0 };
    const mountDeadline = Date.now() + opts.timeoutMs;
    while (Date.now() < mountDeadline) {
      const evalRes = await cdp("Runtime.evaluate", {
        expression: `(() => {
          const root = document.getElementById("root");
          const rootLen = root ? root.innerHTML.length : 0;
          const desktopApi = window.ramulusDesktop;
          const preloadBridge = Boolean(
            desktopApi &&
              typeof desktopApi === "object" &&
              typeof desktopApi.getWindowFullscreen === "function" &&
              typeof desktopApi.setWindowAppearance === "function",
          );
          return { mounted: rootLen > 0, preloadBridge, title: document.title || "", rootLen };
        })()`,
        returnByValue: true,
      });
      const val = evalRes.result?.value;
      if (val && typeof val === "object") {
        probe = val;
        if (val.mounted && val.preloadBridge) break;
      }
      await delay(250);
    }

    if (probe.mounted) await delay(500);

    let screenshotPath = null;
    if (opts.screenshot && probe.mounted) {
      await cdp("Page.enable");
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      if (typeof shot.data === "string" && shot.data.length > 0) {
        mkdirSync(dirname(opts.screenshot), { recursive: true });
        writeFileSync(opts.screenshot, Buffer.from(shot.data, "base64"));
        screenshotPath = opts.screenshot;
      }
    }

    const ok = probe.mounted && probe.preloadBridge && exceptions.length === 0 && consoleErrors.length === 0;
    if (!ok) keepArtifacts = true;

    const summary = {
      ok,
      platform: `${process.platform}-${process.arch}`,
      elapsedMs: Date.now() - startedAt,
      mounted: probe.mounted,
      preloadBridge: probe.preloadBridge,
      rootLen: probe.rootLen,
      title: probe.title,
      exceptionCount: exceptions.length,
      consoleErrorCount: consoleErrors.length,
      exceptions: exceptions.slice(0, 5),
      consoleErrors: consoleErrors.slice(0, 5),
      screenshotPath,
      logsDir: envState.logsDir,
    };

    if (!ok) {
      writeFileSync(join(envState.logsDir, "electron-smoke-stderr.log"), stderrBuf);
      if (stdoutBuf) writeFileSync(join(envState.logsDir, "electron-smoke-stdout.log"), stdoutBuf);
    }

    return summary;
  } catch (err) {
    keepArtifacts = true;
    throw err;
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore close races
    }
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      await Promise.race([
        new Promise((resolveExit) => proc.once("exit", resolveExit)),
        delay(3_000).then(() => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        }),
      ]);
    }
    try {
      execFileSync(
        process.execPath,
        [
          "scripts/accept-env.ts",
          "down",
          "--name",
          opts.name,
          "--root",
          opts.root,
          ...(keepArtifacts ? ["--keep-artifacts"] : []),
          "--json",
        ],
        { cwd: REPO_ROOT, stdio: "ignore", timeout: 20_000 },
      );
    } catch {
      // best-effort teardown
    }
  }
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  const summary = await runElectronSmoke(opts);
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `[smoke-electron] ${summary.ok ? "PASS" : "FAIL"} (${summary.platform}, ${summary.elapsedMs}ms) mounted=${summary.mounted} preloadBridge=${summary.preloadBridge} exceptions=${summary.exceptionCount} consoleErrors=${summary.consoleErrorCount}`,
    );
    if (!summary.ok) {
      for (const e of [...summary.exceptions, ...summary.consoleErrors]) {
        console.error(`  - ${e}`);
      }
      console.error(`  logs: ${summary.logsDir}`);
    }
  }
  if (!summary.ok) process.exit(1);
}
