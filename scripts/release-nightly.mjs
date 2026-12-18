import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  assetUrl,
  buildKey,
  expectedAssets,
  feeds,
  nightlyAppId,
  nightlyParts,
  validateFeed,
  validateManifest,
} from "../infra/releases-worker/nightly.mjs";
import { fingerprint, json, sha256 } from "./release-nightly-store.mjs";
import { assembleWeb, verifyWeb } from "./release-nightly-web.mjs";
import { releaseSummary, selectVersion } from "./release-version.mjs";

const day = 86_400_000;
const repo = "https://github.com/ramulus-ai/ramulus";
const plainJson = async (dir, file) => JSON.parse(await readFile(join(dir, file), "utf8"));

export function selectNightlyVersion(tags, sequence) {
  const version = `${selectVersion(tags, "stable").version}-nightly.${sequence}`;
  nightlyParts(version);
  return version;
}

// Check ancestry again inside every compare-and-swap retry. A later job number
// alone cannot authorize a build that started from an older source revision.
export function ancestor(older, newer) {
  if (![older, newer].every((v) => /^[a-f0-9]{40}$/.test(v))) throw new Error("Expected full commit IDs");
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", older, newer]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function advances(previous, next, isAncestor, replaceCurrent = false) {
  if (!previous) return true;
  if (previous.sha === next.sha ? !replaceCurrent : !isAncestor(previous.sha, next.sha)) return false;
  const a = nightlyParts(previous.version);
  const b = nightlyParts(next.version);
  const first = a.findIndex((n, i) => n !== b[i]);
  return first !== -1 && b[first] > a[first] && b[3] > a[3];
}

async function change(store, update) {
  for (let i = 0; i < 10; i++) {
    const current = await store.readIndex();
    const index = current?.index ?? { schema: 1, sequence: 0, history: [], pending: [], garbage: [] };
    const result = update(index);
    if (!result.write) return result.value;
    try {
      if (await store.writeIndex(index, current?.tag)) return result.value;
    } catch (error) {
      // A timeout after a successful put must not allocate again or promote a
      // second copy. Reconcile the requested receipt before reporting failure.
      const actual = await store.readIndex();
      if (actual && result.committed?.(actual.index)) return result.value;
      throw error;
    }
    await delay(10 * (i + 1));
  }
  throw new Error("Nightly index changed too often");
}

export function allocate(
  store,
  {
    tags,
    sha,
    packagingRunId,
    packagingAttempt,
    sequence,
    rebuild = false,
    replaceVersion,
    now = new Date(),
    isAncestor = ancestor,
  },
) {
  if (!/^[a-f0-9]{40}$/.test(sha) || ![packagingRunId, packagingAttempt].every((n) => Number.isSafeInteger(n) && n > 0))
    throw new Error("Invalid Nightly build identity");
  return change(store, (index) => {
    const same = (item) => item.packagingRunId === packagingRunId && item.packagingAttempt === packagingAttempt;
    const assigned = index.pending.find(same);
    if (assigned) {
      if (sha !== assigned.sha) throw new Error("Mismatched Nightly build retry");
      return { value: assigned.version };
    }
    const number = sequence ?? index.sequence + 1;
    if (!Number.isSafeInteger(number) || number <= index.sequence)
      throw new Error("Stale build number. Request a new packaging run.");
    const version = selectNightlyVersion(tags, number);
    // An authorized repack may replace only the exact live version it named.
    // Never resurrect a withdrawn high-water mark or let two repacks race.
    if (
      replaceVersion &&
      (index.history[0]?.version !== replaceVersion ||
        index.highWater?.version !== replaceVersion ||
        index.highWater.sha !== sha)
    )
      throw new Error("Expected the current, non-withdrawn Nightly version at the same SHA");
    if (!advances(index.highWater, { version, sha }, isAncestor, Boolean(replaceVersion))) return { value: null };
    if (!rebuild && index.pending.some((entry) => entry.sha === sha && now - Date.parse(entry.at) < 7 * day))
      return { value: null };
    index.sequence = number;
    index.pending.push({
      version,
      sha,
      at: now.toISOString(),
      packagingRunId,
      packagingAttempt,
      ...(replaceVersion ? { replaceVersion } : {}),
    });
    return {
      write: true,
      value: version,
      committed: (actual) => actual.pending.some((e) => same(e) && e.version === version && e.sha === sha),
    };
  });
}

