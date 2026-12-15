// Out-of-band live command output hub and wire-boundary output capper (inspired by t3code CommandOutputHub
// + Paseo timeline-sync 64 KiB boundary). Keeps live command stdout/stderr deltas off the durable event log
// and delivers throttled rolling tails only to subscribers who explicitly expand a running command card.

export const WIRE_TOOL_OUTPUT_CAP_BYTES = 64 * 1024;
const DEFAULT_MAX_TAIL_BYTES = 64 * 1024;
const DEFAULT_THROTTLE_MS = 50;
const DEFAULT_COMPLETED_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_COMMANDS = 128;
const MAX_PENDING_SUBSCRIBER_KEYS = 256;

export interface CommandOutputSnapshot {
  readonly key: string;
  readonly agentId: string;
  readonly toolUseId: string;
  readonly text: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly completed: boolean;
  readonly exitCode: number | null;
  readonly seq: number;
  readonly updatedAt: number;
}

export interface CommandOutputEvent {
  readonly type: "delta" | "complete";
  readonly delta: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly completed: boolean;
  readonly exitCode: number | null;
  readonly seq: number;
}

export type CommandOutputListener = (event: CommandOutputEvent) => void;

export interface CappedWireToolOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly fullBytes: number;
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  let end = Math.min(buf.length, Math.max(0, maxBytes));
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  let start = Math.max(0, buf.length - Math.max(0, maxBytes));
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

/**
 * Caps tool/command output at the wire boundary (default 64 KiB UTF-8) strictly within `maxBytes`
 * on UTF-8 / code-point boundaries so reopening history or streaming tool calls never ships oversized payloads.
 */
export function capWireToolOutput(raw: string, maxBytes = WIRE_TOOL_OUTPUT_CAP_BYTES): CappedWireToolOutput {
  const fullBytes = Buffer.byteLength(raw, "utf8");
  const limit = Math.max(16, Math.floor(maxBytes));
  if (fullBytes <= limit) {
    return { text: raw, truncated: false, fullBytes };
  }
  const buf = Buffer.from(raw, "utf8");
  const maxMarkerBytes = Buffer.byteLength(`\n… [${fullBytes} bytes omitted at wire boundary] …\n`, "utf8");
  if (limit <= maxMarkerBytes + 32) {
    // Tight custom budget: return clean UTF-8 prefix strictly <= limit bytes.
    return {
      text: sliceUtf8Head(buf, limit),
      truncated: true,
      fullBytes,
    };
  }
  const available = limit - maxMarkerBytes;
  const headBudget = Math.floor(available * 0.35);
  const tailBudget = Math.max(1, available - headBudget);

  let headEnd = Math.min(buf.length, headBudget);
  while (headEnd > 0 && ((buf[headEnd] ?? 0) & 0xc0) === 0x80) headEnd -= 1;

  let tailStart = Math.max(headEnd, buf.length - tailBudget);
  while (tailStart < buf.length && ((buf[tailStart] ?? 0) & 0xc0) === 0x80) tailStart += 1;

  const omitted = Math.max(1, tailStart - headEnd);
  const headText = buf.subarray(0, headEnd).toString("utf8");
  const tailText = buf.subarray(tailStart).toString("utf8");
  return {
    text: `${headText}\n… [${omitted} bytes omitted at wire boundary] …\n${tailText}`,
    truncated: true,
    fullBytes,
  };
}

interface SubscriberState {
  listener: CommandOutputListener;
  pendingDelta: string[];
  pendingBytes: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface CommandEntry {
  readonly key: string;
  readonly agentId: string;
  readonly toolUseId: string;
  chunks: string[];
  chunkBytes: number[];
  tailBytes: number;
  totalBytes: number;
  truncated: boolean;
  completed: boolean;
  exitCode: number | null;
  seq: number;
  updatedAt: number;
  completedAt: number | null;
  subscribers: Set<SubscriberState>;
}

function makeKey(agentId: string, toolUseId: string): string {
  return `${agentId}\0${toolUseId}`;
}

export class CommandOutputHub {
  private readonly maxTailBytes: number;
  private readonly throttleMs: number;
  private readonly completedTtlMs: number;
  private readonly maxCommands: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CommandEntry>();
  /** Listeners waiting on a command key that has not emitted its first chunk yet (no phantom entries!). */
  private readonly pendingSubscribers = new Map<string, Set<SubscriberState>>();

