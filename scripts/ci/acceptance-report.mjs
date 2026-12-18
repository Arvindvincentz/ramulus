// Publish only an allowlisted projection, never Host homes, logs, tokens, pair links or CLI output.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const start = Date.now();
const r = spawnSync(process.execPath, ["scripts/accept-env.ts", "smoke", ...process.argv.slice(2)], {
  encoding: "utf8",
  timeout: 750000,
});
let result;
try {
  result = JSON.parse(r.stdout);
} catch {
  result = { ok: false };
}
const checks = {};
for (const name of [
  "innerCli",
  "wsProxy",
  "faultInjection",
  "restartPersistence",
  "browserSmoke",
  "tabletCdp",
  "multiHost",
  "prodH5",
]) {
  const c = result.checks?.[name];
  checks[name] = !c ? "missing" : c.status === "skipped" ? "skipped" : c.ok ? "passed" : "failed";
}
const required = ["innerCli", "wsProxy", "faultInjection", "restartPersistence"];
for (const [flag, key] of [
  ["--browser-smoke", "browserSmoke"],
  ["--tablet-cdp", "tabletCdp"],
  ["--prod-h5", "prodH5"],
  ["--multi-host", "multiHost"],
]) {
  if (process.argv.includes(flag)) required.push(key);
}
const failure = [
  ["timeout", /timed out|timeout/i],
  ["browser launch", /chrome|chromium|devtools/i],
  ["Host readiness", /Host readiness|Host failed|host ready/i],
  ["workspace", /workspace/i],
  ["transport", /WebSocket|ECONN/i],
].find(([, pattern]) => pattern.test(`${r.stderr} ${r.stdout}`))?.[0];
const report = {
  ok: r.status === 0 && result.ok === true && required.every((k) => checks[k] === "passed"),
  diagnostic: r.error?.code ?? (!result.checks ? (failure ?? "No smoke result") : undefined),
  exit: r.status,
  signal: r.signal,
  checks,
  elapsedMs: Date.now() - start,
  failedTabletChecks: result.checks?.tabletCdp?.failures?.filter((name) => /^[a-z0-9-]{1,80}$/.test(name)),
  tabletPasses: result.checks?.tabletCdp?.passedCount ?? 0,
};
writeFileSync(join(process.env.RUNNER_TEMP, "acceptance.json"), JSON.stringify(report, null, 2));
console.log(report);
if (!report.ok) process.exitCode = 1;