export function buildInfo(input) {
  return {
    schema: 1,
    channel: "nightly",
    appId: nightlyAppId,
    version: input.version,
    sha: input.sha,
    builtAt: input.builtAt,
    summary: releaseSummary(input.summary),
    regressionRunId: input.regressionRunId,
    regressionAttempt: input.regressionAttempt,
    packagingRunId: input.packagingRunId,
    packagingAttempt: input.packagingAttempt,
    desktopHostProtocol: input.desktopHostProtocol,
    ...(input.hostedWeb ? { hostedWeb: true } : {}),
    standalone: input.standalone,
    android: input.android,
    signing: input.signing,
  };
}

function provenance(info) {
  return {
    ...buildInfo(info),
    source: `${repo}/commit/${info.sha}`,
    regression: `${repo}/actions/runs/${info.regressionRunId}/attempts/${info.regressionAttempt}`,
    packaging: `${repo}/actions/runs/${info.packagingRunId}/attempts/${info.packagingAttempt}`,
  };
}

async function describe(dir, spec, version) {
  const path = join(dir, spec.name);
  const stat = await lstat(path);
  if (!stat.isFile() || !stat.size) throw new Error(`Missing or empty artifact: ${spec.name}`);
  return { ...spec, url: assetUrl(version, spec.name), ...(await fingerprint(path)) };
}

const checksums = (assets) =>
  assets
    .filter((file) => file.name !== "SHA256SUMS")
    .map((file) => `${file.sha256}  ${file.name}\n`)
    .join("");

// Input files have the exact artifact layout emitted by package.yml. Never run
// code from a downloaded installer or an artifact supplied by regression CI.
export async function assemble(inputs, dir, info, { rehearsal = false } = {}) {
  await mkdir(dir, { recursive: true });
  if (info.hostedWeb) await assembleWeb(join(inputs, "ramulus-web-nightly"), dir, info);
  const files = expectedAssets(info);
  const assets = [];
  await writeFile(join(dir, "provenance.json"), json(provenance(info)));
  for (const spec of files.values()) {
    const { name, kind, target } = spec;
    if (name === "SHA256SUMS") continue;
    let src;
    if (name === "LICENSE" || name === "THIRD_PARTY_NOTICES.md") src = name;
    else if (name === "ramulus-app-nightly.png") src = join("design/assets/brand", name);
    else if (kind === "host") src = join(inputs, `ramulus-host-${target}`, name);
    else if (kind === "android") src = join(inputs, "ramulus-android-nightly", name);
    else if (name === "Ramulus-computer-source.tar.gz") src = join(inputs, "ramulus-desktop-linux-x64-nightly", name);
    else if (kind === "desktop" || name.endsWith(".blockmap")) {
      const platform = target.replace("darwin-", "mac-").replace("win32-", "win-").replace("-gnu", "");
      src = join(inputs, `ramulus-desktop-${platform}-nightly`, name);
    }
    if (src) {
      if (!(await lstat(src)).isFile()) throw new Error(`Unexpected artifact type: ${name}`);
      await copyFile(src, join(dir, name));
    }
    const asset = await describe(dir, spec, info.version);
    if (kind === "android") {
      const job = join(inputs, "ramulus-android-nightly");
      const checksum = await readFile(join(job, "SHA256SUMS"), "utf8");
      const status = await readFile(join(job, "signing-status.txt"), "utf8");
      const certificate = await readFile(join(job, "certificate-sha256.txt"), "utf8");
      if (
        checksum !== `${asset.sha256}  ${name}\n` ||
        status !== `signing=${spec.signing}\n` ||
        (info.signing.android ? !/^[0-9a-f]{64}\n$/.test(certificate) : certificate !== "not-applicable\n")
      ) {
        throw new Error("Android artifact checksum or signing evidence mismatch");
      }
    }
    assets.push(asset);
  }
  await writeFile(join(dir, "SHA256SUMS"), checksums(assets));
  assets.push(await describe(dir, files.get("SHA256SUMS"), info.version));
  const manifest = validateManifest({ ...buildInfo(info), assets }, { rehearsal });
  for (const key of Object.keys(feeds)) validateFeed(manifest, key, await plainJson(dir, key));
  await writeFile(join(dir, "manifest.json"), json(manifest));
  return manifest;
}

export async function verifyBuild(dir, expected, { rehearsal = false } = {}) {
  const manifest = validateManifest(await plainJson(dir, "manifest.json"), { rehearsal });
  if (json(buildInfo(manifest)) !== json(buildInfo(expected)))
    throw new Error("Nightly provenance does not match the authorized build");
  if (manifest.hostedWeb) await verifyWeb(dir, manifest);
  if (json(provenance(manifest)) !== json(await plainJson(dir, "provenance.json")))
    throw new Error("Invalid Nightly provenance");
  if ((await readFile(join(dir, "SHA256SUMS"), "utf8")) !== checksums(manifest.assets))
    throw new Error("Invalid Nightly checksums");
  for (const key of Object.keys(feeds)) validateFeed(manifest, key, await plainJson(dir, key));
  for (const asset of manifest.assets) {
    const { size, sha256, sha512 } = await describe(dir, asset, manifest.version);
    if (size !== asset.size || sha256 !== asset.sha256 || sha512 !== asset.sha512)
      throw new Error(`Nightly digest mismatch: ${asset.name}`);
  }
  return manifest;
}

