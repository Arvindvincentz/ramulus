import { setTimeout as sleep } from "node:timers/promises";
import { createGhApi } from "./nightly-qualify.mjs";

// Advisory only. Never cancel another run or make runner availability a release gate.
export async function yieldToRelease(api, pause = sleep, now = Date.now) {
  const deadline = now() + 120_000;
  try {
    const { workflow_runs: runs } = api("actions/workflows/release.yml/runs?status=in_progress&per_page=20");
    const releases = runs.filter(
      (run) =>
        run.display_title?.startsWith("Release · full · ") &&
        (run.head_branch === "main" || run.head_branch?.startsWith("release/")),
    );
    while (now() < deadline) {
      const waiting = releases.find(({ id }) => {
        // Leave room for createGhApi's 20-second request timeout.
        if (now() + 20_000 > deadline) return false;
        const { jobs } = api(`actions/runs/${id}/jobs?per_page=100`);
        return jobs.some(
          (job) => job.status === "queued" && !job.runner_id && job.labels?.some((label) => label.startsWith("macos-")),
        );
      });
      if (!waiting) return;
      const remaining = deadline - now();
      if (remaining <= 0) break;
      console.log(`Release ${waiting.id} is waiting for macOS. Deferring scheduled packaging.`);
      await pause(Math.min(20_000, remaining));
    }
    console.log("Resuming scheduled packaging after the two-minute grace period.");
  } catch {
    console.log("Release queue unavailable. Continuing scheduled packaging.");
  }
}

if (import.meta.main) await yieldToRelease(createGhApi(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN));
