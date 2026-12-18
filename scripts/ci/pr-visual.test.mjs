import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepare, publish } from "../pr-visual.mjs";
import { devPlan } from "./dev-plan.mjs";
import { coverageGaps, inspectVisuals, uploaded, visualBody, visualSurfaces } from "./pr-visual.mjs";

const head = "a".repeat(40);
const base = "b".repeat(40);
const files = ["packages/workbench-ui/src/shell/UpdateNotice.tsx"];
const asset = "https://github.com/user-attachments/assets/01234567-abcd-4567-abcd-0123456789ab";
const image = `![Resume download](${asset})`;
const review = `Reviewed at \`${head}\``;
const template = readFileSync(".github/PULL_REQUEST_TEMPLATE.md", "utf8");
const initial = { number: "175", head, base, state: "open", body: template };

test("direct UI edits suggest relevant states independently of transitive smoke coverage", () => {
  const paths = [
    ...files,
    "packages/workbench-ui/src/workbench/markdown-editor/MarkdownEditor.tsx",
    "packages/workbench-ui/src/studio/QuickPicker.tsx",
    "packages/workbench-ui/src/destinations/library/EffectivePreview.tsx",
    "apps/desktop/src/main/live-capsule.css",
    "apps/mobile/ios/App/App/Base.lproj/Main.storyboard",
    "apps/web/src/ShareViewer.tsx",
  ];
  const plan = devPlan({ files, dirty: paths.slice(1), head, base, baseTip: base }, "auto", "all");
  assert.deepEqual(plan.visualReview, [
    "Desktop",
    "Document editor",
    "Library",
    "Mobile",
    "Update card",
    "Video Studio",
    "Web",
  ]);
  assert.deepEqual(
    visualSurfaces([
      "packages/core/src/ui.ts",
      "apps/desktop/src/main/updater.ts",
      "packages/workbench-ui/src/shell/UpdateNotice.test.tsx",
      "apps/web/src/fixtures.tsx",
      "apps/web/src/updates.ts",
      "apps/web/README.md",
    ]),
    [],
  );
  assert.deepEqual(inspectVisuals(template, head, [], false).status, "unaffected");
});

test("only visible attachments count, with a current review or a reasoned exemption", () => {
  const check = (text, draft = false) =>
    inspectVisuals(`## Visual changes\n\n${text}\n\n${review}`, head, files, draft);
  for (const hidden of [
    `<!-- ${image} -->`,
    `\`${image}\``,
    `\`\`\`mermaid\n${image}\n\`\`\``,
    `~~~markdown\n${image}\n~~~`,
    `    ${image}`,
    `\\${image}`,
    `[link](${asset})`,
    "![test](./local.png)",
    "![UI](https://github.com/org/project/actions/runs/1/artifacts/2)",
    "No visible change — ",
    "No visible change — <specific reason>",
    `<img data-src="${asset}" alt="placeholder">`,
  ]) {
    assert.equal(check(hidden).status, "missing", hidden);
    assert.equal(check(hidden, true).status, "pending");
  }
  assert.equal(check(image).status, "attached");
  assert.equal(check(`| ${image} | ${image.replace("01234567-", "12345678-")} |`).attachments, 2);
  assert.equal(check(`<img width="390" alt="Recovery" src="${asset}" />`).status, "attached");
  assert.equal(check(asset).status, "missing");
  assert.equal(check(`Recovery flow\n\n${asset}`).status, "attached");
  assert.equal(check("No visible change — test harness only").status, "exempt");
  assert.equal(inspectVisuals(`${image}\n${review}`, base, files, false).status, "missing");
  assert.equal(inspectVisuals(template, head, files, true).status, "pending");
  assert.equal(inspectVisuals(`Tested revision \`${head}\`\n${image}`, head, files, false).status, "attached");
  assert.equal(inspectVisuals(`| PR head | \`${head}\` |\n${image}`, head, files, false).status, "attached");
});

test("general CI scenes leave unrelated feature states pending until supplemented", () => {
  const targets = ["Library", "Update card", "Localized text"];
  const shots = [{ source: "ci", scenario: "shell" }];
  assert.deepEqual(coverageGaps(targets, shots), ["Library", "Update card"]);
  shots.push({ source: "ci", scenario: "library" });
  assert.deepEqual(coverageGaps(targets, [...shots, { source: "before" }]), ["Update card"]);
  assert.deepEqual(coverageGaps(targets, [...shots, { source: "local" }]), []);
});

test("replace only the designated section, preserving surrounding PR prose and avoiding ambiguous edits", () => {
  const body = "## Summary\n\n```text\n## An example\n```\n\n## Verification\n\nRetain me.";
  const item = { hash: "1".repeat(64), caption: "Updated UI", file: "test.png", url: asset };
  const result = visualBody(body, head, [item]);
  assert.ok(result.startsWith(body.split("## Verification")[0]));
  assert.ok(result.endsWith("## Verification\n\nRetain me."));
  assert.equal(visualBody(result, head, [item]), result);
  assert.equal(uploaded(result).get(item.hash), asset);
  for (const ambiguous of [
    result + result,
    "## Visual changes\nmanual",
    `${body}\n<!-- ramulus-visual:end -->`,
    result.replace("<!-- ramulus-visual:end -->", "## Verification\n<!-- ramulus-visual:end -->"),
  ])
    assert.throws(() => visualBody(ambiguous, head, [item]));
});

