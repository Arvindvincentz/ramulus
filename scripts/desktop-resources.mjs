import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

export function parseProcesses(output) {
  const rows = new Map();
  for (const line of output.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?\d{4})\s+(?:(\d+):)?(\d+):([\d.]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const [, pid, parent, start, hours, minutes, seconds, rss, executable] = match;
    rows.set(Number(pid), {
      pid: Number(pid),
      parent: Number(parent),
      identity: `${pid}/${start}/${executable}`,
      seconds: Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds),
      rss: Number(rss),
      executable,
    });
  }
  return rows;
}

function ps(...args) {
  return execFileSync("/bin/ps", args, {
    encoding: "utf8",
    env: { LC_ALL: "C" },
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function snapshot(roots, helperRoles) {
  const rows = parseProcesses(ps("-axo", "pid=,ppid=,lstart=,time=,rss=,comm="));
  const groups = { main: [], renderer: [], gpu: [], host: [] };
  for (const root of roots) {
    const row = rows.get(root.pid);
    if (!row || (root.identity && root.identity !== row.identity)) return null;
    root.identity = row.identity;
    groups[root.role].push(row);
  }
  const main = groups.main[0];
  const liveHelpers = new Set();
  for (const row of rows.values()) {
    if (row.parent !== main.pid || !row.executable.includes(" Helper")) continue;
    liveHelpers.add(row.identity);
    let role = helperRoles.get(row.identity);
    if (!role) {
      const type = /(?:^|\s)--type=([\w-]+)/.exec(ps("-p", String(row.pid), "-o", "command="))?.[1];
      role = type === "gpu-process" ? "gpu" : type === "renderer" ? "renderer" : "other";
      helperRoles.set(row.identity, role);
    }
    if (role !== "other") groups[role].push(row);
  }
  for (const key of helperRoles.keys()) if (!liveHelpers.has(key)) helperRoles.delete(key);
  return groups;
}

export function measure(current, previous, elapsed) {
  const result = {};
  for (const [role, rows] of Object.entries(current)) {
    const before = previous?.[role];
    const same =
      elapsed > 0 &&
      rows.length > 0 &&
      before?.length === rows.length &&
      rows.every((row) => before.some((old) => old.identity === row.identity));
    const cpu = (group) => group.reduce((sum, row) => sum + row.seconds, 0);
    const delta = same ? cpu(rows) - cpu(before) : -1;
    result[role] = {
      count: rows.length,
      rssMiB: rows.reduce((sum, row) => sum + row.rss, 0) / 1024,
      cpuPct: delta >= 0 ? (100 * delta) / elapsed : null,
    };
  }
  return result;
}

function positive(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw Error("Expected a positive integer");
  return number;
}

export function evaluate(totals, duration, maxCpu, maxGrowth) {
  const roles = Object.values(totals);
  if (roles.length !== 4 || roles.some((total) => total.coveredSeconds < duration * 0.9))
    return "insufficient coverage";
  if (roles.reduce((sum, total) => sum + total.meanCpuPct, 0) > maxCpu) return "CPU over budget";
  if (roles.reduce((sum, total) => sum + total.lastMiB - total.initialMiB, 0) > maxGrowth)
    return "RSS growth over budget";
  return "deadline";
}

async function run() {
  if (process.platform !== "darwin") throw Error("This sampler uses macOS ps");
  const { values } = parseArgs({
    options: {
      main: { type: "string" },
      host: { type: "string" },
      seconds: { type: "string", default: "86400" },
      interval: { type: "string", default: "60" },
      "max-cpu": { type: "string" },
      "max-growth": { type: "string" },
    },
  });
  const roots = [
    { role: "main", pid: positive(values.main) },
    { role: "host", pid: positive(values.host) },
  ];
  const duration = positive(values.seconds);
  const interval = positive(values.interval);
  const maxCpu = values["max-cpu"] === undefined ? Infinity : positive(values["max-cpu"]);
  const maxGrowth = values["max-growth"] === undefined ? Infinity : positive(values["max-growth"]);
  if (interval > duration || duration > 86400 || roots[0].pid === roots[1].pid)
    throw Error("Invalid sampling range or PIDs");
  const start = Date.now();
  const end = start + duration * 1000;
  const helperRoles = new Map();
  const totals = {};
  let previous;
  let last = start;
  let reason = "deadline";
  console.log(JSON.stringify({ start, end, interval, roots, maxCpu, maxGrowth }));
  for (;;) {
    const now = Date.now();
    const elapsed = (now - last) / 1000;
    let groups;
    try {
      groups = snapshot(roots, helperRoles);
    } catch {
      console.log(JSON.stringify({ now, error: "sample unavailable" }));
    }
    if (groups === null) {
      reason = "target exited or replaced";
      break;
    }
    if (groups) {
      const sample = measure(groups, previous, elapsed > interval * 1.5 ? 0 : elapsed);
      for (const [role, metrics] of Object.entries(sample)) {
        totals[role] ??= { coveredSeconds: 0, cpuSeconds: 0, initialMiB: metrics.rssMiB, peakMiB: 0 };
        const total = totals[role];
        total.peakMiB = Math.max(total.peakMiB, metrics.rssMiB);
        total.lastMiB = metrics.rssMiB;
        if (metrics.cpuPct !== null) {
          total.coveredSeconds += elapsed;
          total.cpuSeconds += (metrics.cpuPct * elapsed) / 100;
        }
        total.meanCpuPct = total.coveredSeconds ? (100 * total.cpuSeconds) / total.coveredSeconds : null;
      }
      console.log(JSON.stringify({ now, sample, totals }));
    }
    previous = groups;
    last = now;
    if (now >= end) break;
    await sleep(Math.min(now + interval * 1000, end) - Date.now());
  }
  if (reason === "deadline") reason = evaluate(totals, duration, maxCpu, maxGrowth);
  console.log(JSON.stringify({ finished: Date.now(), reason, totals }));
  if (reason !== "deadline") process.exitCode = 1;
}

if (import.meta.main) await run();
