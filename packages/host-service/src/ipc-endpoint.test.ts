import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IpcEndpointOccupiedError,
  listenAtomicIpcServer,
  MAX_UNIX_SOCKET_PATH_BYTES,
  probeUnixSocketLiveness,
  reclaimDeadUnixSocket,
  resolveCanonicalIpcEndpoint,
} from "./ipc-endpoint.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function connectEcho(endpointPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpointPath);
    let out = "";
    socket.once("connect", () => socket.write(payload));
    socket.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes("\n")) {
        socket.end();
        resolve(out.trim());
      }
    });
    socket.once("error", reject);
  });
}

describe("resolveCanonicalIpcEndpoint", () => {
  it("uses deterministic per-user per-home Named Pipes on Windows", () => {
    const a = resolveCanonicalIpcEndpoint({
      dir: "C:\\Users\\Alice\\.ramulus\\host-service\\holder",
      fileName: "pty-holder.sock",
      shortPrefix: "rpty",
      pipePrefix: "ramulus-pty",
      platform: "win32",
      userIdentity: "Alice",
    });
    const b = resolveCanonicalIpcEndpoint({
      dir: "c:\\users\\alice\\.ramulus\\host-service\\holder",
      fileName: "pty-holder.sock",
      shortPrefix: "rpty",
      pipePrefix: "ramulus-pty",
      platform: "win32",
      userIdentity: "alice",
    });
    const otherHome = resolveCanonicalIpcEndpoint({
      dir: "C:\\Users\\Alice\\.ramulus-alt\\host-service\\holder",
      fileName: "pty-holder.sock",
      shortPrefix: "rpty",
      pipePrefix: "ramulus-pty",
      platform: "win32",
      userIdentity: "Alice",
    });
    expect(a.isPipe).toBe(true);
    expect(a.path).toMatch(/^\\\\\.\\pipe\\ramulus-pty-[0-9a-f]{8}-[0-9a-f]{12}$/);
    expect(a.path).toBe(b.path);
    expect(a.path).not.toBe(otherHome.path);
  });

  it("keeps short POSIX paths direct and hashes long paths within sun_path ceiling", () => {
    if (process.platform === "win32") return;
    const direct = resolveCanonicalIpcEndpoint({
      dir: "/tmp/ramulus-short",
      fileName: "holder.sock",
      shortPrefix: "rpty",
      pipePrefix: "ramulus-pty",
      platform: "darwin",
    });
    expect(direct.isPipe).toBe(false);
    expect(direct.path).toBe("/tmp/ramulus-short/holder.sock");

    const longDir = `/tmp/${"very-long-segment/".repeat(7)}holder`;
    const hashed = resolveCanonicalIpcEndpoint({
      dir: longDir,
      fileName: "pty-holder.sock",
      shortPrefix: "rpty",
      pipePrefix: "ramulus-pty",
    });
    expect(hashed.isPipe).toBe(false);
    expect(Buffer.byteLength(hashed.path, "utf8")).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    expect(hashed.path).toMatch(/\/rpty-[0-9a-f]{12}\.sock$/);
  });
});