function scenario(context) {
  const root = mkdtempSync(join(tmpdir(), "visual-test-"));
  const dirs = [root];
  context.after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const photo = join(root, "image.png");
  const clip = join(root, "video.mp4");
  writeFileSync(photo, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
  writeFileSync(clip, Buffer.from("00000018667479706d70343200000000", "hex"));
  const options = { capture: head, media: [photo, clip], caption: ["Preview, light", "Recovery, sampled"] };
  const preview = (pr = initial, overrides = {}) => {
    const result = prepare(pr, { ...options, ...overrides });
    dirs.push(result.directory);
    return { dir: result.directory, reviewed: result.reviewDigest, uploads: result.uploads };
  };
  return { photo, clip, preview, root };
}

test("partial uploads require a new preview, reuse successful assets and verify the final video player", (context) => {
  const { preview } = scenario(context);
  const first = preview();
  let current = initial;
  const edit = (args, dir) => {
    assert.deepEqual(args.slice(0, 7), ["pr", "edit", "175", "--repo", "ramulus-ai/ramulus", "--body-file", "body.md"]);
    const attachments = args.filter((arg) => arg.startsWith("./"));
    const body = readFileSync(join(dir, "body.md"), "utf8");
    assert.ok(!body.includes(dir));
    assert.ok(body.includes("## AI disclosure"));
    if (current === initial) {
      assert.equal(attachments.length, 2);
      current = { ...initial, body: body.replace(attachments[0], asset) };
      throw new Error("partial upload");
    }
    assert.equal(attachments.length, 1);
    assert.ok(attachments[0].endsWith(".mp4"));
    current = { ...initial, body: body.replace(`![](${attachments[0]})`, asset.replace("01234567-", "87654321-")) };
  };
  assert.throws(() => publish(initial, first, edit, () => current), /1 attachment/);
  assert.equal(inspectVisuals(current.body, head, files, false).status, "missing");
  assert.throws(() => publish(current, first, edit, () => current), /changed/);
  const second = preview(current);
  assert.equal(second.uploads, 1);
  assert.equal(publish(current, second, edit, () => current).count, 2);
  const third = preview(current);
  assert.equal(third.uploads, 0);
  assert.equal(publish(current, third, assert.fail, () => current).changed, false);
});

test("reject changed bytes, modified preview, stale source and unrelated PR edits before upload", (context) => {
  const { preview, root, photo, clip } = scenario(context);
  const request = preview();
  for (const change of [
    { head: base },
    { base: head },
    { number: "176" },
    { body: "someone edited" },
    { state: "closed" },
  ])
    assert.throws(() => publish({ ...initial, ...change }, request, assert.fail, assert.fail), /closed or changed/);
  assert.throws(
    () => publish(initial, { ...request, reviewed: "wrong" }, assert.fail, assert.fail),
    /Selection changed/,
  );
  writeFileSync(join(request.dir, "body.md"), "overwrite");
  assert.throws(() => publish(initial, request, assert.fail, assert.fail), /Preview changed/);
  const manifest = JSON.parse(readFileSync(join(request.dir, "selection.json")));
  writeFileSync(
    join(request.dir, manifest.items[0].file),
    Buffer.concat([readFileSync(photo), Buffer.from("changed")]),
  );
  assert.throws(() => publish(initial, request, assert.fail, assert.fail), /Media changed/);
  assert.throws(() => preview(initial, { capture: base }), /verified local/);
  assert.throws(() => preview(initial, { caption: ["Bad\ncaption", "clip"] }), /caption/);
  assert.throws(() => preview(initial, { before: [photo] }), /baseline/);
  assert.ok(preview(initial, { before: [photo], baseline: base }));
  writeFileSync(join(root, "run.json"), JSON.stringify({ head: base }));
  assert.throws(() => preview(initial, { collection: root }), /unrelated/);
  writeFileSync(clip, "plain text");
  assert.throws(() => preview(), /signature/);
});

test("workflow checks body edits separately and uses only the trusted base with read permissions", () => {
  const workflow = readFileSync(".github/workflows/pr-visual.yml", "utf8");
  assert.match(workflow, /synchronize, edited, ready_for_review, converted_to_draft/);
  assert.match(workflow, /ref: \$\{\{ github.event.pull_request.base.sha \}\}/);
  assert.match(workflow, /pull-requests: read/);
  assert.match(workflow, /check --pr "\$PR_NUMBER" --advisory/);
  assert.doesNotMatch(workflow, /pull_request_target|secrets\.|: write|pnpm install|pr edit|publish|head.sha/);
});

test("stop on concurrent edits and reconcile an unknown upload without replaying it", (context) => {
  const { photo, preview } = scenario(context);
  const request = preview(initial, { media: [photo], caption: ["Recovery"] });
  assert.throws(() => publish(initial, request, assert.fail, () => ({ ...initial, body: "new" })), /before upload/);
  let current = initial;
  let calls = 0;
  const result = publish(
    initial,
    request,
    (args, directory) => {
      calls++;
      current = { ...initial, body: readFileSync(join(directory, "body.md"), "utf8").replace(args.at(-1), asset) };
      throw new Error("Connection interrupted");
    },
    () => current,
  );
  assert.equal(result.recoveredAfterError, true);
  assert.equal(calls, 1);
});
