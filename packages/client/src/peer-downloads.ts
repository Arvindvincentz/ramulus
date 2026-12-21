// Only compare complete, similarly sized binary reads within one verified
// connection. No persisted paths or synthetic speed tests.
import { resumableBinarySize, resumableBinarySuffix } from "@ramulus/core";

const MIN_BYTES = 512 * 1024;
const TTL_MS = 60_000;
const MAX_SAMPLES = 3;
type Sample = {
  at: number;
  ms: number;
  bytes: number;
  resource: string;
  etag?: string | undefined;
  digest?: Promise<Uint8Array | null> | undefined;
};
async function checksum(blob: Blob) {
  try {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  } catch {
    return null;
  }
}
function representationDigest(value: string | null) {
  const encoded = value?.match(/^sha-256=:([a-zA-Z0-9+/]{43}=):$/)?.[1];
  if (!encoded) return null;
  const raw = atob(encoded);
  return raw.length === 32 && btoa(raw) === encoded ? Uint8Array.from(raw, (c) => c.charCodeAt(0)) : null;
}
interface ResumePlan {
  digest: Promise<Uint8Array | null> | "host";
  delayMs: number;
  bytes: number;
}

export class PeerDownloadHistory {
  private readonly samples: { ws: Sample[]; udp: Sample[] } = { ws: [], udp: [] };
  // Each Direct channel is measured independently. A retired channel
  // must never make a new ICE pair inherit its file routing preference.
  private readonly direct = new WeakMap<typeof fetch, Sample[]>();
  private readonly sizes = new Map<string, Sample>();
  private readonly rescued = new WeakMap<typeof fetch, { resource: string; until: number }>();
  markRescued(send: typeof fetch, resource: string, now = Date.now()) {
    this.rescued.set(send, { resource, until: now + 30_000 });
  }
  recentlyRescued(send: typeof fetch, resource: string, now = Date.now()) {
    const entry = this.rescued.get(send);
    return entry?.resource === resource && now < entry.until;
  }

  record(
    resource: string,
    via: "udp" | "ws" | typeof fetch,
    bytes: number,
    ms: number,
    at = Date.now(),
    etag?: string,
    blob?: Blob,
  ) {
    const valid = Number.isSafeInteger(bytes) && bytes >= MIN_BYTES && ms > 0 && Number.isFinite(ms);
    if (typeof via === "function") {
      // Do not publish file sizes learned on Direct into the separate
      // UDP relay policy. It may try a previously unmeasured WebSocket.
      const previous = this.direct.get(via);
      if (!valid || !etag) {
        if (previous?.some((s) => s.resource === resource)) this.direct.delete(via);
        return;
      }
      const recent = previous ?? [];
      if (recent.length >= MAX_SAMPLES) recent.shift();
      recent.push({ bytes, ms, at, resource, etag });
      if (!previous) this.direct.set(via, recent);
      return;
    }
    this.sizes.delete(resource);
    if (!valid) return;
    if (this.sizes.size >= 16) {
      const oldest = this.sizes.keys().next().value;
      if (oldest !== undefined) this.sizes.delete(oldest);
    }
    const digest =
      via === "ws" && etag && blob && blob.size === bytes && resumableBinarySize(bytes) ? checksum(blob) : undefined;
    const sample = { bytes, ms, at, resource, etag, digest };
    this.sizes.set(resource, sample);
    const list = this.samples[via];
    if (list.length >= MAX_SAMPLES) list.shift();
    list.push(sample);
  }

  resumePlan(
    resource: string,
    headers: Headers,
    now = Date.now(),
    host?: { instanceId: string; relayMs: number },
  ): ResumePlan | undefined {
    const bytes = Number(headers.get("content-length"));
    const etag = headers.get("etag");
    if (
      !resumableBinarySize(bytes) ||
      !etag ||
      headers.get("accept-ranges") !== "bytes" ||
      headers.get("x-ramulus-relay-metered") !== "0" ||
      !headers.get("x-ramulus-host-id") ||
      !headers.get("x-ramulus-data-epoch") ||
      headers.has("content-encoding") ||
      headers.has("content-range")
    )
      return;
    const matches = this.samples.ws.filter(
      (sample) =>
        sample.resource === resource &&
        sample.etag === etag &&
        sample.bytes === bytes &&
        now >= sample.at &&
        now - sample.at < TTL_MS,
    );
    const digest = matches.at(-1)?.digest;
    if (!digest) {
      if (
        !host ||
        headers.get("x-ramulus-instance-id") !== host.instanceId ||
        !Number.isFinite(host.relayMs) ||
        host.relayMs < 0
      )
        return;
      const comparable = this.samples.ws.filter(
        (s) => s.etag && now >= s.at && now - s.at < TTL_MS && s.bytes >= bytes / 2 && s.bytes <= 2 * bytes,
      );
      const estimated = Math.max(0, ...comparable.map((s) => (s.ms * bytes) / s.bytes));
      // First read: use the paired Host's representation digest on demand.
      // Never require a speculative GET just to populate a timing history.
      return { digest: "host", bytes, delayMs: Math.ceil(Math.max(1200, host.relayMs * 6, estimated * 3)) };
    }
    return { digest, bytes, delayMs: Math.max(1000, Math.ceil(3 * Math.max(...matches.map((sample) => sample.ms)))) };
  }

