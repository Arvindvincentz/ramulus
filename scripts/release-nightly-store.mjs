// Only the protected publisher uses the R2 S3 API. The download Worker has no
// mutation endpoint. File uploads are streamed by AWS CLI and read back to disk.
import { execFileSync } from "node:child_process";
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

export function r2Store(env = process.env, execute = execFileSync) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const bucket = env.NIGHTLY_BUCKET;
  if (
    !/^[a-f0-9]{32}$/.test(account || "") ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket || "") ||
    !env.AWS_ACCESS_KEY_ID ||
    !env.AWS_SECRET_ACCESS_KEY
  )
    throw new Error("Configure the dedicated Nightly R2 bucket and its credentials");
  const invoke = (operation, args) => {
    try {
      const stdout = execute(
        "aws",
        [
          "s3api",
          operation,
          "--region",
          "auto",
          "--endpoint-url",
          `https://${account}.r2.cloudflarestorage.com`,
          "--bucket",
          bucket,
          "--output",
          "json",
          ...args,
        ],
        {
          env: {
            ...env,
            AWS_PAGER: "",
            AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
            AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
          },
          timeout: 600_000,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      return stdout ? JSON.parse(stdout) : {};
    } catch (error) {
      if (/\(NoSuchKey\)/.test(error.stderr)) return null;
      if (/\((?:PreconditionFailed|ConditionalRequestConflict|412)\)/.test(error.stderr)) return false;
      throw new Error(`R2 ${operation} failed (${error.code ?? error.status ?? "unknown"})`);
    }
  };
  const put = (key, path, digest, tag) =>
    invoke("put-object", [
      "--key",
      key,
      "--body",
      path,
      "--metadata",
      `sha256=${digest}`,
      ...(tag ? ["--if-match", tag] : ["--if-none-match", "*"]),
    ]);
  const get = (key, path) => invoke("get-object", ["--key", key, path]);
  return {
    readIndex: () =>
      temporary(async (path) => {
        const result = get(indexKey, path);
        if (result === null) return null;
        if (!result?.ETag) throw new Error("Could not read the Nightly index");
        return { tag: result.ETag, index: validateIndex(JSON.parse(await readFile(path, "utf8"))) };
      }),
    writeIndex: (index, tag) =>
      temporary(async (path) => {
        const data = json(validateIndex(index));
        await writeFile(path, data);
        return Boolean(put(indexKey, path, sha256(data), tag));
      }),
    async upload(key, path, digest) {
      // A failed precondition is a retry only if the full readback agrees.
      put(key, path, digest);
    },
    verify: (key, digest) =>
      temporary(async (path) => {
        const result = get(key, path);
        if (result?.Metadata?.sha256 !== digest || (await fingerprint(path)).sha256 !== digest)
          throw new Error(`R2 digest mismatch: ${key}`);
        if (key.endsWith("/manifest.json")) return JSON.parse(await readFile(path, "utf8"));
      }),
    async remove(prefix) {
      const objects = invoke("list-objects-v2", ["--prefix", prefix]);
      if (!objects) throw new Error("Cannot list expired build");
      for (const { Key } of objects.Contents ?? []) {
        if (!Key.startsWith(prefix)) throw new Error("Unexpected R2 prefix");
        invoke("delete-object", ["--key", Key]);
      }
    },
  };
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
