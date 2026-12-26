import { randomUUID } from "node:crypto";
import type { NativeOperation, NativeRequest, NativeResult } from "@ramulus/core";
import { controlDevice, SimulatorScreens } from "./native-devices.ts";
import { installNative } from "./native-installer.ts";

type Key = Pick<NativeRequest, "instance" | "commandId">;
type Entry = { payload: string; result: NativeResult; lock: string; done?: Promise<void> };
type Execute = (
  input: NativeOperation,
  progress: (component: NonNullable<NativeResult["component"]>) => void,
  screens: SimulatorScreens,
) => Promise<NativeResult["state"]>;

// These are transient OS operations. Scope receipts to one running Host, so a
// lost response cannot replay an input command after a restart. No frames,
// device logs or subprocess output ever enter SQLite or the event stream.
export class NativeOperations {
  readonly instance = randomUUID();
  readonly screens = new SimulatorScreens();
  private readonly entries = new Map<string, Entry>();
  private readonly execute: Execute;
  constructor(execute: Execute) {
    this.execute = execute;
  }
  result({ instance, commandId }: Key): NativeResult {
    const known = instance === this.instance && this.entries.get(commandId);
    return known ? known.result : { instance, commandId, state: "unknown" };
  }
  installation(): NativeResult | undefined {
    return [...this.entries.values()].find((e) => e.result.installing && e.result.state === "running")?.result;
  }
  async submit(request: NativeRequest) {
    const receipt = this.perform(request);
    if (receipt.state === "running" && ["tap", "key", "swipe"].includes(request.action.kind)) {
      // Let normal input complete in one round trip. Slow operations can still
      // be recovered with the original command id.
      const done = this.entries.get(request.commandId)?.done;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    return receipt;
  }
  perform({ action, instance, commandId }: NativeRequest): NativeResult {
    const key = { instance, commandId };
    if (instance !== this.instance) return { ...key, state: "unknown" };
    const payload = JSON.stringify(action);
    const entry = this.entries.get(commandId);
    if (entry) return entry.payload === payload ? entry.result : { ...key, state: "conflict" };
    const lock = action.kind === "install" ? "install" : action.id;
    if ([...this.entries.values()].some((e) => e.lock === lock && e.result.state === "running"))
      return { ...key, state: "busy" };
    if (this.entries.size >= 1024) {
      const first = [...this.entries].find(([, e]) => e.result.state !== "running");
      if (!first) return { ...key, state: "busy" };
      this.entries.delete(first[0]);
    }
    const result: NativeResult = {
      ...key,
      state: "running",
      ...(action.kind === "install" ? { installing: action.id } : {}),
    };
    const pending: Entry = { payload, lock, result };
    this.entries.set(commandId, pending);
    pending.done = this.execute(
      action,
      (component) => {
        result.component = component;
      },
      this.screens,
    ).then(
      (state) => {
        result.state = state;
      },
      (err: unknown) => {
        result.state =
          err instanceof Error && err.message === "unavailable"
            ? "unavailable"
            : err instanceof Error && err.message === "interrupted"
              ? "unknown"
              : "failed";
      },
    );
    return result;
  }
}

type Manager = { resolveEnv: () => NodeJS.ProcessEnv; nativeBinDir: string };
const sessions = new WeakMap<Manager, NativeOperations>();
export function nativeOperations(manager: Manager) {
  let existing = sessions.get(manager);
  if (!existing) {
    existing = new NativeOperations((action, progress, screens) =>
      action.kind === "install"
        ? installNative(action.id, manager.resolveEnv(), manager.nativeBinDir, progress)
        : controlDevice(manager.resolveEnv(), action, screens),
    );
    sessions.set(manager, existing);
  }
  return existing;
}
