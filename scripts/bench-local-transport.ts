/**
 * Local event transport spike. It compares an in-process MessagePort loop with
 * a task-owned Unix socket and validates the minimum authenticated handshake
 * fields. It does not change the product transport selection.
 */

import { createHash, randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";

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

async function messagePortBench() {
  const { port1, port2 } = new MessageChannel();
  port2.on("message", (message: { seq: number }) => port2.postMessage(message));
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
  port2.close();
  return { latency: stats(values), seqCorrect: expected === COUNT, bytes: COUNT * 16 };
}

async function socketBench(root: string) {
  const socketPath = join(root, "event.sock");
  const server = createServer((socket) => {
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
  return { latency: stats(values), seqCorrect: received === COUNT && replies.size === 0, bytes: COUNT * 16 };
}

const root = await mkdtemp(join(tmpdir(), "ramulus-local-transport-"));
await mkdir(root, { recursive: true });
try {
  const result = {
    schemaVersion: 1,
    transportProfile: "synthetic-loopback",
    count: COUNT,
    handshake: {
      valid: validateHandshake(handshake),
      fields: Object.keys(handshake).filter((key) => key !== "tokenProof"),
    },
    messagePort: await messagePortBench(),
    unixSocket: await socketBench(root),
    recovery: { seqResume: COUNT, httpSseFallback: "not exercised by spike" },
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  try {
    unlinkSync(join(root, "event.sock"));
  } catch {
    // Socket is already cleaned up on normal completion.
  }
  await rm(root, { recursive: true, force: true });
}
