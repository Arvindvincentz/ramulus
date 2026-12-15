// While an old macOS Host drains, only *new* native Agent processes need the new
// login session. The Host still chooses the executable, cwd, environment and argv.
// A private stream per child keeps cancellation and backpressure independent.
import { spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { constants, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { readMacSession } from "./mac-session.ts";
import { type Discovery, discoveryPath, type Journal, journalPath, processExists, readJson } from "./private-state.ts";

export interface SessionEndpoint {
  socket: string;
  key: string;
}

export interface SessionLaunchSpec {
  binary: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  input: boolean;
  /** Capture child stdout over the session socket. Defaults to true for backward compatibility. */
  output?: boolean;
  /** Capture child stderr over the session socket. Defaults to true for backward compatibility. */
  stderr?: boolean;
  background: boolean;
}

export interface SessionLaunchChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals): boolean;
}

const SESSION_ENV_SYNC_KEYS = [
  "XPC_FLAGS",
  "XPC_SERVICE_NAME",
  "SECURITYSESSIONID",
  "SSH_AUTH_SOCK",
  "LaunchInstanceID",
  "__CFBundleIdentifier",
] as const;

const SESSION_ENV_STRIP_KEYS = [
  "LAUNCHCTL_ENV_REEXEC",
  "ELECTRON_RUN_AS_NODE",
  "NODE_CHANNEL_FD",
  "NODE_CHANNEL_SERIALIZATION_MODE",
  "RAMULUS_MANAGED_INSTANCE_ID",
  "RAMULUS_MANAGED_MAINTENANCE",
  "RAMULUS_MANAGED_HOST_ID",
] as const;

const random = () => randomBytes(32).toString("hex");
const proof = (key: string, data: string) => createHmac("sha256", key).update(data).digest("hex");
const valid = (a: string, b: string) =>
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Bound the handshake before parsing argv or accepting input. After the handshake
// stdin, EOF, signals, stdout, stderr and exit each have a one-byte tag. Keep
// stdin EOF distinct from disconnect so a crashed Host never strands an Agent.
async function readLine(socket: Socket, limit: number) {
  let line = "";
  for await (const data of socket.iterator({ destroyOnReturn: false })) {
    const chunk = data as Buffer;
    const end = chunk.indexOf(10);
    if (line.length + (end < 0 ? chunk.length : end) > limit) throw new Error("Invalid session frame");
    if (end < 0) line += chunk.toString("latin1");
    else {
      if (end + 1 < chunk.length) socket.unshift(chunk.subarray(end + 1));
      return line + chunk.toString("latin1", 0, end);
    }
  }
  throw new Error("macOS session launcher disconnected");
}

