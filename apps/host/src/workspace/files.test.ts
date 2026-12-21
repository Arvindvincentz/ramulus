// @vitest-environment node
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { getRequestListener } from "@hono/node-server";
import { createHostClient } from "@ramulus/client";
import {
  type AttachmentRef,
  binaryFileStreamMaxBytes,
  deviceProofPayload,
  HostAccessRoutes,
  type HostInvitation,
  type MediaStreamTicket,
  type RedeemInvite,
  Routes,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "../application/commands.ts";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import {
  createEntry,
  deleteEntry,
  FileAccessError,
  inspectRasterHeader,
  listDir,
  openPreviewRange,
  readImageThumbnail,
  readText,
  renameEntry,
  resolveThumbnailTargetEdge,
  writeText,
} from "./files.ts";
import { MediaStreamTicketService, parseByteRange } from "./media-stream.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function makeRoot() {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-files-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "repo");
  mkdirSync(root);
  return { dir, root };
}

describe("workspace file mutations", () => {
  it("reads content with deterministic version, saves atomically, and rejects stale expectedVersion with 409", async () => {
    const { root } = makeRoot();
    writeFileSync(join(root, "notes.md"), "# Initial\n");

    const loaded = await readText(root, "notes.md");
    expect(loaded.text).toBe("# Initial\n");
    expect(loaded.version).toMatch(/^sha256:/);

    const saved = await writeText(root, "notes.md", "# Updated\n", loaded.version);
    expect(saved.text).toBe("# Updated\n");
    expect(saved.version).not.toBe(loaded.version);
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("# Updated\n");

    // External edit on disk invalidates previous expectedVersion.
    writeFileSync(join(root, "notes.md"), "# External agent edit\n");
    let caught: unknown = null;
    try {
      await writeText(root, "notes.md", "# Stale client edit\n", saved.version);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FileAccessError);
    const conflict = caught as FileAccessError;
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe("file_conflict");
    expect(conflict.current?.text).toBe("# External agent edit\n");
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("# External agent edit\n");

    // Force overwrite without expectedVersion succeeds.
    const forced = await writeText(root, "notes.md", "# Force saved\n");
    expect(forced.text).toBe("# Force saved\n");
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("# Force saved\n");
  });

  it("creates, renames, and deletes files and directories while blocking .git and escapes", async () => {
    const { dir, root } = makeRoot();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");

    const createdDir = await createEntry(root, "docs/guides", "dir");
    expect(createdDir.entry).toEqual({ name: "guides", path: "docs/guides", kind: "dir", size: null });

    const createdFile = await createEntry(root, "docs/guides/intro.md", "file", "# Intro\n");
    expect(createdFile.entry.kind).toBe("file");
    expect(createdFile.content?.text).toBe("# Intro\n");

    // Duplicate creation fails with 409.
    await expect(createEntry(root, "docs/guides/intro.md", "file", "dup")).rejects.toMatchObject({
      status: 409,
      code: "already_exists",
    });

    // Rename file & move folder.
    const renamed = await renameEntry(root, "docs/guides/intro.md", "docs/guides/overview.md");
    expect(renamed).toEqual({ from: "docs/guides/intro.md", to: "docs/guides/overview.md", kind: "file" });
    expect((await readText(root, "docs/guides/overview.md")).text).toBe("# Intro\n");

    // Cannot move a directory into itself.
    await expect(renameEntry(root, "docs/guides", "docs/guides/nested")).rejects.toMatchObject({ status: 400 });

    // Protected .git and parent escapes are rejected.
    await expect(writeText(root, ".git/HEAD", "bad")).rejects.toMatchObject({ status: 403 });
    await expect(createEntry(root, "../escape.txt", "file", "no")).rejects.toMatchObject({ status: 400 });
    await expect(deleteEntry(root, ".git")).rejects.toMatchObject({ status: 403 });

    // Symlink escaping workspace cannot be written through.
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "secret");
    if (process.platform !== "win32") {
      symlinkSync(outside, join(root, "ext-link.txt"));
      await expect(writeText(root, "ext-link.txt", "pwn")).rejects.toMatchObject({ status: 403 });
      // In-workspace symlink to regular file: deleting symlink removes only link, not target.
      symlinkSync("overview.md", join(root, "docs/guides/alias.md"));
      await deleteEntry(root, "docs/guides/alias.md");
      expect(existsSync(join(root, "docs/guides/overview.md"))).toBe(true);
    }

    // Delete file and folder.
    await deleteEntry(root, "docs/guides/overview.md");
    expect(await listDir(root, "docs/guides")).toEqual([]);
    await deleteEntry(root, "docs");
    expect(existsSync(join(root, "docs"))).toBe(false);
  });

  it("enforces device write capabilities on Host HTTP file mutation routes", async () => {
    const home = mkdtempSync(join(tmpdir(), "ramulus-file-http-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const allowed = join(home, "allowed");
    mkdirSync(allowed);
    writeFileSync(join(allowed, "app.ts"), "export const x = 1;\n");

    const cfg: HostConfig = {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "File HTTP Host",
    };
    const host = createHost(cfg, { adapters: [], routes: [{ kind: "lan", origin: "https://host.invalid" }] });
    const server = createServer(getRequestListener(createApp(host).fetch, { overrideGlobalObjects: false }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP listener");
    const url = `http://127.0.0.1:${addr.port}`;
    cleanup.push(async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
      await host.close();
    });

    const add = await executeCommand(host, {
      type: "workspace.add",
      commandId: "ws-file-http-01",
      path: allowed,
      projectId: null,
      name: "Allowed",
    });
    const wsId = add.result?.workspaceId as string;
    const opHeaders = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };

    // Operator can read, create, write, rename, delete over HTTP.
    const created = await fetch(`${url}/api/workspaces/${wsId}/files/create`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ path: "hello.txt", kind: "file", text: "hi" }),
    });
    expect(created.status).toBe(200);
    const createdJson = (await created.json()) as { content: { version: string } };

    const updated = await fetch(`${url}/api/workspaces/${wsId}/file`, {
      method: "PUT",
      headers: opHeaders,
      body: JSON.stringify({ path: "hello.txt", text: "hi2", expectedVersion: createdJson.content.version }),
    });
    expect(updated.status).toBe(200);

    // Issue a read-only device grant and verify writes are rejected with 403.
    const hostOp = { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" };
    const invRes = await fetch(url + HostAccessRoutes.invitations, {
      method: "POST",
      headers: hostOp,
      body: JSON.stringify({ scope: "selected_workspaces", workspaceIds: [wsId], capabilities: ["read"] }),
    });
    const invite = (await invRes.json()) as HostInvitation;
    const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    if (!("publicKey" in key)) throw new Error("Expected key pair");
    const payload = {
      id: invite.id,
      code: invite.code,
      name: "Read-only tablet",
      deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
      devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
    };
    const redeem: RedeemInvite = {
      ...payload,
      proof: Buffer.from(
        await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, payload)),
      ).toString("base64url"),
    };
    expect(
      (
        await fetch(url + HostAccessRoutes.redeem, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(redeem),
        })
      ).status,
    ).toBe(200);

    const roHeaders = {
      "content-type": "application/json",
      authorization: `Ramulus-Device ${redeem.deviceToken}`,
      "x-ramulus-host": invite.hostId,
      "x-ramulus-epoch": invite.dataEpoch,
    };
    expect((await fetch(`${url}/api/workspaces/${wsId}/file?path=hello.txt`, { headers: roHeaders })).status).toBe(200);
    expect(
      (
        await fetch(`${url}/api/workspaces/${wsId}/file`, {
          method: "PUT",
          headers: roHeaders,
          body: JSON.stringify({ path: "hello.txt", text: "nope" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${url}/api/workspaces/${wsId}/files/create`, {
          method: "POST",
          headers: roHeaders,
          body: JSON.stringify({ path: "x.txt", kind: "file" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${url}/api/workspaces/${wsId}/file?path=hello.txt`, {
          method: "DELETE",
          headers: roHeaders,
        })
      ).status,
    ).toBe(403);
  });
});

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  let crc = 0xffffffff;
  for (let i = 0; i < crcInput.byteLength; i++) {
    crc ^= crcInput[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Builds a valid RGB PNG > 180 KiB (pseudo-random pixel bands so DEFLATE stays above the thumbnail threshold). */
function makeLargePng(width = 768, height = 384): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const p = rowOffset + 1 + x * 3;
      raw[p] = (seed >>> 16) & 0xff;
      raw[p + 1] = ((seed >>> 8) + x) & 0xff;
      raw[p + 2] = (seed + y) & 0xff;
    }
  }
  const idat = deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