export async function distribute(store, dir, expected, { now = new Date(), isAncestor = ancestor } = {}) {
  const manifest = await verifyBuild(dir, expected);
  const { version, sha, packagingRunId, packagingAttempt } = manifest;
  const digest = sha256(await readFile(join(dir, "manifest.json")));
  const committed = (index) =>
    index.history.some((item) => item.version === version && item.digest === digest && item.sha === sha);
  const check = (index) => {
    if (committed(index)) return false;
    const reservation = index.pending.find(
      (item) =>
        item.version === version &&
        item.sha === sha &&
        item.packagingRunId === packagingRunId &&
        item.packagingAttempt === packagingAttempt,
    );
    const replace = reservation?.replaceVersion;
    if (
      !reservation ||
      (replace && (index.history[0]?.version !== replace || index.highWater?.version !== replace)) ||
      !advances(index.highWater, manifest, isAncestor, Boolean(replace))
    )
      throw new Error("Unallocated, withdrawn or superseded Nightly build");
    return true;
  };
  const receipt = { version, sha, digest };
  const current = await store.readIndex();
  if (!current) throw new Error("Missing Nightly allocation");
  if (!check(current.index)) return receipt;
  await store.prepare?.(manifest);
  async function stage(file) {
    const key = buildKey(version, file.name);
    await store.upload(key, join(dir, file.name), file.sha256);
    await store.verify(key, file.sha256);
  }
  const pending = [...manifest.assets].sort((left, right) => right.size - left.size);
  let failure;
  async function worker() {
    while (!failure && pending.length) {
      try {
        await stage(pending.shift());
      } catch (error) {
        failure ??= { error };
      }
    }
  }
  await Promise.all(Array.from({ length: 3 }, worker));
  if (failure) throw failure.error;
  await stage({ name: "manifest.json", sha256: digest });
  if (store.publish) {
    if (!check((await store.readIndex()).index)) return receipt;
    await store.publish(manifest, digest);
  }
  return change(store, (index) => {
    if (!check(index)) return { value: receipt };
    index.pending = index.pending.filter((item) => item.version !== version);
    index.highWater = { version, sha };
    index.history.unshift({ ...receipt, at: now.toISOString() });
    return { write: true, value: receipt, committed };
  });
}

export async function withdraw(store, version, now = new Date()) {
  nightlyParts(version);
  const state = await store.readIndex();
  const prior = state?.index.history[1];
  if (prior) {
    const manifest = validateManifest(await store.verify(buildKey(prior.version, "manifest.json"), prior.digest));
    if (manifest.version !== prior.version || manifest.sha !== prior.sha)
      throw new Error("Unexpected recovery manifest");
    for (const file of manifest.assets) await store.verify(buildKey(prior.version, file.name), file.sha256);
  }
  return change(store, (index) => {
    if (index.history[0]?.version !== version || index.history[1]?.digest !== prior?.digest)
      throw new Error("Withdrawal must name the current Nightly build");
    index.garbage.push({ ...index.history.shift(), at: now.toISOString() });
    return {
      write: true,
      value: prior?.version ?? null,
      committed: (actual) => actual.garbage.some((e) => e.version === version),
    };
  });
}

export async function prune(store, now = new Date()) {
  // Retire references before deleting. A retry can finish interrupted deletion.
  const expired = (e) => now - Date.parse(e.at) >= 7 * day;
  const garbage = await change(store, (index) => {
    // Keep reservations for the entire verified-artifact retry window.
    const drop = [
      ...index.history.slice(2).filter(expired),
      ...index.pending.filter((e) => now - Date.parse(e.at) >= 14 * day),
    ];
    index.history = index.history.filter((e) => !drop.includes(e));
    index.pending = index.pending.filter((e) => !drop.includes(e));
    index.garbage.push(...drop);
    return { write: drop.length > 0, value: index.garbage.filter(expired) };
  });
  for (const item of garbage) await store.remove(`nightly/builds/${item.version}/`);
  if (garbage.length)
    await change(store, (index) => {
      index.garbage = index.garbage.filter((e) => !garbage.some((item) => e.version === item.version));
      return { write: true };
    });
  return garbage.length;
}
