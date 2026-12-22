import { type DirectIceBatch, DirectIceResponse } from "@ramulus/core";

const BATCH_MS = 50;
const RETRY_MS = [150, 300, 600, 1_200, 2_400] as const;

function retryAfterMs(value: string | null) {
  if (!value) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? 0 : Math.max(0, ms);
}

interface ExchangeOptions {
  signal: AbortSignal;
  relayLatency: () => number | null;
  send: (batch: DirectIceBatch, signal: AbortSignal) => Promise<Response>;
  apply: (candidate: string) => Promise<void>;
  localComplete: () => boolean;
  onComplete: (lastProgress: number) => void;
  onUnsupported: () => void;
  onRejected: () => void;
}

/** One bounded exchange per ICE generation. A queued candidate may preempt
 * an empty poll, but never a retry delay or an in-flight acknowledgement. */
export function createIceExchange(options: ExchangeOptions) {
  let session: Pick<DirectIceBatch, "sessionId" | "instanceId" | "grantId"> | undefined;
  const pending: string[] = [];
  const acknowledged = new Set<string>();
  const applied = new Set<string>();
  let localEndSent = false;
  let remoteEnd = false;
  let lastProgress = Date.now();
  let pollMs = 100;
  let failures = 0;
  let retryAt = 0;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Infinity;
  const stop = new AbortController();
  const lifetime = AbortSignal.any([options.signal, stop.signal]);
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
    due = Infinity;
  };
  lifetime.addEventListener("abort", clear, { once: true });

  function schedule(ms: number) {
    if (!session || busy || lifetime.aborted) return;
    const now = Date.now();
    const next = Math.max(now + ms, retryAt);
    if (next >= due) return;
    clear();
    due = next;
    timer = setTimeout(() => void flush(), Math.min(60_000, next - now));
  }

  function retry(res?: Response) {
    const delay = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)] ?? 2_400;
    const suggested = retryAfterMs(res?.headers.get("retry-after") ?? null);
    retryAt = Date.now() + Math.max(delay, suggested);
  }

  async function flush() {
    clear();
    if (!session || busy || lifetime.aborted) return;
    if (retryAt > Date.now()) return schedule(0);
    busy = true;
    // Do not consume a batch until the Host has accepted it. Late arrivals
    // queue behind it and never displace an outstanding acknowledgement.
    const candidates = pending.slice(0, 32);
    const receivedCandidates = [...acknowledged].slice(0, 8);
    const end = options.localComplete() && pending.length === candidates.length && !localEndSent;
    const request = new AbortController();
    const budget = Math.min(4_000, Math.max(2_000, 4 * (options.relayLatency() ?? 1_000)));
    const deadline = setTimeout(() => request.abort(), budget);
    try {
      const res = await options.send(
        {
          ...session,
          candidates,
          ...(receivedCandidates.length ? { receivedCandidates } : {}),
          ...(end ? { endOfCandidates: true } : {}),
        },
        AbortSignal.any([lifetime, request.signal]),
      );
      if (!res.ok || lifetime.aborted || request.signal.aborted) {
        void res.body?.cancel().catch(() => {});
        if (lifetime.aborted) return;
        if (res.status === 404 || res.status === 405 || res.status === 501) {
          stop.abort();
          options.onUnsupported();
        } else if (res.status >= 400 && res.status < 500 && ![408, 425, 429].includes(res.status)) {
          stop.abort();
          options.onRejected();
        } else retry(res);
        return;
      }
      const parsed = DirectIceResponse.safeParse(await res.json());
      if (lifetime.aborted) return;
      if (!parsed.success || request.signal.aborted) return retry();
      retryAt = 0;
      failures = 0;
      pending.splice(0, candidates.length);
      if (candidates.length) lastProgress = Date.now();
      for (const line of receivedCandidates) acknowledged.delete(line);
      if (end) localEndSent = true;
      remoteEnd = parsed.data.endOfCandidates === true;
      let progress = false;
      for (const line of parsed.data.candidates) {
        if (lifetime.aborted) return;
        if (!applied.has(line)) {
          try {
            await options.apply(line);
          } catch {
            // Unsupported candidates stay unacknowledged. A later poll can retry them.
            continue;
          }
          applied.add(line);
          progress = true;
          lastProgress = Date.now();
        }
        acknowledged.add(line);
      }
      pollMs = progress ? 100 : Math.min(500, pollMs * 2);
    } catch {
      if (!lifetime.aborted) retry();
    } finally {
      clearTimeout(deadline);
      busy = false;
      if (!lifetime.aborted) {
        if (retryAt) schedule(0);
        else if (pending.length || (!localEndSent && options.localComplete())) schedule(BATCH_MS);
        else if (acknowledged.size || !remoteEnd) schedule(pollMs);
        else if (localEndSent) options.onComplete(lastProgress);
      }
    }
  }

  return {
    get accepting() {
      return !lifetime.aborted;
    },
    start(ids: NonNullable<typeof session>) {
      session = ids;
      void flush();
    },
    enqueue(candidate: string | null) {
      if (lifetime.aborted) return;
      if (candidate) pending.push(candidate);
      else if (localEndSent) return;
      schedule(BATCH_MS);
    },
    close: () => stop.abort(),
  };
}
