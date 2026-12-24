#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as wait } from "node:timers/promises";
import { openDesktop } from "../desktop/app.mjs";
import {
  connectionHint,
  headless,
  pairingLink,
  parseCommand,
  resolveProfile,
  runtimeEnv,
  servicePatches,
  target,
} from "../host/start.mjs";
import { channelsManifestUrl, fetchAsset, installHost, t, validateAsset, zh } from "./assets.mjs";
import { installUrl, openLinuxBrowser, startForPwa } from "./pwa.mjs";
import { update } from "./update.mjs";

const root = join(import.meta.dirname, "..");
const cli = join(root, "cli", "main.mjs");
const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const assets = JSON.parse(readFileSync(join(root, "assets.json"), "utf8"));
const serverOnly = name === "@ramulus-ai/host";
const bin = serverOnly ? "ramulus-host" : "ramulus-ai";
const invocation = process.env.npm_command === "exec" ? `npx --yes --ignore-scripts ${name}@${version}` : bin;
const pinned = Boolean(process.env.RAMULUS_AGENT_TOKEN || process.env.RAMULUS_AGENT_ID);
const usage = [
  `Ramulus ${version}`,
  `${bin} [--port 14317] [web [--pair] | pwa [--pair] | onboard | connect | serve [--virtual-desktop] | setup [--browser] [--wlroots] [--install | --json] | pair | service <install|start|status|restart|stop|apply|patches on|off|status> | doctor]`,
  t(
    "Use pwa --pair to start a standalone Host and install Ramulus or connect to ramulus.app.",
    "使用 pwa --pair 启动独立 Host 并安装 Ramulus 或连接 ramulus.app。",
  ),
  `${bin} app [directory] [--dry-run] | app --download | update [--install]`,
  `${bin} host pair | agents software | project list | cli --help`,
  serverOnly
    ? t("Defaults to serve.", "默认使用 serve。")
    : t(
        "Defaults to serve over SSH or on Linux without a display. Use web to open a browser.",
        "SSH 或无图形界面的 Linux 默认执行 serve。使用 web 打开浏览器。",
      ),
].join("\n");

