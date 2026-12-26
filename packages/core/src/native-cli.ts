import { z } from "zod";
import { NativeInstallPlan, NativeResult } from "./native-devices.ts";

// Only these IDs can be referenced by Skills. Executables, flags and download
// destinations are product-owned and never come from Skill text.
export const NativeCliId = z.enum(["gh", "android", "adb", "emulator", "simctl", "devicectl", "axe"]);
export type NativeCliId = z.infer<typeof NativeCliId>;
export const NativeCliDeclarations = z.array(NativeCliId).max(NativeCliId.options.length);

export const NativeCliReport = z.object({
  instance: z.string().optional(),
  plans: z.array(NativeInstallPlan).optional(),
  installation: NativeResult.optional(),
  tools: z.array(
    z.object({
      id: NativeCliId,
      status: z.enum(["found", "sdk", "missing", "unsupported", "unknown"]),
      skills: z.array(z.string().max(64)),
    }),
  ),
});
export type NativeCliReport = z.infer<typeof NativeCliReport>;