describe.skipIf(process.platform === "win32")("POSIX atomic IPC endpoint ownership", () => {
  it("publishes atomically with 0o600 permissions, refuses live takeover, and atomically replaces dead sockets without exit unlink", async () => {
    // Use `/tmp` directly because POSIX sockaddr_un.sun_path has a 104-byte limit regardless of TMPDIR.
    const dir = mkdtempSync(join("/tmp", "rm-ipc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const endpointPath = join(dir, "service.sock");

    // 1. First server binds and publishes atomically.
    const server1 = createServer((sock) => {
      sock.on("data", (d) => sock.write(`s1:${d.toString("utf8")}`));
    });
    const handle1 = await listenAtomicIpcServer({ endpointPath, server: server1, mode: 0o600 });
    expect(statSync(endpointPath).mode & 0o777).toBe(0o600);
    expect(await probeUnixSocketLiveness(endpointPath)).toBe("live");
    expect(await connectEcho(endpointPath, "ping\n")).toBe("s1:ping");

    // 2. Competing second server must fail closed WITHOUT disturbing the live incumbent.
    const server2 = createServer();
    await expect(listenAtomicIpcServer({ endpointPath, server: server2 })).rejects.toThrow(IpcEndpointOccupiedError);
    expect(await probeUnixSocketLiveness(endpointPath)).toBe("live");
    expect(await connectEcho(endpointPath, "still-alive\n")).toBe("s1:still-alive");

    // 3. Closing server1 leaves a dead directory entry (never unlinks canonical path) that probes as dead.
    await handle1.close();
    expect(existsSync(endpointPath)).toBe(true);
    expect(await probeUnixSocketLiveness(endpointPath)).toBe("dead");

    // 4. Replacement server3 atomically replaces the dead entry via rename and serves immediately.
    const server3 = createServer((sock) => {
      sock.on("data", (d) => sock.write(`s3:${d.toString("utf8")}`));
    });
    const handle3 = await listenAtomicIpcServer({ endpointPath, server: server3 });
    cleanups.push(() => handle3.close());
    expect(await probeUnixSocketLiveness(endpointPath)).toBe("live");
    expect(await connectEcho(endpointPath, "hello\n")).toBe("s3:hello");

    // 5. Re-invoking handle1.close() after takeover must NEVER unlink server3's live socket.
    await handle1.close();
    expect(await probeUnixSocketLiveness(endpointPath)).toBe("live");
    expect(await connectEcho(endpointPath, "intact\n")).toBe("s3:intact");
  });

  it("replaces a dead incumbent cleanly across repeated rapid handovers", async () => {
    const dir = mkdtempSync(join("/tmp", "rm-ho-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const endpointPath = join(dir, "rapid.sock");

    for (let i = 0; i < 8; i += 1) {
      const server = createServer((sock) => {
        sock.on("data", (d) => sock.write(`gen${i}:${d.toString("utf8")}`));
      });
      const handle = await listenAtomicIpcServer({ endpointPath, server });
      expect(await connectEcho(endpointPath, "ok\n")).toBe(`gen${i}:ok`);
      await handle.close();
    }
    expect(await probeUnixSocketLiveness(endpointPath)).toBe("dead");
  });

  it("refuses to replace symlinks or directories and preserves live sockets in reclaimDeadUnixSocket", async () => {
    const dir = mkdtempSync(join("/tmp", "rm-rc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Absent path
    expect(await reclaimDeadUnixSocket(join(dir, "missing.sock"))).toBe("absent");

    // Directory occupying socket path -> indeterminate (refuse)
    const dirEntry = join(dir, "dir.sock");
    mkdirSync(dirEntry);
    expect(await probeUnixSocketLiveness(dirEntry)).toBe("indeterminate");
    expect(await reclaimDeadUnixSocket(dirEntry)).toBe("indeterminate");
    await expect(listenAtomicIpcServer({ endpointPath: dirEntry, server: createServer() })).rejects.toThrow(
      IpcEndpointOccupiedError,
    );
    expect(existsSync(dirEntry)).toBe(true);

    // Symlink occupying socket path -> indeterminate (refuse)
    const targetFile = join(dir, "real.txt");
    writeFileSync(targetFile, "keep");
    const linkEntry = join(dir, "link.sock");
    symlinkSync(targetFile, linkEntry);
    expect(await probeUnixSocketLiveness(linkEntry)).toBe("indeterminate");
    expect(await reclaimDeadUnixSocket(linkEntry)).toBe("indeterminate");
    expect(existsSync(linkEntry)).toBe(true);

    // Stale regular file -> dead -> removed cleanly
    const staleFile = join(dir, "stale.sock");
    writeFileSync(staleFile, "stale");
    expect(await reclaimDeadUnixSocket(staleFile)).toBe("removed");
    expect(existsSync(staleFile)).toBe(false);

    // Live socket -> live -> refused
    const livePath = join(dir, "live.sock");
    const liveServer = createServer();
    const liveHandle = await listenAtomicIpcServer({ endpointPath: livePath, server: liveServer });
    cleanups.push(() => liveHandle.close());
    expect(await reclaimDeadUnixSocket(livePath)).toBe("live");
    expect(await probeUnixSocketLiveness(livePath)).toBe("live");
  });
});
