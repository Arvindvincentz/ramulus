// Lightweight static App Shell Service Worker for @ramulus/web (PWA / H5).
// Security & freshness invariants:
// - NEVER intercepts or caches `/api/*`, `/media-stream/*`, `/pair*`, SSE (`text/event-stream`), non-GET, or cross-origin requests.
// - Caches ONLY same-origin static shell assets + `/` offline navigation fallback.

// The production build supplies exactly the files it can serve. Development never registers this worker.
const build = /* BUILD_MANIFEST */ null;
const rollout = /* SIGNED_ROLLOUT */ null;
const CACHE_PREFIX = build?.release?.channel === "nightly" ? "ramulus-nightly-shell-" : "ramulus-shell-";
const CACHE_NAME = CACHE_PREFIX + (build?.id ?? "dev");
const assets = new Set(build?.assets ?? []);
const manifestPath = build?.manifestPath ?? "/manifest.webmanifest";
const SHELL_PRECACHE = [
  "/",
  manifestPath,
  "/favicon.ico",
  "/favicon.svg",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-192.png",
  "/icon-maskable-512.png",
  "/icon-monochrome-192.png",
  "/icon-monochrome-512.png",
];

function isBypassPath(pathname) {
  return (
    pathname === "/robots.txt" ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/legal/") ||
    pathname === "/media-stream" ||
    pathname.startsWith("/media-stream/") ||
    pathname === "/v1" ||
    pathname.startsWith("/v1/") ||
    pathname === "/push" ||
    pathname.startsWith("/push/") ||
    pathname === "/hooks" ||
    pathname.startsWith("/hooks/") ||
    pathname === "/healthz" ||
    pathname === "/pair" ||
    pathname.startsWith("/pair/") ||
    pathname === "/invite" ||
    pathname.startsWith("/invite/") ||
    pathname === "/sw.js"
  );
}

function isCacheableStaticResponse(response) {
  if (!response || !response.ok || response.type !== "basic") return false;
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  // Never cache an HTML SPA fallback or error document under a static JS/CSS/font/image URL.
  return !contentType.includes("text/html");
}

function matchesBuild(html) {
  return html.includes(`<meta name="ramulus-shell" content="${build.id}">`);
}

