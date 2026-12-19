import { stat } from "node:fs/promises";
import type { CommandStore } from "../application/ports.ts";
import type { HostHealthRegistry } from "./resilience.ts";

export function watchLinkedInstructions(
  repo: Pick<CommandStore, "library" | "librarySettings" | "subscribe">,
  health: HostHealthRegistry,
  onChange: () => void,
): () => void {
  let signatures = new Map<string, string | null>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let refresh = true;
  let scanning = false;
  let closed = false;

  function schedule(delay: number) {
    if (closed || scanning) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      scanning = true;
      health.runIsolatedAsync("timer", "linked_file_watcher", scan);
    }, delay);
    timer.unref();
  }

  async function scan() {
    let delay = 30_000;
    try {
      if (closed) return;
      if (refresh) {
        const paths = new Map<string, string | null>();
        if (repo.librarySettings().nativeSync.enabled) {
          for (const entry of repo.library()) {
            if (entry.disabled || entry.offHere || entry.resource.kind !== "instruction") continue;
            const path = entry.resource.linkedFile?.trim();
            if (path) paths.set(path, signatures.get(path) ?? null);
          }
        }
        signatures = paths;
        refresh = false;
      }
      const next = new Map(signatures);
      let changed = false;
      for (const [path, previous] of signatures) {
        const info = await stat(path).catch(() => null);
        if (closed) return;
        if (refresh) {
          delay = 0;
          return;
        }
        if (!info) continue;
        const signature = `${info.size}:${info.mtimeMs}`;
        if (previous !== null && previous !== signature) changed = true;
        next.set(path, signature);
      }
      if (changed) onChange();
      signatures = next;
    } finally {
      scanning = false;
      if (refresh || signatures.size) schedule(delay);
    }
  }

  const unsubscribe = repo.subscribe((event) => {
    if (
      event.type === "library.upserted" ||
      event.type === "library.removed" ||
      event.type === "library.settings.updated"
    ) {
      refresh = true;
      schedule(0);
    }
  });
  schedule(0);
  return () => {
    closed = true;
    unsubscribe();
    if (timer) clearTimeout(timer);
    signatures.clear();
  };
}
