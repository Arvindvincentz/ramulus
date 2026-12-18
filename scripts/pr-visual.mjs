import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { shaPattern } from "./ci/dev-plan.mjs";
import { coverageGaps, inspectVisuals, uploaded, visualBody, visualSurfaces } from "./ci/pr-visual.mjs";
import { indexVisuals } from "./ci/visual-review.mjs";
import { assertReceipt, checkVisualRun } from "./verify-remote.mjs";

const repo = "ramulus-ai/ramulus";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const gh = (args, cwd) =>
  execFileSync("gh", args, {
    cwd,
    encoding: "utf8",
    timeout: 90000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

function pull(number) {
  const data = JSON.parse(gh(["api", `repos/${repo}/pulls/${number}`]));
  if (
    String(data.number) !== number ||
    data.base.repo.full_name !== repo ||
    !shaPattern.test(data.head.sha) ||
    !shaPattern.test(data.base.sha)
  )
    throw new Error("Unexpected pull request");
  return {
    number,
    head: data.head.sha,
    base: data.base.sha,
    draft: data.draft,
    state: data.state,
    changed: data.changed_files,
    body: (data.body ?? "").replaceAll("\r\n", "\n"),
  };
}

function changedFiles(pr) {
  const pages = gh([
    "api",
    `repos/${repo}/pulls/${pr.number}/files?per_page=100`,
    "--paginate",
    "--jq",
    "map([.filename,.previous_filename])",
  ]);
  const entries = pages
    .trim()
    .split("\n")
    .flatMap((page) => JSON.parse(page));
  if (entries.length !== pr.changed) throw new Error("Incomplete PR file list. Review the diff manually.");
  return entries.flat().filter(Boolean);
}

function read(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 100 * 1024 * 1024) throw new Error("Expected a regular file up to 100 MiB");
  return readFileSync(path);
}

function collection(directory, pr) {
  const run = JSON.parse(read(join(directory, "run.json")));
  const receipt = run.receipt;
  if (
    run.workflow !== ".github/workflows/ci.yml" ||
    run.event !== "pull_request" ||
    run.status !== "completed" ||
    run.head !== pr.head ||
    receipt?.baseTip !== pr.base ||
    !Number.isSafeInteger(run.run) ||
    !Number.isSafeInteger(run.attempt)
  )
    throw new Error("Stale or unrelated PR collection");
  assertReceipt(
    {
      path: run.workflow,
      id: run.run,
      run_attempt: run.attempt,
      head_sha: run.head,
      event: run.event,
      conclusion: run.conclusion,
    },
    receipt,
  );
  const name = receipt.evidence?.visual;
  const attempt = Number(name?.split("-").at(-1));
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > run.attempt || name !== `visual-${run.run}-${attempt}`)
    throw new Error("Invalid visual artifact name");
  const root = resolve(directory, name);
  if (!lstatSync(root).isDirectory()) throw new Error("Invalid visual artifact directory");
  const replay = JSON.parse(read(join(root, "visual.json"))).replay;
  const files = indexVisuals(root, receipt.plan.scenario ?? "all");
  if (replay?.status === "sampled" && replay.file === "navigation.mp4")
    files.set(replay.file, digest(read(join(root, replay.file))));
  return { root, files, run: run.run, attempt: run.attempt, artifact: name, tested: receipt.tested };
}

function media(path) {
  const bytes = read(path);
  const extension = extname(path).toLowerCase();
  const signatures = {
    ".png": "89504e470d0a1a0a",
    ".jpg": "ffd8ff",
    ".jpeg": "ffd8ff",
    ".gif": "47494638",
  };
  const signature = Object.hasOwn(signatures, extension) && signatures[extension];
  if (
    bytes.length < 16 ||
    !(signature
      ? bytes.toString("hex", 0, signature.length / 2) === signature
      : extension === ".mp4" && bytes.toString("latin1", 4, 8) === "ftyp")
  )
    throw new Error("Select a PNG, JPEG, GIF or MP4 with a matching file signature");
  return { bytes, extension, hash: digest(bytes) };
}

