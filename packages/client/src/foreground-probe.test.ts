import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostClient } from "./host-client.ts";
import { createHostStore } from "./store.ts";

const VALID_HOST = {
  id: "host-fg",
  name: "Remote Box",
  kind: "local" as const,
  status: "online" as const,
  version: "0.1.0",
  dataEpoch: "ep-1",
  instanceId: "inst-1",
};

describe("Client store 3s foreground liveness probe & catch-up exponential backoff", () => {
  const originalDoc = globalThis.document;

  afterEach(() => {
    Object.defineProperty(globalThis, "document", { value: originalDoc, configurable: true, writable: true });
    vi.restoreAllMocks();
  });

  it("probes liveness on foreground return and immediately reconnects when a nominally live session is stalled", async () => {
    let visibilityState: "visible" | "hidden" = "visible";
    const docTarget = new EventTarget();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener: docTarget.addEventListener.bind(docTarget),
        removeEventListener: docTarget.removeEventListener.bind(docTarget),
      },
    });

    let observeStarts = 0;
    let probeHealthy = true;
    let probeCalls = 0;

    const mockClient = {
      baseUrl: "https://remote.example",
      snapshot: vi.fn(async () => ({
        host: VALID_HOST,
        projects: [],
        workspaces: [],
        agents: [],
        executors: [],
        terminals: [],
        seq: 1,
      })),
      probeLiveness: vi.fn(async () => {
        probeCalls += 1;
        return probeHealthy;
      }),
      observe: (_since: number, signal: AbortSignal, onOpen?: (meta?: { seq?: number }) => void) => {
        observeStarts += 1;
        return (async function* () {
          onOpen?.({ seq: 1 });
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
        })();
      },
    } as unknown as HostClient;

    const store = createHostStore(mockClient);
    store.start();
    try {
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 3_000 });
      expect(observeStarts).toBe(1);

      // 1. Background and foreground with healthy liveness probe -> preserves existing SSE stream!
      visibilityState = "hidden";
      docTarget.dispatchEvent(new Event("visibilitychange"));
      visibilityState = "visible";
      docTarget.dispatchEvent(new Event("visibilitychange"));

      await vi.waitFor(() => expect(probeCalls).toBe(1), { timeout: 2_000 });
      await new Promise((r) => setTimeout(r, 60));
      expect(observeStarts).toBe(1);

      // 2. Background and foreground after cooldown with failing probe -> immediately reconnects SSE!
      await new Promise((r) => setTimeout(r, 1_550));
      probeHealthy = false;
      visibilityState = "hidden";
      docTarget.dispatchEvent(new Event("visibilitychange"));
      visibilityState = "visible";
      docTarget.dispatchEvent(new Event("visibilitychange"));

      await vi.waitFor(() => expect(probeCalls).toBe(2), { timeout: 2_000 });
      await vi.waitFor(() => expect(observeStarts).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
    } finally {
      store.stop();
    }
  }, 10_000);
});