// Only content-addressed assets in the new build may carry over. Always refresh the document and icons.
async function installAssets(cache) {
  const names = await caches.keys();
  const previousName = names.reverse().find((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME);
  const previous = previousName ? await caches.open(previousName) : null;
  const paths = [...new Set([...build.entry, ...build.offline])];
  if (paths.some((path) => !assets.has(path))) throw new Error("Missing asset in Web manifest");
  const install = async (path) => {
    let response = await previous?.match(path);
    if (!isCacheableStaticResponse(response)) {
      response = await fetch(path, { cache: "force-cache", redirect: "error" });
    }
    if (!isCacheableStaticResponse(response)) throw new Error(`Invalid Web asset: ${path}`);
    await cache.put(path, response);
  };
  // Limit simultaneous response buffers. Wait for all writes in a batch before removing a failed build.
  for (let start = 0; start < paths.length; start += 6) {
    const batch = await Promise.allSettled(paths.slice(start, start + 6).map(install));
    const failure = batch.find((item) => item.status === "rejected");
    if (failure) throw failure.reason;
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      if (rollout) await rollout.authorize(build.release, self.registration.active);
      // Activate only after the offline document and its actual first-paint dependencies are present.
      const page = await fetch("/", { cache: "no-cache" });
      if (!page.ok || !page.headers.get("content-type")?.includes("text/html")) throw new Error("Missing Web shell");
      if (build) {
        const html = await page.clone().text();
        if (!matchesBuild(html)) {
          throw new Error("Web entry changed during service worker install");
        }
      }
      const cache = await caches.open(CACHE_NAME);
      try {
        if (build) await installAssets(cache);
        await cache.put("/", page);
        await Promise.allSettled(SHELL_PRECACHE.filter((path) => path !== "/").map((path) => cache.add(path)));
      } catch (error) {
        await caches.delete(CACHE_NAME);
        throw error;
      }
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          // A tab that dismissed the refresh may still request chunks from the previous build.
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .slice(0, -1)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const accept = request.headers.get("accept") || "";
  if (accept.includes("text/event-stream")) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isBypassPath(url.pathname)) return;

  if (request.mode === "navigate") {
    const cache = caches.open(CACHE_NAME);
    const fresh = fetch("/", { cache: "no-cache" })
      .then((response) => {
        if (!response.ok || response.type !== "basic") return null;
        return response.headers.get("content-type")?.toLowerCase().includes("text/html") ? response : null;
      })
      .catch(() => null);
    // Clone before respondWith can consume a cache miss. Keep the update alive without
    // delaying either the cached navigation or the network fallback.
    const revalidate = fresh
      .then(async (response) => {
        if (!response) return;
        const copy = response.clone();
        if (build && !matchesBuild(await copy.clone().text())) {
          return self.registration.update();
        }
        await (await cache).put("/", copy);
      })
      .catch(() => {});
    event.waitUntil(revalidate);
    event.respondWith(
      cache.then(async (store) => {
        const cached = await store.match("/");
        if (cached) return cached;
        return (await fresh) ?? new Response("Offline", { status: 503, statusText: "Offline" });
      }),
    );
    return;
  }

  if (!url.search && /^\/assets\/.+-[\w-]{8,}\.(?:js|css)$/.test(url.pathname) && !assets.has(url.pathname)) {
    event.respondWith(
      caches.keys().then(async (keys) => {
        const previous = keys.find((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME);
        const cached = previous ? await caches.match(request, { cacheName: previous }) : undefined;
        return isCacheableStaticResponse(cached) ? cached : fetch(request);
      }),
    );
    return;
  }

  if (url.pathname === "/" || url.search || (!assets.has(url.pathname) && !SHELL_PRECACHE.includes(url.pathname)))
    return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      const validCached = cached && isCacheableStaticResponse(cached) ? cached : null;
      if (cached && !validCached) {
        await cache.delete(request);
      }

      // Hashed Vite chunks under /assets/ are immutable once validly cached; skip redundant refetches.
      if (validCached && assets.has(url.pathname)) {
        return validCached;
      }

      const networkFetch = fetch(request)
        .then((response) => {
          if (isCacheableStaticResponse(response)) {
            event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
          }
          return response;
        })
        .catch(() => null);

      if (validCached) {
        event.waitUntil(networkFetch);
        return validCached;
      }
      const fresh = await networkFetch;
      return fresh ?? new Response("Offline", { status: 503, statusText: "Offline" });
    }),
  );
});

