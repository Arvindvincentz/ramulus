import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { indexKey, validateIndex } from "../infra/releases-worker/nightly.mjs";

export const json = (data) => `${JSON.stringify(data, null, 2)}\n`;
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
export async function fingerprint(file) {
  const a = createHash("sha256");
  const b = createHash("sha512");
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    size += chunk.length;
    a.update(chunk);
    b.update(chunk);
  }
  return { size, sha256: a.digest("hex"), sha512: b.digest("base64") };
}

async function temporary(operation, root = tmpdir()) {
  const directory = await mkdtemp(join(root, "nightly-"));
  try {
    return await operation(join(directory, "object"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// A file-backed, offline rehearsal uses the same publication state machine. The
// directory is private to the rehearsal and never doubles as an installer home.
export async function localStore(directory) {
  const indexPath = join(directory, indexKey);
  const lock = `${indexPath}.lock`;
  await mkdir(dirname(indexPath), { recursive: true });
  async function readIndex() {
    try {
      const body = await readFile(indexPath);
      return { tag: sha256(body), index: validateIndex(JSON.parse(body.toString())) };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  return {
    readIndex,
    async writeIndex(index, tag) {
      try {
        await mkdir(lock);
      } catch (error) {
        if (error.code === "EEXIST") return false;
        throw error;
      }
      try {
        if ((await readIndex())?.tag !== tag) return false;
        await writeFile(join(lock, "index"), json(validateIndex(index)));
        await rename(join(lock, "index"), indexPath);
        return true;
      } finally {
        await rm(lock, { recursive: true, force: true });
      }
    },
    async upload(key, path) {
      const output = join(directory, key);
      await mkdir(dirname(output), { recursive: true });
      await temporary(async (file) => {
        await copyFile(path, file);
        try {
          await link(file, output);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
      }, directory);
    },
    async verify(key, digest) {
      if ((await fingerprint(join(directory, key))).sha256 !== digest) throw new Error(`Local digest mismatch: ${key}`);
      if (key.endsWith("/manifest.json")) return JSON.parse(await readFile(join(directory, key), "utf8"));
    },
    async remove(prefix) {
      await rm(join(directory, prefix), { recursive: true, force: true });
    },
  };
}
