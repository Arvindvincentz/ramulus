import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const SHA_RE = /^[a-f0-9]{40}$/;
const SHARD_COUNTS = { host: 3, "workbench-ui": 4 };

export function findLastSuccessfulNightlySha(api, branch = "main") {
  try {
    const payload = api(
      `actions/workflows/nightly.yml/runs?branch=${encodeURIComponent(branch)}&status=success&per_page=20`,
    );
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    const match = runs.find(
      (run) =>
        run &&
        run.conclusion === "success" &&
        run.head_branch === branch &&
        (run.event === "schedule" || run.event === "workflow_dispatch") &&
        typeof run.head_sha === "string" &&
        SHA_RE.test(run.head_sha),
    );
    return match ? match.head_sha : null;
  } catch {
    return null;
  }
}

export function selectNightlyPlan({ event, headSha, lastSuccessSha = null, inputs = {} }) {
  if (event !== "schedule" && event !== "workflow_dispatch") {
    throw new Error(`Unexpected Nightly event: ${event}`);
  }
  const parseBool = (value, fallback) => {
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
    return fallback;
  };

  const force = parseBool(inputs.force, event === "workflow_dispatch");
  const changed = !lastSuccessSha || lastSuccessSha !== headSha;
  const full = force || changed;
  const includeCrossPlatform = full && parseBool(inputs.includeCrossPlatform, true);
  const includeIos = full && parseBool(inputs.includeIos, true);
  const testShards = full
    ? Object.entries(SHARD_COUNTS).flatMap(([pkg, total]) =>
        Array.from({ length: total }, (_, index) => ({ package: pkg, shard: index + 1, total })),
      )
    : [];

  return {
    event,
    mode: full ? "full" : "audit-only",
    headSha,
    lastSuccessSha,
    changed,
    force,
    cold: true,
    security: true,
    check: full,
    verify: full,
    builds: full ? ["desktop", "web", "mobile"] : [],
    testShards,
    smoke: full,
    rust: full,
    platformWindows: includeCrossPlatform,
    platformMacos: includeCrossPlatform,
    android: full,
    ios: includeIos,
  };
}

export function formatNightlyPlanSummary(plan) {
  const reason = plan.force
    ? "forced full regression"
    : plan.changed
      ? plan.lastSuccessSha
        ? `main advanced since \`${plan.lastSuccessSha.slice(0, 12)}\``
        : "no prior successful Nightly baseline"
      : `main unchanged since \`${plan.lastSuccessSha.slice(0, 12)}\` — running time-sensitive security audits only`;
  return [
    `### Nightly Plan · \`${plan.mode}\``,
    "",
    `- **Event**: \`${plan.event}\``,
    `- **Revision**: \`${(plan.headSha || "unknown").slice(0, 12)}\``,
    `- **Reason**: ${reason}`,
    `- **Cross-platform runtime**: ${plan.platformWindows || plan.platformMacos ? "windows + macos" : "skipped"}`,
    `- **iOS Simulator**: ${plan.ios ? "enabled (staggered after macOS jobs)" : "skipped"}`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY;
  const event = process.env.GITHUB_EVENT_NAME;
  const headSha = process.env.GITHUB_SHA || "";
  const branch = (process.env.GITHUB_REF_NAME || "main").replace(/^refs\/heads\//, "");
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/${repo}/${path}`], {
        encoding: "utf8",
        timeout: 15_000,
      }),
    );

  const lastSuccessSha = repo ? findLastSuccessfulNightlySha(api, branch) : null;
  const plan = selectNightlyPlan({
    event,
    headSha,
    lastSuccessSha,
    inputs: {
      force: process.env.INPUT_FORCE,
      includeIos: process.env.INPUT_INCLUDE_IOS,
      includeCrossPlatform: process.env.INPUT_INCLUDE_CROSS_PLATFORM,
    },
  });
  console.log(plan);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `plan=${JSON.stringify(plan)}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatNightlyPlanSummary(plan));
  }
}
