import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export function formatTimingsSummary(jobs, previousRuns, eventName) {
  const metrics = (jobs ?? [])
    .filter((job) => job.started_at && job.completed_at && job.conclusion !== "skipped")
    .map((job) => ({
      name: job.name,
      conclusion: job.conclusion || "unknown",
      seconds: Math.max(0, Math.round((Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000)),
    }))
    .sort((a, b) => b.seconds - a.seconds);
  const durations = (previousRuns ?? [])
    .filter((run) => run.updated_at && run.run_started_at)
    .map((run) => Math.max(0, Math.round((Date.parse(run.updated_at) - Date.parse(run.run_started_at)) / 1000)))
    .sort((a, b) => a - b);
  const median = durations.length
    ? Math.round((durations[Math.floor(durations.length / 2)] + durations[Math.floor((durations.length - 1) / 2)]) / 2)
    : null;
  const totalRunnerSeconds = metrics.reduce((sum, item) => sum + item.seconds, 0);
  return [
    "",
    "### CI timing (seconds)",
    `Completed jobs before the gate: ${totalRunnerSeconds} runner seconds.${median !== null ? ` Previous ${durations.length} successful ${eventName} runs: ${median}s median elapsed.` : ""}`,
    "",
    "| Slowest jobs | Result | Seconds |",
    "| --- | --- | --- |",
    ...metrics.slice(0, 8).map((item) => `| ${item.name} | ${item.conclusion} | ${item.seconds} |`),
    "",
  ].join("\n");
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_EVENT_NAME, GITHUB_STEP_SUMMARY } = process.env;
  const workflowFile = process.env.CI_WORKFLOW_FILE || "ci.yml";
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/${GITHUB_REPOSITORY}/actions/${path}`], {
        encoding: "utf8",
        timeout: 15_000,
      }),
    );
  const { jobs = [] } = api(`runs/${GITHUB_RUN_ID}/jobs?per_page=100`);
  let previous = [];
  try {
    previous = api(
      `workflows/${workflowFile}/runs?event=${GITHUB_EVENT_NAME}&status=success&per_page=10`,
    ).workflow_runs;
  } catch {
    previous = [];
  }
  const summary = formatTimingsSummary(jobs, previous, GITHUB_EVENT_NAME);
  if (GITHUB_STEP_SUMMARY) {
    appendFileSync(GITHUB_STEP_SUMMARY, summary);
  } else {
    console.log(summary);
  }
}
