// Sequenced ACK cursor and unsplit-item retention floor for the Phase 2 Agent Execution Relay.
// Ensures Host restarts and backpressure cuts never silently drop uncommitted output or split
// an in-flight streamed item (e.g. a multi-chunk tool call or assistant message) across restarts.

export interface AgentRelayAckFlags {
  readonly held?: boolean;
  readonly forced?: boolean;
  readonly cutKeys?: readonly string[];
}

/** Tracks open streamed items so the relay retains lines back to the earliest open item's start. */
export interface AgentRelayAckFloor {
  observe(seq: number, line: string): void;
  /** Earliest sequence number still required to replay every open item whole through `through`. */
  floor(through?: number, released?: number): number | null;
  /** Continuation keys of open items that would be split by releasing through `through`. */
  cutKeys?(through?: number): string[];
  /** Called once the Host forces a cut through `seq` so open items release earlier lines. */
  released?(seq: number): void;
}

export interface PlannedRelayAck {
  readonly target: number;
  readonly keepFrom: number | null;
  readonly held: boolean;
  readonly force: boolean;
  readonly cutKeys: readonly string[];
}

export interface RelayedAgentAckCoordinatorOptions {
  ackFloor?: AgentRelayAckFloor;
  /** Resolves true once the Host's durable store (SQLite) has committed everything through `target`. */
  durable: (force: boolean) => Promise<boolean>;
  /** Sends the ACK to the detached Agent Holder daemon. */
  ack: (seq: number, keepFrom: number | null, flags: AgentRelayAckFlags, signal?: AbortSignal) => Promise<unknown>;
}

/**
 * Pure state machine tracking what a Host attachment has received, persisted, and released
 * on a relayed Agent process stream.
 */
export class RelayedAgentAckCursor {
  private ackedSeq = 0;
  releasedThrough = 0;
  private savedSeq = 0;
  private keptFrom: number | null = null;
  private askedThrough: number | null = null;
  pendingCut = false;

  get acked(): number {
    return this.ackedSeq;
  }

  get saved(): number {
    return this.savedSeq;
  }

  get keepFrom(): number | null {
    return this.keptFrom;
  }

  get forced(): boolean {
    return this.askedThrough !== null;
  }

  /** Resets cursor state when reattaching to a surviving relayed process after a Host restart. */
  restart(fromSeq: number | undefined, pushedSeq: number): void {
    if (fromSeq === undefined) {
      // A previously held ACK may have covered lines the new attachment must replay.
      this.ackedSeq = Math.min(this.ackedSeq, pushedSeq);
    } else {
      this.askedThrough = null;
      this.ackedSeq = fromSeq;
      this.savedSeq = fromSeq;
      this.releasedThrough = fromSeq;
      this.keptFrom = null;
      this.pendingCut = false;
    }
  }

  /** Records a backpressure ask from the Holder daemon requesting release up to `through`. */
  ask(through: number): void {
    if (through > this.ackedSeq || this.keptFrom !== null) {
      this.askedThrough = Math.max(this.askedThrough ?? 0, through);
    }
  }

  ackedThrough(seq: number): boolean {
    return this.keptFrom === null && this.ackedSeq >= seq;
  }

  needsAck(pushedSeq: number): boolean {
    return !this.ackedThrough(pushedSeq) || this.forced || this.pendingCut;
  }

  /** Computes the next safe ACK plan given `target` (latest pushed seq) and current open-item floor. */
  plan(target: number, ackFloor?: AgentRelayAckFloor): PlannedRelayAck | null {
    if (target < this.ackedSeq) return null;
    const force = this.askedThrough !== null;
    const rawFloor = ackFloor ? ackFloor.floor(target, this.releasedThrough) : null;
    const heldFrom = rawFloor !== null && rawFloor <= target ? rawFloor : null;

    if (force) {
      // Backpressure forced cut: release up to target and record any split open-item keys.
      const cutKeys = ackFloor?.cutKeys ? ackFloor.cutKeys(target) : [];
      return {
        target,
        keepFrom: null,
        held: false,
        force: true,
        cutKeys,
      };
    }

    if (heldFrom !== null) {
      // Hold lines from `heldFrom` onward so an unexpected restart can replay the open item whole.
      if (target === this.ackedSeq && this.keptFrom === heldFrom && !this.pendingCut) {
        return null;
      }
      return {
        target,
        keepFrom: heldFrom,
        held: true,
        force: false,
        cutKeys: [],
      };
    }

    if (target === this.ackedSeq && this.keptFrom === null && !this.pendingCut) {
      return null;
    }
    return {
      target,
      keepFrom: null,
      held: false,
      force: false,
      cutKeys: [],
    };
  }

  /** Marks that durable persistence succeeded through `target`. */
  markSaved(target: number): void {
    if (target > this.savedSeq) this.savedSeq = target;
  }

