import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

function api(path) {
  return JSON.parse(
    execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/actions/${path}`], {
      encoding: "utf8",
      timeout: 10_000,
    }),
  );
}

const { GITHUB_RUN_ID, GITHUB_EVENT_NAME, GITHUB_STEP_SUMMARY } = process.env;
const { jobs } = api(`runs/${GITHUB_RUN_ID}/jobs?per_page=100`);
const metrics = jobs
  .filter((job) => job.started_at && job.completed_at && job.conclusion !== "skipped")
  .map((job) => ({ name: job.name, seconds: (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000 }))
  .sort((a, b) => b.seconds - a.seconds);
const previous = api(`workflows/ci.yml/runs?event=${GITHUB_EVENT_NAME}&status=success&per_page=10`).workflow_runs;
const durations = previous
  .map((run) => (Date.parse(run.updated_at) - Date.parse(run.run_started_at)) / 1000)
  .sort((a, b) => a - b);
const median = (durations[Math.floor(durations.length / 2)] + durations[Math.floor((durations.length - 1) / 2)]) / 2;
appendFileSync(
  GITHUB_STEP_SUMMARY,
  [
    "",
    "### CI timing (seconds)",
    `Completed jobs before the gate: ${metrics.reduce((sum, item) => sum + item.seconds, 0)} runner seconds.${durations.length ? ` Previous ${durations.length} successful ${GITHUB_EVENT_NAME} runs: ${median}s median elapsed.` : ""}`,
    "",
    "| Slowest jobs | Seconds |",
    "| --- | --- |",
    ...metrics.slice(0, 5).map((item) => `| ${item.name} | ${item.seconds} |`),
    "",
  ].join("\n"),
);
