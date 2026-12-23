// No implicit commit, push, PR creation, retry, privileged workflow or local fallback.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { checkout, devPlan, scenarios, scopes, shaPattern, validate } from "./ci/dev-plan.mjs";
import { verifyGate } from "./ci/gate.mjs";
import { checkDevelopment } from "./ci/receipt.mjs";
import { compareVisuals, indexVisuals } from "./ci/visual-review.mjs";

const repo = "ramulus-ai/ramulus";
const workflow = "dev-verify.yml";
const prefix = `repos/${repo}/`;
const gh = (args, input) =>
  execFileSync("gh", args, { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, input });
const api = (path) => JSON.parse(gh(["api", prefix + path]));
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const title = (p) => ["Verify", p.scope, p.scenario, p.head, p.baseTip].join(" ");
const summaryName = (run) => `verification-${run.id}-${run.run_attempt}`;
function isCandidate(r, tree, event, file) {
  return (
    r.path === `.github/workflows/${file}` &&
    r.event === event &&
    r.head_sha === tree.head &&
    r.head_branch === tree.branch &&
    r.head_repository?.full_name === repo
  );
}
export function selectRun(runs, tree, p, pr) {
  if (pr && p.scope === "auto") {
    return runs.find(
      (r) =>
        isCandidate(r, tree, "pull_request", "ci.yml") &&
        r.pull_requests?.some(
          (link) => link.number === pr.number && link.base.sha === pr.base.sha && link.head.sha === tree.head,
        ),
    );
  }
  return runs.find((r) => isCandidate(r, tree, "workflow_dispatch", workflow) && r.display_title === title(p));
}

export function assertReceipt(run, receipt) {
  const dev = run.path === `.github/workflows/${workflow}`;
  if (
    receipt.version !== 1 ||
    receipt.repo !== repo ||
    receipt.run !== String(run.id) ||
    receipt.attempt !== String(run.run_attempt) ||
    receipt.head !== run.head_sha ||
    !shaPattern.test(receipt.tested) ||
    receipt.event !== run.event ||
    (dev &&
      (receipt.plan?.head !== receipt.head ||
        receipt.tested !== receipt.head ||
        !receipt.plan ||
        title(receipt.plan) !== run.display_title)) ||
    !receipt.plan ||
    receipt.ok !== true ||
    !Array.isArray(receipt.jobs) ||
    !receipt.jobs.length ||
    run.conclusion !== "success"
  )
    throw new Error("Missing, stale or inconsistent verification evidence");
  const results = Object.fromEntries(receipt.jobs.map((j) => [j.name, j.result]));
  if (dev) checkDevelopment(receipt.plan, results);
  else verifyGate(receipt.plan, results);
}

function artifacts(run) {
  const list = api(`actions/runs/${run.id}/artifacts?per_page=100`).artifacts;
  return list.filter((a) => !a.expired && a.workflow_run?.id === run.id && a.workflow_run.head_sha === run.head_sha);
}
function download(run, artifact, root) {
  if (!/^[\w.-]+$/.test(artifact.name) || artifact.name.startsWith(".")) throw new Error("Invalid artifact name");
  const dir = join(root, artifact.name);
  gh(["run", "download", String(run.id), "--repo", repo, "--name", artifact.name, "--dir", dir]);
  return dir;
}
// GitHub copies successful jobs into a partial rerun with new job IDs but original execution times.
// Only reuse an earlier artifact when both attempts identify the exact same successful producer.
export function evidenceNames(run, plan, list, loadJobs) {
  const jobs = new Map();
  function producer(kind, attempt) {
    if (!jobs.has(attempt)) jobs.set(attempt, loadJobs(attempt));
    const attemptJobs = jobs.get(attempt);
    // Older PRs and strict runs produce both artifacts in the smoke job.
    let name = "Host, H5, tablet and multi-Host smoke";
    if (plan.tasks) name = `tasks (${kind})`;
    else if (kind === "visual" && attemptJobs.some((j) => j.name === "PR advisory" && j.conclusion !== "skipped"))
      name = "PR advisory";
    const matches = attemptJobs.filter(
      (j) =>
        j.name === name &&
        j.run_id === run.id &&
        j.run_attempt === attempt &&
        j.head_sha === run.head_sha &&
        j.conclusion === "success",
    );
    return matches.length === 1 ? matches[0] : null;
  }
  const evidence = {};
  for (const kind of ["visual", "acceptance"]) {
    if (!(plan.tasks ? plan.tasks.includes(kind) : kind === "visual" ? plan.tabletAudit : plan.smoke)) continue;
    const prefix = `${kind}-${run.id}-`;
    const candidates = list.filter(
      (a) =>
        !a.expired &&
        a.workflow_run?.id === run.id &&
        a.workflow_run.head_sha === run.head_sha &&
        a.name.startsWith(prefix),
    );
    const current = prefix + run.run_attempt;
    if (candidates.some((a) => a.name === current)) {
      evidence[kind] = current;
      continue;
    }
    const earlier = candidates
      .map((a) => Number(a.name.slice(prefix.length)))
      .filter((n) => Number.isSafeInteger(n) && n > 0 && n < run.run_attempt);
    if (earlier.length) {
      const attempt = Math.max(...earlier);
      const prior = producer(kind, attempt),
        retained = producer(kind, run.run_attempt);
      if (
        prior &&
        retained &&
        ["name", "runner_name", "started_at", "completed_at"].every((key) => prior[key] && prior[key] === retained[key])
      ) {
        evidence[kind] = prefix + attempt;
        continue;
      }
    }
    throw new Error(`Missing ${kind} evidence for this execution. Check the producer and its attempt.`);
  }
  return evidence;
}