  constructor(
    options: {
      maxTailBytes?: number;
      throttleMs?: number;
      completedTtlMs?: number;
      maxCommands?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxTailBytes = Math.max(1024, options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
    this.throttleMs = Math.max(5, options.throttleMs ?? DEFAULT_THROTTLE_MS);
    this.completedTtlMs = Math.max(1_000, options.completedTtlMs ?? DEFAULT_COMPLETED_TTL_MS);
    this.maxCommands = Math.max(8, options.maxCommands ?? DEFAULT_MAX_COMMANDS);
    this.now = options.now ?? Date.now;
  }

  append(agentId: string, toolUseId: string, chunk: string): CommandOutputSnapshot {
    const entry = this.ensureEntry(agentId, toolUseId);
    if (!chunk || entry.completed) return this.toSnapshot(entry);

    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    entry.totalBytes += chunkBytes;
    entry.chunks.push(chunk);
    entry.chunkBytes.push(chunkBytes);
    entry.tailBytes += chunkBytes;
    entry.seq += 1;
    entry.updatedAt = this.now();

    // Trim oldest bytes accurately without losing almost an entire maxTailBytes window on large chunks.
    while (entry.tailBytes > this.maxTailBytes && entry.chunks.length > 0) {
      const excess = entry.tailBytes - this.maxTailBytes;
      const oldestBytes = entry.chunkBytes[0] ?? 0;
      if (oldestBytes <= excess && entry.chunks.length > 1) {
        entry.chunks.shift();
        entry.chunkBytes.shift();
        entry.tailBytes -= oldestBytes;
        entry.truncated = true;
      } else {
        const oldest = entry.chunks[0] ?? "";
        const keepBytes = Math.max(0, oldestBytes - excess);
        const trimmed = sliceUtf8Tail(Buffer.from(oldest, "utf8"), keepBytes);
        const trimmedBytes = Buffer.byteLength(trimmed, "utf8");
        entry.chunks[0] = trimmed;
        entry.chunkBytes[0] = trimmedBytes;
        entry.tailBytes = entry.tailBytes - oldestBytes + trimmedBytes;
        entry.truncated = true;
        break;
      }
    }

    for (const sub of entry.subscribers) {
      sub.pendingDelta.push(chunk);
      sub.pendingBytes += chunkBytes;
      // Bound per-subscriber pending throttle queue to maxTailBytes so bursts cannot OOM subscribers.
      while (sub.pendingBytes > this.maxTailBytes && sub.pendingDelta.length > 1) {
        const dropped = sub.pendingDelta.shift() ?? "";
        sub.pendingBytes -= Buffer.byteLength(dropped, "utf8");
      }
      if (sub.pendingBytes > this.maxTailBytes && sub.pendingDelta.length === 1) {
        const only = sub.pendingDelta[0] ?? "";
        const trimmed = sliceUtf8Tail(Buffer.from(only, "utf8"), this.maxTailBytes);
        sub.pendingDelta[0] = trimmed;
        sub.pendingBytes = Buffer.byteLength(trimmed, "utf8");
      }
      if (sub.timer === null) {
        sub.timer = setTimeout(() => {
          sub.timer = null;
          this.flushSubscriber(entry, sub, "delta");
        }, this.throttleMs);
        sub.timer.unref?.();
      }
    }

    return this.toSnapshot(entry);
  }

  complete(agentId: string, toolUseId: string, exitCode: number | null = null): CommandOutputSnapshot | null {
    const key = makeKey(agentId, toolUseId);
    const existing = this.entries.get(key);
    const pending = this.pendingSubscribers.get(key);
    if (!existing && (!pending || pending.size === 0)) return null;
    const entry = existing ?? this.ensureEntry(agentId, toolUseId);
    if (entry.completed) return this.toSnapshot(entry);

    entry.completed = true;
    entry.exitCode = exitCode;
    entry.completedAt = this.now();
    entry.updatedAt = entry.completedAt;
    entry.seq += 1;

    for (const sub of [...entry.subscribers]) {
      if (sub.timer !== null) {
        clearTimeout(sub.timer);
        sub.timer = null;
      }
      this.flushSubscriber(entry, sub, "complete");
    }
    this.prune();
    return this.toSnapshot(entry);
  }

  snapshot(agentId: string, toolUseId: string): CommandOutputSnapshot | null {
    const entry = this.entries.get(makeKey(agentId, toolUseId));
    return entry ? this.toSnapshot(entry) : null;
  }

  /**
   * Subscribes an expanded command view to throttled live output deltas without creating phantom
   * command entries for unknown `toolUseId`s; returns an unsubscribe callback.
   */
  subscribe(agentId: string, toolUseId: string, listener: CommandOutputListener): () => void {
    const key = makeKey(agentId, toolUseId);
    const sub: SubscriberState = { listener, pendingDelta: [], pendingBytes: 0, timer: null };
    const existing = this.entries.get(key);
    if (existing) {
      existing.subscribers.add(sub);
    } else {
      if (!this.pendingSubscribers.has(key) && this.pendingSubscribers.size >= MAX_PENDING_SUBSCRIBER_KEYS) {
        const oldestKey = this.pendingSubscribers.keys().next().value;
        if (oldestKey !== undefined) this.pendingSubscribers.delete(oldestKey);
      }
      let set = this.pendingSubscribers.get(key);
      if (!set) {
        set = new Set();
        this.pendingSubscribers.set(key, set);
      }
      set.add(sub);
    }

    return () => {
      if (sub.timer !== null) {
        clearTimeout(sub.timer);
        sub.timer = null;
      }
      sub.pendingDelta.length = 0;
      sub.pendingBytes = 0;
      const liveEntry = this.entries.get(key);
      liveEntry?.subscribers.delete(sub);
      const pendingSet = this.pendingSubscribers.get(key);
      if (pendingSet) {
        pendingSet.delete(sub);
        if (pendingSet.size === 0) this.pendingSubscribers.delete(key);
      }
    };
  }

  subscriberCount(agentId: string, toolUseId: string): number {
    const key = makeKey(agentId, toolUseId);
    return (this.entries.get(key)?.subscribers.size ?? 0) + (this.pendingSubscribers.get(key)?.size ?? 0);
  }

  activeCount(): number {
    return this.entries.size;
  }

  /** Notifies all active subscribers of completion/shutdown and releases all buffers cleanly. */
  clear(): void {
    for (const entry of this.entries.values()) {
      for (const sub of [...entry.subscribers]) {
        if (sub.timer !== null) {
          clearTimeout(sub.timer);
          sub.timer = null;
        }
        try {
          sub.listener({
            type: "complete",
            delta: "",
            totalBytes: entry.totalBytes,
            truncated: entry.truncated,
            completed: true,
            exitCode: entry.exitCode,
            seq: entry.seq + 1,
          });
        } catch {
          // Ignore subscriber errors during shutdown.
        }
      }
      entry.subscribers.clear();
    }
    this.entries.clear();
    for (const set of this.pendingSubscribers.values()) {
      for (const sub of [...set]) {
        if (sub.timer !== null) clearTimeout(sub.timer);
        try {
          sub.listener({
            type: "complete",
            delta: "",
            totalBytes: 0,
            truncated: false,
            completed: true,
            exitCode: null,
            seq: 1,
          });
        } catch {
          // Ignore subscriber errors during shutdown.
        }
      }
    }
    this.pendingSubscribers.clear();
  }

  private ensureEntry(agentId: string, toolUseId: string): CommandEntry {
    const key = makeKey(agentId, toolUseId);
    let entry = this.entries.get(key);
    if (entry) return entry;
    this.prune();
    while (this.entries.size >= this.maxCommands) {
      let victimKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, item] of this.entries.entries()) {
        if (item.subscribers.size > 0) continue;
        if (item.updatedAt < oldestTs) {
          oldestTs = item.updatedAt;
          victimKey = k;
        }
      }
      // If all entries have active subscribers, evict the oldest completed entry; otherwise oldest overall.
      if (!victimKey) {
        for (const [k, item] of this.entries.entries()) {
          if (item.updatedAt < oldestTs) {
            oldestTs = item.updatedAt;
            victimKey = k;
          }
        }
      }
      if (!victimKey) break;
      this.entries.delete(victimKey);
    }
    const subscribers = this.pendingSubscribers.get(key) ?? new Set<SubscriberState>();
    this.pendingSubscribers.delete(key);
    entry = {
      key,
      agentId,
      toolUseId,
      chunks: [],
      chunkBytes: [],
      tailBytes: 0,
      totalBytes: 0,
      truncated: false,
      completed: false,
      exitCode: null,
      seq: 0,
      updatedAt: this.now(),
      completedAt: null,
      subscribers,
    };
    this.entries.set(key, entry);
    return entry;
  }