self.addEventListener("message", (event) => {
  if (event.origin && event.origin !== self.location.origin) return;
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "ramulus:update-info") {
    event.ports[0]?.postMessage({ id: build?.id, release: build?.release });
    return;
  }
  if (data.type === "ramulus:activate-update") {
    if (event.source?.type === "window")
      event.waitUntil(
        rollout
          ? rollout.authorize(build.release, self.registration.active).then(() => self.skipWaiting())
          : self.skipWaiting(),
      );
    return;
  }
  if (data.type !== "ramulus:prewarm") return;
  const warm = build?.warm;
  if (!warm) return;
  const targets = Array.isArray(warm.shared) ? warm.shared.slice() : [];
  const locale = typeof data.locale === "string" ? data.locale : "";
  if (locale && warm.i18n && typeof warm.i18n[locale] === "string") {
    targets.push(warm.i18n[locale]);
  }
  if (targets.length === 0) return;
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const path of targets) {
        if (!assets.has(path)) continue;
        const existing = await cache.match(path);
        if (existing && isCacheableStaticResponse(existing)) continue;
        try {
          const res = await fetch(path);
          if (isCacheableStaticResponse(res)) await cache.put(path, res);
        } catch {
          // Best-effort idle prewarm; ignore transient offline/network failures cleanly.
        }
      }
    }),
  );
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    const text = event.data ? event.data.text() : "";
    payload = { title: "Ramulus", body: text };
  }
  const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : "Ramulus";
  const body = typeof payload.body === "string" ? payload.body.trim() : "";
  const hostName = typeof payload.hostName === "string" && payload.hostName.trim() ? payload.hostName.trim() : "";
  const heading = hostName && !title.includes(hostName) ? `${hostName} · ${title}` : title;
  const agentId = typeof payload.agentId === "string" && payload.agentId ? payload.agentId : null;
  const companionId = typeof payload.companionId === "string" && payload.companionId ? payload.companionId : null;
  const scheduleId = typeof payload.scheduleId === "string" && payload.scheduleId ? payload.scheduleId : null;
  const notificationId =
    typeof payload.notificationId === "string" && payload.notificationId ? payload.notificationId : null;
  const deepLink = typeof payload.deepLink === "string" && payload.deepLink ? payload.deepLink : null;
  // Canonical tag matching use-notifications.ts & push-gateway.ts so foreground SSE and Web Push coalesce cleanly.
  const tag = agentId
    ? `ramulus:${agentId}`
    : companionId
      ? `ramulus:companion:${companionId}`
      : scheduleId
        ? `ramulus:plan:${scheduleId}`
        : `ramulus:${payload.kind || "event"}`;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      // If the user is already actively viewing a visible Ramulus window on this origin,
      // live SSE handles alerts and active-chat suppression — skip showing a duplicate Web Push banner.
      const hasVisibleClient = windowClients.some(
        (client) => client.url && client.url.startsWith(self.location.origin) && client.visibilityState === "visible",
      );
      if (hasVisibleClient && payload.kind !== "test") {
        return;
      }
      return self.registration.showNotification(heading, {
        body,
        icon: "/icon-192.png",
        badge: "/icon-monochrome-192.png",
        tag,
        renotify: true,
        requireInteraction: payload.kind === "approval_needed" || payload.kind === "question",
        data: {
          kind: payload.kind || "turn_done",
          hostId: payload.hostId || null,
          agentId,
          companionId,
          scheduleId,
          notificationId,
          url: deepLink || (typeof payload.url === "string" ? payload.url : "/"),
        },
      });
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification && typeof event.notification.data === "object" ? event.notification.data : {};
  const baseTarget = typeof data.url === "string" && data.url.startsWith(self.location.origin) ? data.url : "/";
  const openUrl = (() => {
    try {
      const u = new URL(baseTarget, self.location.origin);
      if (typeof data.hostId === "string" && data.hostId && !u.searchParams.has("host")) {
        u.searchParams.set("host", data.hostId);
      }
      if (typeof data.agentId === "string" && data.agentId && !u.searchParams.has("agent")) {
        u.searchParams.set("agent", data.agentId);
      }
      if (typeof data.companionId === "string" && data.companionId && !u.searchParams.has("companion")) {
        u.searchParams.set("companion", data.companionId);
      }
      if (typeof data.scheduleId === "string" && data.scheduleId && !u.searchParams.has("schedule")) {
        u.searchParams.set("schedule", data.scheduleId);
      }
      if (typeof data.notificationId === "string" && data.notificationId && !u.searchParams.has("notification")) {
        u.searchParams.set("notification", data.notificationId);
      }
      return u.toString();
    } catch {
      return baseTarget;
    }
  })();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windowClients) => {
      for (const client of windowClients) {
        if (client.url && client.url.startsWith(self.location.origin)) {
          if ("focus" in client) await client.focus();
          client.postMessage({ type: "ramulus:notification-click", ...data });
          return;
        }
      }
      if (self.clients.openWindow) {
        const opened = await self.clients.openWindow(openUrl);
        if (opened) {
          opened.postMessage({ type: "ramulus:notification-click", ...data });
        }
      }
    }),
  );
});