  preferWebSocket(resource: string, now = Date.now(), direct?: typeof fetch) {
    const prior = this.sizes.get(resource);
    if (!prior || now < prior.at || now - prior.at >= TTL_MS || (direct && !prior.etag)) return false;
    const elapsed = (sample: Sample) => (sample.ms * prior.bytes) / sample.bytes;
    const comparable = (sample: Sample) => {
      if (now < sample.at || now - sample.at >= TTL_MS) return false;
      // Leaving Direct for a file requires real timings for this version
      // on both paths. Do not spend Relay traffic just to gather samples.
      if (direct) return sample.resource === resource && sample.etag === prior.etag && sample.bytes === prior.bytes;
      return sample.bytes >= prior.bytes / 2 && sample.bytes <= prior.bytes * 2;
    };
    const channel = direct ? this.direct.get(direct) : this.samples.udp;
    const dataTimes = channel?.filter(comparable).map(elapsed);
    if (!dataTimes || dataTimes.length < MAX_SAMPLES) return false;
    const ws = this.samples.ws.filter(comparable).map(elapsed);
    // Only a UDP relay can try an unmeasured standby after three reads.
    if (!ws.length) return !direct;
    const slowestWs = Math.max(...ws);
    const medianData = dataTimes.sort((a, b) => a - b)[1];
    return medianData !== undefined && slowestWs <= medianData * 0.8 && medianData - slowestWs >= 20;
  }
}

/** For a full binary read only. Prefer the original if it catches up.
 * A matching weak validator alone cannot authorize joining two bodies. */
export async function readWithStandby(
  primary: Response,
  plan: ResumePlan,
  signal: AbortSignal,
  open: (offset: number, signal: AbortSignal) => Promise<Response | undefined>,
  onRescue?: () => void,
  isTransportLoss?: (error: unknown) => boolean,
): Promise<Blob> {
  signal.throwIfAborted();
  if (!primary.body) return primary.blob();
  const limit = Math.ceil((3 * plan.bytes) / 4);
  const primaryStop = new AbortController();
  const standbyStop = new AbortController();
  const standbySignal = AbortSignal.any([signal, standbyStop.signal]);
  let received = 0;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const stream = primary.body.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (!standbySignal.aborted) {
          if (received >= limit || parts.length >= 512) {
            standbyStop.abort();
            parts.length = 0;
          } else parts.push(chunk);
        }
        controller.enqueue(chunk);
      },
    }),
    { signal: AbortSignal.any([signal, primaryStop.signal]) },
  );
  const original = new Response(stream, { headers: primary.headers }).blob();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let replacement: Blob | undefined;
  let lost = false;
  let wake: (() => void) | undefined;
  const backup = async () => {
    const wait = (ms: number) =>
      new Promise<void>((done) => {
        wake = done;
        timer = setTimeout(done, ms);
      });
    // A new SCTP association can accelerate after a slow initial flight.
    // Re-evaluate several intervals instead of treating early progress as a
    // guarantee that the remainder will stay fast.
    const half = Math.max(1, Math.floor(plan.delayMs / 2));
    let midpoint = 0;
    for (let interval = 1; interval <= 5; interval++) {
      await wait(half);
      wake = undefined;
      if (standbySignal.aborted) return original;
      if (lost) break;
      const progress = received - midpoint;
      if (interval >= 2 && received && progress < plan.bytes / 8 && (progress < midpoint || progress === 0)) break;
      if (interval === 5) return original;
      midpoint = received;
    }
    const expected = await plan.digest;
    if (!expected || standbySignal.aborted || !resumableBinarySuffix(plan.bytes, received, plan.bytes - 1))
      return original;
    const offset = received;
    const prefix = new Blob(parts);
    const gate = AbortSignal.any([standbySignal, AbortSignal.timeout(Math.min(15_000, plan.delayMs * 3))]);
    try {
      const res = await open(offset, gate);
      if (!res) return original;
      const same =
        res.status === 206 &&
        !res.headers.has("content-encoding") &&
        res.headers.get("content-range") === `bytes ${offset}-${plan.bytes - 1}/${plan.bytes}` &&
        res.headers.get("content-length") === String(plan.bytes - offset) &&
        res.headers.get("x-ramulus-relay-metered") === "0" &&
        [
          "etag",
          "content-type",
          "x-ramulus-mime",
          "x-ramulus-host-id",
          "x-ramulus-data-epoch",
          "x-ramulus-instance-id",
        ].every((name) => res.headers.get(name) === primary.headers.get(name));
      const digest = expected === "host" ? representationDigest(res.headers.get("repr-digest")) : expected;
      if (!same || !digest || gate.aborted || !res.body) {
        void res.body?.cancel().catch(() => {});
        return original;
      }
      let remaining = plan.bytes - offset;
      const checked = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            remaining -= chunk.byteLength;
            if (remaining < 0) throw new Error("Unexpected Relay range length");
            controller.enqueue(chunk);
          },
        }),
        { signal: gate },
      );
      const suffix = await new Response(checked, { headers: res.headers }).blob();
      if (gate.aborted || remaining !== 0 || suffix.size !== plan.bytes - offset) return original;
      const combined = new Blob([prefix, suffix], { type: suffix.type });
      const actual = await checksum(combined);
      if (!gate.aborted && actual && actual.every((v, i) => digest[i] === v)) {
        replacement = combined;
        return combined;
      }
    } catch {
      // Optional standby errors must not cancel the in-flight body.
    }
    return original;
  };
  try {
    const fallback = backup();
    // Transport closure after headers is distinct from caller cancellation.
    // Wake the existing request or wait for it if it is already in flight.
    const preferred = original.catch((error) => {
      if (standbySignal.aborted || !received || !isTransportLoss?.(error)) throw error;
      lost = true;
      clearTimeout(timer);
      wake?.();
      return fallback;
    });
    const result = await Promise.race([preferred, fallback]);
    signal.throwIfAborted();
    if (result === replacement) onRescue?.();
    return result;
  } finally {
    clearTimeout(timer);
    primaryStop.abort();
    standbyStop.abort();
  }
}
