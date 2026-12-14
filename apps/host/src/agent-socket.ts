// Private owner-only Unix Domain Socket listener for Host-spawned Agent CLI calls.
// Allows sandboxed external Agents (e.g. Codex `ask`/`auto` with Seatbelt network denial)
// to reach scoped `Ramulus-Agent` Host endpoints over one allowlisted AF_UNIX socket without
// opening loopback TCP ports or external network access.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { getRequestListener } from "@hono/node-server";

/** macOS `sockaddr_un.sun_path` is 104 bytes (including NUL); stay comfortably below it. */
const MAX_UNIX_SOCKET_PATH_BYTES = 96;

export interface AgentSocketServer {
  readonly socketPath: string;
  readonly server: Server;
  close(): Promise<void>;
}

export function resolveAgentSocketPath(dataDir: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "win32") return null;
  const canonicalDataDir = resolve(dataDir);
  const direct = join(canonicalDataDir, "agent.sock");
  if (Buffer.byteLength(direct, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return direct;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const shortDir = join("/tmp", uid !== null ? `ramulus-host-${uid}` : "ramulus-host");
  mkdirSync(shortDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(shortDir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== null && stat.uid !== uid)) {
    throw new Error(`Refusing to place Agent socket in unsafe directory: ${shortDir}`);
  }
  try {
    chmodSync(shortDir, 0o700);
  } catch {
    // Best-effort permission tightening on owner-owned dir
  }
  const hash = createHash("sha256").update(canonicalDataDir).digest("hex").slice(0, 12);
  return join(shortDir, `a-${hash}.sock`);
}

export async function startAgentSocketServer(
  socketPath: string,
  fetchHandler: Parameters<typeof getRequestListener>[0],
): Promise<AgentSocketServer> {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  rmSync(socketPath, { force: true });

  const server = createServer(getRequestListener(fetchHandler));
  await new Promise<void>((resolveReady, rejectReady) => {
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
    server.listen(socketPath);
  });

  server.on("error", (err) => {
    console.error("[host] Agent Unix socket server error:", err);
  });

  try {
    chmodSync(socketPath, 0o600);
  } catch (err) {
    server.close();
    rmSync(socketPath, { force: true });
    throw err;
  }

  let closed = false;
  return {
    socketPath,
    server,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
        server.closeAllConnections?.();
      }).finally(() => {
        try {
          rmSync(socketPath, { force: true });
        } catch {
          // Ignore cleanup errors if already removed
        }
      });
    },
  };
}
