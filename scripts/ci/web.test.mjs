import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { distributionNotices } from "../distribution-notices.mjs";
import { webDigest } from "../release.mjs";
import { stageWeb, webNotes } from "./web.mjs";

test("unversioned Web delivery verifies the remote bundle and separates source identity from its digest", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "web-ci-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source");
  const notes = join(dir, "notes");
  const out = join(dir, "artifact");
  assert.deepEqual(webNotes(notes), []);
  mkdirSync(notes);
  mkdirSync(join(source, "assets"), { recursive: true });
  const note = { level: "important", en: "Reconnect after sleep", "zh-CN": "休眠后重新连接" };
  const noteFile = join(notes, "resume.json");
  writeFileSync(noteFile, JSON.stringify({ ...note, en: "" }));
  assert.throws(() => webNotes(notes), /bilingual/);
  writeFileSync(noteFile, JSON.stringify(note));
  const build = {
    id: "4".repeat(20),
    assets: ["/assets/app.js"],
    release: { version: "", summary: "", important: false },
  };
  const worker = (extra) =>
    writeFileSync(join(source, "sw.js"), `const build = ${JSON.stringify({ ...build, ...extra })};`);
  writeFileSync(join(source, "index.html"), `<meta name="ramulus-shell" content="${build.id}">`);
  writeFileSync(join(source, "assets/app.js"), "test");
  distributionNotices("web", source);
  const identity = { revision: "a".repeat(40), run: "402", attempt: "2" };
  worker({ remote: false });
  assert.throws(() => stageWeb(out, source, notes, identity), /remote/);
  worker({ remote: true, release: { version: "0.0.0" } });
  assert.throws(() => stageWeb(out, source, notes, identity), /match/);
  worker({ remote: true });
  for (const name of [".env", "assets/.hidden", "_headers", "_redirects", "_worker.js", "_routes.json"]) {
    const path = join(source, name);
    writeFileSync(path, "unexpected");
    assert.throws(() => stageWeb(out, source, notes, identity), /hidden files or hosting policy/);
    rmSync(path);
  }
  const receipt = stageWeb(out, source, notes, identity);
  assert.deepEqual(receipt.notes, [{ id: "resume", ...note }]);
  assert.deepEqual(receipt, JSON.parse(readFileSync(join(out, "web-candidate.json"), "utf8")));
  assert.equal(receipt.digest, webDigest(join(out, "web")));
  const other = stageWeb(join(dir, "later"), source, notes, { ...identity, revision: "b".repeat(40), run: "403" });
  assert.equal(other.digest, receipt.digest);
  assert.notEqual(other.revision, receipt.revision);
  writeFileSync(join(source, "assets/app.js"), "changed");
  assert.notEqual(webDigest(source), other.digest);
});

test("only trusted upstream main pushes keep Web delivery bytes, without requiring credentials", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(
    ci,
    /if: matrix.client == 'web' && github.repository == 'ramulus-ai\/ramulus' && github.event_name == 'push' && github.ref == 'refs\/heads\/main'\s+uses: actions\/upload-artifact/,
  );
  assert.doesNotMatch(ci, /secrets\.|wrangler deploy|release-metadata\.mjs stamp/);
});
