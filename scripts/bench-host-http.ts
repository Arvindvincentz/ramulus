/** Same HTTP/SSE request benchmark used by isolated Host topology acceptance. */

import { readFileSync, writeFileSync } from "node:fs";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (!arg?.startsWith("--")) continue;
  const [key, inline] = arg.slice(2).split("=", 2);
  const value = inline ?? process.argv[++i];
  if (value) args.set(key, value);
}

const baseUrl = args.get("url");
if (!baseUrl) throw new Error("--url is required");
const tokenFile = args.get("token-file");
const token = tokenFile ? readFileSync(tokenFile, "utf8").trim() : null;
const count = Number.parseInt(args.get("count") ?? "20", 10);
const headers = token ? { authorization: `Bearer ${token}` } : undefined;

function stats(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) =>
    Number((sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0).toFixed(3));
  return { samples: values.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), maxMs: at(1) };
}

async function requestSnapshot() {
  const values: number[] = [];
  let bytes = 0;
  let lastSeq: number | null = null;
  const statuses: number[] = [];
  for (let i = 0; i < count; i++) {
    const started = performance.now();
    const response = await fetch(`${baseUrl}/api/snapshot?compact=1&archivedLimit=50`, { headers });
    const body = await response.text();
    values.push(performance.now() - started);
    bytes += Buffer.byteLength(body);
    statuses.push(response.status);
    try {
      const parsed = JSON.parse(body) as { seq?: unknown };
      if (typeof parsed.seq === "number") lastSeq = parsed.seq;
    } catch {
      // Preserve status and byte evidence when a proxy returns non-JSON.
    }
  }
  return { latency: stats(values), bytes, statuses, lastSeq };
}

async function observeEvents(since: number | null) {
  const controller = new AbortController();
  const started = performance.now();
  try {
    const response = await fetch(`${baseUrl}/api/events?since=${since ?? 0}`, {
      headers: { ...(headers ?? {}), accept: "text/event-stream" },
      signal: controller.signal,
    });
    const reader = response.body?.getReader();
    const first = reader ? await reader.read() : { value: undefined, done: true };
    controller.abort();
    return {
      status: response.status,
      firstChunkMs: Number((performance.now() - started).toFixed(3)),
      firstChunkBytes: first.value?.byteLength ?? 0,
      contentType: response.headers.get("content-type"),
    };
  } catch (error) {
    controller.abort();
    return {
      status: 0,
      firstChunkMs: Number((performance.now() - started).toFixed(3)),
      firstChunkBytes: 0,
      contentType: null,
      error: error instanceof Error ? error.name : "unknown",
    };
  }
}

const snapshot = await requestSnapshot();
const events = await observeEvents(snapshot.lastSeq);
const result = {
  schemaVersion: 1,
  topology: args.get("topology") ?? "unknown",
  baseUrl: new URL(baseUrl).origin,
  count,
  privacy: "aggregate-only",
  snapshot,
  events,
};
const output = args.get("output");
if (output) writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify(result, null, 2));