async function launch(socket: Socket, key: string) {
  socket.setTimeout(3000, () => socket.destroy());
  const challenge = await readLine(socket, 64);
  if (!/^[a-f0-9]{64}$/.test(challenge)) throw new Error("Invalid challenge");
  const nonce = random();
  const signature = proof(key, `worker:${challenge}${nonce}`);
  socket.write(`${nonce}${signature}\n`);
  const request = await readLine(socket, 2 * 1024 * 1024);
  const body = request.slice(64);
  if (!valid(request.slice(0, 64), proof(key, `host:${nonce}${body}`))) throw new Error("Invalid launch proof");
  const spec: SessionLaunchSpec = JSON.parse(Buffer.from(body, "base64").toString());
  socket.setTimeout(0);
  // Never forward the old launchd context or Host-internal Electron/IPC env vars.
  // Keep the Host-resolved account, PATH, task variables and working directory intact.
  for (const name of SESSION_ENV_SYNC_KEYS) {
    if (process.env[name] === undefined) delete spec.env[name];
    else spec.env[name] = process.env[name];
  }
  for (const name of SESSION_ENV_STRIP_KEYS) {
    delete spec.env[name];
  }
  const captureStdout = spec.output !== false;
  const captureStderr = spec.stderr !== false;
  const child = spawn(spec.binary, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    detached: true,
    stdio: [spec.input ? "pipe" : "ignore", captureStdout ? "pipe" : "ignore", captureStderr ? "pipe" : "ignore"],
  });
  const kill = (signal: NodeJS.Signals = "SIGKILL") => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // Already exited.
    }
  };
  const disconnect = () => kill();
  socket.once("close", disconnect);
  child.once("exit", () => {
    socket.off("close", disconnect);
    kill();
  });
  child.once("error", (error) => socket.end(`!${JSON.stringify(error.message)}\n`));
  if (!child.pid) return;
  if (spec.background) {
    try {
      setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // Best effort for short-lived probes.
    }
  }
  socket.write("p\n");
  child.stdin?.on("error", () => {});

  for (const [stream, tag] of [
    [child.stdout, "o"],
    [child.stderr, "e"],
  ] as const) {
    let paused = false;
    stream?.on("data", (bytes: Buffer) => {
      // Chunk large bursts to stay well under the client's 256 KiB line limit.
      for (let i = 0; i < bytes.length; i += 65536) {
        if (!socket.write(`${tag}${bytes.toString("base64", i, i + 65536)}\n`) && !paused) {
          paused = true;
          stream.pause();
          socket.once("drain", () => {
            paused = false;
            stream.resume();
          });
        }
      }
    });
  }
  child.once("close", (code, signal) => {
    socket.off("close", disconnect);
    socket.end(`x${JSON.stringify([code, signal])}\n`);
  });
  while (child.exitCode === null && child.signalCode === null) {
    const frame = await readLine(socket, 128 * 1024);
    if (frame === "SIGTERM" || frame === "SIGKILL" || frame === "SIGINT") kill(frame);
    else if (frame === "f") child.stdin?.end();
    else if (frame.startsWith("i") && child.stdin?.writable) {
      const bytes = Buffer.from(frame.slice(1), "base64");
      if (!child.stdin.write(bytes)) await once(child.stdin, "drain");
    }
  }
}

export async function listenForSessionLaunches() {
  // A random owner-only directory prevents local socket substitution. Shorten
  // long test paths to fit sockaddr_un without using a shared socket name.
  const base = Buffer.byteLength(tmpdir()) < 90 ? tmpdir() : "/tmp";
  const dir = mkdtempSync(join(base, "rl-"));
  const endpoint = { socket: join(dir, "s"), key: random() };
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    void launch(socket, endpoint.key).catch(() => socket.destroy());
  });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    chmodSync(dir, 0o700);
    server.listen(endpoint.socket);
    await once(server, "listening");
    chmodSync(endpoint.socket, 0o600);
  } catch (error) {
    server.close();
    cleanup();
    throw error;
  }
  server.once("close", cleanup);
  return {
    endpoint,
    close() {
      if (server.listening) server.close();
      for (const client of clients) client.destroy();
    },
  };
}

