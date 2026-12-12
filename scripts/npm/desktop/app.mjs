// Standalone launcher. The caller pins the release manifest and verifies each download.
import { execFile, spawn } from "node:child_process";
import { chmod, lstat, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const regular = async (file) => (await lstat(file).catch(() => null))?.isFile() === true;

async function nativeArch() {
  if (process.platform === "darwin" && process.arch === "x64") {
    // A translated Node process would otherwise select the Intel DMG on Apple silicon.
    const result = await execute("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"]).catch(() => null);
    if (result?.stdout.trim() === "1") return "arm64";
  }
  if (process.platform === "win32") {
    const cpu = process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE;
    if (cpu?.toUpperCase() === "ARM64") return "arm64";
    if (cpu?.toUpperCase() === "AMD64") return "x64";
  }
  return process.arch;
}

function installLocations(platform) {
  if (platform === "darwin") return ["/Applications/Ramulus.app", join(homedir(), "Applications/Ramulus.app")];
  if (platform === "linux") return ["/opt/Ramulus"];
  if (platform !== "win32") return [];
  const { LOCALAPPDATA, ProgramFiles, ProgramW6432 } = process.env;
  return [LOCALAPPDATA && join(LOCALAPPDATA, "Programs"), ProgramFiles, ProgramW6432]
    .filter((path) => path && isAbsolute(path))
    .map((path) => join(path, "Ramulus"));
}

// A different product uses the same name. Never run a bare "ramulus" from PATH or
// resolve by display name. Check the packaged Host and CLI beside the executable.
export async function findDesktop(platform, arch, locations = installLocations(platform)) {
  const mac = platform === "darwin";
  for (const base of locations) {
    const binary = mac
      ? join(base, "Contents/MacOS/Ramulus")
      : join(base, platform === "win32" ? "Ramulus.exe" : "ramulus");
    const resources = join(base, mac ? "Contents/Resources" : "resources");
    if (!(await regular(binary))) continue;
    if (!(await regular(join(resources, "cli/main.mjs"))) || !(await regular(join(resources, "host/main.mjs"))))
      continue;
    if (mac) {
      const plist = join(base, "Contents/Info.plist");
      const property = async (key) =>
        (await execute("/usr/bin/plutil", ["-extract", key, "raw", plist]).catch(() => null))?.stdout.trim();
      if ((await property("CFBundleIdentifier")) !== "dev.ramulus.desktop") continue;
      if ((await property("CFBundleExecutable")) !== "Ramulus") continue;
      const machine = await execute("/usr/bin/file", ["-b", binary]).catch(() => null);
      if (!machine?.stdout.includes(arch === "arm64" ? "arm64" : "x86_64")) continue;
      return base;
    }
    if (await regular(join(resources, "app.asar"))) return binary;
  }
  return null;
}

export function selectInstaller(assets, platform, arch, osRelease = "") {
  if (arch !== "arm64" && arch !== "x64") return null;
  const suffixes = [];
  if (platform === "darwin") suffixes.push(`mac-${arch}.dmg`);
  if (platform === "win32") suffixes.push(`win-${arch}.exe`);
  if (platform === "linux") {
    const family = osRelease
      .split("\n")
      .filter((line) => /^(ID|ID_LIKE)=/.test(line))
      .join(" ");
    const rpmArch = arch === "x64" ? "x86_64" : "aarch64";
    if (/\b(debian|ubuntu)\b/i.test(family)) suffixes.push(`linux-${arch === "x64" ? "amd64" : "arm64"}.deb`);
    if (/\b(fedora|rhel|centos|suse|opensuse)\b/i.test(family)) suffixes.push(`linux-${rpmArch}.rpm`);
    suffixes.push(`linux-${rpmArch}.AppImage`, `linux-${arch}.AppImage`);
  }
  for (const suffix of suffixes) {
    const candidates = assets.filter(
      ({ name }) => /^Ramulus-\d+\.\d+\.\d+(?:-beta\.\d+)?-(.+)$/.exec(name)?.[1] === suffix,
    );
    if (candidates.length > 1) return null;
    if (candidates.length === 1) return candidates[0];
  }
  return null;
}

