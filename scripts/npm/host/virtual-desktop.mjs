// Only loaded by the standalone Linux Host for an explicit virtual desktop.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const prefix = "ramulus-x11 ";

export async function virtualDesktop(env, t) {
  const session = { ...env, XDG_SESSION_TYPE: "x11" };
  for (const key of [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "WAYLAND_SOCKET",
    "XAUTHORITY",
    "DBUS_SESSION_BUS_ADDRESS",
    "SESSION_MANAGER",
    "AT_SPI_BUS_ADDRESS",
    "SWAYSOCK",
    "I3SOCK",
    "NIRI_SOCKET",
    "HYPRLAND_INSTANCE_SIGNATURE",
    "RAMULUS_COMPUTER_ENABLE_WAYLAND",
  ])
    delete session[key];

  // xvfb-run allocates an unused display and a private Xauthority cookie. The
  // helper owns the window manager and exits on EOF even if the Host crashes.
  const failed = new Error(
    t(
      "Cannot start the virtual desktop. Run setup to check dependencies or run serve without --virtual-desktop.",
      "无法启动虚拟桌面。请运行 setup 检查依赖，或去掉 --virtual-desktop 运行 serve。",
    ),
  );
  // Some xvfb-run versions expand the Xauthority file without quotes. Use
  // X11's normal temporary root for the private cookie, independently of the
  // Host's scratch directory (which may have spaces or disappear on exit).
  const child = spawn(
    "xvfb-run",
    ["-a", "-s", "-screen 0 1440x900x24", "dbus-run-session", "--", process.execPath, fileURLToPath(import.meta.url)],
    { env: { ...session, TMPDIR: "/tmp" }, detached: true, stdio: ["pipe", "pipe", "inherit"] },
  );
  try {
    await once(child, "spawn");
  } catch {
    throw failed;
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }, 10000);
  const lines = createInterface({ input: child.stdout });
  try {
    for await (const line of lines) {
      if (!line.startsWith(prefix)) continue;
      const [DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS] = JSON.parse(line.slice(prefix.length));
      if (!/^:\d+$/.test(DISPLAY) || !XAUTHORITY || !DBUS_SESSION_BUS_ADDRESS) break;
      child.unref();
      child.stdin.unref();
      child.stdout.unref();
      child.once("exit", () =>
        console.error(
          t("Virtual desktop stopped. Restart the Host to restore it.", "虚拟桌面已停止。请重启 Host 以恢复。"),
        ),
      );
      return { ...session, DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS, RAMULUS_VIRTUAL_DESKTOP: "1" };
    }
    child.stdin.end();
    throw failed;
  } finally {
    clearTimeout(timer);
  }
}

if (import.meta.main) {
  const { DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS } = process.env;
  // Wait for Openbox to own the display before starting the first window.
  const ready = "ramulus-openbox-ready";
  const wm = spawn("openbox", ["--sm-disable", "--startup", `echo ${ready}`], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  wm.on("error", () => process.exit(1));
  wm.on("exit", (code) => process.exit(code ?? 1));
  process.stdin.on("end", () => wm.kill());
  process.stdin.resume();
  const lines = createInterface({ input: wm.stdout });
  lines.on("line", (line) => {
    if (line !== ready) return;
    const terminal = spawn("xterm", ["-title", "Ramulus", "-fa", "Monospace", "-fs", "13", "-geometry", "88x28"], {
      stdio: "ignore",
    });
    terminal.once("error", () => wm.kill());
    terminal.once("spawn", () => {
      console.log(prefix + JSON.stringify([DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS]));
    });
  });
}