function query(env, cmd, entry = cli, ...args) {
  const r = spawnSync(process.execPath, [entry, "host", cmd, ...args, "--json"], {
    env,
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  if (r.status === 0) {
    try {
      return JSON.parse(r.stdout);
    } catch {}
  }
  throw new Error(t("Cannot inspect local Host. Run host doctor.", "无法检查本机 Host。请运行 host doctor。"));
}

function runCli(args, env, entry = cli) {
  const child = spawnSync(process.execPath, [entry, ...args], { env, stdio: "inherit", windowsHide: true });
  process.exitCode = child.status ?? 1;
}

function compatible() {
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  return major === 24 && (minor > 22 || (minor === 22 && patch >= 2));
}

function platformAsset() {
  const packageName = target()?.name;
  const file = `${packageName?.replace("@ramulus-ai/", "ramulus-ai-")}-${version}.tgz`;
  return assets.find((a) => a.name === file);
}

async function runtime() {
  if (!compatible())
    throw new Error(t("Local Host needs Node 24.x from 24.22.2.", "本机 Host 需要 Node 24.x，最低 24.22.2。"));
  const asset = platformAsset();
  if (!asset)
    throw new Error(
      t(
        "No Host build for this platform. Try app or connect to an existing Host.",
        "当前平台暂无 Host 安装包。可使用 app 或连接已有 Host。",
      ),
    );
  return installHost(asset, target().name, version);
}

function profile(port, create) {
  const home = resolveProfile(homedir(), process.env.RAMULUS_NPM_HOME, port, create);
  return {
    home,
    port,
    env: { ...process.env, RAMULUS_HOME: home, RAMULUS_HOST_URL: `http://127.0.0.1:${port}`, RAMULUS_HOST_PORT: port },
  };
}

function inspect(env) {
  const state = query(env, "status");
  if (!state.baseUrl || !["connected", "unreachable"].includes(state.connection))
    throw new Error(t("Unknown Host state.", "Host 状态未知。"));
  return state;
}

function running(state) {
  return state?.connection === "connected" && state.state === "running";
}

function verifyIdle(state) {
  if (!["absent", "closed"].includes(state.state) || state.connection !== "unreachable") {
    throw new Error(
      t("Cannot verify this Host or port. Try another --port.", "无法验证当前 Host 或端口。请用 --port 指定其他端口。"),
    );
  }
  if (state.startup === "suppressed")
    throw new Error(
      t("Host was explicitly stopped. Use service start.", "此 Host 已被主动停止。请使用 service start。"),
    );
}

function chooseProfile(port, explicit) {
  // Existing Desktop authorization takes precedence unless the user selected an isolated profile.
  const desktop = process.env.RAMULUS_HOME || join(homedir(), ".ramulus");
  if (
    !explicit &&
    (existsSync(join(desktop, "host", "token")) || process.env.RAMULUS_HOST_URL || process.env.RAMULUS_HOST_PORT)
  ) {
    const state = inspect(process.env);
    if (running(state)) return { home: desktop, env: process.env, state };
    verifyIdle(state);
    throw new Error(
      t(
        "Desktop Host is offline. Start Desktop or use --port 14317 for an independent Host.",
        "桌面 Host 未运行。请启动桌面端，或用 --port 14317 启动独立 Host。",
      ),
    );
  }
  const selected = profile(port, true);
  return { ...selected, state: inspect(selected.env) };
}

async function openWeb({ env, state, home, port }, pair, install = false) {
  if (!running(state)) throw new Error(t("Host is not ready.", "Host 尚未就绪。"));
  const origin = new URL(state.baseUrl);
  if (origin.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname))
    throw new Error(t("Invalid local Host.", "无效的本机 Host。"));
  let link = origin.origin;
  const marker = join(home, "host", `npm-web-${origin.port}`);
  if (pair || !existsSync(marker)) {
    const result = query(env, "pair");
    link = pairingLink(result, origin.origin);
    if (!link) throw new Error(t("No local pairing URL. Run host pair.", "没有可用的本机配对地址，请执行 host pair。"));
  }
  const pairing = link !== origin.origin;
  // The web-first quickstart explicitly requests a new pairing. After the
  // cookie exchange, offer the same install / return choices as `pwa`.
  if (install || pair) link = installUrl(link);
  const command =
    process.platform === "win32"
      ? [join(process.env.SystemRoot, "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", link]
      : ["/usr/bin/open", link];
  const opened =
    process.platform === "linux"
      ? await openLinuxBrowser(link)
      : spawnSync(command[0], command.slice(1), { stdio: "ignore", timeout: 12000, windowsHide: true }).status === 0
        ? "opened"
        : "failed";
  if (opened === "failed") {
    console.error(
      t("Open a private browser link with", "请在另一终端获取浏览器配对链接"),
      invocation,
      ...(port ? ["--port", port] : []),
      "host pair",
    );
    process.exitCode = 1;
    return;
  }
  if (pairing && opened === "opened") {
    try {
      writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
    } catch {}
  }
  if (install || pairing) {
    console.log(
      t(
        "Under Settings → General, choose Install Ramulus or Connect to ramulus.app and review the request.",
        "在「设置 → 通用」选择「安装 Ramulus」或「连接 ramulus.app」，核对后确认。",
      ),
    );
  }
  console.log(
    opened === "pending"
      ? t("If the browser does not open, run", "若浏览器未打开，请运行")
      : t("To pair again, run", "重新配对请运行"),
    invocation,
    ...(port ? ["--port", port] : []),
    opened === "pending" ? "host pair" : install ? "pwa --pair" : "web --pair",
  );
}

async function pwa(port, pair) {
  if (headless(process.env)) throw new Error(t("Use serve on a headless machine.", "无图形界面时请使用 serve。"));
  const selected = profile(port, true);
  const prefix = `${invocation} --port ${port} service`;
  let state = inspect(selected.env);
  if (!running(state)) {
    verifyIdle(state);
    const dir = await runtime();
    const env = runtimeEnv(dir, selected.home, port, selected.env);
    const entry = join(dir, "cli/main.mjs");
    const started = await startForPwa({
      home: selected.home,
      origin: env.RAMULUS_HOST_URL,
      prefix,
      request: (cmd, id) => query(env, cmd, entry, id),
      confirm: async (review) => {
        console.log(t("Start a background Host", "启动后台 Host"), review.target.baseUrl, "·", review.target.home);
        console.log(t("Entry", "启动入口"), review.target.candidate.entry);
        console.log(
          t(
            "The Host stays running after you close the terminal. No login item is added.",
            "关闭终端后 Host 继续运行，不添加系统登录项。",
          ),
        );
        if (!process.stdin.isTTY)
          throw new Error(`${t("Confirm in a terminal or run", "请在终端确认，或执行")} ${prefix} apply ${review.id}`);
        const input = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const answer = await input.question(t("Start now? [y/N] ", "现在启动？[y/N] "));
          return /^(y|yes|是)$/i.test(answer.trim());
        } finally {
          input.close();
        }
      },
    });
    if (!started) return console.log(t("Cancelled.", "已取消。"));
    state = inspect(selected.env);
  }
  if (!running(state) || state.baseUrl !== selected.env.RAMULUS_HOST_URL)
    throw new Error(`${t("Check the local Host with", "请检查本机 Host，运行")} ${prefix} status`);
  if (state.instance?.managed)
    console.log(
      t("Background Host ready. To review stopping it, run", "后台 Host 已就绪。要核对停止操作，请运行"),
      prefix,
      "stop",
    );
  else console.log(t("Using a foreground Host. Keep its terminal open.", "正在复用前台 Host，请保留原终端。"));
  await openWeb({ ...selected, state }, pair, true);
}

async function foreground(selected, port, web, option) {
  const pair = option === "--pair";
  const virtual = option === "--virtual-desktop";
  if (running(selected.state)) {
    if (virtual)
      throw new Error(
        t("Stop the running Host before starting a virtual desktop.", "请先停止正在运行的 Host，再启动虚拟桌面。"),
      );
    console.log(t("Using verified Host", "已连接本机 Host"), selected.state.baseUrl);
    if (web) await openWeb(selected, pair);
    else if (selected.port) console.log(connectionHint(invocation, port, selected.env, t));
    return;
  }
  verifyIdle(selected.state);
  const dir = await runtime();
  const child = spawn(
    process.execPath,
    [join(dir, "start.mjs"), "serve", "--port", port, ...(virtual ? [option] : [])],
    {
      env: selected.env,
      stdio: ["inherit", "ignore", "inherit"],
      windowsHide: true,
    },
  );
  const stopped = new Promise((done, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => done(code ?? (signal === "SIGINT" ? 130 : 1)));
  });
  const stop = () => child.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    for (let i = 0; i < 75; i++) {
      if (await Promise.race([stopped.then(() => true), wait(260, false)]))
        throw new Error(t("Host exited before startup.", "Host 在启动完成前退出。"));
      selected.state = inspect(selected.env);
      if (running(selected.state)) break;
    }
    if (!running(selected.state)) throw new Error(t("Host startup timed out.", "Host 启动超时。"));
    console.log(t("Host ready", "Host 已就绪"), selected.state.baseUrl, "· Ctrl+C");
    if (web) await openWeb(selected, pair);
    else console.log(connectionHint(invocation, port, selected.env, t));
    process.exitCode = await stopped;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    if (child.exitCode === null && !child.signalCode) stop();
  }
}