  private flushSubscriber(entry: CommandEntry, sub: SubscriberState, type: "delta" | "complete"): void {
    const delta = sub.pendingDelta.length > 0 ? sub.pendingDelta.join("") : "";
    sub.pendingDelta.length = 0;
    sub.pendingBytes = 0;
    if (type === "delta" && !delta) return;
    try {
      sub.listener({
        type,
        delta,
        totalBytes: entry.totalBytes,
        truncated: entry.truncated,
        completed: entry.completed,
        exitCode: entry.exitCode,
        seq: entry.seq,
      });
    } catch {
      // Isolate subscriber listener errors.
    }
  }

  private prune(): void {
    const cutoff = this.now() - this.completedTtlMs;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.completed && entry.subscribers.size === 0 && (entry.completedAt ?? 0) < cutoff) {
        this.entries.delete(key);
      }
    }
  }

  private toSnapshot(entry: CommandEntry): CommandOutputSnapshot {
    return {
      key: entry.key,
      agentId: entry.agentId,
      toolUseId: entry.toolUseId,
      text: entry.chunks.join(""),
      totalBytes: entry.totalBytes,
      truncated: entry.truncated,
      completed: entry.completed,
      exitCode: entry.exitCode,
      seq: entry.seq,
      updatedAt: entry.updatedAt,
    };
  }
}
