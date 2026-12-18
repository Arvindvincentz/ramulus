import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, statfs, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NightlyManifestAsset } from "./nightly-updates.ts";

const BLOCK_SIZE = 2 * 1024 * 1024;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const BLOCK_NAME = /^([a-f0-9]{64})-(\d{1,16})-([a-f0-9]{64})\.part$/;

type Identity = Pick<NightlyManifestAsset, "url" | "size" | "sha256" | "sha512">;
type Block = { path: string; size: number; digest: string };

function digest(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

async function remove(path: string) {
  await unlink(path).catch(() => {});
}

export class NightlyPartial {
  private readonly directory: string;
  private readonly key: string;
  private readonly blocks: Block[] = [];
  private buffer: Buffer | undefined;
  private buffered = 0;
  private writable = true;
  private saved = 0;

  private constructor(directory: string, key: string) {
    this.directory = directory;
    this.key = key;
  }

  get bytes() {
    return this.saved;
  }

  static async open(directory: string, asset?: Identity): Promise<NightlyPartial | undefined> {
    try {
      if (asset) await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) return;
      const key = asset && digest(JSON.stringify([asset.url, asset.size, asset.sha256, asset.sha512]));
      const partial = key ? new NightlyPartial(directory, key) : undefined;
      const matches = (await readdir(directory)).map((name) => BLOCK_NAME.exec(name)).filter((match) => match !== null);
      matches.sort((left, right) => Number(left[2]) - Number(right[2]));
      for (const match of matches) {
        const path = join(directory, match[0]);
        if (asset && partial && match[1] === key && Number(match[2]) === partial.saved && match[3]) {
          const info = await lstat(path);
          if (
            info.isFile() &&
            info.nlink === 1 &&
            info.size > 0 &&
            info.size <= BLOCK_SIZE &&
            partial.saved + info.size < asset.size &&
            Date.now() - info.mtimeMs < MAX_AGE
          ) {
            partial.blocks.push({ path, size: info.size, digest: match[3] });
            partial.saved += info.size;
            continue;
          }
        }
        await remove(path);
      }
      if (partial && asset) {
        const disk = await statfs(directory);
        partial.writable = disk.bavail * disk.bsize > 2 * asset.size - partial.saved;
      }
      return partial;
    } catch {
      return undefined;
    }
  }

  async *restore() {
    let offset = 0;
    for (const [index, block] of this.blocks.entries()) {
      const info = await lstat(block.path).catch(() => null);
      const data =
        info?.isFile() && info.nlink === 1 && info.size === block.size
          ? await readFile(block.path).catch(() => null)
          : null;
      if (!data || data.length !== block.size || digest(data) !== block.digest) {
        this.saved = offset;
        for (const invalid of this.blocks.splice(index)) await remove(invalid.path);
        break;
      }
      offset += data.length;
      yield data;
    }
  }

  async append(data: Uint8Array) {
    if (!this.writable) return;
    this.buffer ??= Buffer.allocUnsafe(BLOCK_SIZE);
    let offset = 0;
    while (offset < data.length && this.writable) {
      const length = Math.min(BLOCK_SIZE - this.buffered, data.length - offset);
      this.buffer.set(data.subarray(offset, offset + length), this.buffered);
      this.buffered += length;
      offset += length;
      if (this.buffered === BLOCK_SIZE) await this.flush();
    }
  }

  async flush() {
    if (!this.buffer || !this.buffered || !this.writable) return;
    const data = this.buffer.subarray(0, this.buffered);
    const hash = digest(data);
    const path = join(this.directory, `${this.key}-${this.saved}-${hash}.part`);
    try {
      await writeFile(path, data, { flag: "wx", mode: 0o600 });
      this.blocks.push({ path, size: data.length, digest: hash });
      this.saved += data.length;
    } catch {
      this.writable = false;
    }
    this.buffered = 0;
  }

  async clear() {
    this.buffer = undefined;
    this.buffered = 0;
    this.saved = 0;
    for (const block of this.blocks.splice(0)) await remove(block.path);
  }
}