  /** Commits a completed ACK reply from the Holder daemon into local cursor state (ignores stale targets). */
  commit(plan: PlannedRelayAck, ackFloor?: AgentRelayAckFloor): void {
    if (plan.target < this.ackedSeq) return;
    if (plan.target > this.ackedSeq) this.ackedSeq = plan.target;
    if (plan.keepFrom === null) {
      this.releasedThrough = Math.max(this.releasedThrough, plan.target);
      this.keptFrom = null;
      if (plan.force) {
        ackFloor?.released?.(plan.target);
        this.pendingCut = false;
      }
    } else {
      const releasable = Math.max(0, plan.keepFrom - 1);
      if (releasable > this.releasedThrough) this.releasedThrough = releasable;
      // Never regress keptFrom behind an already-released boundary.
      this.keptFrom = plan.keepFrom > this.releasedThrough ? plan.keepFrom : null;
    }
    if (this.askedThrough !== null && this.releasedThrough >= this.askedThrough) {
      this.askedThrough = null;
    }
  }
}

const ackFlushChains = new WeakMap<RelayedAgentAckCursor, Promise<unknown>>();

/**
 * Serializes durable commit checks (`durable()`) with `RelayedAgentAckCursor` and Holder RPC ACKs
 * per cursor so concurrent flush callers never commit ACKs out of order.
 */
export function flushRelayedAgentAck(
  cursor: RelayedAgentAckCursor,
  pushedSeq: number,
  options: RelayedAgentAckCoordinatorOptions,
  signal?: AbortSignal,
): Promise<PlannedRelayAck | null> {
  const prev = ackFlushChains.get(cursor) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async (): Promise<PlannedRelayAck | null> => {
      const plan = cursor.plan(pushedSeq, options.ackFloor);
      if (!plan) return null;
      const saved = await options.durable(plan.force);
      if (!saved) return null;
      cursor.markSaved(plan.target);
      await options.ack(
        plan.target,
        plan.keepFrom,
        {
          held: plan.held,
          forced: plan.force,
          ...(plan.cutKeys.length > 0 ? { cutKeys: plan.cutKeys } : {}),
        },
        signal,
      );
      cursor.commit(plan, options.ackFloor);
      return plan;
    });
  ackFlushChains.set(cursor, next);
  return next;
}

/**
 * Default NDJSON item-boundary ACK floor tracking open streamed items (`id` / `itemId` / `toolUseId`)
 * across structured agent stdout lines (`start` / `delta` / `end` lifecycle shapes).
 */
export class JsonLineItemAckFloor implements AgentRelayAckFloor {
  private readonly openItems = new Map<string, number>();

  observe(seq: number, line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof parsed.type === "string" ? parsed.type : "";
    const key =
      (typeof parsed.itemId === "string" && parsed.itemId) ||
      (typeof parsed.toolUseId === "string" && parsed.toolUseId) ||
      (typeof parsed.callId === "string" && parsed.callId) ||
      (typeof parsed.id === "string" && parsed.id) ||
      (typeof parsed.index === "number" ? `block:${parsed.index}` : null);
    if (!key) {
      // Whole-turn / whole-message stop events without a top-level ID close all currently open items.
      if (type === "message_stop" || type === "turn_complete") {
        this.openItems.clear();
      }
      return;
    }

    if (
      type === "item_start" ||
      type === "tool_start" ||
      type === "content_block_start" ||
      type === "message_start" ||
      type === "item_delta" ||
      type === "tool_delta" ||
      type === "content_block_delta"
    ) {
      if (!this.openItems.has(key)) {
        this.openItems.set(key, seq);
      }
      return;
    }
    if (
      type === "item_end" ||
      type === "tool_end" ||
      type === "tool_result" ||
      type === "content_block_stop" ||
      type === "message_stop" ||
      type === "turn_complete"
    ) {
      this.openItems.delete(key);
    }
  }

  floor(through?: number, released?: number): number | null {
    let min: number | null = null;
    for (const startSeq of this.openItems.values()) {
      if (through !== undefined && startSeq > through) continue;
      if (released !== undefined && startSeq <= released) continue;
      if (min === null || startSeq < min) min = startSeq;
    }
    return min;
  }

  cutKeys(through?: number): string[] {
    const keys: string[] = [];
    for (const [key, startSeq] of this.openItems.entries()) {
      if (through !== undefined && startSeq > through) continue;
      keys.push(key);
    }
    return keys;
  }

  released(seq: number): void {
    for (const [key, startSeq] of [...this.openItems.entries()]) {
      if (startSeq <= seq) {
        this.openItems.delete(key);
      }
    }
  }

  openCount(): number {
    return this.openItems.size;
  }
}
