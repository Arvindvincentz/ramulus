// Producers close every track before atomically publishing <take>.ready.json.
// Only the Inbox top level is scanned. Source files and markers remain producer-owned.
import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const INBOX = "Video Studio/Inbox";
const MAX_ENTRIES = 4096;
const MAX_MARKERS = 128;
const MAX_PROJECTS = 32;
const MAX_MANIFEST = 16 * 1024;
const MAX_TRACK = 4 * 1024 ** 3;
const MAX_BATCH = 2 * MAX_TRACK;
const tracks = ["screen", "mic", "camera", "system"] as const;
const video = z
  .string()
  .max(1024)
  .regex(/\.(mp4|mov|m4v|webm|mkv)$/i);
const audio = z
  .string()
  .max(1024)
  .regex(/\.(wav|m4a|mp3|webm|aac|flac|ogg)$/i);
const manifest = z.strictObject({
  screen: video,
  mic: audio.optional(),
  camera: video.optional(),
  system: audio.optional(),
  title: z.string().trim().min(1).max(200).optional(),
});

type Input = { screen: string; mic?: string; camera?: string; system?: string; title?: string };
type Snapshot = { path: string; relative: string; stat: BigIntStats };

class Pending extends Error {}

function checkName(name: string) {
  const parts = name.split("/");
  if (
    parts.length > 8 ||
    parts.some(
      (part) =>
        !part ||
        part.startsWith(".") ||
        part.endsWith(".") ||
        part !== part.trim() ||
        /[\\:]/.test(part) ||
        /\p{Cc}/u.test(part) ||
        /^(?:cache|outputs?|exports?|renders?|temp|tmp|node_modules)$/i.test(part) ||
        /(?:^|[._-])(?:part|partial|tmp|incomplete|download|crdownload)(?:[._-]|$)/i.test(part),
    ) ||
    /(?:^|\/)(?:preview|master|proxy|render|output|thumbnail)\.[^.]+$/i.test(name)
  )
    throw new Error("Invalid Studio inbox path");
}

async function checkedDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
    throw new Error("Invalid Studio inbox directory");
}

// Reject links at every depth, including links with destinations inside the Inbox.
// Pin each read to the regular file that was inspected before opening it.
async function snapshot(root: string, relative: string): Promise<Snapshot> {
  const parts = relative.split("/");
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    await checkedDirectory(path);
  }
  path = join(root, relative);
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (await realpath(path)) !== path) throw new Error("Invalid Studio source");
  if (!stat.size) throw new Pending();
  return { path, relative, stat };
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  if (
    before.ino !== after.ino ||
    before.dev !== after.dev ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  )
    throw new Pending();
}

async function readSource(source: Snapshot, asManifest: boolean): Promise<string> {
  const size = Number(source.stat.size);
  if (size > (asManifest ? MAX_MANIFEST : MAX_TRACK)) throw new Error("Studio source too large");
  const file = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    unchanged(source.stat, await file.stat({ bigint: true }));
    const buf = Buffer.alloc(Math.min(size, 1024 * 1024));
    const hash = createHash("sha256");
    let offset = 0;
    while (offset < size) {
      const start = asManifest ? offset : 0;
      const { bytesRead } = await file.read(buf, start, Math.min(buf.length - start, size - offset), offset);
      if (!bytesRead) throw new Pending();
      if (!asManifest) hash.update(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    unchanged(source.stat, await file.stat({ bigint: true }));
    return asManifest ? new TextDecoder("utf8", { fatal: true }).decode(buf) : hash.digest("hex");
  } finally {
    await file.close();
  }
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** The Host owns durable idempotence across scans. An empty returned ID means already accepted. */
export async function scanStudioInbox(
  root: string,
  accept: (input: Input, key: string) => Promise<string>,
): Promise<{ projects: string[]; skipped: number; failed: number }> {
  const report = { projects: [] as string[], skipped: 0, failed: 0 };
  const seen = new Set<string>();
  const markers: string[] = [];
  let base: string;
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error("Invalid workspace");
    base = await realpath(root);
    await checkedDirectory(join(base, "Video Studio"));
    const inbox = join(base, INBOX);
    await checkedDirectory(inbox);
    const dir = await opendir(inbox);
    let count = 0;
    for await (const entry of dir) {
      if (++count > MAX_ENTRIES) {
        report.skipped++;
        break;
      }
      if (!entry.name.endsWith(".ready.json") || entry.name.startsWith(".")) continue;
      if (markers.length >= MAX_MARKERS) {
        report.skipped++;
        continue;
      }
      markers.push(entry.name);
    }
  } catch (error) {
    if (!missing(error)) report.failed++;
    return report;
  }

  const digests = new Map<string, { stat: BigIntStats; digest: string }>();
  let remaining = MAX_BATCH;
  let attempts = 0;
  for (const name of markers.sort()) {
    if (attempts >= MAX_PROJECTS) {
      report.skipped++;
      continue;
    }
    let input: Input;
    let key: string;
    try {
      checkName(name);
      const marker = await snapshot(base, `${INBOX}/${name}`);
      const sources = [marker];
      const parsed = manifest.parse(JSON.parse(await readSource(marker, true)));
      input = { screen: parsed.screen, ...(parsed.title ? { title: parsed.title } : {}) };
      const hash = createHash("sha256").update("studio-inbox-v1\0");
      for (const track of tracks) {
        const sourceName = parsed[track];
        if (!sourceName) continue;
        checkName(sourceName);
        const relative = `${INBOX}/${sourceName}`;
        const source = await snapshot(base, relative);
        if (source.stat.mtimeNs > marker.stat.mtimeNs) throw new Pending();
        const bytes = Number(source.stat.size);
        if (bytes > MAX_TRACK) throw new Error("Studio track too large");
        let cached = digests.get(relative);
        if (cached) {
          unchanged(cached.stat, source.stat);
        } else {
          if (bytes > remaining) throw new Pending();
          remaining -= bytes;
          cached = { stat: source.stat, digest: await readSource(source, false) };
          digests.set(relative, cached);
        }
        sources.push(source);
        input[track] = relative;
        hash.update(JSON.stringify([track, relative, cached.digest]));
      }
      key = hash.digest("hex");
      if (seen.has(key)) throw new Pending();
      // Earlier tracks may have changed while hashing a much larger file.
      for (const source of sources) {
        unchanged(source.stat, (await snapshot(base, source.relative)).stat);
      }
    } catch (error) {
      if (error instanceof Pending || missing(error)) report.skipped++;
      else report.failed++;
      continue;
    }
    seen.add(key);
    attempts++;
    try {
      const id = await accept(input, key);
      if (id) report.projects.push(id);
      else {
        // An earlier scan may have committed this key. Leave capacity for new projects.
        attempts--;
        report.skipped++;
      }
    } catch {
      report.failed++;
    }
  }
  return report;
}
