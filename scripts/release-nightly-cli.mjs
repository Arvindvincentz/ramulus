import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nightlyOrigin, nightlyParts } from "../infra/releases-worker/nightly.mjs";
import { api, git } from "./release-candidate.mjs";
import {
  allocate,
  assemble,
  buildInfo,
  distribute,
  prune,
  selectNightlyVersion,
  verifyBuild,
  withdraw,
} from "./release-nightly.mjs";
import { githubStore } from "./release-nightly-github.mjs";
import { sha256 } from "./release-nightly-store.mjs";
import { releaseSummary } from "./release-version.mjs";

const output = (name, value) => {
  const line = String(value);
  if (/[\r\n]/.test(line)) throw new Error("Unsafe Actions output");
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${line}\n`);
};
const summary = (text) => appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
const runUrl = "https://github.com/ramulus-ai/ramulus/actions/runs/";

export function requireTrustedRun(env) {
  if (
    env.GITHUB_REPOSITORY !== "ramulus-ai/ramulus" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    !["workflow_dispatch", "workflow_run"].includes(env.GITHUB_EVENT_NAME)
  )
    throw new Error("Nightly requires upstream main");
}

// Use the same namespace before and after public enablement. The index also fences
// stale reruns, workflow renames and concurrent writes to the public feed.
export function buildSequence(run, attempt) {
  if (![run, attempt].every((n) => Number.isSafeInteger(n) && n > 0) || attempt >= 100)
    throw new Error("Invalid Nightly run or attempt");
  return run * 100 + attempt;
}

export function alreadyVerified(sha, runId, read = api) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid build revision");
  const { workflow_runs: runs } = read(
    "actions/workflows/nightly-build.yml/runs?branch=main&status=success&per_page=30",
  );
  for (const run of runs) {
    if (
      run.id === runId ||
      run.path !== ".github/workflows/nightly-build.yml" ||
      run.head_repository?.full_name !== "ramulus-ai/ramulus"
    )
      continue;
    const { jobs } = read(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    const verified = jobs.find(
      (job) => job.conclusion === "success" && /^Verify Nightly [1-9]\d*\.[1-9]\d* [a-f0-9]{40}$/.test(job.name),
    );
    if (verified?.name.endsWith(` ${sha}`)) return true;
    if (verified) break;
  }
  return false;
}

async function plan(env) {
  const sha = env.BUILD_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid build SHA");
  const tags = git("tag", "--list", "v*").split("\n");
  const packagingRunId = Number(env.GITHUB_RUN_ID);
  const packagingAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  const manual = env.GITHUB_EVENT_NAME === "workflow_dispatch";
  const publish = env.DISTRIBUTE === "true";
  const now = new Date();
  const rebuild = manual || packagingAttempt > 1;
  const sequence = buildSequence(Number(env.GITHUB_RUN_NUMBER), packagingAttempt);
  const replaceVersion = env.REPLACE_VERSION?.trim();
  if (replaceVersion) {
    if (!manual || !publish) throw new Error("Repacking a live Nightly requires manual protected distribution");
    nightlyParts(replaceVersion);
  }
  let version;
  if (publish) {
    const store = githubStore();
    version = await allocate(store, {
      tags,
      sha,
      packagingRunId,
      packagingAttempt,
      sequence,
      rebuild,
      replaceVersion,
      now,
    });
  } else if (rebuild || !alreadyVerified(sha, packagingRunId)) {
    version = selectNightlyVersion(tags, sequence);
  }
  if (!version) {
    output("build", false);
    summary(`Skipped duplicate or superseded commit ${sha}. No downloads changed.`);
    return;
  }
  const protocol = git("show", `${sha}:packages/host-service/src/index.ts`).match(
    /^export const DESKTOP_HOST_PROTOCOL = (\d+);$/m,
  );
  if (!protocol) throw new Error("Cannot determine the bundled Host protocol");
  const android = env.BUILD_ANDROID === "true";
  const info = buildInfo({
    version,
    sha,
    builtAt: now.toISOString(),
    summary: releaseSummary(git("show", "-s", "--format=%s", sha).slice(0, 160)),
    regressionRunId: Number(env.REGRESSION_ID),
    regressionAttempt: Number(env.REGRESSION_ATTEMPT),
    packagingRunId,
    packagingAttempt,
    desktopHostProtocol: Number(protocol[1]),
    hostedWeb: true,
    standalone: env.BUILD_HOST === "true",
    android,
    signing: { mac: publish, win: publish && env.SIGN_WINDOWS === "true", android: publish && android },
  });
  output("info", JSON.stringify(info));
  output("build", true);
  output("publish", publish);
  output("version", version);
  output("summary", info.summary);
  output("built_at", info.builtAt);
  output("signing", JSON.stringify({ ...info.signing, linux: false }));
  summary(
    `## Nightly ${version} · ${publish ? "protected distribution" : "unsigned rehearsal"}\n\n[Regression ${info.regressionRunId}.${info.regressionAttempt}](${runUrl}${info.regressionRunId}/attempts/${info.regressionAttempt}) · [Package ${packagingRunId}.${packagingAttempt}](${runUrl}${packagingRunId})\n\nSource ${sha} · ${info.builtAt} · ${now.toLocaleString("en-SG", { timeZone: "Asia/Singapore" })} SGT`,
  );
}

