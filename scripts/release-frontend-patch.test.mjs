import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { authenticate, digest, unpack, validName } from "../apps/desktop/src/main/frontend-archive.ts";
import worker from "../infra/releases-worker/worker.mjs";
import { RELEASE_POLICY_PUBLIC_KEY } from "../packages/core/src/release-policy.ts";
import { packFrontend, signFrontend, uploadFrontend } from "./frontend-patch.mjs";

const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const identity = { target: "desktop", shell: "1.0.2", channel: "stable" };
const meta = {
  ...identity,
  sequence: 1,
  issued: 1000,
  expires: 2000,
  protocol: 1,
  percent: 100,
  commit: "a".repeat(40),
};
function files(t) {
  const dir = mkdtempSync(join(tmpdir(), "ui-patch-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  for (const v of ["old", "new"]) {
    mkdirSync(join(dir, v, "assets"), { recursive: true });
    writeFileSync(join(dir, v, "index.html"), v);
    writeFileSync(join(dir, v, "assets/main.js"), "import './chunk.js'");
    writeFileSync(join(dir, v, "assets/chunk.js"), v);
  }
  return { dir, base: join(dir, "old"), next: join(dir, "new") };
}

test("enabled frontend channels pin distinct P-256 public keys independently of the settings policy", () => {
  const keys = JSON.parse(
    readFileSync(new URL("../infra/releases-worker/frontend-keys.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(Object.keys(keys).sort(), ["beta", "nightly", "stable"]);
  const used = new Set();
  for (const pin of [RELEASE_POLICY_PUBLIC_KEY, ...Object.values(keys)]) {
    if (pin === "") continue;
    assert.equal(typeof pin, "string");
    const pub = createPublicKey({ key: Buffer.from(pin, "base64"), format: "der", type: "spki" });
    assert.equal(pub.asymmetricKeyDetails?.namedCurve, "prime256v1");
    assert.equal(pub.export({ format: "der", type: "spki" }).toString("base64"), pin);
    const { x, y } = pub.export({ format: "jwk" });
    const point = JSON.stringify([x, y]);
    assert(!used.has(point), "Use a different signing key for each channel and the release policy");
    used.add(point);
  }
});

test("full and cumulative patches reproduce the renderer from the immutable shell", (t) => {
  const { base, next } = files(t);
  for (const delta of [false, true]) {
    const { data, artifact, stats } = packFrontend(next, delta ? base : undefined);
    assert.equal(stats.reused, delta ? "import './chunk.js'".length : 0);
    const receipt = signFrontend({ ...meta, ...artifact }, pair.privateKey, key);
    const pointer = authenticate(receipt, key, identity);
    const result = unpack(pointer, data, (path) => readFileSync(join(base, path)));
    for (const [path, bytes] of result) assert.deepEqual(bytes, readFileSync(join(next, path)));
    assert.equal(result.size, 3);
    if (delta) assert.throws(() => unpack(pointer, data, () => Buffer.from("wrong base")));
    assert.throws(() => authenticate({ ...receipt, payload: `${receipt.payload} ` }, key, identity));
    for (const change of [{ target: "android" }, { shell: "1.0.1" }, { channel: "beta", shell: "1.0.2-beta.1" }])
      assert.throws(() => authenticate(receipt, key, { ...identity, ...change }));
    data[10] ^= 1;
    assert.throws(() => unpack(pointer, data, () => null));
  }
});

test("rejects links, native artifacts, duplicate names, unlisted bytes and noncanonical entries", (t) => {
  const { dir, next } = files(t);
  for (const path of [
    "../index.html",
    "/index.html",
    "assets/../x.js",
    "app.asar",
    "assets/host.node",
    "assets/foo.dex",
    "assets/a.html",
    "a/b/c.js",
    "C:/file.js",
    "assets/CON.js",
  ])
    assert.equal(validName(path), false);
  if (process.platform !== "win32") {
    symlinkSync(join(dir, "old", "index.html"), join(next, "assets", "link.js"));
    assert.throws(() => packFrontend(next));
  }
  const b = Buffer.from("x");
  const row = ["index.html", 1, digest(b), false];
  for (const rows of [[row, row], [row, ["INDEX.HTML", ...row.slice(1)]], [["../root.js", ...row.slice(1)]], [row]]) {
    const header = Buffer.from(JSON.stringify(rows));
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(header.length);
    const data = gzipSync(Buffer.concat([bytes, header, b, b]));
    assert.throws(() =>
      unpack({ ...meta, index: digest(header), bytes: data.length, digest: digest(data) }, data, () => null),
    );
  }
});

test("serves only exact pointers and content-addressed gzip files without automatic decoding", async () => {
  const env = { RELEASES_KV: { get: async (name) => new TextEncoder().encode(name).buffer } };
  const response = async (path, method = "GET") =>
    worker.fetch(new Request(`https://releases.ramulus.dev/frontend/v1/${path}`, { method }), env);
  const ptr = await response("desktop/stable/1.0.2/index.json");
  assert.equal(ptr.headers.get("cache-control"), "no-store");
  assert.equal(await ptr.text(), "frontend/v1/desktop/stable/1.0.2/index.json");
  const path = `assets/${"a".repeat(64)}.gz`;
  const blob = await response(path);
  assert.equal(blob.headers.get("content-type"), "application/octet-stream");
  assert.equal(blob.headers.get("content-encoding"), null);
  assert.equal((await response(path, "HEAD")).body, null);
  assert.equal((await response(path, "POST")).status, 405);
  assert.equal((await response("assets/test.gz")).status, 404);
});

test("publishes the exact reviewed bytes before the pointer, refuses replay and checks withdrawal", async (t) => {
  const { next } = files(t);
  const { data, artifact } = packFrontend(next);
  const receipt = signFrontend({ ...meta, ...artifact }, pair.privateKey, key);
  const restore = signFrontend({ ...meta, sequence: 2, bytes: 0, digest: null, index: null }, pair.privateKey, key);
  const cfg = { token: "test", accountId: "local", namespaceId: "local" };
  const kv = new Map();
  let corruptAsset = true;
  let replacePointer = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
    if (options.method === "PUT") {
      kv.set(path, options.body);
      return new Response();
    }
    if (!kv.has(path)) return new Response(null, { status: 404 });
    if (path.endsWith(".gz") && corruptAsset) return new Response("incomplete");
    if (path.endsWith(".json") && replacePointer && kv.get(path) === JSON.stringify(restore))
      return Response.json(
        signFrontend({ ...JSON.parse(restore.payload), commit: "b".repeat(40) }, pair.privateKey, key),
      );
    return new Response(kv.get(path));
  });
  const send = () => uploadFrontend(receipt, key, identity, data, cfg);
  const withdraw = () => uploadFrontend(restore, key, identity, null, cfg);
  await assert.rejects(withdraw, /previous frontend revision/);
  await assert.rejects(send, /readback/);
  assert.deepEqual([...kv.keys()], [`frontend/v1/assets/${artifact.digest}.gz`]);
  corruptAsset = false;
  await send();
  const path = "frontend/v1/desktop/stable/1.0.2/index.json";
  assert.equal(kv.get(path), JSON.stringify(receipt));
  await assert.rejects(send, /sequence/);
  replacePointer = true;
  await assert.rejects(withdraw, /Check publication/);
  assert.equal(kv.get(path), JSON.stringify(restore));
  await assert.rejects(send, /sequence/);
});
