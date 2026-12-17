// A standard uncompressed tar lets the Web Worker read one file with a single R2 range GET.
// The tar and its resource index are covered by the same release receipt as the installers.
import { execFileSync } from "node:child_process";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { webContentType, webRequired } from "../infra/releases-worker/nightly-web-assets.mjs";
import { sha256 } from "./release-nightly-store.mjs";

const readBuild = (sw) => JSON.parse(/^const build = (\{.*\});$/m.exec(sw)?.[1] ?? "null");
const assetName = (s) => /^\/assets\/[a-zA-Z0-9_+@.-]{1,90}$/.test(s) && webContentType(s);

function webIndex(bytes, info) {
  // Only accept the flat subset of ustar we produce, never extract downloaded archives.
  const files = Object.create(null);
  let start = 0;
  while (bytes[start]) {
    const header = bytes.subarray(start, start + 512);
    const name = header.toString("utf8", 0, 100).split("\0")[0];
    const size = Number.parseInt(header.toString("ascii", 124, 136), 8);
    const offset = start + 512;
    if (
      header[156] !== 48 ||
      header[345] ||
      header.toString("ascii", 257, 262) !== "ustar" ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > 32 * 1024 * 1024 ||
      offset + size > bytes.length ||
      files[name] ||
      !(webRequired.includes(name) || assetName(`/${name}`))
    )
      throw Error(`Invalid hosted Web file: ${name}`);
    files[name] = { offset, size, sha256: sha256(bytes.subarray(offset, offset + size)) };
    start = offset + Math.ceil(size / 512) * 512;
  }
  if (bytes.length < start + 1024 || bytes.subarray(start).some(Boolean)) throw Error("Invalid Web archive trailer");
  for (const file of webRequired) if (!files[file]) throw Error(`Missing Web file: ${file}`);
  const read = (name) => bytes.toString("utf8", files[name].offset, files[name].offset + files[name].size);
  const html = read("index.html");
  const sw = readBuild(read("sw.js"));
  const pwa = JSON.parse(read("manifest-nightly.webmanifest"));
  if (
    !sw?.remote ||
    sw.release?.channel !== "nightly" ||
    sw.release?.version !== info.version ||
    sw.release?.revision !== info.sha ||
    sw.release?.important !== info.summary.startsWith("[important] ") ||
    sw.release?.summary !== info.summary ||
    sw.release?.builtAt !== info.builtAt ||
    !/^[a-f0-9]{20}$/.test(sw.id) ||
    sw.manifestPath !== "/manifest-nightly.webmanifest" ||
    pwa.id !== "/?distribution=nightly" ||
    pwa.name !== "Ramulus Nightly" ||
    !html.includes('name="ramulus-web-mode" content="remote"') ||
    !html.includes('href="/manifest-nightly.webmanifest"') ||
    !html.includes(`name="ramulus-shell" content="${sw.id}"`) ||
    !sw.entry?.length ||
    !sw.assets?.length ||
    sw.assets.length + webRequired.length !== Object.keys(files).length ||
    new Set(sw.assets).size !== sw.assets.length
  )
    throw Error("Nightly Web revision, mode or channel mismatch");
  for (const path of [
    ...sw.assets,
    ...sw.entry,
    ...sw.offline,
    ...(sw.remoteModules ?? []),
    ...sw.warm.shared,
    ...Object.values(sw.warm.i18n),
    ...[...html.matchAll(/(?:src|href)="(\/assets\/[^"?#]+)"/g)].map((m) => m[1]),
  ]) {
    if (!assetName(path) || !files[path.slice(1)]) throw Error(`Missing hosted asset: ${path}`);
  }
  const index = JSON.stringify({ schema: 1, version: info.version, sha: info.sha, build: sw.id, files });
  if (Buffer.byteLength(index) > 1024 * 1024) throw Error("Oversize Web catalog");
  return index;
}

export async function assembleWeb(source, dir, info) {
  const build = readBuild(await readFile(join(source, "sw.js"), "utf8"));
  if (!build?.remote || !Array.isArray(build.assets) || !build.assets.every(assetName))
    throw Error("Expected remote Web build");
  const paths = [...webRequired, ...build.assets.map((s) => s.slice(1))];
  for (const path of ["assets", "legal"]) {
    if (!(await lstat(join(source, path))).isDirectory()) throw Error("Unexpected Web directory");
  }
  for (const path of paths)
    if (!(await lstat(join(source, path))).isFile()) throw Error(`Unexpected Web file: ${path}`);
  const tar = join(dir, "web.tar");
  execFileSync("tar", ["--format=ustar", "-cf", tar, "-C", source, ...paths], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  await writeFile(join(dir, "web-assets.json"), webIndex(await readFile(tar), info));
}

export async function verifyWeb(dir, info) {
  const index = webIndex(await readFile(join(dir, "web.tar")), info);
  if (index !== (await readFile(join(dir, "web-assets.json"), "utf8"))) throw Error("Invalid Web resource index");
}
