// Only protected jobs have write access to the dedicated distribution repository.
import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { buildKey, indexKey, nightlyParts, validateIndex } from "../infra/releases-worker/nightly.mjs";
import { json } from "./release-nightly-store.mjs";

const repo = "ramulus-ai/nightly";
const contents = `contents/${indexKey}`;
const tag = (version) => `v${version}`;
const title = (version) => `Ramulus Nightly ${version}`;

export function githubStore(env = process.env, transport = fetch) {
  const token = env.NIGHTLY_RELEASE_TOKEN;
  if (!token) throw Error("Missing dedicated Nightly release token");
  async function api(path, { method = "GET", data, file, missing = false, conflict = false } = {}) {
    const host = file ? "uploads.github.com" : "api.github.com";
    const response = await transport(`https://${host}/repos/${repo}/${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(file ? 600_000 : 60_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": file ? "application/octet-stream" : "application/json",
      },
      body: file ?? JSON.stringify(data),
    });
    if (missing && response.status === 404) return null;
    if (conflict && response.status === 409) return false;
    if (!response.ok) throw Error(`Nightly ${method} ${path} failed (HTTP ${response.status})`);
    return response.status === 204 ? true : response.json();
  }

  // The tag endpoint only finds published releases. Include drafts when
  // recovering an upload whose acknowledgement was lost.
  async function find(version) {
    nightlyParts(version);
    const name = tag(version);
    const published = await api(`releases/tags/${name}`, { missing: true });
    if (published) return owned(published, version);
    for (let page = 1; ; page++) {
      const list = await api(`releases?per_page=100&page=${page}`);
      const match = list.find((r) => r.tag_name === name);
      if (match) return owned(match, version);
      if (list.length < 100) return null;
    }
  }
  function owned(release, version) {
    if (
      !Number.isSafeInteger(release.id) ||
      release.tag_name !== tag(version) ||
      release.name !== title(version) ||
      !release.prerelease ||
      (!release.draft && !release.immutable)
    )
      throw Error("Unexpected Nightly release identity");
    return release;
  }

  let staged;
  let recovery;
  async function download(version, name, digest) {
    const key = buildKey(version, name);
    // Reuse the upload receipt or the immutable predecessor's inventory. Recheck
    // the complete server-side inventory at the publication boundary.
    if (!staged && !recovery) recovery = await find(version);
    const release = staged ?? recovery;
    if (release?.tag_name !== tag(version) || (!staged && release.draft))
      throw Error("Missing published recovery release");
    const asset = release?.assets.find((a) => a.name === name);
    if (!asset || asset.state !== "uploaded" || asset.digest !== `sha256:${digest}`)
      throw Error(`Nightly digest mismatch: ${key}`);
    // Only the API request receives credentials. Never forward them to the CDN.
    const signal = AbortSignal.timeout(600_000);
    let res = await transport(`https://api.github.com/repos/${repo}/releases/assets/${asset.id}`, {
      redirect: "manual",
      signal,
      headers: { authorization: `Bearer ${token}`, accept: "application/octet-stream" },
    });
    if (res.status === 302) {
      const url = new URL(res.headers.get("location"));
      if (url.origin !== "https://release-assets.githubusercontent.com")
        throw Error("Unexpected Nightly asset redirect");
      res = await transport(url.href, { redirect: "error", signal });
    }
    if (res.status !== 200) throw Error(`Nightly readback failed: ${key}`);
    const hash = createHash("sha256");
    const chunks = [];
    let length = 0;
    for await (const bytes of res.body) {
      length += bytes.length;
      hash.update(bytes);
      if (name === "manifest.json") {
        if (length > 512 * 1024) throw Error("Oversized Nightly manifest");
        chunks.push(bytes);
      }
    }
    if (length !== asset.size || hash.digest("hex") !== digest) throw Error(`Nightly digest mismatch: ${key}`);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
  }
  return {
    async readIndex() {
      const blob = await api(`${contents}?ref=main`, { missing: true });
      if (!blob) {
        const history = await api(`commits?sha=main&path=${indexKey}&per_page=1`);
        if (history.length) throw Error("Missing established Nightly index");
        return null;
      }
      if (blob.encoding !== "base64" || !/^[a-f0-9]{40}$/.test(blob.sha)) throw Error("Invalid Nightly index blob");
      return { tag: blob.sha, index: validateIndex(JSON.parse(Buffer.from(blob.content, "base64").toString())) };
    },
    async writeIndex(index, sha) {
      const content = Buffer.from(json(validateIndex(index))).toString("base64");
      return Boolean(
        await api(contents, {
          method: "PUT",
          conflict: true,
          data: { branch: "main", sha, content, message: `Update Nightly index ${index.sequence}` },
        }),
      );
    },
    async prepare(manifest) {
      const { version, sha } = manifest;
      staged =
        (await find(version)) ??
        owned(
          await api("releases", {
            method: "POST",
            data: {
              tag_name: tag(version),
              target_commitish: "main",
              name: title(version),
              draft: true,
              prerelease: true,
              make_latest: "false",
              body: `Development build. May be unstable. [Download stable Ramulus](https://ramulus.dev/download/).\n\n[Source revision ${sha}](https://github.com/ramulus-ai/ramulus/commit/${sha}) · [Nightly downloads](https://releases.ramulus.dev/nightly/)`,
            },
          }),
          version,
        );
    },
    async upload(key, path, digest) {
      const name = key.split("/").at(-1);
      const version = staged.tag_name.slice(1);
      if (key !== buildKey(version, name)) throw Error("Wrong Nightly upload target");
      const existing = staged.assets.find((a) => a.name === name);
      if (existing) {
        if (existing.digest !== `sha256:${digest}`) throw Error(`Conflicting Nightly asset: ${key}`);
        return;
      }
      if (!staged.draft) throw Error("Published Nightly is incomplete");
      const asset = await api(`releases/${staged.id}/assets?name=${encodeURIComponent(name)}`, {
        method: "POST",
        file: await openAsBlob(path),
      });
      if (asset.name !== name || asset.digest !== `sha256:${digest}`) throw Error(`Nightly upload mismatch: ${key}`);
      staged.assets.push(asset);
    },
    async verify(key, digest) {
      const [, , version, name] = key.split("/");
      if (key !== buildKey(version, name)) throw Error("Unexpected Nightly asset");
      return download(version, name, digest);
    },
    async publish(manifest, digest) {
      const { version } = manifest;
      const files = new Map(manifest.assets.map((a) => [a.name, a.sha256]));
      files.set("manifest.json", digest);
      const path = `releases/${staged.id}`;
      const check = (release) => {
        owned(release, version);
        if (
          release.assets.length !== files.size ||
          new Set(release.assets.map((a) => a.name)).size !== files.size ||
          release.assets.some(
            (a) => !files.has(a.name) || a.state !== "uploaded" || a.digest !== `sha256:${files.get(a.name)}`,
          )
        )
          throw Error("Unexpected Nightly asset set");
      };
      const current = await api(path);
      check(current);
      if (current.draft)
        await api(path, { method: "PATCH", data: { draft: false, prerelease: true, make_latest: "false" } });
      for (let i = 0; i < 10; i++) {
        const result = await api(path);
        if (!result.draft && result.immutable) {
          check(result);
          return;
        }
        await delay(2000);
      }
      throw Error("Nightly release has not been sealed");
    },
    async remove(prefix) {
      const version = prefix.split("/")[2];
      if (prefix !== `nightly/builds/${version}/`) throw Error("Unexpected Nightly prefix");
      const release = await find(version);
      if (release) await api(`releases/${release.id}`, { method: "DELETE" });
    },
  };
}
