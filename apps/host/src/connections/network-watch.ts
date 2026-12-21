import { networkInterfaces } from "node:os";

function fingerprint(): string {
  const entries: string[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const addr of list ?? []) {
      if (!addr.internal) entries.push(`${name}:${addr.family}:${addr.address}`);
    }
  }
  return entries.sort().join("|");
}

/** One timer per Host. Scan more frequently when a paired Relay path can
 * benefit from an interface change, retaining the idle cadence otherwise. */
export function watchHostNetwork(
  hasRelayPeers: () => boolean,
  onChange: () => void,
  sample: () => string = fingerprint,
) {
  const read = () => {
    try {
      return sample();
    } catch {
      return undefined;
    }
  };
  let previous = read();
  let last = Date.now();
  let timer: ReturnType<typeof setTimeout>;
  let closed = false;
  function arm() {
    if (closed) return;
    const delay = hasRelayPeers() ? 3000 : 15000;
    timer = setTimeout(() => {
      const now = Date.now();
      const woke = now - last > delay + 10_000;
      last = now;
      try {
        const next = read();
        if (woke || (next !== undefined && next !== previous)) {
          if (next !== undefined) previous = next;
          onChange();
        }
      } finally {
        arm();
      }
    }, delay);
    timer.unref();
  }
  arm();
  return () => {
    closed = true;
    clearTimeout(timer);
  };
}
