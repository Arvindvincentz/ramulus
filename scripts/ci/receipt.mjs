import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyGate } from "./gate.mjs";

export function checkDevelopment(p, results) {
  if (
    !Array.isArray(p?.tasks) ||
    (!p.tasks.length && !p.rust && !p.platform) ||
    results.plan !== "success" ||
    results.tasks !== (p.tasks.length ? "success" : "skipped")
  )
    throw new Error("Missing successful development plan or tasks");
  for (const key of ["rust", "ios", "android", "platform"]) {
    if (typeof p[key] !== "boolean" || results[key] !== (p[key] ? "success" : "skipped"))
      throw new Error(`Unexpected ${key} result`);
  }
}
if (import.meta.main) {
  const env = process.env;
  const needs = JSON.parse(env.CI_NEEDS);
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const plan = JSON.parse(needs.plan.outputs.plan || "null");
  const results = Object.fromEntries(Object.entries(needs).map(([name, v]) => [name, v.result]));
  const tested = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const head = payload.pull_request?.head.sha ?? env.GITHUB_SHA;
  const report = {
    version: 1,
    repo: env.GITHUB_REPOSITORY,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    event: env.GITHUB_EVENT_NAME,
    head,
    tested,
    baseTip: payload.pull_request?.base.sha ?? plan?.baseTip,
    plan,
    jobs: Object.entries(results).map(([name, result]) => ({ name, result })),
    ok: false,
  };
  try {
    if (tested !== env.GITHUB_SHA) throw new Error("Unexpected checkout");
    if (env.GITHUB_WORKFLOW === "Development verification") {
      checkDevelopment(plan, results);
      if (plan.head !== tested) throw new Error("Unexpected development revision");
    } else verifyGate(plan, results);
    report.ok = true;
  } finally {
    writeFileSync(join(env.RUNNER_TEMP, "summary.json"), JSON.stringify(report, null, 2));
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      [
        "### Verification evidence",
        "",
        `Head ${head} · Tested ${tested}`,
        "",
        ...(plan?.tasks ?? []).map((t) => `- ${t}`),
        "",
        "Visual review and real device or provider acceptance are recorded separately.",
        "",
      ].join("\n"),
    );
  }
}
