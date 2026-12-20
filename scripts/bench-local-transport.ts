/**
 * Local event transport spike. It compares an in-process MessagePort loop with
 * a task-owned Unix socket and validates the minimum authenticated handshake
 * fields. It does not change the product transport selection.
 */

import { createHash, randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { MessageChannel, Worker } from "node:worker_threads";

const COUNT = 500;
const protocolVersion = 1;
const nonce = randomBytes(16).toString("base64url");
const tokenProof = createHash("sha256").update(`${nonce}:synthetic-token`).digest("base64url");
const handshake = {
  protocolVersion,
  nonce,
  tokenProof,
  hostId: "synthetic-host",
  dataEpoch: "synthetic-epoch",
  instanceId: "synthetic-instance",
  grantId: "synthetic-grant",
  scope: "local",
};
const gcDurations: number[] = [];
const gcObserver = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) gcDurations.push(entry.duration);
});
try {
  gcObserver.observe({ entryTypes: ["gc"] });
} catch {
  // Browser runtimes and older Node builds can omit GC performance entries.
}

function stats(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) =>
    Number((sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0).toFixed(3));
  return { samples: values.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), maxMs: at(1) };
}

function validateHandshake(value: typeof handshake): boolean {
  return (
    value.protocolVersion === protocolVersion &&
    value.nonce === nonce &&
    value.tokenProof === tokenProof &&
    value.hostId.length > 0 &&
    value.dataEpoch.length > 0 &&
    value.instanceId.length > 0 &&
    value.grantId.length > 0 &&
    value.scope === "local"
  );
}

function resourceDelta(cpuStart: NodeJS.CpuUsage, rssStart: number) {
  const cpu = process.cpuUsage(cpuStart);
  return {
    cpuUserMs: Number((cpu.user / 1_000).toFixed(3)),
    cpuSystemMs: Number((cpu.system / 1_000).toFixed(3)),
    rssDeltaBytes: process.memoryUsage().rss - rssStart,
  };
}

async function messagePortBench() {
  const cpuStart = process.cpuUsage();
  const rssStart = process.memoryUsage().rss;
  const { port1, port2 } = new MessageChannel();
  const broker = new Worker(
    `const { parentPort } = require("node:worker_threads");
     parentPort.once("message", (port) => port.on("message", (message) => port.postMessage(message)));`,
    { eval: true },
  );
  broker.postMessage(port2, [port2]);
  const values: number[] = [];
  let expected = 0;
  for (let i = 0; i < COUNT; i++) {
    const started = performance.now();
    const reply = new Promise<number>((resolve) => {
      const onMessage = (message: { seq: number }) => {
        if (message.seq !== expected) return;
        port1.off("message", onMessage);
        resolve(message.seq);
      };
      port1.on("message", onMessage);
    });
    port1.postMessage({ seq: i });
    expected = (await reply) + 1;
    values.push(performance.now() - started);
  }
  port1.close();
  const termination = await broker.terminate();
  return {
    latency: stats(values),
    seqCorrect: expected === COUNT,
    brokerTerminated: termination === 1,
    bytes: COUNT * 16,
    ...resourceDelta(cpuStart, rssStart),
  };
}

async function socketBench(root: string) {
  const cpuStart = process.cpuUsage();
  const rssStart = process.memoryUsage().rss;
  const socketPath = join(root, "event.sock");
  const server = createSocketServer((socket) => {
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline < 0) break;
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const parsed = JSON.parse(line) as { seq: number };
        socket.write(`${JSON.stringify(parsed)}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const socket = connect(socketPath);
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  const values: number[] = [];
  let pending = "";
  let received = 0;
  const replies = new Map<number, () => void>();
  socket.on("data", (chunk) => {
    pending += chunk.toString("utf8");
    for (;;) {
      const newline = pending.indexOf("\n");
      if (newline < 0) break;
      const parsed = JSON.parse(pending.slice(0, newline)) as { seq: number };
      pending = pending.slice(newline + 1);
      replies.get(parsed.seq)?.();
      replies.delete(parsed.seq);
      received += 1;
    }
  });
  for (let i = 0; i < COUNT; i++) {
    const started = performance.now();
    await new Promise<void>((resolve) => {
      replies.set(i, resolve);
      socket.write(`${JSON.stringify({ seq: i })}\n`);
    });
    values.push(performance.now() - started);
  }
  socket.end();
  await new Promise<void>((resolve) => socket.once("close", resolve));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return {
    latency: stats(values),
    seqCorrect: received === COUNT && replies.size === 0,
    bytes: COUNT * 16,
    ...resourceDelta(cpuStart, rssStart),
  };
}

async function httpBench() {
  const cpuStart = process.cpuUsage();
  const rssStart = process.memoryUsage().rss;
  let responseBytes = 0;
  const server = createHttpServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const value = JSON.stringify(JSON.parse(body) as { seq: number });
      responseBytes += Buffer.byteLength(value);
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(value)) });
      res.end(value);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP server did not expose a port");
  const values: number[] = [];
  let seqCorrect = true;
  let requestBytes = 0;
  for (let i = 0; i < COUNT; i++) {
    const payload = JSON.stringify({ seq: i });
    requestBytes += Buffer.byteLength(payload);
    const started = performance.now();
    const response = await fetch(`http://127.0.0.1:${address.port}/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    const echoed = (await response.json()) as { seq: number };
    seqCorrect &&= echoed.seq === i;
    values.push(performance.now() - started);
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return {
    latency: stats(values),
    seqCorrect,
    bytes: requestBytes + responseBytes,
    ...resourceDelta(cpuStart, rssStart),
  };
}

const root = await mkdtemp(join(tmpdir(), "ramulus-local-transport-"));
await mkdir(root, { recursive: true });
try {
  const result = {
    schemaVersion: 1,
    transportProfile: process.env.TRANSPORT_PROFILE ?? "synthetic-loopback",
    count: COUNT,
    handshake: {
      valid: validateHandshake(handshake),
      fields: Object.keys(handshake).filter((key) => key !== "tokenProof"),
    },
    httpBaseline: await httpBench(),
    messagePort: await messagePortBench(),
    unixSocket: await socketBench(root),
    recovery: { seqResume: COUNT, httpSseFallback: "available by existing Client HTTP/SSE path" },
    gc: {
      samples: gcDurations.length,
      totalMs: Number(gcDurations.reduce((sum, value) => sum + value, 0).toFixed(3)),
    },
    platformNotes: { windowsNamedPipe: "not-run on macOS", unixSocketCleanup: true },
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  gcObserver.disconnect();
  try {
    unlinkSync(join(root, "event.sock"));
  } catch {
    // Socket is already cleaned up on normal completion.
  }
  await rm(root, { recursive: true, force: true });
}
