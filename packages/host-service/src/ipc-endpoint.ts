// Atomic, race-free local IPC endpoint publication and liveness probing across POSIX and Windows.
//
// POSIX endpoint ownership invariants:
//   1. Only a server publishing itself onto a canonical Unix socket path may replace that directory
//      entry, and only after proving the incumbent dead via `connect()`.
//   2. Only `ECONNREFUSED`, `ENOENT`, or `ENOTSOCK` proves a dead socket. A live connection, timeout,
//      `EPERM`, or `EACCES` is never collapsed into "dead".
//   3. Servers bind a private sibling `.p<hex>` path, publish via exclusive `link()` (or verified
//      single-syscall `rename()` over a proven-dead incumbent), and NEVER unlink the canonical path
//      during `close()`.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, renameSync, type Stats, unlinkSync } from "node:fs";
import { createConnection, type Server as NetServer } from "node:net";
import { dirname, join, resolve } from "node:path";

/** macOS `sockaddr_un.sun_path` is 104 bytes (103 + NUL); keep headroom for sibling publish names. */
export const MAX_UNIX_SOCKET_PATH_BYTES = 96;

/** Hard POSIX `sun_path` ceiling we stay under even for temporary sibling bind names. */
const MAX_TEMP_UNIX_SOCKET_PATH_BYTES = 102;

export type UnixSocketLivenessVerdict = "live" | "dead" | "indeterminate";

export type ReclaimUnixSocketResult = "removed" | "absent" | "live" | "indeterminate";

export class IpcEndpointOccupiedError extends Error {
  readonly code = "ipc_endpoint_occupied";
  readonly endpointPath: string;
  readonly verdict: "live" | "indeterminate";

  constructor(endpointPath: string, verdict: "live" | "indeterminate") {
    super(
      verdict === "live"
        ? `IPC endpoint is already served by a live listener: ${endpointPath}`
        : `Refusing to replace IPC endpoint with indeterminate liveness: ${endpointPath}`,
    );
    this.name = "IpcEndpointOccupiedError";
    this.endpointPath = endpointPath;
    this.verdict = verdict;
  }
}

export interface ResolveIpcEndpointOptions {
  /** Base private directory owned by this product home (e.g. `<home>/host-service/holder`). */
  dir: string;
  /** Preferred POSIX filename when `join(dir, fileName)` stays within `MAX_UNIX_SOCKET_PATH_BYTES`. */
  fileName: string;
  /** Short POSIX filename prefix used when hashing into `/tmp` (e.g. `rpty`). */
  shortPrefix: string;
  /** Windows Named Pipe prefix (e.g. `ramulus-pty`). */
  pipePrefix: string;
  platform?: NodeJS.Platform;
  /** Override `/tmp` root for isolated tests. */
  tmpRoot?: string;
  /** Optional explicit user identity for Windows Named Pipe namespacing. */
  userIdentity?: string | null;
}

export interface ResolvedIpcEndpoint {
  readonly path: string;
  readonly isPipe: boolean;
  readonly homeHash: string;
}

function hashShort(input: string, len = 12): string {
  return createHash("sha256").update(input).digest("hex").slice(0, len);
}

/**
 * Resolves a deterministic, per-user, per-home local IPC endpoint across POSIX and Windows.
 * Keeps POSIX paths within macOS/Linux `sun_path` limits and verifies owner-only `/tmp` staging dirs.
 */