async function main([operation, dir, inputs], env) {
  requireTrustedRun(env);
  if (operation === "plan") return plan(env);
  if (operation === "withdraw") {
    if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") throw new Error("Withdrawal requires explicit dispatch");
    const restored = await withdraw(githubStore(), env.WITHDRAW_VERSION);
    summary(`Withdrew ${env.WITHDRAW_VERSION}. ${restored ? `Restored ${restored}` : "No prior download available"}.`);
    return;
  }
  if (operation === "prune") return prune(githubStore());
  const info = JSON.parse(env.BUILD_INFO);
  nightlyParts(info.version);
  if (
    info.packagingRunId !== Number(env.GITHUB_RUN_ID) ||
    !/^[a-f0-9]{40}$/.test(info.sha) ||
    (operation === "assemble" && git("rev-parse", "HEAD") !== info.sha)
  )
    throw new Error("Wrong Nightly run or checkout");
  if (operation === "assemble") {
    const rehearsal = env.DISTRIBUTE !== "true";
    execFileSync(
      process.execPath,
      [
        "apps/desktop/scripts/release-metadata.mjs",
        "assemble-nightly",
        inputs,
        dir,
        `${nightlyOrigin}builds/${info.version}`,
      ],
      {
        stdio: "inherit",
        env: {
          ...env,
          RAMULUS_DISTRIBUTION: "nightly",
          RAMULUS_RELEASE_VERSION: info.version,
          RAMULUS_BUILD_DATE: info.builtAt,
          RAMULUS_BUILD_SHA: info.sha,
          RAMULUS_RELEASE_SUMMARY: info.summary,
          INPUT_CHANNEL: "nightly",
        },
      },
    );
    await assemble(inputs, dir, info, { rehearsal });
    const manifest = await verifyBuild(dir, info, { rehearsal });
    output("digest", sha256(readFileSync(join(dir, "manifest.json"))));
    summary(
      `Verified ${manifest.assets.length} files from ${info.sha}. ${rehearsal ? "Unsigned internal artifacts only." : "Ready for protected distribution."}`,
    );
    return;
  }
  if (
    operation !== "distribute" ||
    env.DISTRIBUTE !== "true" ||
    !env.MANIFEST_DIGEST ||
    sha256(readFileSync(join(dir, "manifest.json"))) !== env.MANIFEST_DIGEST
  )
    throw new Error("Distribution requires a verified artifact from this run");
  const receipt = await distribute(githubStore(), dir, info);
  summary(
    `Published [${receipt.version}](https://releases.ramulus.dev/nightly/) · ${receipt.sha} · SHA-256 ${receipt.digest}`,
  );
}
if (import.meta.main) await main(process.argv.slice(2), process.env);