async function service(port, args) {
  const [action, ...rest] = args;
  if (action === "patches") {
    if (rest.length !== 1 || !["on", "off", "status"].includes(rest[0])) throw new Error(usage);
    const { home } = profile(port, rest[0] !== "status");
    return console.log(servicePatches(home, rest[0]) ? "on" : "off");
  }
  if (!["install", "start", "status", "restart", "stop", "apply", "original"].includes(action)) throw new Error(usage);
  const { home, env } = profile(port, true);
  if (action === "status") return runCli(["host", "status", ...rest], env);
  const dir = await runtime();
  if (action === "install") servicePatches(home, "seed");
  const serviceEnv = runtimeEnv(dir, home, port, env);
  const next = action === "install" ? "start" : action;
  const command = ["start", "stop", "restart"].includes(next) ? ["review", next] : [next];
  if (!rest.includes("--json") && command[0] === "review") {
    console.log(
      t("Review the target below. To confirm use", "请核对下方目标。确认时请使用"),
      bin,
      "--port",
      port,
      "service apply <id>",
    );
  }
  return runCli(["host", ...command, ...rest], serviceEnv, join(dir, "cli/main.mjs"));
}

async function desktopAssets() {
  if (!process.env.RAMULUS_NPM_OFFLINE_DIR) {
    try {
      const res = await fetch(channelsManifestUrl, { signal: AbortSignal.timeout(4000), redirect: "error" });
      if (res.ok) {
        const manifest = await res.json();
        const channel = version.includes("-beta.") ? "beta" : "stable";
        const installers =
          manifest?.channels?.[channel]?.desktop?.installers ?? manifest?.channels?.stable?.desktop?.installers;
        if (installers && typeof installers === "object") {
          const list = Object.values(installers);
          if (list.length > 0) {
            for (const item of list) validateAsset(item);
            return list;
          }
        }
      }
    } catch {
      // Fall back to the release assets bundled with this launcher.
    }
  }
  return assets;
}

