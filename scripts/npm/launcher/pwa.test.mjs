import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installUrl, openLinuxBrowser, startForPwa } from "./pwa.mjs";

const origin = "http://127.0.0.1:19171";
const review = {
  id: "review-1",
  action: "start",
  target: {
    home: "test-home",
    baseUrl: origin,
    candidate: { entry: "test-entry" },
    state: "absent",
    connection: "unreachable",
    startup: "allowed",
  },
};
const options = {
  home: review.target.home,
  origin,
  prefix: "ramulus-ai --port 19171 service",
  confirm: async () => true,
};
const receipt = { id: review.id, action: "start", outcome: "complete", settled: true };

test("install shortcut keeps a one-time pairing code in the fragment only", () => {
  assert.equal(installUrl(origin), `${origin}/?shortcut=install`);
  const result = new URL(installUrl(`${origin}/pair#private-code`));
  assert.equal(result.pathname + result.search, "/pair?shortcut=install");
  assert.equal(result.hash, "#private-code");
});

test("Linux opener reports early failures and leaves long-running browsers alive", async () => {
  const link = installUrl(origin);
  for (const [event, value, status] of [
    ["exit", 0, "opened"],
    ["exit", 1, "failed"],
    ["exit", null, "failed"],
    ["error", new Error("xdg-open missing"), "failed"],
    [null, null, "pending"],
  ]) {
    const child = new EventEmitter();
    let detached = false;
    child.unref = () => {
      detached = true;
    };
    const result = await openLinuxBrowser(
      link,
      (command, args, options) => {
        assert.equal(command, "/usr/bin/xdg-open");
        assert.deepEqual(args, [link]);
        assert.deepEqual(options, { detached: true, stdio: "ignore" });
        if (event) queueMicrotask(() => child.emit(event, value));
        return child;
      },
      5,
    );
    assert.equal(result, status);
    assert.equal(detached, !event);
    if (!event) child.emit("exit", 0);
  }
});

test("review the selected standalone target and never start after a dismissal or change", async () => {
  const calls = [];
  const request = (...args) => {
    calls.push(args);
    return review;
  };
  assert.equal(
    await startForPwa({
      ...options,
      request,
      confirm: async (r) => {
        assert.equal(r, review);
        return false;
      },
    }),
    false,
  );
  assert.deepEqual(calls, [["review", "start"]]);
  for (const change of [
    { startup: "suppressed" },
    { state: "running" },
    { home: "different" },
    { baseUrl: "http://127.0.0.1:4317" },
    { candidate: null },
  ]) {
    await assert.rejects(
      startForPwa({
        ...options,
        request: () => ({ ...review, target: { ...review.target, ...change } }),
        confirm: assert.fail,
      }),
      /service status/,
    );
  }
});

test("recover an interrupted or pending start from the original operation, with no duplicate apply", async () => {
  for (const lost of [true, false]) {
    const calls = [];
    const request = (action, id) => {
      calls.push([action, id]);
      if (action === "review") return review;
      if (action === "apply") {
        if (lost) throw new Error("no response");
        return { ...receipt, settled: false, outcome: "pending" };
      }
      return receipt;
    };
    assert.equal(await startForPwa({ ...options, request }), true);
    assert.deepEqual(calls, [
      ["review", "start"],
      ["apply", review.id],
      ["original", review.id],
    ]);
  }
});

test("do not open the browser on a mismatched or failed operation", async () => {
  for (const change of [
    { action: "stop" },
    { outcome: "failed" },
    { outcome: "unknown" },
    { settled: false },
    { id: "other" },
  ]) {
    await assert.rejects(
      startForPwa({ ...options, request: (action) => (action === "review" ? review : { ...receipt, ...change }) }),
      /service original review-1/,
    );
  }
});

test("pwa is unavailable for pinned Agents, invalid flags or SSH and never stages a Host in those cases", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-pwa-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const dir of ["launcher", "desktop", "host"]) {
    mkdirSync(join(root, dir));
    for (const file of readdirSync(join(import.meta.dirname, "..", dir)).filter(
      (f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"),
    ))
      copyFileSync(join(import.meta.dirname, "..", dir, file), join(root, dir, file));
  }
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ramulus-ai", version: "0.1.0-beta.4" }));
  writeFileSync(join(root, "assets.json"), "[]");
  for (const [env, args, expected] of [
    [{ RAMULUS_AGENT_TOKEN: "test" }, [], /personal terminal/],
    [{ SSH_CONNECTION: "test" }, [], /headless/],
    [{}, ["--yes"], /pwa \[--pair\]/],
    [{ RAMULUS_AGENT_ID: "agent", RAMULUS_LOCALE: "zh-CN" }, [], /个人终端/],
  ]) {
    const result = spawnSync(process.execPath, [join(root, "launcher/main.mjs"), "pwa", ...args], {
      env: { HOME: root, USERPROFILE: root, LANG: "en_US.UTF-8", ...env },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
  assert.equal(
    readdirSync(root).some((x) => x.startsWith(".ramulus")),
    false,
  );
});
