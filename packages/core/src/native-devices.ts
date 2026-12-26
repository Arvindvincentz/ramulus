import { z } from "zod";

export const NativeInstallId = z.enum(["gh", "android", "adb", "emulator", "axe", "androidKit"]);
export type NativeInstallId = z.infer<typeof NativeInstallId>;
const NativePackage = z.enum(["gh", "android", "adb", "emulator", "axe"]);
export const NativeInstallPlan = z.object({
  id: NativeInstallId,
  method: z.enum(["google", "brew", "winget", "sdk", "sdkmanager", "axe"]),
  packages: z.array(NativePackage),
});
export type NativeInstallPlan = z.infer<typeof NativeInstallPlan>;

const target = z.string().min(1).max(240);
export const NativeDevice = z.object({
  id: target,
  kind: z.enum(["android", "avd", "simulator"]),
  name: z.string().max(160),
  detail: z.string().max(180),
  state: z.enum(["ready", "stopped", "offline", "unauthorized", "starting", "broken"]),
  avd: z.string().max(128).optional(),
  androidApi: z.number().int().positive().max(999).optional(),
  // Absent on older Hosts. Simulator input is opt-in and always target-bound.
  simulatorInput: z.enum(["axe", "setup", "incompatible"]).optional(),
});
export type NativeDevice = z.infer<typeof NativeDevice>;
export const NativeInventory = z.object({
  instance: z.string(),
  devices: z.array(NativeDevice),
  issues: z.array(z.enum(["adb", "emulator", "simctl"])),
});
export type NativeInventory = z.infer<typeof NativeInventory>;
export const NativeRead = z.discriminatedUnion("kind", [
  z.strictObject({
    id: target,
    kind: z.literal("screen"),
    previous: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  z.strictObject({ id: target, kind: z.literal("logs") }),
]);
export type NativeRead = z.infer<typeof NativeRead>;
const coordinate = z.number().int().min(0).max(16383);
const dimension = z.number().int().min(1).max(16384);
const point = {
  x: coordinate,
  y: coordinate,
  // Simulator gestures must refer to the frame that was on screen at pointer-down.
  frame: z.strictObject({ width: dimension, height: dimension }).optional(),
};
export const NativeDeviceAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("start"), id: target }),
  z.strictObject({ kind: z.literal("stop"), id: target }),
  z.strictObject({ kind: z.literal("key"), id: target, key: z.enum(["home", "back", "recent"]) }),
  z.strictObject({ kind: z.literal("tap"), id: target, ...point }),
  z.strictObject({
    kind: z.literal("swipe"),
    id: target,
    ...point,
    endX: coordinate,
    endY: coordinate,
    duration: z.number().int().min(80).max(1500),
  }),
]);
export type NativeDeviceAction = z.infer<typeof NativeDeviceAction>;
export const NativeOperation = z.union([
  NativeDeviceAction,
  z.strictObject({ kind: z.literal("install"), id: NativeInstallId }),
]);
export type NativeOperation = z.infer<typeof NativeOperation>;
export const NativeOperationKey = z.strictObject({
  instance: z.string().uuid(),
  commandId: z.string().regex(/^c-[0-9a-f-]{32,36}$/),
});
export const NativeRequest = NativeOperationKey.extend({ action: NativeOperation });
export type NativeRequest = z.infer<typeof NativeRequest>;
export const NativeResult = NativeOperationKey.extend({
  state: z.enum(["running", "ok", "failed", "unavailable", "busy", "manual", "unknown", "conflict"]),
  installing: NativeInstallId.optional(),
  component: NativePackage.optional(),
});
export type NativeResult = z.infer<typeof NativeResult>;
export const NativeLogs = z.object({ text: z.string().max(128 * 1024) });
export const NativeRoutes = {
  inventory: "/api/system/cli/native/devices",
  read: "/api/system/cli/native/read",
  perform: "/api/system/cli/native/perform",
  result: "/api/system/cli/native/result",
} as const;
