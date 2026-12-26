import { type HostClient, HostRequestError, newCommandId } from "@ramulus/client";
import type { NativeOperation, NativeResult } from "@ramulus/core";

type Devices = NonNullable<HostClient["nativeDevices"]>;

// Recovery only queries the original receipt. In particular never resubmit a
// gesture, even if the device has disappeared and come back with the same name.
export async function runNative(
  devices: Devices,
  instance: string,
  action: NativeOperation,
  signal: AbortSignal,
  progress?: (component: NonNullable<NativeResult["component"]>) => void,
): Promise<NativeResult["state"]> {
  const key = { instance, commandId: newCommandId() };
  let result: NativeResult | undefined;
  try {
    result = await devices.perform({ ...key, action }, signal);
  } catch (e) {
    if (e instanceof HostRequestError && [401, 403, 404].includes(e.status)) return "unavailable";
  }
  return waitNative(devices, key, action.kind, signal, result, progress);
}

export async function waitNative(
  devices: Devices,
  key: Pick<NativeResult, "instance" | "commandId">,
  kind: NativeOperation["kind"],
  signal: AbortSignal,
  initial?: NativeResult,
  progress?: (component: NonNullable<NativeResult["component"]>) => void,
): Promise<NativeResult["state"]> {
  let result = initial;
  const deadline = Date.now() + (kind === "install" ? 1800000 : 210000);
  let polls = 0;
  let failures = 0;
  while (!signal.aborted && Date.now() < deadline) {
    if (result && result.state !== "running") return result.state;
    if (result?.component) progress?.(result.component);
    const delay =
      kind === "install"
        ? Math.min(3000, 1000 + polls++ * 250)
        : kind === "start" || kind === "stop"
          ? 650
          : Math.min(1000, 120 + polls++ * 120);
    await new Promise((resolve) => setTimeout(resolve, failures ? 900 : delay));
    if (signal.aborted) break;
    try {
      result = await devices.result(key, signal);
      failures = 0;
    } catch {
      if (++failures >= (kind === "install" ? 10 : 3)) break;
    }
  }
  return "unknown";
}