async function readStreamText(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return "";
  return new Response(stream).text();
}

describe("HTTP Range 206, thumbnails, and signed media streaming", () => {
  it("parses RFC 9110 single byte ranges and rejects invalid or multi-range headers", () => {
    expect(parseByteRange("bytes=0-1023", 5000)).toEqual({ ok: true, start: 0, end: 1023 });
    expect(parseByteRange("bytes=0-99999", 5000)).toEqual({ ok: true, start: 0, end: 4999 });
    expect(parseByteRange("bytes=1024-", 5000)).toEqual({ ok: true, start: 1024, end: 4999 });
    expect(parseByteRange("bytes=-512", 5000)).toEqual({ ok: true, start: 4488, end: 4999 });
    expect(parseByteRange("bytes=-9999", 5000)).toEqual({ ok: true, start: 0, end: 4999 });
    expect(parseByteRange("bytes=5000-", 5000)).toEqual({ ok: false });
    expect(parseByteRange("bytes=10-5", 5000)).toEqual({ ok: false });
    expect(parseByteRange("bytes=-0", 5000)).toEqual({ ok: false });
    expect(parseByteRange("bytes=-", 5000)).toEqual({ ok: false });
    expect(parseByteRange("bytes=0-10, 20-30", 5000)).toEqual({ ok: false });
    expect(parseByteRange("bytes=0-0", 0)).toEqual({ ok: false });
    expect(parseByteRange("items=0-5", 5000)).toEqual({ ok: false });
    expect(parseByteRange(null, 5000)).toEqual({ ok: false });
  });

  it("supports 200, 206 (explicit/open/suffix), 416, 304 ETag, and symlink escape rejection in openPreviewRange", async () => {
    const { dir, root } = makeRoot();
    const content = "0123456789abcdef"; // 16 bytes
    writeFileSync(join(root, "clip.mp4"), content);
    const ac = new AbortController();

    const full = await openPreviewRange(root, "clip.mp4", ac.signal);
    expect(full.status).toBe(200);
    expect(full.size).toBe(16);
    expect(full.mime).toBe("video/mp4");
    expect(await readStreamText(full.body)).toBe(content);

    const head = await openPreviewRange(root, "clip.mp4", ac.signal, { headOnly: true });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.etag).toBe(full.etag);

    const explicit = await openPreviewRange(root, "clip.mp4", ac.signal, { rangeHeader: "bytes=2-5" });
    expect(explicit.status).toBe(206);
    if (explicit.status === 206) {
      expect(explicit.start).toBe(2);
      expect(explicit.end).toBe(5);
      expect(explicit.length).toBe(4);
      expect(await readStreamText(explicit.body)).toBe("2345");
    }

    const openEnded = await openPreviewRange(root, "clip.mp4", ac.signal, { rangeHeader: "bytes=10-" });
    expect(openEnded.status).toBe(206);
    if (openEnded.status === 206) {
      expect(openEnded.start).toBe(10);
      expect(openEnded.end).toBe(15);
      expect(await readStreamText(openEnded.body)).toBe("abcdef");
    }

    const suffix = await openPreviewRange(root, "clip.mp4", ac.signal, { rangeHeader: "bytes=-4" });
    expect(suffix.status).toBe(206);
    if (suffix.status === 206) {
      expect(suffix.start).toBe(12);
      expect(suffix.end).toBe(15);
      expect(await readStreamText(suffix.body)).toBe("cdef");
    }

    const oob = await openPreviewRange(root, "clip.mp4", ac.signal, { rangeHeader: "bytes=99-120" });
    expect(oob.status).toBe(416);
    expect(oob.body).toBeNull();

    const notModified = await openPreviewRange(root, "clip.mp4", ac.signal, { ifNoneMatch: full.etag });
    expect(notModified.status).toBe(304);
    expect(notModified.body).toBeNull();

    if (process.platform !== "win32") {
      const outside = join(dir, "secret.mp4");
      writeFileSync(outside, "top-secret");
      symlinkSync(outside, join(root, "escape.mp4"));
      await expect(openPreviewRange(root, "escape.mp4", ac.signal)).rejects.toMatchObject({ status: 403 });
    }
  });

  it("probes raster headers, preserves lossless PNG thumbnails, protects long screenshots, and skips small/already-fitting images", async () => {
    const { root } = makeRoot();
    const ac = new AbortController();
    writeFileSync(join(root, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    writeFileSync(join(root, "tiny.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(await readImageThumbnail(root, "icon.svg", ac.signal)).toBeNull();
    expect(await readImageThumbnail(root, "tiny.png", ac.signal)).toBeNull();

    // Pure-Node header probe & aspect-ratio-safe target edge computation.
    const largePng = makeLargePng(768, 384);
    expect(largePng.byteLength).toBeGreaterThan(512 * 1024);
    expect(inspectRasterHeader(largePng, "image/png")).toEqual({ width: 768, height: 384, hasAlpha: false });
    expect(resolveThumbnailTargetEdge({ width: 768, height: 384, hasAlpha: false }, 1280)).toBeNull();
    expect(resolveThumbnailTargetEdge({ width: 2560, height: 1440, hasAlpha: false }, 1280)).toBe(1280);
    // Tall screenshot (1000x3600, aspect 3.6 >= 2.2) stays untouched when short axis <= 1280 and long axis <= 4096.
    expect(resolveThumbnailTargetEdge({ width: 1000, height: 3600, hasAlpha: true }, 1280)).toBeNull();
    // Very tall screenshot (2000x8000) keeps its short axis readable instead of crushing to 320px.
    expect(resolveThumbnailTargetEdge({ width: 2000, height: 8000, hasAlpha: true }, 1280)).toBe(4096);

    writeFileSync(join(root, "photo.png"), largePng);

    // Already fits within maxEdge=1280 -> returns null so original bytes are served untouched.
    expect(await readImageThumbnail(root, "photo.png", ac.signal, 1280)).toBeNull();

    // Requesting smaller edge (320px) downscales PNG losslessly as PNG (never lossy JPEG) and caches ETag/bytes.
    const first = await readImageThumbnail(root, "photo.png", ac.signal, 320);
    expect(first).not.toBeNull();
    if (first) {
      expect(first.mime).toBe("image/png");
      expect(first.bytes[0]).toBe(0x89);
      expect(first.bytes[1]).toBe(0x50);
      expect(first.bytes[2]).toBe(0x4e);
      expect(first.bytes[3]).toBe(0x47);
      expect(first.bytes.byteLength).toBeLessThan(largePng.byteLength);
      const cached = await readImageThumbnail(root, "photo.png", ac.signal, 320);
      expect(cached?.etag).toBe(first.etag);
      expect(cached?.bytes).toBe(first.bytes);
    }
  });

  it("enforces MediaStreamTicketService TTL, grant revocation, Range 206, live containment, and security headers", async () => {
    const { dir, root } = makeRoot();
    const videoBytes = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"; // 32 bytes
    writeFileSync(join(root, "movie.mp4"), videoBytes);
    writeFileSync(join(root, "vector.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const attachmentPath = join(dir, "att-clip.webm");
    writeFileSync(attachmentPath, "0123456789abcdefghij"); // 20 bytes

    let now = 1_000_000;
    const svc = new MediaStreamTicketService({
      now: () => now,
      idleTtlMs: 10_000,
      maxTtlMs: 25_000,
    });
    const ac = new AbortController();

    // Unsafe HTML MIME must never be minted.
    expect(() =>
      svc.issueAttachmentTicket({
        absPath: attachmentPath,
        mime: "text/html",
        etag: '"bad"',
        size: 10,
        grantId: null,
      }),
    ).toThrow(FileAccessError);

    const wsTicket = svc.issueWorkspaceTicket({
      root,
      rel: "movie.mp4",
      mime: "video/mp4",
      maxBytes: binaryFileStreamMaxBytes("video"),
      size: videoBytes.length,
      etag: '"v-movie"',
      grantId: "grant-a",
    });
    const svgTicket = svc.issueWorkspaceTicket({
      root,
      rel: "vector.svg",
      mime: "image/svg+xml",
      maxBytes: binaryFileStreamMaxBytes("image"),
      size: 40,
      etag: '"v-svg"',
      grantId: null,
    });
    const attTicket = svc.issueAttachmentTicket({
      absPath: attachmentPath,
      mime: "video/webm",
      etag: '"att-1"',
      size: 20,
      grantId: "grant-a",
    });

    // Reject non-GET/HEAD and unknown tickets.
    expect((await svc.serveRequest(wsTicket.ticket, "POST", null, null, ac.signal)).status).toBe(405);
    expect((await svc.serveRequest("unknown-ticket", "GET", null, null, ac.signal)).status).toBe(404);

    // Workspace Range 206 + security headers.
    const r206 = await svc.serveRequest(wsTicket.ticket, "GET", "bytes=4-11", null, ac.signal);
    expect(r206.status).toBe(206);
    expect(r206.headers["content-type"]).toBe("video/mp4");
    expect(r206.headers["content-range"]).toBe("bytes 4-11/32");
    expect(r206.headers["content-length"]).toBe("8");
    expect(r206.headers["accept-ranges"]).toBe("bytes");
    expect(r206.headers["x-content-type-options"]).toBe("nosniff");
    expect(r206.headers["referrer-policy"]).toBe("no-referrer");
    expect(r206.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(r206.headers["access-control-allow-origin"]).toBe("*");
    expect(r206.headers["content-security-policy"]).toBe(
      "default-src 'none'; media-src 'self'; img-src 'self'; sandbox",
    );
    expect(r206.headers["cache-control"]).toBe("private, no-cache");
    expect(await readStreamText(r206.body)).toBe("EFGHIJKL");

    // 416 out of bounds.
    const r416 = await svc.serveRequest(wsTicket.ticket, "GET", "bytes=100-200", null, ac.signal);
    expect(r416.status).toBe(416);
    expect(r416.headers["content-range"]).toBe("bytes */32");

    // SVG stays image/svg+xml with strict sandbox CSP.
    const rSvg = await svc.serveRequest(svgTicket.ticket, "GET", null, null, ac.signal);
    expect(rSvg.status).toBe(200);
    expect(rSvg.headers["content-type"]).toBe("image/svg+xml");
    expect(rSvg.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    await readStreamText(rSvg.body);

    // Attachment Range 206 + 304 ETag.
    const a206 = await svc.serveRequest(attTicket.ticket, "GET", "bytes=-5", null, ac.signal);
    expect(a206.status).toBe(206);
    expect(a206.headers["content-range"]).toBe("bytes 15-19/20");
    expect(await readStreamText(a206.body)).toBe("fghij");
    const a304 = await svc.serveRequest(attTicket.ticket, "GET", null, '"att-1"', ac.signal);
    expect(a304.status).toBe(304);

    // Revoking grant-a immediately invalidates both workspace & attachment tickets for grant-a, leaving local svgTicket intact.
    expect(svc.revokeGrant("grant-a")).toBe(2);
    expect((await svc.serveRequest(wsTicket.ticket, "GET", null, null, ac.signal)).status).toBe(404);
    expect((await svc.serveRequest(attTicket.ticket, "GET", null, null, ac.signal)).status).toBe(404);
    const svgStillOk = await svc.serveRequest(svgTicket.ticket, "HEAD", null, null, ac.signal);
    expect(svgStillOk.status).toBe(200);

    // Sliding TTL extends up to maxTtlMs and expires after maxTtlMs.
    now += 8_000; // t = 1_008_000 (within 10s idle) -> slides expiresAt to 1_018_000
    expect((await svc.serveRequest(svgTicket.ticket, "HEAD", null, null, ac.signal)).status).toBe(200);
    now += 8_000; // t = 1_016_000 (within slid 1_018_000) -> slides capped at maxExpiresAt 1_025_000
    expect((await svc.serveRequest(svgTicket.ticket, "HEAD", null, null, ac.signal)).status).toBe(200);
    now += 9_500; // t = 1_025_500 (past maxExpiresAt) -> expired 404
    expect((await svc.serveRequest(svgTicket.ticket, "HEAD", null, null, ac.signal)).status).toBe(404);

    // Live symlink containment re-validated on every request.
    if (process.platform !== "win32") {
      const liveTicket = svc.issueWorkspaceTicket({
        root,
        rel: "movie.mp4",
        mime: "video/mp4",
        maxBytes: binaryFileStreamMaxBytes("video"),
        size: videoBytes.length,
        etag: '"v-movie"',
        grantId: null,
      });
      const outside = join(dir, "stolen.mp4");
      writeFileSync(outside, "stolen");
      unlinkSync(join(root, "movie.mp4"));
      symlinkSync(outside, join(root, "movie.mp4"));
      expect((await svc.serveRequest(liveTicket.ticket, "GET", null, null, ac.signal)).status).toBe(403);
    }
  });

  it("serves Range 206, thumbnails, signed /media-stream/:ticket, and grant revocation over Host HTTP routes", async () => {
    const home = mkdtempSync(join(tmpdir(), "ramulus-media-http-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const wsDir = join(home, "workspace");
    mkdirSync(wsDir);
    const clipPayload = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"; // 36 bytes
    writeFileSync(join(wsDir, "demo.mp4"), clipPayload);
    const largePng = makeLargePng(768, 384);
    writeFileSync(join(wsDir, "hero.png"), largePng);

    const cfg: HostConfig = {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Media HTTP Host",
    };
    const host = createHost(cfg, { adapters: [], routes: [{ kind: "lan", origin: "https://host.invalid" }] });
    const app = createApp(host);
    const relayApp = createApp(host, { relay: true });
    const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP listener");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanup.push(async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
      await host.close();
    });

    const add = await executeCommand(host, {
      type: "workspace.add",
      commandId: "ws-media-http-01",
      path: wsDir,
      projectId: null,
      name: "Media WS",
    });
    const wsId = add.result?.workspaceId as string;
    const opHeaders = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
    const hostOp = { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" };

    // 1. /api/workspaces/:id/file-preview Range 206 & 416.
    const rangeRes = await fetch(`${baseUrl}${Routes.filePreview(wsId)}?path=demo.mp4`, {
      headers: { ...opHeaders, range: "bytes=10-19" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toBe("bytes 10-19/36");
    expect(rangeRes.headers.get("content-length")).toBe("10");
    expect(await rangeRes.text()).toBe("ABCDEFGHIJ");

    const oobRes = await fetch(`${baseUrl}${Routes.filePreview(wsId)}?path=demo.mp4`, {
      headers: { ...opHeaders, range: "bytes=99-120" },
    });
    expect(oobRes.status).toBe(416);
    expect(oobRes.headers.get("content-range")).toBe("bytes */36");

    // 2. /api/workspaces/:id/file-preview?variant=thumb preserves PNG format + 304 support.
    const thumbRes = await fetch(`${baseUrl}${Routes.filePreview(wsId)}?path=hero.png&variant=thumb&maxEdge=320`, {
      headers: opHeaders,
    });
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("x-ramulus-variant")).toBe("thumb");
    expect(thumbRes.headers.get("x-ramulus-mime")).toBe("image/png");
    const thumbBuf = new Uint8Array(await thumbRes.arrayBuffer());
    expect(thumbBuf[0]).toBe(0x89);
    expect(thumbBuf[1]).toBe(0x50);
    expect(thumbBuf.byteLength).toBeLessThan(largePng.byteLength);
    const thumbEtag = thumbRes.headers.get("etag")!;
    const thumb304 = await fetch(`${baseUrl}${Routes.filePreview(wsId)}?path=hero.png&variant=thumb&maxEdge=320`, {
      headers: { ...opHeaders, "if-none-match": thumbEtag },
    });
    expect(thumb304.status).toBe(304);

    // 3. POST /api/workspaces/:id/file-preview/ticket -> GET /media-stream/:ticket Range 206.
    const ticketRes = await fetch(`${baseUrl}${Routes.filePreviewTicket(wsId)}`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ path: "demo.mp4" }),
    });
    expect(ticketRes.status).toBe(200);
    const ticket = (await ticketRes.json()) as MediaStreamTicket;
    expect(ticket.path).toBe(`/media-stream/${ticket.ticket}`);
    expect(ticket.size).toBe(36);
    expect(ticket.mime).toBe("video/mp4");

    const stream206 = await fetch(`${baseUrl}${ticket.path}`, { headers: { range: "bytes=-6" } });
    expect(stream206.status).toBe(206);
    expect(stream206.headers.get("content-type")).toBe("video/mp4");
    expect(stream206.headers.get("content-range")).toBe("bytes 30-35/36");
    expect(stream206.headers.get("x-content-type-options")).toBe("nosniff");
    expect(stream206.headers.get("content-disposition")).toBeNull();
    expect(await stream206.text()).toBe("UVWXYZ");

    // ?download=1 forces RFC 5987 Content-Disposition attachment filename for cross-origin browser downloads.
    const streamDownload = await fetch(`${baseUrl}${ticket.path}?download=1`);
    expect(streamDownload.status).toBe(200);
    expect(streamDownload.headers.get("content-disposition")).toContain('attachment; filename="demo.mp4"');
    expect(streamDownload.headers.get("content-disposition")).toContain("filename*=UTF-8''demo.mp4");
    expect(await streamDownload.text()).toBe("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");

    // Relay app must reject /media-stream/:ticket with 404.
    expect((await relayApp.request(ticket.path)).status).toBe(404);

    // 4. Attachments Range 206 + POST /api/attachments/:id/stream-ticket + /media-stream/:ticket.
    const mp4Bytes = Buffer.from("0123456789abcdefghij");
    const uploadRes = await fetch(`${baseUrl}${Routes.workspaceAttachments(wsId)}`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({
        kind: "file",
        name: "clip.mp4",
        mime: "video/mp4",
        dataBase64: mp4Bytes.toString("base64"),
      }),
    });
    expect(uploadRes.status).toBe(201);
    const attRef = (await uploadRes.json()) as AttachmentRef;

    const attRange = await fetch(`${baseUrl}${Routes.attachment(attRef.id)}`, {
      headers: { ...opHeaders, range: "bytes=5-14" },
    });
    expect(attRange.status).toBe(206);
    expect(attRange.headers.get("accept-ranges")).toBe("bytes");
    expect(attRange.headers.get("content-range")).toBe("bytes 5-14/20");
    expect(await attRange.text()).toBe("56789abcde");

    const attTicketRes = await fetch(`${baseUrl}${Routes.attachmentStreamTicket(attRef.id)}`, {
      method: "POST",
      headers: opHeaders,
      body: "{}",
    });
    expect(attTicketRes.status).toBe(200);
    const attTicket = (await attTicketRes.json()) as MediaStreamTicket;
    const attStream = await fetch(`${baseUrl}${attTicket.path}`, { headers: { range: "bytes=0-3" } });
    expect(attStream.status).toBe(206);
    expect(attStream.headers.get("content-type")).toBe("video/mp4");
    expect(await attStream.text()).toBe("0123");

    const attDownload = await fetch(`${baseUrl}${attTicket.path}?download=1`);
    expect(attDownload.status).toBe(200);
    expect(attDownload.headers.get("content-disposition")).toContain('attachment; filename="clip.mp4"');
    expect(await attDownload.text()).toBe("0123456789abcdefghij");

    // 4b. Browser cookie session accepts multipart Companion avatar uploads (no false 400 "Request must be JSON")
    // and Companion artifact endpoint supports HEAD, Range 206, 416, and ?download=1 filename streaming.
    const primaryCompanionId = host.snapshot().primaryCompanionId!;
    const pairCodeRes = await fetch(`${baseUrl}${Routes.pairCodes}`, { method: "POST", headers: hostOp });
    expect(pairCodeRes.status).toBe(200);
    const { code: pairCode } = (await pairCodeRes.json()) as { code: string };
    const pairRes = await fetch(`${baseUrl}${Routes.pair}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl, "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ code: pairCode }),
    });
    expect(pairRes.status).toBe(200);
    const sessionCookie = pairRes.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    expect(sessionCookie.startsWith(`${host.auth.sessionCookieName}=`)).toBe(true);

    const avatarForm = new FormData();
    avatarForm.append("meta", JSON.stringify({ kind: "still", label: "Cookie Avatar" }));
    avatarForm.append("slot:idle", new Blob([new Uint8Array(largePng)], { type: "image/png" }), "idle.png");
    const avatarUploadRes = await fetch(`${baseUrl}/api/companions/${encodeURIComponent(primaryCompanionId)}/avatar`, {
      method: "POST",
      headers: { cookie: sessionCookie, origin: baseUrl, "sec-fetch-site": "same-origin" },
      body: avatarForm,
    });
    expect(avatarUploadRes.status).toBe(201);

    const companionInfo = host.companion.getCompanion(primaryCompanionId)!;
    const pdfArtifactBytes = Buffer.from("%PDF-1.7\n0123456789");
    mkdirSync(join(companionInfo.workspacePath, "outputs"), { recursive: true });
    writeFileSync(join(companionInfo.workspacePath, "outputs", "sample.pdf"), pdfArtifactBytes);
    const issuedCompanion = host.agentAccess.issueCompanionToken({
      companionId: primaryCompanionId,
      turnId: "cturn_range_test",
      role: "main",
      grantCap: "standard",
    });
    host.companion.publication.publish(
      {
        type: "companion.publish",
        commandId: "cmd_companion_art_range",
        companionId: primaryCompanionId,
        turnId: "cturn_range_test",
        opId: "op_companion_art_range",
        intent: "answer",
        text: "PDF report attached",
        artifacts: [{ path: "outputs/sample.pdf", name: "报告 sample.pdf", mime: "application/pdf" }],
        urgency: "normal",
      },
      issuedCompanion.principal,
    );
    const companionArtifact = host.repo.companionArtifacts(primaryCompanionId)[0]!;
    const artUrl = `${baseUrl}/api/companions/${encodeURIComponent(primaryCompanionId)}/artifacts/${encodeURIComponent(companionArtifact.artifactId)}`;
    const artHead = await fetch(artUrl, { method: "HEAD", headers: opHeaders });
    expect(artHead.status).toBe(200);
    expect(artHead.headers.get("accept-ranges")).toBe("bytes");
    expect(artHead.headers.get("content-length")).toBe(String(pdfArtifactBytes.byteLength));

    const artRange = await fetch(artUrl, { headers: { ...opHeaders, range: "bytes=0-7" } });
    expect(artRange.status).toBe(206);
    expect(await artRange.text()).toBe("%PDF-1.7");

    const art416 = await fetch(artUrl, { headers: { ...opHeaders, range: "bytes=999-1200" } });
    expect(art416.status).toBe(416);

    const artDl = await fetch(`${artUrl}?download=1`, { headers: opHeaders });
    expect(artDl.status).toBe(200);
    expect(artDl.headers.get("content-disposition")).toContain("filename*=UTF-8''");

    // Non-streamable text attachment must be rejected by default stream-ticket with 400,
    // while explicit download-only mode (`{ download: true }`) issues a sandboxed attachment download ticket.
    const txtUpload = await fetch(`${baseUrl}${Routes.workspaceAttachments(wsId)}`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({
        kind: "file",
        name: "需求说明 notes.txt",
        mime: "text/plain",
        dataBase64: Buffer.from("hello original attachment").toString("base64"),
      }),
    });
    expect(txtUpload.status).toBe(201);
    const txtRef = (await txtUpload.json()) as AttachmentRef;
    expect(
      (
        await fetch(`${baseUrl}${Routes.attachmentStreamTicket(txtRef.id)}`, {
          method: "POST",
          headers: opHeaders,
          body: "{}",
        })
      ).status,
    ).toBe(400);

    // Direct GET /api/attachments/:id?download=1 returns RFC 5987 UTF-8 Content-Disposition + sandbox CSP.
    const directAttDl = await fetch(`${baseUrl}${Routes.attachment(txtRef.id)}?download=1`, { headers: opHeaders });
    expect(directAttDl.status).toBe(200);
    expect(directAttDl.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect(directAttDl.headers.get("content-disposition")).toContain(encodeURIComponent("需求说明 notes.txt"));
    expect(directAttDl.headers.get("content-security-policy")).toContain("sandbox");
    expect(await directAttDl.text()).toBe("hello original attachment");

    // Download-only attachment stream-ticket streams arbitrary attachments with forced attachment disposition.
    const txtDlTicketRes = await fetch(`${baseUrl}${Routes.attachmentStreamTicket(txtRef.id)}`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ download: true }),
    });
    expect(txtDlTicketRes.status).toBe(200);
    const txtDlTicket = (await txtDlTicketRes.json()) as MediaStreamTicket;
    const txtStreamDl = await fetch(`${baseUrl}${txtDlTicket.path}`);
    expect(txtStreamDl.status).toBe(200);
    expect(txtStreamDl.headers.get("content-type")).toBe("application/octet-stream");
    expect(txtStreamDl.headers.get("content-disposition")).toContain(encodeURIComponent("需求说明 notes.txt"));
    expect(txtStreamDl.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(await txtStreamDl.text()).toBe("hello original attachment");

    // Download-only workspace file ticket allows arbitrary non-media workspace files (e.g. .txt) safely.
    writeFileSync(join(wsDir, "readme.txt"), "workspace download body");
    const wsDlTicketRes = await fetch(`${baseUrl}${Routes.filePreviewTicket(wsId)}`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ path: "readme.txt", download: true }),
    });
    expect(wsDlTicketRes.status).toBe(200);
    const wsDlTicket = (await wsDlTicketRes.json()) as MediaStreamTicket;
    const wsStreamDl = await fetch(`${baseUrl}${wsDlTicket.path}`);
    expect(wsStreamDl.status).toBe(200);
    expect(wsStreamDl.headers.get("content-disposition")).toContain('filename="readme.txt"');
    expect(wsStreamDl.headers.get("content-type")).toBe("application/octet-stream");
    expect(await wsStreamDl.text()).toBe("workspace download body");

    // Authenticated fallback when a direct ticket cannot be used (e.g. Relay).
    const archive = Buffer.from([80, 75, 3, 4, 0, 255]);
    writeFileSync(join(wsDir, "打包.zip"), archive);
    const archiveUrl = `${baseUrl}${Routes.filePreview(wsId)}?path=${encodeURIComponent("打包.zip")}`;
    expect((await fetch(archiveUrl, { headers: opHeaders })).status).toBe(400);
    const download = await fetch(`${archiveUrl}&download=1`, { headers: opHeaders });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(download.headers.get("content-disposition")).toContain(encodeURIComponent("打包.zip"));
    expect(download.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await download.arrayBuffer())).toEqual(archive);
    const client = createHostClient({ baseUrl, token: host.token });
    const original = await client.openFileDownload!(wsId, "打包.zip");
    expect(original.size).toBe(archive.byteLength);
    expect(Buffer.from(await new Response(original.body).arrayBuffer())).toEqual(archive);
    const changed = await client.openFileDownload!(wsId, "打包.zip");
    writeFileSync(join(wsDir, "打包.zip"), Buffer.from([0]));
    await expect(changed.body.getReader().read()).rejects.toThrow();
    const escaped = await fetch(`${baseUrl}${Routes.filePreview(wsId)}?path=../secret&download=1`, {
      headers: opHeaders,
    });
    expect(escaped.ok).toBe(false);

    // 5. Device grant revocation immediately revokes media tickets minted by that device.
    const invRes = await fetch(`${baseUrl}${HostAccessRoutes.invitations}`, {
      method: "POST",
      headers: hostOp,
      body: JSON.stringify({ scope: "selected_workspaces", workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(invRes.status).toBe(200);
    const invite = (await invRes.json()) as HostInvitation;
    const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    if (!("publicKey" in key)) throw new Error("Expected key pair");
    const payload = {
      id: invite.id,
      code: invite.code,
      name: "Streaming phone",
      deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
      devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
    };
    const redeem: RedeemInvite = {
      ...payload,
      proof: Buffer.from(
        await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, payload)),
      ).toString("base64url"),
    };
    const redeemRes = await fetch(`${baseUrl}${HostAccessRoutes.redeem}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(redeem),
    });
    expect(redeemRes.status).toBe(200);
    const grant = (await redeemRes.json()) as { id: string };
    const devHeaders = {
      "content-type": "application/json",
      authorization: `Ramulus-Device ${redeem.deviceToken}`,
      "x-ramulus-host": invite.hostId,
      "x-ramulus-epoch": invite.dataEpoch,
    };

    const devTicketRes = await fetch(`${baseUrl}${Routes.filePreviewTicket(wsId)}`, {
      method: "POST",
      headers: devHeaders,
      body: JSON.stringify({ path: "demo.mp4" }),
    });
    expect(devTicketRes.status).toBe(200);
    const devTicket = (await devTicketRes.json()) as MediaStreamTicket;
    expect((await fetch(`${baseUrl}${devTicket.path}`, { method: "HEAD" })).status).toBe(200);

    // Revoke device grant via DELETE -> ticket immediately returns 404.
    const revokeRes = await fetch(`${baseUrl}${HostAccessRoutes.devices}/${grant.id}`, {
      method: "DELETE",
      headers: hostOp,
    });
    expect(revokeRes.status).toBe(200);
    expect((await fetch(`${baseUrl}${devTicket.path}`, { method: "HEAD" })).status).toBe(404);
  });
});
