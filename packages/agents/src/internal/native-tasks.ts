import type { AgentEvent } from "@ramulus/core";
import { arr, obj, str } from "./json.ts";

/** Only native job IDs and their originating calls leave the adapter. */
export class NativeTaskList {
  readonly #calls = new Map<string, string | null>();
  readonly #settled = new Set<string>();
  readonly #emit: (event: AgentEvent) => void;
  readonly #session: () => string | undefined;
  constructor(session: () => string | undefined, emit: (event: AgentEvent) => void) {
    this.#session = session;
    this.#emit = emit;
  }

  get active() {
    return this.#calls.size > 0;
  }

  #publish() {
    const nativeId = this.#session();
    if (nativeId)
      this.#emit({
        type: "tasks.updated",
        nativeId,
        tasks: Array.from(this.#calls, ([id, callId]) => ({ id, callId })),
      });
  }

  #add(id: string, callId: string | null): boolean {
    if (!id.trim() || this.#settled.has(id) || (this.#calls.has(id) && (this.#calls.get(id) !== null || !callId)))
      return false;
    this.#calls.set(id, callId);
    return true;
  }

  start(id: string, callId: string | null) {
    if (this.#add(id, callId)) this.#publish();
  }

  finish(id: string, final = false) {
    if (final) this.#settled.add(id);
    if (this.#calls.delete(id)) this.#publish();
  }
  clear() {
    this.#settled.clear();
    if (!this.active) return;
    this.#calls.clear();
    this.#publish();
  }

  // OMP can finish the ACP tool call while its detached Bash/Eval job still runs.
  // Later progress and wait snapshots carry the same native job identity.
  ompResult(callId: string, rawOutput: unknown) {
    const details = obj(obj(rawOutput).details);
    // Progress and results can race in a prompt. A terminal job must not
    // reappear on a late progress frame. Forget this history at prompt end.
    let changed = false;
    const apply = (id: string, state: unknown, origin: string | null) => {
      if (!id.trim() || this.#settled.has(id)) return;
      if (state === "running") {
        if (this.#add(id, origin)) changed = true;
      } else if (state === "completed" || state === "failed" || state === "cancelled") {
        this.#settled.add(id);
        if (this.#calls.delete(id)) changed = true;
      }
    };
    const job = obj(details.async);
    if (job.type === "bash" || job.type === "eval") apply(str(job.jobId), job.state, callId);
    // Shell children may be published when a foreground command returns.
    for (const raw of arr(details.backgroundJobs)) {
      const child = obj(raw);
      if (Number.isSafeInteger(child.token) && typeof child.label === "string") apply(str(child.id), "running", callId);
    }
    if (["wait", "cancel", "jobs"].includes(str(details.op))) {
      for (const value of arr(details.jobs)) {
        const row = obj(value);
        if (row.type === "bash" || row.type === "eval") apply(str(row.id), row.status, null);
      }
    }
    // A wait can cover only a subset. Publish one coherent change per frame.
    if (changed) this.#publish();
  }
}
