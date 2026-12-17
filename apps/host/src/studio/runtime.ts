import type { StudioCapture } from "@ramulus/core";
import type { ComputerActor } from "../computer/coordinator.ts";
import type { HostInstance } from "../host.ts";

type Job = { controller: AbortController; done: Promise<void>; ownerAgentId: string | null };
type Recording = {
  actor: ComputerActor;
  session: string;
  dir: string;
  start: number;
  capture: StudioCapture;
  take: string;
};

// Keep active sessions, in-flight jobs and their locks across HTTP handler reloads.
// The kernel must not import the command or workspace handlers used by Studio.
class StudioRuntime {
  readonly recordings = new Map<string, Recording>();
  readonly jobs = new Map<string, Job>();
  readonly busy = new Set<string>();
  disposed = false;

  async shutdown() {
    this.disposed = true;
    const jobs = Array.from(this.jobs.values());
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map((j) => j.done));
  }
}

const runtimes = new WeakMap<HostInstance, StudioRuntime>();
export function studioRuntime(host: HostInstance) {
  let runtime = runtimes.get(host);
  if (!runtime) {
    runtime = new StudioRuntime();
    runtimes.set(host, runtime);
  }
  return runtime;
}