async function main(args) {
  const flag = args[0] === "--port";
  const port = flag ? args.splice(0, 2)[1] : (process.env.RAMULUS_NPM_PORT ?? "14317");
  const explicit = flag || serverOnly || Boolean(process.env.RAMULUS_NPM_HOME || process.env.RAMULUS_NPM_PORT);
  const [cmd = serverOnly || headless(process.env) ? "serve" : "web", ...rest] = args;
  if (cmd === "--help" || cmd === "-h") return console.log(usage);
  if (cmd === "--version" || cmd === "-v") return console.log(version);
  const special = ["app", "serve", "onboard", "connect", "setup", "pair", "web", "pwa", "service", "update"].includes(
    cmd,
  );
  if (pinned) {
    if (special || explicit || !process.env.RAMULUS_AGENT_TOKEN?.trim())
      throw new Error(
        t("Use a personal terminal outside the Agent session.", "请从 Agent 会话外的个人终端使用此功能。"),
      );
    return runCli(cmd === "cli" ? rest : args, process.env);
  }
  if (!/^[1-9]\d{3,4}$/.test(port) || +port < 1024 || +port > 65535 || port === "4317") throw new Error(usage);
  if (cmd === "setup" || cmd === "onboard" || cmd === "connect") {
    if (!parseCommand([cmd, ...rest], {})) throw new Error(usage);
    if (process.platform !== "linux") throw new Error(t("Setup requires Linux.", "setup 仅适用于 Linux。"));
    const dir = await runtime();
    const env = cmd === "setup" ? process.env : { ...process.env, RAMULUS_HOME: process.env.RAMULUS_NPM_HOME ?? "" };
    const result = spawnSync(process.execPath, [join(dir, "start.mjs"), "--port", port, cmd, ...rest], {
      env,
      stdio: "inherit",
    });
    process.exitCode = result.status ?? 1;
    return;
  }
  if (cmd === "app") return openDesktop({ args: rest, assets: await desktopAssets(), fetchAsset, zh, bin });
  if (cmd === "update") return update(name, version, rest);
  if (cmd === "service") return service(port, rest);
  if (cmd === "pwa") {
    if (rest.length && !(rest.length === 1 && rest[0] === "--pair")) throw new Error(usage);
    return pwa(port, rest[0] === "--pair");
  }
  if (cmd === "serve" || cmd === "web") {
    const allowed = cmd === "web" ? "--pair" : "--virtual-desktop";
    if (rest.length && !(rest.length === 1 && rest[0] === allowed)) throw new Error(usage);
    return foreground(chooseProfile(port, explicit || cmd === "serve"), port, cmd === "web", rest[0]);
  }
  if (cmd === "pair" && rest.length) throw new Error(usage);
  const doctor = cmd === "doctor" && rest.length === 0;
  if (doctor) {
    console.log("Ramulus", version, "· Node", process.versions.node, process.platform, process.arch);
    console.log(t("Standalone Host available", "独立 Host 可用"), Boolean(compatible() && platformAsset()));
  }
  const command = cmd === "cli" ? rest : args;
  const standalone = join(homedir(), ".ramulus-host-preview", port);
  const usePreview =
    explicit ||
    cmd === "pair" ||
    (headless(process.env) &&
      !process.env.RAMULUS_HOME &&
      !process.env.RAMULUS_HOST_URL &&
      !process.env.RAMULUS_HOST_PORT) ||
    (!process.env.RAMULUS_HOME &&
      !process.env.RAMULUS_HOST_URL &&
      !process.env.RAMULUS_HOST_PORT &&
      !existsSync(join(homedir(), ".ramulus", "host", "token")) &&
      (doctor || existsSync(join(standalone, "host", "token"))));
  const env = usePreview ? profile(port, true).env : process.env;
  const localOnly =
    ["version", "commands", "schema", "--help", "-h"].includes(command[0]) ||
    (command[0] === "host" && ["status", "doctor", "review", "apply", "original", "restart"].includes(command[1]));
  if (localOnly) return runCli(command, env);
  const state = inspect(env);
  if (!running(state)) {
    // The standalone runtime is fetched on demand. Its absence before first use is expected.
    if (
      doctor &&
      usePreview &&
      state.state === "absent" &&
      state.connection === "unreachable" &&
      state.startup === "allowed" &&
      !state.operation &&
      !state.diagnostics?.occupant &&
      state.diagnostics?.issue === "runtime_missing"
    ) {
      if (!compatible() || !platformAsset()) {
        throw new Error(
          t("Check Node 24.x (24.22.2+) and platform support.", "请检查 Node 24.x（最低 24.22.2）和平台支持。"),
        );
      }
      return console.log(
        t("Standalone Host is idle. Start it with", "独立 Host 尚未启动。可运行"),
        bin,
        "--port",
        port,
        "serve",
      );
    }
    if (command[0] === "doctor") return runCli(["host", "doctor", ...command.slice(1)], env);
    throw new Error(
      t("No verified Host. Start Desktop or run serve.", "未连接到通过验证的 Host，请启动桌面端或运行 serve。"),
    );
  }
  if (cmd === "pair" || (usePreview && cmd === "host" && rest.length === 1 && rest[0] === "pair")) {
    const origin = new URL(state.baseUrl);
    if (origin.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname))
      throw new Error(usage);
    const link = pairingLink(query(env, "pair"), origin.origin);
    if (!link) throw new Error(t("No local pairing URL.", "没有可用的本机配对地址。"));
    console.error(t("Private one-time link. Open only in your own browser.", "一次性私密链接，仅限本人浏览器打开。"));
    console.log(link);
    return;
  }
  return runCli(command, env);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error("Ramulus ·", error.message);
  process.exitCode = 1;
}
