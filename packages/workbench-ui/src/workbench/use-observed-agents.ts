// Ref-counted SSE focus coordinator: notifies HostStore of the exact set of conversations currently
// visible across split panes / Companion / Design views so non-focused streaming deltas stay off the wire.
import type { HostStore } from "@ramulus/client";
import { useEffect } from "react";
import { useTabHidden } from "../shell/context.ts";

const storeFocusCounts = new WeakMap<HostStore, Map<string, number>>();
const scheduled = new WeakSet<HostStore>();

function syncStoreFocus(store: HostStore) {
  if (scheduled.has(store)) return;
  scheduled.add(store);
  // One commit can hide, reveal and unmount multiple panels. Publish the final set once.
  queueMicrotask(() => {
    scheduled.delete(store);
    store.setObservedAgents?.(Array.from(storeFocusCounts.get(store)?.keys() ?? []));
  });
}

export function useObserveAgent(store: HostStore, agentId: string | null | undefined, visibleElsewhere = false) {
  const hidden = useTabHidden() && !visibleElsewhere;
  useEffect(() => {
    if (!store.setObservedAgents) return;
    if (!agentId || hidden) {
      syncStoreFocus(store);
      return;
    }
    let counts = storeFocusCounts.get(store);
    if (!counts) {
      counts = new Map();
      storeFocusCounts.set(store, counts);
    }
    counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
    syncStoreFocus(store);
    return () => {
      const map = storeFocusCounts.get(store);
      if (!map) return;
      const cur = map.get(agentId) ?? 0;
      if (cur <= 1) map.delete(agentId);
      else map.set(agentId, cur - 1);
      syncStoreFocus(store);
    };
  }, [agentId, hidden, store]);
}