function resolveEvidence(run, plan, list) {
  return evidenceNames(
    run,
    plan,
    list,
    (attempt) => api(`actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`).jobs,
  );
}

export function checkVisualRun(selection) {
  if (!Number.isSafeInteger(selection.run) || selection.run <= 0) throw new Error("Invalid visual run ID");
  const run = api(`actions/runs/${selection.run}`);
  if (
    run.repository.full_name !== repo ||
    run.path !== ".github/workflows/ci.yml" ||
    run.event !== "pull_request" ||
    run.head_sha !== selection.head ||
    run.run_attempt !== selection.attempt ||
    run.status !== "completed" ||
    run.conclusion !== "success"
  )
    throw new Error("PR CI changed. Collect the current successful attempt again.");
  const list = artifacts(run);
  if (
    !list.some((item) => item.name === summaryName(run)) ||
    resolveEvidence(run, { tabletAudit: true }, list).visual !== selection.artifact
  )
    throw new Error("Missing or expired collection. Collect current PR evidence again.");
}

function receiptFor(run, list, dir) {
  const item = list.find((a) => a.name === summaryName(run));
  if (!item) throw new Error("No current verification receipt. Check the run and its attempt.");
  const file = join(download(run, item, dir), "summary.json");
  const receipt = JSON.parse(readFileSync(file, "utf8"));
  assertReceipt(run, receipt);
  const evidence = resolveEvidence(run, receipt.plan, list);
  return { ...receipt, evidence };
}

function find(tree, p) {
  const pulls =
    p.scope === "auto" ? api(`pulls?state=open&head=${encodeURIComponent(`ramulus-ai:${tree.branch}`)}`) : [];
  const pr = pulls.find((x) => x.head.sha === tree.head && x.head.repo?.full_name === repo && x.base.ref === "main");
  const existing = api(`actions/runs?per_page=100&head_sha=${tree.head}`).workflow_runs;
  const run = selectRun(existing, tree, p, pr);
  if (pr && !run)
    throw new Error(`PR #${pr.number} exists but its current CI revision is unconfirmed. Inspect ${pr.html_url}`);
  return { run, pr };
}

