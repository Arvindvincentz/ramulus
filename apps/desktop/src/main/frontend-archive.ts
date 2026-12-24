// Shared by the release builder and Electron. Android reads the same framed, gzip-compressed files.
// Never accept a path, interpreter or download origin from an unsigned source.
import { createHash, createPublicKey, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";

export const MAX_ARCHIVE = 24 * 1024 * 1024;
export const MAX_CONTENT = 96 * 1024 * 1024;
export const MAX_INDEX = 1024 * 1024;
export const MAX_FILE = 24 * 1024 * 1024;
export type Target = "desktop" | "android";
export type Channel = "stable" | "beta" | "nightly";
export interface Identity {
  target: Target;
  channel: Channel;
  shell: string;
}
export interface Pointer extends Identity {
  protocol: 1;
  sequence: number;
  commit: string;
  issued: number;
  expires: number;
  percent: number;
  digest: string | null;
  bytes: number;
  index: string | null;
}
export interface Envelope {
  payload: string;
  signature: string;
}
export type FileRow = [string, number, string, boolean];
export const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const hex = /^[a-f0-9]{64}$/;
export function validName(name: string) {
  return (
    name.length <= 240 &&
    /^(?:index\.html|(?:assets\/|legal\/)?[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|mjs|css|json|wasm|bcmap|pfb|woff2?|ttf|otf|png|jpg|jpeg|webp|avif|gif|ico|svg|md|txt)|legal\/LICENSE)$/.test(
      name,
    ) &&
    !/(?:^|\/)(?:aux|prn|con|nul|com\d|lpt\d)\./i.test(name)
  );
}

export function validateIdentity({ target, channel, shell }: Identity) {
  const match = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-(nightly|beta)\.\d{1,9})?$/.exec(shell);
  if (!match || (match[1] ?? "stable") !== channel || !["desktop", "android"].includes(target))
    throw Error("Invalid frontend identity");
}

export function authenticate(input: unknown, key: string, expected: Identity): Pointer {
  validateIdentity(expected);
  const { payload, signature } = input as Envelope;
  if (
    !key ||
    typeof payload !== "string" ||
    payload.length > 2048 ||
    typeof signature !== "string" ||
    signature.length > 128
  )
    throw Error("Malformed frontend release");
  const pin = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
  if (
    pin.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
    !verify("sha256", Buffer.from(payload), pin, Buffer.from(signature, "base64"))
  )
    throw Error("Invalid frontend signature");
  const p = JSON.parse(payload) as Pointer;
  if (
    p.protocol !== 1 ||
    p.target !== expected.target ||
    p.shell !== expected.shell ||
    p.channel !== expected.channel ||
    !Number.isSafeInteger(p.sequence) ||
    p.sequence < 1 ||
    !Number.isSafeInteger(p.issued) ||
    p.issued <= 0 ||
    !Number.isSafeInteger(p.expires) ||
    p.expires <= p.issued ||
    p.expires - p.issued > 30 * 86400000 ||
    !Number.isInteger(p.percent) ||
    p.percent < 0 ||
    p.percent > 100 ||
    typeof p.commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(p.commit) ||
    (p.digest === null
      ? p.bytes !== 0 || p.index !== null
      : typeof p.digest !== "string" ||
        !hex.test(p.digest) ||
        typeof p.index !== "string" ||
        !hex.test(p.index) ||
        !Number.isSafeInteger(p.bytes) ||
        p.bytes <= 0 ||
        p.bytes > MAX_ARCHIVE)
  )
    throw Error("Incompatible frontend release");
  return p;
}

export function unpack(p: Pointer, archive: Buffer, bundled: (path: string) => Buffer) {
  if (archive.length !== p.bytes || digest(archive) !== p.digest) throw Error("Frontend archive changed");
  const body = gunzipSync(archive, { maxOutputLength: MAX_CONTENT + MAX_INDEX + 4 });
  const size = body.readUInt32BE(0);
  const header = body.subarray(4, 4 + size);
  if (size > MAX_INDEX || header.length !== size || digest(header) !== p.index)
    throw Error("Invalid frontend file index");
  const rows: FileRow[] = JSON.parse(header.toString("utf8"));
  if (!Array.isArray(rows) || rows.length > 2048) throw Error("Invalid frontend file count");
  const names = new Set<string>();
  const files = new Map<string, Buffer>();
  let offset = 4 + size,
    total = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 4) throw Error("Invalid frontend entry");
    const [name, length, hash, reuse] = row;
    if (
      typeof name !== "string" ||
      !validName(name) ||
      names.has(name.toLowerCase()) ||
      typeof reuse !== "boolean" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > MAX_FILE ||
      total + length > MAX_CONTENT
    )
      throw Error("Unsafe frontend entry");
    total += length;
    names.add(name.toLowerCase());
    const data = reuse ? bundled(name) : body.subarray(offset, offset + length);
    if (!reuse) offset += length;
    if (data.length !== length || digest(data) !== hash) throw Error("Frontend file mismatch");
    files.set(name, data);
  }
  if (offset !== body.length || !files.get("index.html")?.length) throw Error("Incomplete frontend archive");
  return files;
}
