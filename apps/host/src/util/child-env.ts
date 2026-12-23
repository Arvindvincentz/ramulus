// Shared Host-internal environment variables that must not leak into spawned user shells,
// headless Chrome, Computer daemons/probes, hook dry-runs, auth PTYs, or detached holders.
const HOST_INTERNAL_CHILD_ENV_KEYS = [
  "ELECTRON_RUN_AS_NODE",
  "NODE_CHANNEL_FD",
  "NODE_CHANNEL_SERIALIZATION_MODE",
  "RAMULUS_MANAGED_INSTANCE_ID",
  "RAMULUS_MANAGED_MAINTENANCE",
  "RAMULUS_MANAGED_HOST_ID",
  "RAMULUS_VIRTUAL_DESKTOP",
] as const;

export function stripHostInternalChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraStripKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of HOST_INTERNAL_CHILD_ENV_KEYS) {
    delete clean[key];
  }
  for (const key of extraStripKeys) {
    delete clean[key];
  }
  return clean;
}