export function resolveCanonicalIpcEndpoint(options: ResolveIpcEndpointOptions): ResolvedIpcEndpoint {
  const platform = options.platform ?? process.platform;
  const canonicalDir = resolve(options.dir);

  if (platform === "win32") {
    const homeHash = hashShort(canonicalDir.toLowerCase(), 12);
    const userSource = (options.userIdentity ?? process.env.USERNAME ?? process.env.USER ?? "user").toLowerCase();
    const userHash = hashShort(userSource, 8);
    return {
      path: `\\\\.\\pipe\\${options.pipePrefix}-${userHash}-${homeHash}`,
      isPipe: true,
      homeHash,
    };
  }

  const homeHash = hashShort(canonicalDir, 12);
  const direct = join(canonicalDir, options.fileName);
  if (Buffer.byteLength(direct, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return { path: direct, isPipe: false, homeHash };
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const tmpBase = options.tmpRoot ?? "/tmp";
  const shortDir = join(tmpBase, uid !== null ? `ramulus-ipc-${uid}` : "ramulus-ipc");
  mkdirSync(shortDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(shortDir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== null && stat.uid !== uid)) {
    throw new Error(`Refusing to place IPC socket in unsafe directory: ${shortDir}`);
  }
  try {
    chmodSync(shortDir, 0o700);
  } catch {
    // Best-effort permission tightening on owner-owned directory.
  }
  return {
    path: join(shortDir, `${options.shortPrefix}-${homeHash}.sock`),
    isPipe: false,
    homeHash,
  };
}

function safeLstat(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

function sameEntry(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function safeUnlinkOwn(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // Ignore ENOENT or already-renamed scratch names.
  }
}

/**
 * Probes whether a POSIX Unix domain socket path currently has a live listener.
 * Never collapses timeouts, EPERM, EACCES, symlinks, or directories into `"dead"`.
 */
export function probeUnixSocketLiveness(
  socketPath: string,
  options: { timeoutMs?: number } = {},
): Promise<UnixSocketLivenessVerdict> {
  const timeoutMs = Math.max(50, options.timeoutMs ?? 400);
  let stat: Stats | null;
  try {
    stat = safeLstat(socketPath);
  } catch {
    return Promise.resolve("indeterminate");
  }
  if (!stat) return Promise.resolve("dead");
  if (stat.isSymbolicLink() || stat.isDirectory()) return Promise.resolve("indeterminate");
  // Stale regular file occupying the socket path (never a live listener).
  if (!stat.isSocket()) return Promise.resolve(stat.isFile() ? "dead" : "indeterminate");

  return new Promise<UnixSocketLivenessVerdict>((resolveVerdict) => {
    let settled = false;
    const finish = (verdict: UnixSocketLivenessVerdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveVerdict(verdict);
    };

    const socket = createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      socket.destroy();
      finish("indeterminate");
    }, timeoutMs);
    timer.unref?.();

    socket.once("connect", () => {
      // End cleanly and drain so peer sees EOF without RST noise.
      socket.end().resume();
      finish("live");
    });

    socket.once("error", (err: NodeJS.ErrnoException) => {
      const code = err?.code;
      if (code === "ECONNREFUSED" || code === "ENOENT" || code === "ENOTSOCK") {
        finish("dead");
      } else {
        finish("indeterminate");
      }
    });
  });
}

/**
 * Safely removes a proven-dead POSIX socket entry before launching an external binary daemon
 * (such as `ramulus-computer`). Refuses to remove live, indeterminate, or concurrently replaced entries.
 */
export async function reclaimDeadUnixSocket(
  socketPath: string,
  options: { timeoutMs?: number } = {},
): Promise<ReclaimUnixSocketResult> {
  let before: Stats | null;
  try {
    before = safeLstat(socketPath);
  } catch {
    return "indeterminate";
  }
  if (!before) return "absent";
  if (before.isSymbolicLink() || before.isDirectory()) return "indeterminate";

  const verdict = await probeUnixSocketLiveness(socketPath, options);
  if (verdict !== "dead") return verdict;

  let after: Stats | null;
  try {
    after = safeLstat(socketPath);
  } catch {
    return "indeterminate";
  }
  if (!after) return "absent";
  if (!sameEntry(before, after)) return "indeterminate";

  try {
    unlinkSync(socketPath);
    return "removed";
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "absent";
    return "indeterminate";
  }
}

function buildPrivateTempSocketPath(endpointPath: string): string {
  const dir = dirname(endpointPath);
  const longName = `.p${randomBytes(5).toString("hex")}.sock`;
  const longCandidate = join(dir, longName);
  if (Buffer.byteLength(longCandidate, "utf8") <= MAX_TEMP_UNIX_SOCKET_PATH_BYTES) {
    return longCandidate;
  }
  const shortName = `.p${randomBytes(3).toString("hex")}`;
  const shortCandidate = join(dir, shortName);
  if (Buffer.byteLength(shortCandidate, "utf8") <= MAX_TEMP_UNIX_SOCKET_PATH_BYTES) {
    return shortCandidate;
  }
  throw new Error(`IPC socket directory path too long for atomic publication: ${dir}`);
}

function listenNetServer(server: NetServer, listenPath: string): Promise<void> {
  return new Promise<void>((resolveReady, rejectReady) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      rejectReady(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveReady();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(listenPath);
  });
}

function closeNetServer(server: NetServer): Promise<void> {
  return new Promise<void>((resolveClose) => {
    try {
      server.close(() => resolveClose());
      if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    } catch {
      resolveClose();
    }
  });
}

export interface ListenAtomicIpcServerOptions {
  endpointPath: string;
  server: NetServer;
  platform?: NodeJS.Platform;
  mode?: number;
  probeTimeoutMs?: number;
}

export interface AtomicIpcServerHandle {
  readonly endpointPath: string;
  close(): Promise<void>;
}

/**
 * Binds `server` and atomically publishes it at `endpointPath`.
 *
 * On POSIX, binds a private sibling `.p<hex>` socket first, publishes via exclusive `link()`
 * or liveness-proven single-syscall `rename()`, and NEVER unlinks `endpointPath` on `close()`.
 * On Windows, binds the Named Pipe directly and maps `EADDRINUSE` to `IpcEndpointOccupiedError`.
 */
export async function listenAtomicIpcServer(options: ListenAtomicIpcServerOptions): Promise<AtomicIpcServerHandle> {
  const platform = options.platform ?? process.platform;
  const { endpointPath, server } = options;

  if (platform === "win32") {
    try {
      await listenNetServer(server, endpointPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
        throw new IpcEndpointOccupiedError(endpointPath, "live");
      }
      throw err;
    }
    let closed = false;
    return {
      endpointPath,
      async close() {
        if (closed) return;
        closed = true;
        await closeNetServer(server);
      },
    };
  }

  mkdirSync(dirname(endpointPath), { recursive: true, mode: 0o700 });
  const tempPath = buildPrivateTempSocketPath(endpointPath);
  await listenNetServer(server, tempPath);

  let tempStillExists = true;
  const abortStartup = async () => {
    await closeNetServer(server);
    if (tempStillExists) {
      safeUnlinkOwn(tempPath);
      tempStillExists = false;
    }
  };

  let ownStat: Stats;
  try {
    chmodSync(tempPath, options.mode ?? 0o600);
    const stat = safeLstat(tempPath);
    if (!stat) throw new Error(`Temporary IPC socket disappeared before publication: ${tempPath}`);
    ownStat = stat;
  } catch (err) {
    await abortStartup();
    throw err;
  }

  const maxAttempts = 3;
  let published = false;
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        linkSync(tempPath, endpointPath);
        safeUnlinkOwn(tempPath);
        tempStillExists = false;
        published = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
          throw err;
        }
      }

      const before = safeLstat(endpointPath);
      if (!before) continue;
      if (before.isSymbolicLink() || before.isDirectory()) {
        throw new IpcEndpointOccupiedError(endpointPath, "indeterminate");
      }

      const verdict1 = await probeUnixSocketLiveness(endpointPath, {
        ...(options.probeTimeoutMs !== undefined ? { timeoutMs: options.probeTimeoutMs } : {}),
      });
      if (verdict1 !== "dead") {
        throw new IpcEndpointOccupiedError(endpointPath, verdict1);
      }

      const mid = safeLstat(endpointPath);
      if (!mid) continue;
      if (!sameEntry(before, mid)) {
        // Directory entry changed hands during probe; retry bounded times.
        continue;
      }

      const verdict2 = await probeUnixSocketLiveness(endpointPath, {
        ...(options.probeTimeoutMs !== undefined ? { timeoutMs: options.probeTimeoutMs } : {}),
      });
      if (verdict2 !== "dead") {
        throw new IpcEndpointOccupiedError(endpointPath, verdict2);
      }

      renameSync(tempPath, endpointPath);
      tempStillExists = false;

      const after = safeLstat(endpointPath);
      if (!after || !sameEntry(ownStat, after)) {
        throw new IpcEndpointOccupiedError(endpointPath, "live");
      }
      published = true;
      break;
    }

    if (!published) {
      throw new IpcEndpointOccupiedError(endpointPath, "indeterminate");
    }
  } catch (err) {
    await abortStartup();
    throw err;
  }

  let closed = false;
  return {
    endpointPath,
    async close() {
      if (closed) return;
      closed = true;
      // Intentionally NEVER unlink `endpointPath`: libuv only knew `tempPath` (already removed/renamed),
      // so a slow-exiting incumbent can never delete a replacement listener's live socket.
      await closeNetServer(server);
    },
  };
}