function validateCaption(caption) {
  if (
    !caption?.trim() ||
    caption.length > 240 ||
    /[\p{Cc}[\]<>`\\]|(?:file:|\/Users\/|\/home\/|\/Volumes\/|https?:)|^(?:\s|#|@)/u.test(caption)
  )
    throw new Error("Use a short plain caption without local paths, links or markup");
}

export function prepare(pr, options) {
  const directory = mkdtempSync(join(tmpdir(), `ramulus-pr-${pr.number}-`));
  try {
    return buildPreview(directory, pr, options);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function buildPreview(directory, pr, options) {
  const files = options.media ?? [];
  if (!files.length || files.length > 50 || options.caption?.length !== files.length)
    throw new Error("Pair each --media with a --caption in display order");
  const ci = options.collection && collection(options.collection, pr);
  const before = options.before ?? [];
  if (before.some((path) => !files.includes(path)) || before.length >= files.length)
    throw new Error("Mark only baseline files from the selection with --before");
  const urls = uploaded(pr.body);
  const selected = new Set();
  const items = files.map((path, index) => {
    const caption = options.caption[index];
    validateCaption(caption);
    const { bytes, extension, hash } = media(path);
    const file = `visual-${hash.slice(0, 16)}${extension}`;
    if (selected.has(hash)) throw new Error("Select each capture only once");
    selected.add(hash);
    const baseline = before.includes(path);
    const fromCI = ci && dirname(resolve(path)) === ci.root;
    if (fromCI && (baseline || ci.files.get(basename(path)) !== hash)) throw new Error("Unverified CI media");
    if (!fromCI && !baseline && options.capture !== pr.head)
      throw new Error("Provide --capture with the verified local PR head SHA");
    if (baseline && !shaPattern.test(options.baseline)) throw new Error("Provide the full --baseline SHA");
    writeFileSync(join(directory, file), bytes, { flag: "wx", mode: 0o600 });
    return {
      file,
      hash,
      caption,
      url: urls.get(hash),
      source: fromCI ? "ci" : baseline ? "before" : "local",
      scenario: fromCI ? basename(path).split(/[-.]/)[0] : undefined,
      revision: fromCI ? ci.tested : baseline ? options.baseline : options.capture,
    };
  });
  if (ci && !items.some((item) => item.source === "ci"))
    throw new Error("Select a file from the collected visual artifact");
  if (ci) checkVisualRun({ ...ci, head: pr.head });
  const gaps = ci ? coverageGaps(visualSurfaces(changedFiles(pr)), items) : [];
  const body = visualBody(pr.body, pr.head, items);
  const manifest = JSON.stringify(
    {
      repo,
      number: pr.number,
      head: pr.head,
      base: pr.base,
      original: digest(pr.body),
      preview: digest(body),
      run: ci?.run,
      attempt: ci?.attempt,
      artifact: ci?.artifact,
      gaps,
      items,
    },
    null,
    2,
  );
  writeFileSync(join(directory, "selection.json"), manifest, { mode: 0o600 });
  writeFileSync(join(directory, "body.md"), body, { mode: 0o600 });
  writeFileSync(join(directory, "original.md"), pr.body, { mode: 0o600 });
  return {
    directory,
    preview: join(directory, "body.md"),
    reviewDigest: digest(manifest),
    gaps,
    selected: items.length,
    uploads: items.filter((item) => !item.url).length,
  };
}

export function publish(pr, options, edit = gh, refresh = pull) {
  if (!options.dir || !options.reviewed)
    throw new Error("Review the preview, then provide --dir and --reviewed <digest>");
  const directory = resolve(options.dir);
  const raw = read(join(directory, "selection.json"));
  if (digest(raw) !== options.reviewed) throw new Error("Selection changed. Prepare and review again.");
  const selection = JSON.parse(raw);
  const { items } = selection;
  if (selection.gaps?.length)
    throw new Error("Add a feature-specific capture for the uncovered surfaces and prepare again.");
  if (
    pr.state !== "open" ||
    selection.repo !== repo ||
    selection.number !== pr.number ||
    selection.head !== pr.head ||
    selection.base !== pr.base ||
    selection.original !== digest(pr.body)
  )
    throw new Error("PR closed or changed. Prepare again using its current body and revisions.");
  const body = read(join(directory, "body.md")).toString();
  const urls = uploaded(pr.body);
  const args = ["pr", "edit", pr.number, "--repo", repo, "--body-file", "body.md"];
  for (const item of items) {
    validateCaption(item.caption);
    if (
      !/^visual-[0-9a-f]{16}\.(?:png|jpe?g|gif|mp4)$/.test(item.file) ||
      media(join(directory, item.file)).hash !== item.hash ||
      item.url !== urls.get(item.hash)
    )
      throw new Error("Media changed. Prepare and review again.");
    if (!item.url) args.push("--attach", `./${item.file}`);
  }
  if (!items.length || selection.preview !== digest(body) || body !== visualBody(pr.body, pr.head, items))
    throw new Error("Preview changed. Prepare and review again.");
  if (selection.run !== undefined) checkVisualRun(selection);
  let failure;
  const changed = body !== pr.body || items.some((item) => !item.url);
  if (changed) {
    const latest = refresh(pr.number);
    if (latest.state !== "open" || latest.head !== pr.head || latest.base !== pr.base || latest.body !== pr.body)
      throw new Error("PR changed before upload. Prepare again.");
    try {
      edit(args, directory);
    } catch (error) {
      failure = error;
    }
  }
  const current = refresh(pr.number);
  const received = uploaded(current.body);
  const missing = items.filter((item) => !received.has(item.hash));
  if (missing.length)
    throw new Error(
      `${missing.length} attachment(s) missing. Inspect the PR and prepare again to reuse successful uploads.`,
      { cause: failure },
    );
  const expected = visualBody(
    pr.body,
    pr.head,
    items.map((item) => ({ ...item, url: received.get(item.hash) })),
  );
  if (
    current.head !== pr.head ||
    current.base !== pr.base ||
    current.body.trimEnd() !== expected.trimEnd() ||
    inspectVisuals(current.body, current.head, [], false).status !== "attached"
  )
    throw new Error("Unexpected PR readback. Inspect current content before retrying.");
  return { status: "attached", count: items.length, changed, recoveredAfterError: Boolean(failure) };
}

function main() {
  const {
    positionals: [verb, ...rest],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      pr: { type: "string" },
      collection: { type: "string" },
      capture: { type: "string" },
      media: { type: "string", multiple: true },
      caption: { type: "string", multiple: true },
      before: { type: "string", multiple: true },
      baseline: { type: "string" },
      dir: { type: "string" },
      reviewed: { type: "string" },
      advisory: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (!verb || values.help)
    return console.log(
      [
        "pnpm pr:visual check --pr NUMBER [--advisory]",
        "pnpm pr:visual prepare --pr NUMBER [--collection DIR] [--capture HEAD] --media FILE --caption TEXT ... [--before FILE --baseline SHA]",
        "pnpm pr:visual publish --pr NUMBER --dir DIR --reviewed DIGEST",
      ].join("\n"),
    );
  if (!["prepare", "publish", "check"].includes(verb) || rest.length || !/^[1-9]\d*$/.test(values.pr))
    throw new Error("Choose prepare, publish or check with --pr NUMBER");
  const pr = pull(values.pr);
  if (verb === "prepare") return prepare(pr, values);
  if (verb === "publish") return publish(pr, values);
  const result = inspectVisuals(pr.body, pr.head, changedFiles(pr), pr.draft);
  if (values.advisory && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### PR visual evidence · ${result.status}\n\n${result.targets.join(", ") || "No UI paths detected"}\n\n${result.reason ?? "Review feature coverage and privacy separately."}\n`,
    );
  if (result.reason) {
    if (values.advisory) console.log(`::warning::${result.reason} See the PR visual evidence guide.`);
    else process.exitCode = 1;
  }
  return { number: pr.number, head: pr.head, ...result };
}

if (import.meta.main) {
  try {
    const result = main();
    if (result) console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
