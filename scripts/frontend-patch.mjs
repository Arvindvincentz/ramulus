// Release-only tool. The signed header contains no executable URL or filesystem destination.
import { sign } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import {
  authenticate,
  digest,
  MAX_ARCHIVE,
  MAX_CONTENT,
  MAX_FILE,
  MAX_INDEX,
  unpack,
  validateIdentity,
  validName,
} from "../apps/desktop/src/main/frontend-archive.ts";
import { putKvValue } from "./release-cloudflare.mjs";

export function packFrontend(root, base) {
  const rows = [],
    parts = [];
  let total = 0,
    reused = 0;
  const names = readdirSync(root, { recursive: true }).sort();
  for (const relative of names) {
    const name = relative.replaceAll("\\", "/");
    const path = join(root, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory() && (name === "assets" || name === "legal")) continue;
    total += stat.size;
    if (!stat.isFile() || !validName(name) || stat.size > MAX_FILE || total > MAX_CONTENT)
      throw Error(`Unexpected frontend asset: ${name}`);
    const bytes = readFileSync(path);
    const hash = digest(bytes);
    const original = base && join(base, relative);
    const reuse =
      !!original &&
      lstatSync(original, { throwIfNoEntry: false })?.isFile() === true &&
      digest(readFileSync(original)) === hash;
    rows.push([name, bytes.length, hash, reuse]);
    if (reuse) reused += bytes.length;
    else parts.push(bytes);
  }
  const index = Buffer.from(JSON.stringify(rows));
  if (index.length > MAX_INDEX) throw Error("Frontend index too large");
  const size = Buffer.alloc(4);
  size.writeUInt32BE(index.length);
  const data = gzipSync(Buffer.concat([size, index, ...parts]), { level: 9 });
  if (data.length > MAX_ARCHIVE) throw Error("Frontend archive too large");
  const artifact = { digest: digest(data), index: digest(index), bytes: data.length };
  unpack(artifact, data, (name) => readFileSync(join(base, name)));
  return { data, artifact, stats: { files: rows.length, total, reused, download: data.length } };
}

export function signFrontend(pointer, privateKey, publicKey) {
  const payload = JSON.stringify(pointer);
  const signature = sign("sha256", Buffer.from(payload), privateKey).toString("base64");
  const receipt = { payload, signature };
  authenticate(receipt, publicKey, pointer);
  return receipt;
}

export async function publishFrontend(pointer, data, env = process.env) {
  const {
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CLOUDFLARE_RELEASES_KV_NAMESPACE_ID: namespaceId,
    CLOUDFLARE_API_TOKEN: token,
    FRONTEND_SIGNING_KEY: privateKey,
  } = env;
  const key = JSON.parse(readFileSync(new URL("../infra/releases-worker/frontend-keys.json", import.meta.url)))[
    pointer.channel
  ];
  if (!key || !privateKey || !accountId || !namespaceId || !token)
    throw Error("Missing frontend signing or distribution settings");
  const receipt = signFrontend(pointer, privateKey, key);
  return uploadFrontend(receipt, key, pointer, data, { accountId, namespaceId, token });
}

export async function uploadFrontend(receipt, key, identity, data, cfg) {
  const { accountId, namespaceId, token } = cfg;
  const pointer = authenticate(receipt, key, identity);
  if (
    pointer.digest === null ? data != null : !data || data.length !== pointer.bytes || digest(data) !== pointer.digest
  )
    throw Error("Frontend archive does not match the signed proposal");
  const path = ["frontend/v1", pointer.target, pointer.channel, pointer.shell, "index.json"].join("/");
  const url = (name) =>
    "https://api.cloudflare.com/client/v4/accounts/" +
    encodeURIComponent(accountId) +
    "/storage/kv/namespaces/" +
    encodeURIComponent(namespaceId) +
    "/values/" +
    encodeURIComponent(name);
  const get = (name) =>
    fetch(url(name), {
      signal: AbortSignal.timeout(30000),
      redirect: "error",
      headers: { Authorization: `Bearer ${token}` },
    });
  const previous = await get(path);
  if (previous.ok) {
    const old = await previous.json();
    const prior = authenticate(old, key, pointer);
    if (prior.sequence >= pointer.sequence) throw Error("Increase the sequence even for withdrawal");
  } else if (previous.status !== 404 || pointer.sequence !== 1)
    throw Error("Cannot establish previous frontend revision");
  if (data) {
    const asset = `frontend/v1/assets/${pointer.digest}.gz`;
    await putKvValue({ ...cfg, key: asset, value: data, contentType: "application/octet-stream" });
    const back = await get(asset);
    if (!back.ok || digest(Buffer.from(await back.arrayBuffer())) !== pointer.digest)
      throw Error("Frontend readback failed");
  }
  const signed = JSON.stringify(receipt);
  await putKvValue({ ...cfg, key: path, value: signed });
  const check = await get(path);
  if (!check.ok || (await check.text()) !== signed) throw Error("Check publication before retrying");
}

if (import.meta.main) {
  const { positionals, values: v } = parseArgs({
    allowPositionals: true,
    options: {
      target: { type: "string" },
      channel: { type: "string" },
      shell: { type: "string" },
      sequence: { type: "string" },
      commit: { type: "string" },
      proposal: { type: "string" },
      percent: { type: "string", default: "100" },
      dir: { type: "string" },
      base: { type: "string" },
      out: { type: "string" },
      restore: { type: "boolean" },
    },
  });
  const [action] = positionals;
  if (
    !["plan", "publish"].includes(action) ||
    positionals.length !== 1 ||
    !!v.dir === !!v.restore ||
    (!v.dir && v.base)
  )
    throw Error("Expected plan or publish with --dir BUILD or --restore");
  const identity = { target: v.target, channel: v.channel, shell: v.shell };
  validateIdentity(identity);
  const sequence = Number(v.sequence),
    percent = Number(v.percent);
  if (
    !Number.isSafeInteger(sequence) ||
    sequence <= 0 ||
    !Number.isInteger(percent) ||
    percent < 0 ||
    percent > 100 ||
    !/^[a-f0-9]{40}$/.test(v.commit)
  )
    throw Error("Expected a positive sequence, a rollout percentage and a full commit SHA");
  const bundle = v.dir ? packFrontend(resolve(v.dir), v.base && resolve(v.base)) : null;
  const issued = Date.now();
  const pointer = {
    protocol: 1,
    ...identity,
    sequence,
    commit: v.commit,
    percent,
    issued,
    expires: issued + 7 * 86400000,
    ...(bundle?.artifact ?? { digest: null, index: null, bytes: 0 }),
  };
  if (v.out) {
    mkdirSync(v.out, { recursive: true });
    if (bundle) writeFileSync(join(v.out, `${pointer.digest}.gz`), bundle.data);
    writeFileSync(join(v.out, "preview.json"), JSON.stringify(pointer, null, 2));
  }
  if (action === "publish") {
    if (!v.proposal) throw Error("A reviewed proposal is required");
    const approved = JSON.parse(readFileSync(v.proposal, "utf8")).pointer;
    for (const field of Object.keys(pointer))
      if (field !== "issued" && field !== "expires" && approved[field] !== pointer[field])
        throw Error(`Frontend proposal changed: ${field}`);
    await publishFrontend(pointer, bundle?.data);
  }
  console.log(JSON.stringify({ action, pointer, stats: bundle?.stats }, null, 2));
}
