import { appendFileSync } from "node:fs";

// GitHub treats a skipped job as passing. Only the planner may waive a job.
export function verifyGate(plan, results) {
  if (
    !plan ||
    results.plan !== "success" ||
    results.check !== "success" ||
    !["main", "release", "pull_request", "workflow_dispatch", "schedule"].includes(plan.event)
  ) {
    throw new Error("No successful integration plan");
  }
  const expected = {
    verify: plan.verify,
    build: plan.builds.length > 0,
    tests: plan.testShards.length > 0,
    smoke: plan.smoke,
    rust: plan.rust,
    ios: plan.ios,
    android: plan.android,
    security: plan.security,
  };
  for (const [name, selected] of Object.entries(expected)) {
    if (typeof selected !== "boolean" || results[name] !== (selected ? "success" : "skipped")) {
      throw new Error(`Unexpected ${name} result: ${results[name]} (selected: ${selected})`);
    }
  }
}

if (import.meta.main) {
  const needs = JSON.parse(process.env.CI_NEEDS);
  const results = Object.fromEntries(Object.entries(needs).map(([job, value]) => [job, value.result]));
  const plan = JSON.parse(needs.plan.outputs.plan || "null");
  const shardSummary = plan?.shards?.length
    ? plan.shards
        .map((name) => {
          const count = plan.testShards?.filter((entry) => entry.package === name).length ?? 0;
          return count > 0 ? `${name}×${count}` : name;
        })
        .join(", ")
    : "none";
  const lines = [
    `### ${plan?.event ?? "No plan"} · ${plan?.scope ?? "unknown"} · ${process.env.GITHUB_SHA}`,
    `Builds: ${plan?.builds.join(", ") || "none"} · Test shards: ${shardSummary}`,
    "",
    "| Job | Result |",
    "| --- | --- |",
    ...Object.entries(results).map(([name, result]) => `| ${name} | ${result} |`),
    "",
  ];
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  verifyGate(plan, results);
}