export function launchInSession(endpoint: SessionEndpoint, spec: SessionLaunchSpec): SessionLaunchChild {
  const socket = createConnection({ path: endpoint.socket });
  const captureStdout = spec.output !== false;
  const captureStderr = spec.stderr !== false;
  let started = false;
  let closed = false;
  let killed = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  if (!captureStdout) stdout.end();
  if (!captureStderr) stderr.end();
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    kill(signal: NodeJS.Signals = "SIGTERM") {
      if (closed || exitCode !== null || signalCode !== null) return false;
      killed = true;
      if (!started) {
        socket.destroy();
        return true;
      }
      if (socket.writable) {
        socket.write(`${signal}\n`);
        return true;
      }
      return false;
    },
  }) as SessionLaunchChild;
  Object.defineProperties(child, {
    exitCode: { get: () => exitCode, enumerable: true },
    signalCode: { get: () => signalCode, enumerable: true },
    killed: { get: () => killed, enumerable: true },
  });
  const run = async () => {
    socket.setTimeout(5000, () => socket.destroy());
    const challenge = random();
    socket.write(`${challenge}\n`);
    const greeting = await readLine(socket, 128);
    const nonce = greeting.slice(0, 64);
    if (!valid(greeting.slice(64), proof(endpoint.key, `worker:${challenge}${nonce}`)))
      throw new Error("Unverified macOS session launcher");
    const body = Buffer.from(JSON.stringify(spec)).toString("base64");
    const signature = proof(endpoint.key, `host:${nonce}${body}`);
    socket.write(`${signature}${body}\n`);
    const reply = await readLine(socket, 4096);
    if (reply.startsWith("!")) throw new Error(JSON.parse(reply.slice(1)));
    if (reply !== "p") throw new Error("Invalid macOS session launcher response");
    started = true;
    socket.setTimeout(0);
    if (spec.input) {
      // Large prompts and attachments can span many frames. Respect the socket's
      // write watermark independently of the two output streams.
      const sendInput = async () => {
        for await (const bytes of stdin) {
          for (let i = 0; i < bytes.length; i += 65536) {
            if (!socket.write(`i${bytes.toString("base64", i, i + 65536)}\n`)) await once(socket, "drain");
          }
        }
        if (socket.writable) socket.write("f\n");
      };
      void sendInput().catch(() => socket.destroy());
    }
    for (;;) {
      const line = await readLine(socket, 256 * 1024);
      if (line[0] === "x") return JSON.parse(line.slice(1)) as [number | null, NodeJS.Signals | null];
      // Drop ignored or already-destroyed streams so an unconsumed PassThrough cannot stall the multiplexed socket.
      if (line[0] === "o") {
        if (!captureStdout || stdout.destroyed) continue;
        if (!stdout.write(Buffer.from(line.slice(1), "base64"))) await once(stdout, "drain");
      } else if (line[0] === "e") {
        if (!captureStderr || stderr.destroyed) continue;
        if (!stderr.write(Buffer.from(line.slice(1), "base64"))) await once(stderr, "drain");
      }
    }
  };
  socket.on("error", () => {});
  void run().then(
    ([code, signal]) => {
      closed = true;
      exitCode = code;
      signalCode = signal;
      socket.destroy();
      stdin.destroy();
      stdout.end();
      stderr.end();
      child.emit("exit", code, signal);
      child.emit("close", code, signal);
    },
    (error) => {
      closed = true;
      socket.destroy();
      stdin.destroy();
      stdout.end();
      stderr.end();
      if (started) {
        killed = true;
        signalCode = "SIGKILL";
        if (child.listenerCount("error") > 0) child.emit("error", error);
        child.emit("exit", null, "SIGKILL");
        child.emit("close", null, "SIGKILL");
      } else {
        child.emit("error", error);
        child.emit("close", null, null);
      }
    },
  );
  return child;
}

export function isSessionEndpoint(value: unknown): value is SessionEndpoint {
  const ep = value as Partial<SessionEndpoint> | null;
  return (
    typeof ep?.socket === "string" &&
    ep.socket.startsWith("/") &&
    Buffer.byteLength(ep.socket) < 104 &&
    typeof ep.key === "string" &&
    /^[a-f0-9]{64}$/.test(ep.key)
  );
}

/** The helper outlives Desktop, but never outlives the managed Host it serves. */
export async function runSessionLauncher() {
  if (process.platform !== "darwin" || !process.send) throw new Error("Missing macOS launcher parent");
  const startup = setTimeout(() => process.exit(1), 8_000);
  const [target] = await once(process, "message");
  const { home, supervisorPid, instanceId, sessionId } = target;
  const session = await readMacSession();
  const current = () => {
    const record = readJson<Discovery>(discoveryPath(home));
    return (
      record?.pid === supervisorPid &&
      processExists(supervisorPid) &&
      readJson<Journal>(journalPath(home))?.managed?.id === instanceId
    );
  };
  if (!session?.localGui || session.id !== sessionId || !current()) throw new Error("Stale session launcher");
  const server = await listenForSessionLaunches();
  clearTimeout(startup);
  const timer = setTimeout(stop, 4_000);
  // An interrupted login or a racing client must not leave an unregistered listener.
  process.once("disconnect", stop);
  process.once("message", (value) => {
    if (value !== "adopted") return stop();
    process.off("disconnect", stop);
    clearTimeout(timer);
  });
  let stale = false;
  const check = setInterval(() => {
    // A single failed disk read during checkpointing must not kill a running turn.
    if (current()) stale = false;
    else if (stale || !processExists(supervisorPid)) stop();
    else stale = true;
  }, 2_000);
  function stop() {
    clearTimeout(timer);
    clearInterval(check);
    server.close();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  if (!process.connected) stop();
  else
    process.send(server.endpoint, (error) => {
      if (error) stop();
    });
}