function request(tree, p) {
  if (tree.dirty.length || !tree.branch || /^(main$|release\/)/.test(tree.branch))
    throw new Error("Use a clean, pushed task branch.");
  if (
    !/^((https:\/\/github\.com\/)|(git@github\.com:)|(ssh:\/\/git@github\.com\/))ramulus-ai\/ramulus(\.git)?$/.test(
      git("remote", "get-url", "origin"),
    )
  )
    throw new Error(`Use the ordinary fork PR workflow outside ${repo}`);
  if (
    api(`git/ref/heads/${tree.branch.split("/").map(encodeURIComponent).join("/")}`).object.sha !== tree.head ||
    api("git/ref/heads/main").object.sha !== tree.baseTip
  )
    throw new Error("Remote branch or main moved. Fetch, review and replan.");
  if (p.scope === "auto" && !tree.files.length)
    throw new Error("No committed task changes. Choose an explicit scope to check this revision.");
  const { run, pr } = find(tree, p);
  const dir = resolve(git("rev-parse", "--git-common-dir"), "verification-requests");
  const marker = join(
    dir,
    createHash("sha256")
      .update(`${tree.branch}:${title(p)}`)
      .digest("hex"),
  );
  if (run) {
    rmSync(marker, { force: true });
    if (run.status === "completed" && run.conclusion !== "success")
      throw new Error(`Inspect ${run.html_url} (${run.conclusion}) before retrying.`);
    if (run.status === "completed") {
      const scratch = mkdtempSync(join(tmpdir(), "verify-receipt-"));
      try {
        const receipt = receiptFor(run, artifacts(run), scratch);
        if (pr && (receipt.tested !== pr.merge_commit_sha || receipt.baseTip !== pr.base.sha))
          throw new Error("Stale PR merge result");
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    return { attached: true, run: run.id, attempt: run.run_attempt, status: run.status, url: run.html_url };
  }
  // Confirm installation first. workflow_dispatch requires the workflow on the default branch.
  if (api(`actions/workflows/${workflow}`).state !== "active")
    throw new Error("Development workflow unavailable. Use PR CI.");
  mkdirSync(dir, { recursive: true });
  if (existsSync(marker)) throw new Error(`Pending dispatch. Reconcile Actions history before removing ${marker}`);
  writeFileSync(marker, JSON.stringify({ branch: tree.branch, request: title(p), created: new Date() }), {
    flag: "wx",
  });
  try {
    const output = gh(
      ["workflow", "run", workflow, "--repo", repo, "--ref", tree.branch, "--json"],
      JSON.stringify({ head: p.head, base: p.baseTip, scope: p.scope, scenario: p.scenario }),
    );
    return {
      dispatched: true,
      request: title(p),
      url: output.trim() || null,
      reconcile: "Run the same command again to attach once visible.",
    };
  } catch {
    throw new Error(`Dispatch outcome unknown. Check Actions and reconcile ${marker} before retrying.`);
  }
}

async function inspect(id, values, collect) {
  if (!/^[1-9]\d*$/.test(id ?? "")) throw new Error("Specify a numeric run id");
  const path = `actions/runs/${id}`;
  const end = Date.now() + Number(values.wait ?? 0) * 1000;
  if (Number(values.wait) < 0 || !Number.isFinite(end) || end > Date.now() + 3600000)
    throw new Error("Wait at most 3600 seconds");
  let run = api(path);
  while (run.status !== "completed" && Date.now() < end) {
    await sleep(Math.min(10000, end - Date.now()));
    run = api(path);
  }
  if (
    ![".github/workflows/ci.yml", `.github/workflows/${workflow}`].includes(run.path) ||
    run.repository.full_name !== repo
  )
    throw new Error("Unexpected workflow");
  const jobs = api(`${path}/jobs?per_page=100&filter=latest`).jobs.map((j) => ({
    name: j.name,
    status: j.status,
    result: j.conclusion,
    seconds: j.completed_at ? (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000 : null,
    failed: j.steps?.filter((s) => s.conclusion === "failure").map((s) => s.name),
    url: j.html_url,
  }));
  const result = {
    run: run.id,
    url: run.html_url,
    attempt: run.run_attempt,
    workflow: run.path,
    event: run.event,
    head: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    jobs,
  };
  if (run.status !== "completed") {
    process.exitCode = 2;
    return result;
  }
  if (run.conclusion !== "success") process.exitCode = 1;
  if (collect) {
    const list = artifacts(run);
    result.artifacts = list.map((a) => ({ name: a.name, bytes: a.size_in_bytes }));
    const root = mkdtempSync(join(tmpdir(), `ramulus-verify-${id}-`));
    result.directory = root;
    if (run.conclusion === "success") result.receipt = receiptFor(run, list, root);
    const evidence = result.receipt?.evidence ?? {
      visual: `visual-${id}-${run.run_attempt}`,
      acceptance: `acceptance-${id}-${run.run_attempt}`,
    };
    if (values.media || run.conclusion !== "success") {
      for (const a of list)
        if (a.name === evidence.visual || a.name === evidence.acceptance || /^(vitest|rust)-junit-/.test(a.name))
          download(run, a, root);
    }
    if (run.conclusion !== "success" && list.some((a) => a.name === summaryName(run)))
      download(
        run,
        list.find((a) => a.name === summaryName(run)),
        root,
      );
    if (values.media && result.receipt) {
      const scenario = result.receipt.plan.scenario ?? "all";
      if (evidence.visual) {
        const current = join(root, evidence.visual);
        result.checkedImages = indexVisuals(current, scenario).size;
        if (values.baseline) result.comparison = compareVisuals(current, resolve(values.baseline), scenario, root);
      } else if (values.baseline) throw new Error("This run did not capture visuals");
    }
    writeFileSync(join(root, "run.json"), JSON.stringify(result, null, 2));
  }
  return result;
}
async function main() {
  const {
    positionals: [verb, id, ...rest],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      scope: { type: "string", default: "auto" },
      scenario: { type: "string", default: "all" },
      json: { type: "boolean" },
      wait: { type: "string" },
      baseline: { type: "string" },
      media: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help || !verb) {
    console.log(
      "pnpm verify:remote plan | run [--scope " +
        scopes.join("|") +
        "] [--scenario " +
        scenarios.join("|") +
        "]\nstatus <id> | collect <id> [--wait seconds] [--media] [--baseline <visual-directory>] [--json]",
    );
    return;
  }
  if (values.baseline && (!values.media || verb !== "collect")) throw new Error("Use collect --media with --baseline");
  if (rest.length) throw new Error("Unexpected arguments");
  if (["status", "collect"].includes(verb)) return inspect(id, values, verb === "collect");
  if (!["plan", "run"].includes(verb) || id) throw new Error("Use plan, run, status or collect");
  validate(values.scope, values.scenario);
  const tree = checkout();
  const p = devPlan(tree, values.scope, values.scenario);
  if (verb === "plan")
    return {
      branch: tree.branch,
      uncommitted: tree.dirty.length,
      plan: p,
      review: [
        "Verify coverage for the changed feature",
        "Inspect relevant visuals, native boundaries and live integrations separately",
      ],
    };
  return request(tree, p);
}
if (import.meta.main) {
  try {
    const result = await main();
    if (result) console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
