import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Hermes uses kernel ticks on Linux, epoch centiseconds elsewhere.
// Query only PIDs already attributed to this session by Hermes.
export async function processBirths(pids: number[], namespace: unknown) {
  const births = new Map<number, number>();
  if (namespace != null) {
    if (process.platform !== "linux" || (await readlink("/proc/self/ns/pid")) !== `pid:[${namespace}]`) return null;
  }
  if (!pids.length) return births;
  if (process.platform === "linux") {
    await Promise.all(
      pids.map(async (pid) => {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
        // comm may contain spaces and parentheses. Field 3 follows the final ')'.
        const fields = stat
          .slice(stat.lastIndexOf(")") + 1)
          .trim()
          .split(/\s+/);
        if (fields[0] !== "Z" && fields[19]) births.set(pid, Number(fields[19]));
      }),
    );
  } else if (process.platform === "darwin") {
    const { stdout } = await execute("/bin/ps", ["-p", pids.join(","), "-o", "pid=,stat=,lstart="], {
      env: { LC_ALL: "C", TZ: "UTC" },
      timeout: 1500,
    });
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
      if (match && !match[2]?.startsWith("Z")) births.set(Number(match[1]), Date.parse(`${match[3]} UTC`) / 10);
    }
  } else if (process.platform === "win32" && process.env.SystemRoot) {
    const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const command =
      "Get-Process -Id ($env:RAMULUS_HERMES_PIDS -split ',') -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1}' -f $_.Id, ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds() }";
    const { stdout } = await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
      windowsHide: true,
      timeout: 2000,
      env: { ...process.env, RAMULUS_HERMES_PIDS: pids.join(",") },
    });
    for (const line of stdout.trim().split(/\r?\n/)) {
      const [pid, milliseconds] = line.split(" ");
      births.set(Number(pid), Math.round(Number(milliseconds) / 10));
    }
  }
  return births;
}

export function matchesBirth(births: Map<number, number>, pid: number, expected: unknown) {
  // Older Hermes checkpoints omit the fingerprint. Their PID was already checked for liveness.
  if (expected == null) return true;
  const actual = births.get(pid);
  if (actual === undefined || typeof expected !== "number" || !Number.isSafeInteger(expected) || expected <= 0)
    return false;
  // macOS ps exposes whole seconds. A rounded centisecond can fall on the following boundary.
  return process.platform === "darwin" ? expected >= actual && expected <= actual + 100 : expected === actual;
}
