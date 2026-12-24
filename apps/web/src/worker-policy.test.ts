// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { authorize } from "./worker-policy.ts";

afterEach(() => vi.unstubAllGlobals());
it("protects existing PWA users by release, installed version, channel, commit and revision", async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const key = b64(await crypto.subtle.exportKey("spki", pair.publicKey));
  const commit = "f".repeat(40);
  const next = { version: "2026.12.22.1", hosted: { version: "2026.12.22.1", revision: commit } };
  const origin = new URL("https://ramulus.app");
  const active = {
    postMessage: (_data: unknown, [port]: MessagePort[]) => port?.postMessage({ release: { version: "2026.12.20.1" } }),
  } as unknown as ServiceWorker;
  const stored = new Map<string, Response>();
  vi.stubGlobal("location", origin);
  vi.stubGlobal("caches", {
    open: async () => ({
      match: async (path: string) => stored.get(path)?.clone(),
      put: async (path: string, data: Response) => stored.set(path, data),
    }),
  });
  let revision = 5;
  let percent = 100;
  const issuedAt = Date.now() - 1000;
  const fetcher = vi.fn(async () => {
    const payload = JSON.stringify({
      schema: 1,
      revision,
      issuedAt,
      ttlHours: 1,
      rules: [],
      disabled: [],
      rollouts: [
        {
          component: "web",
          channel: "stable",
          version: next.version,
          revision: commit,
          percent,
          versions: ["2026.12.20.1"],
        },
      ],
    });
    const signature = b64(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(payload)),
    );
    return Response.json({ payload, signature });
  });
  vi.stubGlobal("fetch", fetcher);
  await authorize(next, null, key);
  expect(fetcher).not.toHaveBeenCalled();
  await authorize(next, active, key);
  expect(stored.size).toBe(1);
  await expect(
    authorize({ ...next, hosted: { ...next.hosted, revision: "0".repeat(40) } }, active, key),
  ).rejects.toThrow("withheld");
  revision++;
  percent = 0;
  await expect(authorize(next, active, key)).rejects.toThrow("withheld");
  revision--;
  percent = 100;
  await expect(authorize(next, active, key)).rejects.toThrow("Stale");
  vi.stubGlobal("location", new URL("https://private.example"));
  await authorize(next, active, key);
  expect(fetcher).toHaveBeenCalledTimes(4);
});