function launchEnvironment() {
  // Don't pass Host credentials, bootstrap settings, or Electron/Node loader overrides to another program.
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(RAMULUS_|ELECTRON_|NODE_|NPM_|DYLD_|LD_)/i.test(key)),
  );
}

export function desktopCommand(platform, file, folders, installed) {
  if (platform === "darwin") {
    // open-file works for a running app too. Desktop owns the Add Workspace review.
    return ["/usr/bin/open", installed ? ["-a", file, ...folders] : [file]];
  }
  if (/\.(deb|rpm)$/.test(file)) return ["/usr/bin/xdg-open", [file]];
  return [file, installed || file.endsWith(".AppImage") ? folders : []];
}

async function launch(file, folders, installed) {
  const options = { cwd: homedir(), env: launchEnvironment(), windowsHide: true };
  const [command, args] = desktopCommand(process.platform, file, folders, installed);
  if (process.platform === "darwin") {
    await execute(command, args, options);
    return;
  }
  if (file.endsWith(".AppImage")) await chmod(file, 0o700);
  await new Promise((accept, reject) => {
    const child = spawn(command, args, { ...options, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      accept();
    });
  });
}

export async function openDesktop({ args, assets, fetchAsset, zh, bin = "ramulus-ai" }) {
  const usage = zh
    ? `用法：${bin} app [目录] [--dry-run] 或 ${bin} app --download [--dry-run]`
    : `Usage: ${bin} app [directory] [--dry-run] or ${bin} app --download [--dry-run]`;
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(usage);
    return;
  }
  const dry = args.includes("--dry-run");
  const download = args.includes("--download");
  const paths = args.filter((arg) => arg !== "--dry-run" && arg !== "--download");
  if (paths.length > 1 || (paths.length && (download || !paths[0] || paths[0].startsWith("-")))) throw new Error(usage);
  const folders = paths.map((path) => resolve(path));
  if (folders.length && !(await stat(folders[0]).catch(() => null))?.isDirectory()) {
    throw new Error(zh ? "请选择可访问的现有目录。" : "Choose an existing, accessible directory.");
  }
  const platform = process.platform;
  const arch = await nativeArch();
  const installed = download ? null : await findDesktop(platform, arch);
  if (!dry && !download && platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new Error(
      zh
        ? "未检测到图形会话。可用 app --download 下载安装包，或使用 serve。"
        : "No graphical session detected. Use app --download to save the installer or run serve.",
    );
  }
  let file = installed;
  if (!installed) {
    const osRelease = platform === "linux" ? await readFile("/etc/os-release", "utf8").catch(() => "") : "";
    const asset = selectInstaller(assets, platform, arch, osRelease);
    if (!asset || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.size) || asset.size < 1) {
      throw new Error(
        zh
          ? `没有适用于 ${platform}/${arch} 的可验证桌面安装包。`
          : `No verifiable desktop installer for ${platform}/${arch}.`,
      );
    }
    if (dry) {
      console.log(asset.name);
      return;
    }
    file = await fetchAsset(asset);
    if (
      !isAbsolute(file) ||
      basename(file) !== asset.name ||
      !(await regular(file)) ||
      (await stat(file)).size !== asset.size
    ) {
      throw new Error(zh ? "安装包路径或大小不匹配。" : "Unexpected installer path or size.");
    }
  }
  if (dry || download) {
    console.log(file);
    return;
  }
  try {
    await launch(file, folders, Boolean(installed));
  } catch {
    throw new Error(
      zh ? `无法打开 ${file}，请在图形桌面中手动打开。` : `Could not open ${file}. Open it from the desktop.`,
    );
  }
  if (!installed && !file.endsWith(".AppImage")) {
    console.log(zh ? "请在系统安装界面完成安装。" : "Finish installation in the system installer.");
    if (folders.length)
      console.log(
        zh ? "安装后重新运行此命令以选择目录。" : "Run this command again after installing to select the directory.",
      );
  }
}
