#!/usr/bin/env node
/**
 * Reusable live Tablet (Landscape H5/PWA + Portrait) geometry & visual acceptance runner.
 *
 * Drives an isolated `accept:env` Web/H5 URL via either:
 *   - outer `"$RAMULUS_CLI_BIN" browser` (`--driver ramulus`, auto-selected inside Ramulus), or
 *   - standalone headless Chrome/Chromium CDP (`--driver cdp`, auto-selected in CI or outside Ramulus).
 *
 * Captures canonical landscape & portrait tablet screenshots (`860×640`, `1024×640`, `1180×820`,
 * `820×1180`), and hard-asserts zero menu overflow, zero topbar collision, zero English footer
 * clipping, in-place Language/Display drill-ins, seamless Navigation rail re-anchoring,
 * toggle-on-reclick dismissal, `medium-sheet` topbar `inert`, and zero console errors.
 *
 * Usage:
 *   pnpm accept:tablet --url http://127.0.0.1:<port>/ --out /abs/path/to/shots [--driver auto|ramulus|cdp] [--json]
 *   pnpm accept:tablet --env <accept-env-name> [--out /abs/path/to/shots] [--driver auto|ramulus|cdp] [--json]
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type DriverKind = "auto" | "ramulus" | "cdp";

interface CliOptions {
  url: string | null;
  envName: string | null;
  outDir: string | null;
  rootDir: string | null;
  session: string;
  driver: DriverKind;
  backend: "desktop_bridge" | "headless_cdp" | "auto";
  keepSession: boolean;
  skipScreenshots: boolean;
  json: boolean;
}

interface CheckResult {
  name: string;
  viewport: string;
  ok: boolean;
  detail: Record<string, unknown>;
  screenshot?: string;
  error?: string;
}

interface TabletBrowserDriver {
  kind: "ramulus" | "cdp";
  open(url: string, width: number, height: number, appearance: "light" | "dark"): Promise<void>;
  setViewport(width: number, height: number, appearance: "light" | "dark"): Promise<void>;
  navigate(url: string): Promise<void>;
  waitForSelector(selector: string, timeoutMs: number): Promise<void>;
  waitForGone(selector: string, timeoutMs: number): Promise<boolean>;
  waitQuiet(timeoutMs: number): Promise<void>;
  click(selector: string): Promise<void>;
  eval<T>(expression: string): Promise<T>;
  screenshot(destPath: string): Promise<string | undefined>;
  beginReplay?(): Promise<void>;
  endReplay?(): Promise<Array<{ at: number; bytes: Buffer }>>;
  clearHover?(): Promise<void>;
  requestCount?(): number;
  consoleErrors(): Promise<string[]>;
  close(): Promise<void>;
}

function usage(): string {
  return [
    "pnpm accept:tablet — Automated Landscape & Portrait Tablet H5/PWA verification matrix",
    "",
    "Usage:",
    "  pnpm accept:tablet --url <webUrl> --out <absOutDir> [options]",
    "  pnpm accept:tablet --env <acceptEnvName> [--out <absOutDir>] [options]",
    "",
    "Options:",
    "  --url <url>          Target Web/H5 base URL (from `pnpm accept:env up --json`)",
    "  --env <name>         Resolve webUrl & default artifacts dir from `pnpm accept:env status --name <name>`",
    "  --root <dir>         Optional accept:env root directory (forwarded with --env)",
    "  --out <dir>          Absolute output directory outside the Git repo for captured PNGs",
    "  --driver <kind>      auto (default) | ramulus | cdp (headless Chrome CDP, CI-ready)",
    "  --session <slug>     Outer ramulus browser session name (default: accept-tablet-matrix)",
    "  --backend <mode>     auto (default) | desktop_bridge | headless_cdp (ramulus driver only)",
    "  --skip-screenshots   Assert geometry & DOM contracts without writing PNGs",
    "  --keep-session       Keep the outer browser session open after completion",
    "  --json               Print structured JSON report",
    "  -h, --help           Show this help",
  ].join("\n");
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    url: null,
    envName: null,
    outDir: null,
    rootDir: null,
    session: "accept-tablet-matrix",
    driver: "auto",
    backend: "auto",
    keepSession: false,
    skipScreenshots: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    }
    if (arg === "--url") {
      opts.url = argv[++i] ?? null;
    } else if (arg === "--env") {
      opts.envName = argv[++i] ?? null;
    } else if (arg === "--root") {
      opts.rootDir = argv[++i] ?? null;
    } else if (arg === "--out") {
      opts.outDir = argv[++i] ?? null;
    } else if (arg === "--driver") {
      const next = argv[++i];
      if (next !== "auto" && next !== "ramulus" && next !== "cdp") {
        throw new Error(`Invalid --driver value "${next ?? ""}". Expected "auto", "ramulus", or "cdp".`);
      }
      opts.driver = next;
    } else if (arg === "--session") {
      opts.session = argv[++i] ?? opts.session;
    } else if (arg === "--backend") {
      const next = argv[++i];
      if (next !== "desktop_bridge" && next !== "headless_cdp" && next !== "auto") {
        throw new Error(
          `Invalid --backend value "${next ?? ""}". Expected "desktop_bridge", "headless_cdp" or "auto".`,
        );
      }
      opts.backend = next;
    } else if (arg === "--skip-screenshots") {
      opts.skipScreenshots = true;
    } else if (arg === "--keep-session") {
      opts.keepSession = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function runJson(bin: string, args: string[], timeoutMs = 45_000): Record<string, unknown> {
  const out = execFileSync(bin, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(out) as Record<string, unknown>;
}

function resolveEnvTarget(envName: string, rootDir: string | null): { webUrl: string; artifactsDir: string } {
  const args = ["scripts/accept-env.ts", "status", "--name", envName, "--json"];
  if (rootDir) args.push("--root", rootDir);
  const raw = execFileSync(process.execPath, args, {
    encoding: "utf8",
    timeout: 15_000,
  });
  const parsed = JSON.parse(raw) as {
    ok?: boolean;
    error?: string;
    webUrl?: string;
    artifactsDir?: string;
    environments?: { webUrl?: string; artifactsDir?: string };
  };
  const target = parsed.environments ?? parsed;
  if (!parsed.ok || !target.webUrl || !target.artifactsDir) {
    throw new Error(parsed.error || `Acceptance environment "${envName}" has no active webUrl.`);
  }
  return { webUrl: target.webUrl, artifactsDir: target.artifactsDir };
}

function buildUrl(base: string, params: Record<string, string>): string {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) {
    u.searchParams.set(k, v);
  }
  return u.toString();
}

function findChromeBinary(): string | null {
  const envBin = process.env.RAMULUS_BROWSER_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  for (const cmd of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      const resolved = execFileSync("which", [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (resolved) return resolved;
    } catch {
      // continue searching
    }
  }
  return null;
}

export function createRamulusBrowserDriver(
  cliBin: string,
  session: string,
  backend: "desktop_bridge" | "headless_cdp" | "auto",
  skipScreenshots: boolean,
  keepSession: boolean,
): TabletBrowserDriver {
  let opened = false;
  const br = (...args: string[]) => runJson(cliBin, ["browser", ...args, "--json"]);
  return {
    kind: "ramulus",
    async open(url, width, height) {
      br(
        "open",
        url,
        "--name",
        session,
        "--reuse",
        "--backend",
        backend,
        ...(backend === "headless_cdp" ? ["--profile", session] : []),
        "--viewport",
        "custom",
        "--width",
        String(width),
        "--height",
        String(height),
        "--lifecycle",
        "task",
      );
      opened = true;
    },
    async setViewport(width, height) {
      br("viewport", session, "--preset", "custom", "--width", String(width), "--height", String(height), "--settle");
    },
    async navigate(url) {
      br("navigate", session, url);
    },
    async waitForSelector(selector, timeoutMs) {
      br("wait", session, "--until", "selector", "--selector", selector, "--timeout", `${timeoutMs}ms`);
    },
    async waitForGone(selector, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = br("eval", session, `(() => !document.querySelector(${JSON.stringify(selector)}))()`);
        if ((res.data as { value?: boolean } | undefined)?.value === true) return true;
        await delay(80);
      }
      return false;
    },
    async waitQuiet(timeoutMs) {
      try {
        br("wait", session, "--until", "networkidle", "--timeout", `${timeoutMs}ms`);
      } catch {
        // best-effort settle
      }
    },
    async click(selector) {
      br("click", session, selector);
    },
    async eval<T>(expression: string): Promise<T> {
      const res = br("eval", session, expression);
      const data = res.data as { ok?: boolean; value?: T } | undefined;
      return data?.value as T;
    },
    async screenshot(destPath) {
      if (skipScreenshots) return undefined;
      br("screenshot", session, "--format", "png", "--settle", "--output", destPath);
      return destPath;
    },
    async consoleErrors() {
      const res = br("console", session, "--level", "error");
      const errors = Array.isArray(res.data) ? res.data : [];
      return errors.map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
    },
    async close() {
      if (opened && !keepSession) {
        try {
          br("close", session);
        } catch {
          // best-effort cleanup
        }
      }
    },
  };
}

export function createCdpBrowserDriver(skipScreenshots: boolean): TabletBrowserDriver {
  let chrome: ChildProcess | null = null;
  let ws: WebSocket | null = null;
  let profileDir: string | null = null;
  let nextId = 1;
  let requests = 0;
  let frames: Array<{ at: number; bytes: Buffer }> | null = null;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const errors: string[] = [];

  const cdp = (method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000) =>
    new Promise<Record<string, unknown>>((resolveCmd, rejectCmd) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        rejectCmd(new Error(`CDP socket not open for ${method}`));
        return;
      }
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCmd(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveCmd(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectCmd(err);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evalJs = async <T>(expression: string): Promise<T> => {
    const res = await cdp("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const exc = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (exc) {
      throw new Error(`Page eval failed: ${exc.exception?.description ?? exc.text ?? "unknown error"}`);
    }
    const result = res.result as { value?: T } | undefined;
    return result?.value as T;
  };

  return {
    kind: "cdp",
    async open(url, width, height, appearance) {
      const bin = findChromeBinary();
      if (!bin) {
        throw new Error(
          "CDP tablet driver requires Chrome/Chromium. Set RAMULUS_BROWSER_BIN or install Chrome/Chromium.",
        );
      }
      profileDir = mkdtempSync(join(tmpdir(), "ramulus-tablet-cdp-"));
      chrome = spawn(
        bin,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-sandbox",
          "--disable-dev-shm-usage",
          "--disable-background-networking",
          "--no-first-run",
          "--no-default-browser-check",
          "--remote-debugging-port=0",
          `--window-size=${width},${height}`,
          `--user-data-dir=${profileDir}`,
          "about:blank",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );

      const devToolsPort = await new Promise<number>((resolvePort, rejectPort) => {
        let stderrBuf = "";
        const timer = setTimeout(() => {
          rejectPort(new Error(`Timed out waiting for Chrome DevTools port (${stderrBuf.slice(-400)})`));
        }, 60_000);
        const onData = (chunk: Buffer) => {
          stderrBuf += chunk.toString("utf8");
          const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
          if (match?.[1]) {
            clearTimeout(timer);
            chrome?.stderr?.off("data", onData);
            resolvePort(Number(match[1]));
          }
        };
        chrome?.stderr?.on("data", onData);
        chrome?.once("exit", (code, signal) => {
          clearTimeout(timer);
          rejectPort(new Error(`Chrome exited before DevTools ready (code=${code} signal=${signal}): ${stderrBuf}`));
        });
      });

      const listRes = await fetch(`http://127.0.0.1:${devToolsPort}/json/list`);
      if (!listRes.ok) throw new Error(`Chrome /json/list returned HTTP ${listRes.status}`);
      const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      const pageWsUrl = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
      if (!pageWsUrl) throw new Error("Chrome exposed no inspectable page target");

      const socket = new WebSocket(pageWsUrl);
      ws = socket;
      await new Promise<void>((resolveOpen, rejectOpen) => {
        const timer = setTimeout(() => rejectOpen(new Error("Timed out connecting to Chrome CDP")), 10_000);
        socket.addEventListener("open", () => {
          clearTimeout(timer);
          resolveOpen();
        });
        socket.addEventListener("error", () => {
          clearTimeout(timer);
          rejectOpen(new Error("Chrome CDP WebSocket error"));
        });
      });

      socket.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
          method?: string;
          params?: Record<string, unknown>;
        };
        if (typeof msg.id === "number") {
          const entry = pending.get(msg.id);
          if (entry) {
            pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
            else entry.resolve(msg.result ?? {});
          }
          return;
        }
        if (msg.method === "Network.requestWillBeSent") {
          const url = (msg.params?.request as { url?: string })?.url;
          if (url && /^https?:\/\/[^/]+\/api\//.test(url)) requests++;
        }
        if (msg.method === "Page.screencastFrame" && msg.params) {
          const { sessionId, data, metadata } = msg.params;
          void cdp("Page.screencastFrameAck", { sessionId }).catch(() => {});
          if (frames && frames.length < 120 && typeof data === "string") {
            const at = (metadata as { timestamp?: number })?.timestamp ?? Date.now() / 1000;
            frames.push({ at, bytes: Buffer.from(data, "base64") });
          }
          return;
        }
        if (msg.method === "Runtime.exceptionThrown" && msg.params) {
          const det = msg.params.exceptionDetails as
            | { text?: string; exception?: { description?: string } }
            | undefined;
          errors.push(det?.exception?.description ?? det?.text ?? "uncaught exception");
        } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
          const args = Array.isArray(msg.params.args) ? msg.params.args : [];
          errors.push(
            args
              .map((a) => {
                const obj = a as { value?: unknown; description?: string };
                return obj.description ?? (obj.value !== undefined ? String(obj.value) : "");
              })
              .filter(Boolean)
              .join(" ") || "console.error",
          );
        } else if (msg.method === "Log.entryAdded" && msg.params) {
          const entry = msg.params.entry as { level?: string; text?: string } | undefined;
          if (entry?.level === "error") errors.push(entry.text ?? "browser log error");
        }
      });

      await cdp("Page.enable");
      await cdp("Runtime.enable");
      await cdp("Log.enable");
      await cdp("Network.enable");
      await this.setViewport(width, height, appearance);
      await this.navigate(url);
    },
    async setViewport(width, height, appearance) {
      await cdp("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await cdp("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: appearance }],
      });
      await delay(250);
    },
    async navigate(url) {
      await cdp("Page.navigate", { url });
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        try {
          const ready = await evalJs<string>("document.readyState");
          if (ready === "complete" || ready === "interactive") break;
        } catch {
          // page still navigating
        }
        await delay(100);
      }
      await delay(200);
    },
    async waitForSelector(selector, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      const expr = `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
      while (Date.now() < deadline) {
        try {
          if (await evalJs<boolean>(expr)) return;
        } catch {
          // ignore transient navigation errors
        }
        await delay(100);
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for selector: ${selector}`);
    },
    async waitForGone(selector, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      const expr = `!document.querySelector(${JSON.stringify(selector)})`;
      while (Date.now() < deadline) {
        try {
          if (await evalJs<boolean>(expr)) return true;
        } catch {
          // ignore transient errors
        }
        await delay(80);
      }
      return false;
    },
    async waitQuiet(timeoutMs) {
      await delay(Math.min(timeoutMs, 350));
    },
    async click(selector) {
      const box = await evalJs<{ ok: boolean; x: number; y: number }>(`(async () => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, x: 0, y: 0 };
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        // A newly mounted rail or menu may still be sliding over a different command.
        const deadline=performance.now()+3000;
        let last;
        do {
          const r=el.getBoundingClientRect();
          const x=r.left+r.width/2, y=r.top+r.height/2;
          if(r.width>0 && r.height>0 && last?.x===x && last?.y===y && el.contains(document.elementFromPoint(x,y)))return {ok:true,x,y};
          last={x,y};
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }while(performance.now()<deadline);
        return {ok:false};
      })()`);
      if (!box?.ok) {
        throw new Error(`Click target not found or invisible: ${selector}`);
      }
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none" });
      await cdp("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: box.x,
        y: box.y,
        button: "left",
        clickCount: 1,
      });
      await cdp("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: box.x,
        y: box.y,
        button: "left",
        clickCount: 1,
      });
      await delay(120);
    },
    requestCount: () => requests,
    async clearHover() {
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, button: "none" });
    },
    async beginReplay() {
      frames = [];
      await cdp("Page.startScreencast", { format: "jpeg", quality: 82, maxWidth: 1280, maxHeight: 800 });
    },
    async endReplay() {
      await cdp("Page.stopScreencast");
      const captured = frames ?? [];
      frames = null;
      return captured;
    },
    async eval<T>(expression: string): Promise<T> {
      return evalJs<T>(expression);
    },
    async screenshot(destPath) {
      if (skipScreenshots) return undefined;
      await delay(150);
      const res = await cdp("Page.captureScreenshot", { format: "png" });
      const data = typeof res.data === "string" ? res.data : "";
      if (!data) throw new Error("CDP Page.captureScreenshot returned empty data");
      writeFileSync(destPath, Buffer.from(data, "base64"));
      return destPath;
    },
    async consoleErrors() {
      return [...errors];
    },
    async close() {
      try {
        ws?.close();
      } catch {
        // ignore close races
      }
      ws = null;
      if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill("SIGTERM");
        await Promise.race([
          new Promise<void>((resolveExit) => chrome?.once("exit", () => resolveExit())),
          delay(2_000).then(() => {
            if (chrome && chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
          }),
        ]);
      }
      if (chrome && chrome.exitCode === null && chrome.signalCode === null)
        await Promise.race([new Promise<void>((done) => chrome?.once("exit", () => done())), delay(3000)]);
      chrome = null;
      if (profileDir) {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        profileDir = null;
      }
    },
  };
}

function selectDriver(opts: CliOptions): TabletBrowserDriver {
  const cliBin = process.env.RAMULUS_CLI_BIN?.trim() || null;
  const hasRamulusCli = Boolean(cliBin && existsSync(cliBin));
  if (opts.driver === "ramulus") {
    if (!hasRamulusCli || !cliBin) {
      throw new Error("RAMULUS_CLI_BIN is not set or missing. Use --driver cdp outside Ramulus sessions.");
    }
    return createRamulusBrowserDriver(cliBin, opts.session, opts.backend, opts.skipScreenshots, opts.keepSession);
  }
  if (opts.driver === "cdp" || !hasRamulusCli || !cliBin) {
    return createCdpBrowserDriver(opts.skipScreenshots);
  }
  return createRamulusBrowserDriver(cliBin, opts.session, opts.backend, opts.skipScreenshots, opts.keepSession);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const driver = selectDriver(opts);

  let baseUrl = opts.url;
  let outDir = opts.outDir;

  if (opts.envName) {
    const resolved = resolveEnvTarget(opts.envName, opts.rootDir);
    baseUrl ??= resolved.webUrl;
    outDir ??= join(resolved.artifactsDir, "tablet-shots");
  }
  if (!baseUrl) {
    throw new Error("Pass --url <webUrl> or --env <acceptEnvName>. Run with --help for usage.");
  }
  if (!outDir && !opts.skipScreenshots) {
    throw new Error("Pass --out <absOutDir> (outside the Git repository) when using --url.");
  }
  const absOut = outDir ? (isAbsolute(outDir) ? outDir : resolve(outDir)) : null;
  const repoRoot = resolve(import.meta.dirname, "..");
  if (absOut && (absOut === repoRoot || absOut.startsWith(`${repoRoot}/`))) {
    throw new Error(`--out directory must stay outside the Git repository (got ${absOut}).`);
  }
  if (absOut && !opts.skipScreenshots) {
    mkdirSync(absOut, { recursive: true });
  }

  const shot = async (filename: string): Promise<string | undefined> => {
    if (!absOut || opts.skipScreenshots) return undefined;
    return driver.screenshot(join(absOut, filename));
  };

  const checks: CheckResult[] = [];
  const screenshots: string[] = [];

  const record = async (
    name: string,
    viewport: string,
    fn: () => Promise<{ detail: Record<string, unknown>; screenshot?: string }>,
  ) => {
    try {
      const { detail, screenshot } = await fn();
      if (screenshot) screenshots.push(screenshot);
      checks.push({ name, viewport, ok: true, detail, ...(screenshot ? { screenshot } : {}) });
    } catch (err) {
      checks.push({
        name,
        viewport,
        ok: false,
        detail: {},
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const assertCond = (cond: boolean, message: string) => {
    if (!cond) throw new Error(message);
  };

  try {
    const initialUrl = buildUrl(baseUrl, { skipOnboarding: "1", locale: "zh-CN", appearance: "light" });
    await driver.open(initialUrl, 860, 640, "light");

    // 1. 860×640 Landscape Tablet H5 (Light, zh-CN, coarse, rail=off)
    await driver.setViewport(860, 640, "light");
    await driver.waitForSelector(".sb-dock .avatar.is-dock, .rail .avatar", 20_000);

    // Ensure clean starting state: rail=off & coarse pointer
    await driver.eval(`(() => {
      document.documentElement.dataset.pointer = "coarse";
      document.documentElement.dataset.hover = "none";
      const railAv = document.querySelector(".rail .avatar");
      if (railAv) railAv.click();
      return Boolean(railAv);
    })()`);
    await driver.eval(`(() => {
      const sw = document.querySelector('.pop.avatar-menu [role="switch"][aria-checked="true"]');
      if (sw) sw.click();
      return Boolean(sw);
    })()`);
    await driver.waitForSelector(".sb-dock .avatar.is-dock", 5_000);
    await driver.eval(`(() => {
      if (document.querySelector(".pop.avatar-menu")) document.querySelector(".sb-dock .avatar.is-dock")?.click();
      return true;
    })()`);

    await record("landscape-h5-root-compact-coarse", "860×640", async () => {
      await driver.click(".sb-dock .avatar.is-dock");
      await driver.waitForSelector(".pop.avatar-menu", 5_000);
      const m = await driver.eval<{
        tier: string;
        vhBand: string;
        top: number;
        bottom: number;
        height: number;
        overflow: number;
        clippedFoot: string[];
      }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        const clippedFoot = [...document.querySelectorAll(".avatar-foot-btn .ell")]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent ?? "");
        return {
          tier: document.documentElement.dataset.tier ?? "",
          vhBand: document.documentElement.dataset.vhBand ?? "",
          top: Math.round(r?.top ?? 0),
          bottom: Math.round(r?.bottom ?? 0),
          height: Math.round(r?.height ?? 0),
          overflow: (p?.scrollHeight ?? 0) - (p?.clientHeight ?? 0),
          clippedFoot,
        };
      })()`);
      const file = await shot("tablet-01-h5-860x640-root-coarse.png");
      assertCond(m.tier === "medium-dock", `Expected tier=medium-dock, got ${m.tier}`);
      assertCond(m.vhBand === "tight", `Expected vhBand=tight, got ${m.vhBand}`);
      assertCond(m.overflow <= 1, `AvatarMenu overflowed vertically by ${m.overflow}px on 860×640`);
      assertCond(m.top >= 40, `AvatarMenu collided with topbar (top=${m.top}px < 40px) on 860×640`);
      assertCond(m.clippedFoot.length === 0, `Clipped footer labels: ${m.clippedFoot.join(", ")}`);
      return { detail: m, screenshot: file };
    });

    await record("landscape-h5-display-subview-inplace", "860×640", async () => {
      await driver.click(".pop.avatar-menu .avatar-drill:not(.avatar-lang-btn)");
      await driver.waitForSelector(".pop.avatar-menu .avatar-display-sub", 5_000);
      const m = await driver.eval<{ popCount: number; height: number; overflow: number; top: number }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        return {
          popCount: document.querySelectorAll(".pop").length,
          height: Math.round(r?.height ?? 0),
          top: Math.round(r?.top ?? 0),
          overflow: (p?.scrollHeight ?? 0) - (p?.clientHeight ?? 0),
        };
      })()`);
      const file = await shot("tablet-02-h5-860x640-display-coarse.png");
      assertCond(m.popCount === 1, `Expected 1 popover for Display subview, got ${m.popCount}`);
      assertCond(m.overflow <= 1, `Display subview overflowed by ${m.overflow}px on 860×640`);
      return { detail: m, screenshot: file };
    });

    await record("landscape-h5-language-subview-inplace", "860×640", async () => {
      await driver.click(".pop.avatar-menu .m-subhead-back");
      await driver.waitForSelector(".pop.avatar-menu .avatar-lang-btn", 5_000);
      await driver.click(".pop.avatar-menu .avatar-lang-btn");
      await driver.waitForSelector(".pop.avatar-menu .avatar-lang-sub", 5_000);
      const m = await driver.eval<{ popCount: number; localeRows: number }>(`(() => ({
        popCount: document.querySelectorAll(".pop").length,
        localeRows: document.querySelectorAll('.pop.avatar-menu [role="menuitemradio"]').length,
      }))()`);
      const file = await shot("tablet-03-h5-860x640-lang-coarse.png");
      assertCond(m.popCount === 1, `Language picker spawned stacked popover (popCount=${m.popCount})`);
      assertCond(m.localeRows >= 11, `Expected >=11 locale choices, got ${m.localeRows}`);
      return { detail: m, screenshot: file };
    });

    await record("landscape-h5-rail-toggle-reanchor-and-close", "860×640", async () => {
      await driver.click(".pop.avatar-menu .m-subhead-back");
      await driver.waitForSelector(".pop.avatar-menu [role='switch']", 5_000);
      await driver.click(".pop.avatar-menu [role='switch']");
      await driver.waitForSelector(".rail .avatar[aria-expanded='true']", 5_000);
      await driver.waitQuiet(2_000);
      const m = await driver.eval<{
        stillOpen: boolean;
        rail: string;
        side: string;
        left: number;
        top: number;
      }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        return {
          stillOpen: Boolean(p),
          rail: document.querySelector(".app")?.dataset.rail ?? "",
          side: p?.dataset.side ?? "",
          left: Math.round(r?.left ?? 0),
          top: Math.round(r?.top ?? 0),
        };
      })()`);
      const file = await shot("tablet-04-h5-860x640-rail-reanchor.png");
      assertCond(m.stillOpen, "AvatarMenu closed unexpectedly when toggling Navigation rail");
      assertCond(m.rail === "on", `Expected rail=on, got ${m.rail}`);
      assertCond(m.left >= 48, `Re-anchored menu overlapped the 54px rail (left=${m.left}px < 48px)`);

      let closedOnToggle = false;
      try {
        await driver.click(".rail .avatar");
        closedOnToggle = await driver.waitForGone(".pop.avatar-menu", 2_500);
        assertCond(closedOnToggle, "Re-clicking migrated rail avatar failed to toggle AvatarMenu closed");
      } finally {
        // Always restore rail=off so subsequent viewports start cleanly from the dock.
        const railOn = await driver.eval<boolean>(`(() => document.querySelector(".app")?.dataset.rail === "on")()`);
        if (railOn) {
          const openMenu = await driver.eval<boolean>(`(() => Boolean(document.querySelector(".pop.avatar-menu")))()`);
          if (!openMenu) {
            await driver.click(".rail .avatar");
            await driver.waitForSelector(".pop.avatar-menu [role='switch']", 5_000);
          }
          await driver.click(".pop.avatar-menu [role='switch']");
          await driver.waitForSelector(".sb-dock .avatar.is-dock", 5_000);
        }
      }
      return { detail: { ...m, closedOnToggle }, screenshot: file };
    });

    // 2. 1024×640 Android Landscape Tablet H5 (Dark + Ramulus palette, coarse)
    await record("landscape-h5-1024x640-dark-ramulus", "1024×640", async () => {
      await driver.setViewport(1024, 640, "dark");
      await driver.navigate(buildUrl(baseUrl, { skipOnboarding: "1", locale: "zh-CN", appearance: "dark" }));
      await driver.waitForSelector(".sb-dock .avatar.is-dock", 15_000);
      await driver.eval(`(() => {
        document.documentElement.dataset.pointer = "coarse";
        document.documentElement.dataset.hover = "none";
        return true;
      })()`);
      await driver.click(".sb-dock .avatar.is-dock");
      await driver.waitForSelector(".pop.avatar-menu .dots button[data-tv='ramulus']", 5_000);
      await driver.click(".pop.avatar-menu .dots button[data-tv='ramulus']");
      await driver.waitQuiet(2_000);
      const m = await driver.eval<{
        theme: string;
        appearance: string;
        top: number;
        height: number;
        overflow: number;
      }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        return {
          theme: document.documentElement.dataset.theme ?? "",
          appearance: document.documentElement.dataset.appearance ?? "",
          top: Math.round(r?.top ?? 0),
          height: Math.round(r?.height ?? 0),
          overflow: (p?.scrollHeight ?? 0) - (p?.clientHeight ?? 0),
        };
      })()`);
      const file = await shot("tablet-05-h5-1024x640-dark-ramulus.png");
      assertCond(m.theme === "ramulus", `Expected theme=ramulus, got ${m.theme}`);
      assertCond(m.appearance === "dark", `Expected appearance=dark, got ${m.appearance}`);
      assertCond(m.overflow <= 1, `1024×640 Dark AvatarMenu overflowed by ${m.overflow}px`);
      assertCond(m.top >= 40, `1024×640 Dark AvatarMenu collided with topbar (top=${m.top}px)`);
      return { detail: m, screenshot: file };
    });

    // 3. 1180×820 iPad Air Landscape Tablet PWA (Light, English, wide, coarse)
    await record("landscape-pwa-1180x820-en-wide", "1180×820", async () => {
      await driver.setViewport(1180, 820, "light");
      await driver.navigate(buildUrl(baseUrl, { skipOnboarding: "1", locale: "en", appearance: "light" }));
      await driver.waitForSelector(':root[data-tier="wide"] .sb-dock .avatar.is-dock', 15_000);
      await driver.eval(`(() => {
        document.documentElement.dataset.pointer = "coarse";
        document.documentElement.dataset.hover = "none";
        return true;
      })()`);
      await driver.click(".sb-dock .avatar.is-dock");
      await driver.waitForSelector(".pop.avatar-menu", 5_000);
      const m = await driver.eval<{
        lang: string;
        tier: string;
        height: number;
        overflow: number;
        clippedFoot: string[];
      }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        const clippedFoot = [...document.querySelectorAll(".avatar-foot-btn .ell")]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent ?? "");
        return {
          lang: document.documentElement.lang,
          tier: document.documentElement.dataset.tier ?? "",
          height: Math.round(r?.height ?? 0),
          overflow: (p?.scrollHeight ?? 0) - (p?.clientHeight ?? 0),
          clippedFoot,
        };
      })()`);
      const file = await shot("tablet-06-pwa-1180x820-en-wide.png");
      assertCond(m.tier === "wide", `Expected tier=wide on 1180×820, got ${m.tier}`);
      assertCond(m.lang === "en", `Expected lang=en, got ${m.lang}`);
      assertCond(m.overflow <= 1, `1180×820 English AvatarMenu overflowed by ${m.overflow}px`);
      assertCond(m.clippedFoot.length === 0, `English footer labels truncated: ${m.clippedFoot.join(", ")}`);
      return { detail: m, screenshot: file };
    });

    // 4. 820×1180 Portrait Tablet (medium-sheet, topbar avatar + left sheet inert)
    await record("portrait-tablet-820x1180-topbar-and-inert", "820×1180", async () => {
      await driver.setViewport(820, 1180, "light");
      await driver.navigate(buildUrl(baseUrl, { skipOnboarding: "1", locale: "zh-CN", appearance: "light" }));
      await driver.waitForSelector("header.topbar .avatar.is-topbar", 15_000);
      await driver.click("header.topbar .avatar.is-topbar");
      await driver.waitForSelector(".pop.avatar-menu", 5_000);
      const file = await shot("tablet-07-portrait-820x1180-topbar-avatar.png");
      await driver.click("header.topbar .avatar.is-topbar");
      const closedOnToggle = await driver.waitForGone(".pop.avatar-menu", 2_500);
      await driver.click("header.topbar [data-act='toggle-left']");
      const m = await driver.eval<{
        tier: string;
        sheet: string;
        topAvatarInert: boolean;
        brandInert: boolean;
      }>(`(() => ({
        tier: document.documentElement.dataset.tier ?? "",
        sheet: document.querySelector(".app")?.dataset.sheet ?? "",
        topAvatarInert: Boolean(document.querySelector("header.topbar .avatar.is-topbar")?.hasAttribute("inert")),
        brandInert: Boolean(document.querySelector('header.topbar [data-act="dest-switcher"]')?.hasAttribute("inert")),
      }))()`);
      assertCond(m.tier === "medium-sheet", `Expected medium-sheet on 820×1180, got ${m.tier}`);
      assertCond(closedOnToggle, "Topbar avatar re-click failed to close AvatarMenu");
      assertCond(m.sheet === "on", `Expected sheet=on, got ${m.sheet}`);
      assertCond(m.topAvatarInert && m.brandInert, "Dimmed topbar controls were not inert while left sheet was open");
      return { detail: { ...m, closedOnToggle }, screenshot: file };
    });

    // 4b. 820×1180 Portrait Tablet Right Inspector Sheet tab bar non-collision
    await record("portrait-tablet-820x1180-right-sheet-tabs", "820×1180", async () => {
      await driver.click(".drawer-scrim");
      await driver.click("header.topbar [data-act='toggle-right']");
      await driver.waitForSelector(".rb .rb-tabs .rtab-track", 5_000);
      const m = await driver.eval<{
        trackRight: number;
        closeLeft: number;
        overlapPx: number;
        tagName: string;
      }>(`(() => {
        const track = document.querySelector(".rb .rb-tabs .rtab-track");
        const close = document.querySelector(".rb .rb-tabs .rclose");
        const tr = track?.getBoundingClientRect();
        const cr = close?.getBoundingClientRect();
        return {
          trackRight: Math.round(tr?.right ?? 0),
          closeLeft: Math.round(cr?.left ?? 0),
          overlapPx: Math.round((tr?.right ?? 0) - (cr?.left ?? 0)),
          tagName: track?.tagName ?? "",
        };
      })()`);
      const file = await shot("tablet-08-portrait-820x1180-right-sheet.png");
      await driver.click(".drawer-scrim");
      assertCond(m.tagName !== "FIELDSET", `Expected non-fieldset .rtab-track, got ${m.tagName}`);
      assertCond(
        m.overlapPx <= 1,
        `Right sheet .rtab-track overlapped .rclose by ${m.overlapPx}px (trackRight=${m.trackRight}, closeLeft=${m.closeLeft})`,
      );
      return { detail: m, screenshot: file };
    });

    // 4c. 860×640 Landscape Tablet H5 Settings breadcrumb & sidebar fit
    await record("landscape-h5-860x640-settings-fit", "860×640", async () => {
      await driver.setViewport(860, 640, "light");
      await driver.waitForSelector(".sb-dock .avatar.is-dock", 10_000);
      await driver.click(".sb-dock .avatar.is-dock");
      await driver.waitForSelector(".pop.avatar-menu", 5_000);
      await driver.eval(`(() => {
        const item = [...document.querySelectorAll(".pop.avatar-menu .mi")].find((el) => /设置|Settings/.test(el.textContent ?? ""));
        item?.click();
        return Boolean(item);
      })()`);
      await driver.waitForSelector(".set-veil .set-hd .crumb", 8_000);
      const m = await driver.eval<{ navW: number; crumbW: number; headerW: number; destActCount: number }>(`(() => {
        const nav = document.querySelector(".set-veil .set-nav");
        const crumb = document.querySelector(".set-veil .set-hd .crumb");
        const hd = document.querySelector(".set-veil .set-hd");
        return {
          navW: Math.round(nav?.getBoundingClientRect().width ?? 0),
          crumbW: Math.round(crumb?.getBoundingClientRect().width ?? 0),
          headerW: Math.round(hd?.getBoundingClientRect().width ?? 0),
          destActCount: document.querySelectorAll(".hd-left .hd-end [data-dest-act]").length,
        };
      })()`);
      const file = await shot("tablet-09-h5-860x640-settings.png");
      await driver.click('.set-hd [data-act="set-close"]');
      assertCond(m.navW <= 232, `Expected compact medium-dock Settings nav <=232px, got ${m.navW}px`);
      assertCond(
        m.crumbW >= Math.floor(m.headerW * 0.6),
        `Settings breadcrumb squeezed (crumbW=${m.crumbW}px vs headerW=${m.headerW}px)`,
      );
      assertCond(m.destActCount === 0, `Destination HeaderAction leaked into Settings header (${m.destActCount})`);
      return { detail: m, screenshot: file };
    });

    // 5. Console errors check
    await record("console-zero-errors", "all", async () => {
      const errors = await driver.consoleErrors();
      assertCond(errors.length === 0, `Detected ${errors.length} console error(s): ${errors.slice(0, 3).join(" | ")}`);
      return { detail: { consoleErrorCount: errors.length } };
    });
  } finally {
    await driver.close();
  }

  const failed = checks.filter((c) => !c.ok);
  const summary = {
    ok: failed.length === 0,
    driver: driver.kind,
    url: baseUrl,
    outDir: absOut,
    session: opts.session,
    passedCount: checks.length - failed.length,
    failedCount: failed.length,
    screenshots,
    checks,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    for (const c of checks) {
      console.log(`${c.ok ? "PASS" : "FAIL"} [${c.viewport}] ${c.name}${c.error ? ` — ${c.error}` : ""}`);
    }
    console.log(
      `\nTablet acceptance (${driver.kind}): ${summary.passedCount}/${checks.length} passed${absOut ? ` · shots: ${absOut}` : ""}`,
    );
  }
  if (!summary.ok) process.exit(1);
}

if (import.meta.main) await main();
