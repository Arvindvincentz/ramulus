import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const shared = "/assets/vendor-abcdefgh.js";
const added = "/assets/app-abcdefgh.js";
const view = "/assets/conversation-abcdefgh.js";
const manifest = {
  id: "next",
  assets: [shared, added, view],
  entry: [shared, added],
  offline: [view],
  manifestPath: "/manifest.webmanifest",
  release: { channel: "stable" },
};
const html = (id: string) => `<meta name="ramulus-shell" content="${id}"><script src="${shared}"></script>`;
function response(type: string, body = "") {
  return {
    ok: true,
    type: "basic",
    headers: new Headers({ "content-type": type }),
    clone: () => response(type, body),
    text: async () => body,
  };
}

function harness(buildId = "next", invalid = "", channel: "stable" | "nightly" = "stable") {
  const prefix = channel === "nightly" ? "ramulus-nightly-shell-" : "ramulus-shell-";
  const manifestPath = channel === "nightly" ? "/manifest-nightly.webmanifest" : "/manifest.webmanifest";
  const workerBuildId = channel === "nightly" ? "nightly-build" : "next";
  const buildManifest = { ...manifest, id: workerBuildId, manifestPath, release: { channel } };
  const previous = { match: vi.fn(async (p) => (p === shared ? response("text/javascript") : undefined)) };
  const next = { put: vi.fn(), add: vi.fn() };
  const caches = {
    keys: async () => [`${prefix}old`, `${prefix}${workerBuildId}`],
    open: vi.fn(async (key) => (key === `${prefix}old` ? previous : next)),
    delete: vi.fn(),
  };
  const fetch = vi.fn(async (path) => {
    if (path === "/") return response("text/html", html(buildId));
    if (path === invalid) return response("text/html");
    return response("text/javascript");
  });
  let install!: (event: { waitUntil: (work: Promise<void>) => void }) => void;
  const self = {
    addEventListener: (name: string, listener: typeof install) => {
      if (name === "install") install = listener;
    },
  };
  runInNewContext(source.replace("/* BUILD_MANIFEST */ null", JSON.stringify(buildManifest)), { self, fetch, caches });
  const run = () => new Promise<void>((resolve) => install({ waitUntil: resolve }));
  return { run, fetch, next, caches };
}

it("reuses unchanged assets from the previous shell and fetches the complete offline graph", async () => {
  const { run, fetch, next, caches } = harness();
  await run();
  expect(fetch.mock.calls.map(([p]) => p)).toEqual(["/", added, view]);
  expect(next.put.mock.calls.map(([p]) => p).sort()).toEqual(["/", ...manifest.assets].sort());
  expect(caches.delete).not.toHaveBeenCalled();
});

it("keeps Nightly PWA manifest and shell caches separate from Stable", async () => {
  const { run, next, caches } = harness("nightly-build", "", "nightly");
  await run();
  expect(caches.open).toHaveBeenCalledWith("ramulus-nightly-shell-nightly-build");
  expect(next.add).toHaveBeenCalledWith("/manifest-nightly.webmanifest");
});

it("rejects a different shell even when its vendor asset matches", async () => {
  const { run, next } = harness("newer");
  await expect(run()).rejects.toThrow("Web entry changed");
  expect(next.put).not.toHaveBeenCalled();
});

it("keeps the previous shell if the server returns an SPA fallback for a required chunk", async () => {
  const { run, caches } = harness("next", view);
  await expect(run()).rejects.toThrow("Invalid Web asset");
  expect(caches.delete).toHaveBeenCalledExactlyOnceWith("ramulus-shell-next");
});

it("allows direct navigation to robots.txt, pairing, invitations and licenses without replacing them with the app shell", () => {
  const origin = "https://ramulus.example";
  const respondWith = vi.fn();
  let onFetch!: (event: { request: object; respondWith: typeof respondWith }) => void;
  const self = {
    location: { origin },
    addEventListener(name: string, listener: typeof onFetch) {
      if (name === "fetch") onFetch = listener;
    },
  };
  runInNewContext(source, { self, URL });
  for (const file of [
    "robots.txt",
    "pair",
    "invite",
    "legal/LICENSE",
    "legal/computer-LICENSE.md",
    "legal/THIRD_PARTY_NOTICES.md",
    "legal/TRADEMARKS.md",
    "legal/dependencies.txt",
  ]) {
    const request = { method: "GET", mode: "navigate", url: `${origin}/${file}`, headers: new Headers() };
    onFetch({ request, respondWith });
  }
  expect(respondWith).not.toHaveBeenCalled();
});

it.each([true, false])(
  "keeps navigation waitUntil alive until registration.update() finishes when HTML marker changes (cached=%s)",
  async (hasCached) => {
    const origin = "https://ramulus.example";
    const cachedHtml = response("text/html", html("next"));
    const freshHtml = response("text/html", html("newer"));
    const cache = {
      match: vi.fn(async () => (hasCached ? cachedHtml : undefined)),
      put: vi.fn(),
    };
    let resolveUpdate!: () => void;
    const update = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const waitPromises: Promise<unknown>[] = [];
    const responses: Promise<unknown>[] = [];
    let onFetch!: (event: {
      request: object;
      respondWith: (p: Promise<unknown>) => void;
      waitUntil: (p: Promise<unknown>) => void;
    }) => void;
    const self = {
      location: { origin },
      registration: { update },
      addEventListener(name: string, listener: typeof onFetch) {
        if (name === "fetch") onFetch = listener;
      },
    };
    runInNewContext(source.replace("/* BUILD_MANIFEST */ null", JSON.stringify(manifest)), {
      self,
      URL,
      caches: { open: vi.fn(async () => cache) },
      fetch: vi.fn(async () => freshHtml),
      Response,
    });

    onFetch({
      request: { method: "GET", mode: "navigate", url: `${origin}/`, headers: new Headers() },
      respondWith: (p) => responses.push(p),
      waitUntil: (p) => {
        waitPromises.push(p);
      },
    });
    expect(waitPromises).toHaveLength(1);

    let bgSettled = false;
    void waitPromises[0]?.then(() => {
      bgSettled = true;
    });

    // Response resolves immediately (cached or fresh) without blocking on registration.update().
    const returned = await responses[0];
    expect(returned).toBe(hasCached ? cachedHtml : freshHtml);
    await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(cache.put).not.toHaveBeenCalled();
    expect(bgSettled).toBe(false);

    resolveUpdate();
    await waitPromises[0];
    expect(bgSettled).toBe(true);
  },
);
