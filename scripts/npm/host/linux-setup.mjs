// Bundled into the Linux Host. Never load the Host or open a profile here.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { findHeadlessBrowserExecutable, isExecutable } from "../../../apps/host/src/browser/executable.ts";

const desktopTools = ["Xvfb", "xvfb-run", "xauth", "dbus-run-session", "openbox", "xterm"];
const wlrootsTools = ["wtype", "grim"];
const desktopPackages = ["xvfb", "xauth", "dbus-daemon", "openbox", "xterm", "xfonts-base", "at-spi2-core"];

function distribution() {
  try {
    return /^ID=["']?([a-z0-9.-]+)["']?$/m.exec(readFileSync("/etc/os-release", "utf8"))?.[1] ?? "unknown";
  } catch {
    return "unknown";
  }
}

export function installPlan({ distro, git, missing, driver, browser, target, ffmpeg, chineseFonts }, withBrowser) {
  if (!["debian", "ubuntu"].includes(distro)) return [];
  const packages = [];
  if (!git) packages.push("git");
  if (target === "server") return packages;
  if (target === "workstation" && !ffmpeg) packages.push("ffmpeg");
  if (target === "workstation" && !chineseFonts) packages.push("fontconfig", "fonts-noto-cjk");
  if (missing.length) packages.push(...(target === "wlroots" ? wlrootsTools : desktopPackages));
  if (driver === "cannot-start") packages.push("libx11-6", "libxi6", "libxtst6", "libxkbcommon0");
  // Ubuntu's chromium-browser can require a separate snap service.
  if (withBrowser && !browser && distro === "debian") packages.push("chromium", "chromium-sandbox");
  return packages;
}

export function checkLinux(root, env, withBrowser, wlroots = false) {
  const dirs = (env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const has = (tool) => dirs.some((dir) => isExecutable(join(dir, tool)));
  const binary = env.RAMULUS_COMPUTER_BIN?.trim() || join(root, "bin", "ramulus-computer");
  const probe =
    isAbsolute(binary) && isExecutable(binary)
      ? spawnSync(binary, ["--version"], { env, timeout: 5000, encoding: "utf8", maxBuffer: 8192 })
      : null;
  const driver = !probe
    ? "missing"
    : probe.status === 0 && /^ramulus-computer \d+\./.test(probe.stdout)
      ? "ready"
      : "cannot-start";
  const missing = (wlroots ? wlrootsTools : desktopTools).filter((tool) => !has(tool));
  const browser =
    findHeadlessBrowserExecutable(env.RAMULUS_BROWSER_BIN && !isAbsolute(env.RAMULUS_BROWSER_BIN) ? {} : env) !== null;
  const git = has("git");
  const state = {
    distro: distribution(),
    target: wlroots ? "wlroots" : "virtual",
    git,
    driver,
    missing,
    browser,
    ffmpeg: has("ffmpeg"),
    chineseFonts:
      has("fc-list") &&
      spawnSync("fc-list", ["--quiet", ":lang=zh-cn"], { env, stdio: "ignore", timeout: 3000 }).status === 0,
    library: /loading shared libraries: ([a-zA-Z0-9_.+-]+):/.exec(probe?.stderr ?? "")?.[1] ?? null,
    virtualDesktop: driver === "ready" && (wlroots ? desktopTools.every(has) : !missing.length),
  };
  return {
    ...state,
    ready: git && driver === "ready" && !missing.length && (!withBrowser || browser),
    packages: installPlan(state, withBrowser),
  };
}

function report(state, t) {
  const mark = (ok) => (ok ? t("found", "已找到") : t("missing", "未找到"));
  console.log("Linux", state.distro, process.arch);
  console.log("Git", mark(state.git));
  console.log(
    "Computer",
    state.driver === "ready"
      ? t("driver responds", "驱动可运行")
      : state.driver === "missing"
        ? t("check RAMULUS_COMPUTER_BIN or reinstall this Host", "请检查 RAMULUS_COMPUTER_BIN 或重新安装 Host")
        : t("driver failed to start", "驱动无法启动"),
    state.library ?? "",
  );
  console.log(
    state.target === "wlroots" ? t("wlroots tools", "wlroots 工具") : t("Desktop tools", "桌面工具"),
    state.missing.length ? `${t("missing", "缺少")} ${state.missing.join(", ")}` : mark(true),
  );
  console.log("Browser", mark(state.browser), "· ffmpeg", mark(state.ffmpeg), t("(optional)", "（可选）"));
  console.log(t("Chinese fonts", "中文字体"), mark(state.chineseFonts));
  if (state.packages.length) console.log("apt-get install --no-install-recommends", ...state.packages);
  if (!state.browser && !state.packages.includes("chromium")) {
    console.log(
      t(
        "For Browser, install Chrome or Chromium or set RAMULUS_BROWSER_BIN to an absolute executable path.",
        "如需 Browser，请安装 Chrome 或 Chromium，或将 RAMULUS_BROWSER_BIN 设为可执行文件的绝对路径。",
      ),
    );
  }
  if (state.target === "wlroots") {
    console.log(
      t(
        "In the graphical session, set RAMULUS_COMPUTER_ENABLE_WAYLAND=1 before starting the Host. Capture and input depend on the compositor.",
        "请在图形会话中设置 RAMULUS_COMPUTER_ENABLE_WAYLAND=1，再启动 Host。捕获与输入取决于合成器。",
      ),
    );
  } else if (state.virtualDesktop) console.log(t("Start with", "启动参数"), "serve --virtual-desktop");
}

export function setupLinux(root, args, env, t) {
  const withBrowser = args.includes("--browser");
  const check = () => checkLinux(root, env, withBrowser, args.includes("--wlroots"));
  let state = check();
  if (args.includes("--json")) console.log(JSON.stringify(state));
  else report(state, t);
  if (args.includes("--install") && state.packages.length) {
    if (!installPackages(state.packages, env, t)) return 1;
    state = check();
    report(state, t);
  }
  return state.ready ? 0 : 1;
}

export function installPackages(packages, env, t) {
  const apt = "/usr/bin/apt-get";
  const command = process.getuid() === 0 ? [apt] : ["/usr/bin/sudo", apt];
  for (const flags of [["update"], ["install", "--no-install-recommends", ...packages]]) {
    const result = spawnSync(command[0], [...command.slice(1), ...flags], { stdio: "inherit", env });
    if (result.status !== 0) {
      console.error(
        t(
          "Package installation failed. Ask the administrator to install the listed packages and run setup again.",
          "安装未完成。请管理员安装上列软件包，然后重新运行 setup。",
        ),
      );
      return false;
    }
  }
  return true;
}
