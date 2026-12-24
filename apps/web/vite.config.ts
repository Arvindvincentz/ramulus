// Vite config for the Web/H5 build. Dev: proxies /api (HTTP, unbuffered SSE, and loopback-verified WebSocket)
// to the Host and, in dev only, authenticates same-origin loopback requests. Build: apps/web/dist, served by the Host.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { RELEASE_POLICY_PUBLIC_KEY } from "@ramulus/core/release-policy";
import { ramulusWorkbenchBootPlugin } from "@ramulus/workbench-ui/vite-boot";
import { workbenchBuildLimit } from "@ramulus/workbench-ui/vite-build-limit";
import { ramulusAssetPerfPlugin, ramulusManualChunks } from "@ramulus/workbench-ui/vite-perf";
import react from "@vitejs/plugin-react";
import { build as bundleWorker } from "esbuild";
import { defineConfig, type Plugin, transformWithEsbuild } from "vite";

const nightlyDev = process.env.VITE_RAMULUS_DISTRIBUTION === "nightly";
const hostUrl = process.env.RAMULUS_HOST_URL ?? (nightlyDev ? "http://127.0.0.1:24784" : "http://127.0.0.1:4317");
const ramulusHome = resolve(
  process.env.RAMULUS_HOME?.trim() || join(homedir(), nightlyDev ? ".ramulus-nightly" : ".ramulus"),
);
const tokenFile = join(ramulusHome, "host", "token");
const loopbackHosts = ["localhost", "127.0.0.1", "[::1]"];
const host = URL.parse(hostUrl);
const localHost = host?.protocol === "http:" && loopbackHosts.includes(host.hostname);

function devToken(): string | null {
  try {
    return existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() || null : null;
  } catch {
    return null;
  }
}

function remoteWebModeMeta(): Plugin {
  let remoteMode = false;
  return {
    name: "ramulus-remote-web-mode-meta",
    configResolved(config) {
      remoteMode = config.env.VITE_RAMULUS_WEB_MODE?.trim().toLowerCase() === "remote";
    },
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        if (!remoteMode || /name=["']ramulus-web-mode["']/i.test(html)) return html;
        const headOpen = html.match(/<head\b[^>]*>/i);
        if (headOpen?.index !== undefined) {
          const insertAt = headOpen.index + headOpen[0].length;
          return `${html.slice(0, insertAt)}\n    <meta name="ramulus-web-mode" content="remote" />${html.slice(insertAt)}`;
        }
        return html;
      },
    },
  };
}

function shellServiceWorker(): Plugin {
  let remoteMode = false;
  let nightly = false;
  return {
    name: "ramulus-shell-service-worker",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      remoteMode = config.env.VITE_RAMULUS_WEB_MODE?.trim().toLowerCase() === "remote";
      nightly = config.env.VITE_RAMULUS_DISTRIBUTION?.trim().toLowerCase() === "nightly";
    },
    generateBundle: {
      order: "post",
      async handler(_options, bundle) {
        const html = bundle["index.html"];
        if (!html || html.type !== "asset") throw new Error("Missing Web entry HTML");
        const source = String(html.source);
        const assets = Object.keys(bundle)
          .filter((name) => name.startsWith("assets/"))
          .sort()
          .map((name) => `/${name}`);
        const initialPaths = [...source.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)]
          .map(([, path]) => path)
          .filter((path) => path !== undefined);
        if (!initialPaths.some((path) => path.endsWith(".js"))) throw new Error("Missing Web entry module");
        const startup = new Set<string>();
        const visit = (name: string) => {
          if (startup.has(name)) return;
          startup.add(name);
          const chunk = bundle[name];
          if (chunk?.type !== "chunk") return;
          for (const path of chunk.viteMetadata?.importedCss ?? []) startup.add(path);
          for (const path of chunk.imports) visit(path);
        };
        for (const path of initialPaths) {
          const name = path.slice(1);
          visit(name);
          // The HTML entry defers the Workbench module so the launch screen can paint first.
          const boot = bundle[name];
          if (boot?.type === "chunk" && boot.isEntry) for (const path of boot.dynamicImports) visit(path);
        }
        // Keep SW precache lean: lazy locale packs (`i18n-*`) and `Onboarding` remain in `assets`
        // and are cached on demand when requested instead of forcing ~1.17 MB into install precache.
        const entry = [...startup].map((name) => `/${name}`);
        // Cache the remote shell for offline starts without parsing it on every local visit.
        const remoteShell = Object.values(bundle).find(
          (chunk) => chunk.type === "chunk" && chunk.facadeModuleId?.endsWith("/src/remote-shell.ts"),
        );
        if (remoteShell) visit(remoteShell.fileName);
        const remote = [...startup].map((name) => `/${name}`).filter((path) => !entry.includes(path));
        // Existing conversations must still open offline after an upgrade.
        const conversation = Object.values(bundle).find(
          (chunk) => chunk.type === "chunk" && chunk.facadeModuleId?.endsWith("/workbench/Conversation.tsx"),
        );
        if (conversation) visit(conversation.fileName);
        const offline = [...startup].map((name) => `/${name}`).filter((path) => !entry.includes(path));
        // Inject an early non-blocking HTML boot preloader so the browser fetches the deferred main JS/vendor
        // chunks, active locale catalog, and same-origin `/api/snapshot` (with cached ETag) in 1 parallel wave.
        const preloadJs = entry.filter((path) => path.endsWith(".js") && !initialPaths.includes(path));
        const i18nChunks: Record<string, string> = {};
        const installed = new Set(startup);
        for (const assetPath of assets) {
          const i18nMatch = assetPath.match(/^\/assets\/i18n-([A-Za-z-]+)-[^/]+\.js$/);
          if (i18nMatch?.[1]) i18nChunks[i18nMatch[1]] = assetPath;
          else if (/^\/assets\/(?:ComposerEditor|NewAgent)-[^/]+\.(?:js|css)$/.test(assetPath)) {
            visit(assetPath.slice(1));
          }
        }
        // A cached editor entry alone cannot resolve its static imports on the first offline reload.
        const warmShared = [...startup].filter((name) => !installed.has(name)).map((name) => `/${name}`);
        const warm = { shared: warmShared, i18n: i18nChunks };
        const preloadSource = readFileSync(resolve(import.meta.dirname, "src/early-preload.js"), "utf8");
        const preloadManifest = {
          entry: preloadJs,
          remote: remoteMode,
          remoteModules: remote.filter((path) => path.endsWith(".js")),
          catalogs: i18nChunks,
        };
        const script = preloadSource.replace("/* PRELOAD_MANIFEST */ null", () => JSON.stringify(preloadManifest));
        const preload = await transformWithEsbuild(script, "early-preload.js", { minify: true, target: "es2022" });
        const earlyPreloadScript = `<script>${preload.code}</script>`;
        const manifestPath = nightly ? "/manifest-nightly.webmanifest" : "/manifest.webmanifest";
        // Public icon URLs are stable. A change to the artwork alone must still refresh the shell.
        const manifestSource = readFileSync(resolve(import.meta.dirname, "public/manifest.webmanifest"), "utf8");
        const shellHash = createHash("sha256").update(manifestSource);
        for (const [fileName, icon] of Object.entries({
          "favicon.svg": "ramulus-app-nightly.svg",
          "favicon.ico": "ramulus-nightly.ico",
          "icon-192.png": "ramulus-app-nightly-192.png",
          "icon-512.png": "ramulus-app-nightly-512.png",
          "icon-maskable-192.png": "ramulus-app-nightly-maskable-192.png",
          "icon-maskable-512.png": "ramulus-app-nightly-maskable-512.png",
          "icon-monochrome-192.png": "ramulus-app-nightly-monochrome-192.png",
          "icon-monochrome-512.png": "ramulus-app-nightly-monochrome-512.png",
          "apple-touch-icon.png": "ramulus-app-nightly-180.png",
        })) {
          const path = nightly
            ? resolve(import.meta.dirname, "../../design/assets/brand", icon)
            : resolve(import.meta.dirname, "public", fileName);
          const bytes = readFileSync(path);
          shellHash.update(fileName).update(bytes);
          if (nightly) this.emitFile({ type: "asset", fileName, source: bytes });
        }
        if (nightly) {
          const appManifest = JSON.parse(manifestSource) as Record<string, unknown>;
          appManifest.id = "/?distribution=nightly";
          appManifest.name = "Ramulus Nightly";
          appManifest.short_name = "Ramulus Nightly";
          this.emitFile({
            type: "asset",
            fileName: manifestPath.slice(1),
            source: `${JSON.stringify(appManifest, null, 2)}\n`,
          });
        }
        const identifiedSource = nightly
          ? source
              .replace('/manifest.webmanifest"', '/manifest-nightly.webmanifest"')
              .replace(
                'name="apple-mobile-web-app-title" content="Ramulus"',
                'name="apple-mobile-web-app-title" content="Ramulus Nightly"',
              )
              .replace("<title>Ramulus</title>", "<title>Ramulus Nightly</title>")
          : source;
        const nextSource = identifiedSource.includes("</head>")
          ? identifiedSource.replace("</head>", () => `${earlyPreloadScript}\n  </head>`)
          : identifiedSource;
        let template = readFileSync(resolve(import.meta.dirname, "public/sw.js"), "utf8");
        if (remoteMode && RELEASE_POLICY_PUBLIC_KEY) {
          const bundle = await bundleWorker({
            entryPoints: [resolve(import.meta.dirname, "src/worker-policy.ts")],
            bundle: true,
            write: false,
            minify: true,
            platform: "browser",
            format: "iife",
            globalName: "RamulusPolicy",
            target: "es2022",
          });
          const compiled = bundle.outputFiles[0]?.text;
          if (!compiled) throw Error("Missing signed Web rollout verifier");
          template = `${compiled}\n${template.replace("/* SIGNED_ROLLOUT */ null", "RamulusPolicy")}`;
        }
        const release = {
          version: process.env.VITE_RAMULUS_RELEASE_VERSION ?? "",
          summary: process.env.VITE_RAMULUS_BUILD_SUMMARY ?? process.env.RAMULUS_RELEASE_SUMMARY ?? "",
          important: process.env.RAMULUS_RELEASE_IMPORTANT === "true",
          ...(nightly
            ? {
                channel: "nightly",
                revision: process.env.VITE_RAMULUS_BUILD_SHA,
                builtAt: process.env.VITE_RAMULUS_BUILD_DATE,
              }
            : {}),
        };
        const manifest = {
          assets,
          entry,
          offline,
          warm,
          release,
          remote: remoteMode,
          manifestPath,
          ...(remoteMode && nightly ? { remoteModules: remote } : {}),
        };
        const id = shellHash
          .update(nextSource)
          .update(JSON.stringify(manifest))
          .update(template)
          .digest("hex")
          .slice(0, 20);
        // Vendor hashes can survive many deployments. Only a matching document belongs in this cache.
        html.source = nextSource.replace("</head>", `<meta name="ramulus-shell" content="${id}">\n  </head>`);
        this.emitFile({
          type: "asset",
          fileName: "sw.js",
          source: template.replace("/* BUILD_MANIFEST */ null", () => JSON.stringify({ id, ...manifest })),
        });
      },
    },
  };
}

interface DevAcceptFaultConfig {
  offline?: boolean;
  latencyMs?: number;
  dropSse?: boolean;
  dropWs?: boolean;
  failPathPrefix?: string;
  failStatus?: number;
}

const faultFilePath = process.env.RAMULUS_ACCEPT_FAULT_FILE?.trim() || null;

function readDevAcceptFault(): DevAcceptFaultConfig | null {
  if (!faultFilePath || !existsSync(faultFilePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(faultFilePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as DevAcceptFaultConfig;
  } catch {
    return null;
  }
}

function devAcceptFaultPlugin(): Plugin {
  return {
    name: "ramulus-dev-accept-fault",
    apply: "serve",
    configureServer(server) {
      if (!faultFilePath) return;
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? "";
        if (!url.startsWith("/api/") && url !== "/api") {
          next();
          return;
        }
        const fault = readDevAcceptFault();
        if (!fault) {
          next();
          return;
        }
        if (fault.offline) {
          res.statusCode = 503;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { code: "accept_fault_offline", message: "Simulated offline fault" } }));
          return;
        }
        if (fault.dropSse && url.startsWith("/api/events")) {
          res.statusCode = 503;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { code: "accept_fault_drop_sse", message: "Simulated SSE drop fault" } }));
          return;
        }
        if (fault.failPathPrefix && url.startsWith(fault.failPathPrefix)) {
          const status =
            typeof fault.failStatus === "number" && fault.failStatus >= 400 && fault.failStatus <= 599
              ? fault.failStatus
              : 502;
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                code: "accept_fault_http",
                message: `Simulated HTTP ${status} fault on ${fault.failPathPrefix}`,
              },
            }),
          );
          return;
        }
        const latencyMs =
          typeof fault.latencyMs === "number" && Number.isFinite(fault.latencyMs) && fault.latencyMs > 0
            ? Math.min(30_000, Math.round(fault.latencyMs))
            : 0;
        if (latencyMs > 0) {
          const timer = setTimeout(() => next(), latencyMs);
          res.once("close", () => clearTimeout(timer));
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig(({ command, mode }) => ({
  plugins: [
    workbenchBuildLimit(),
    ramulusAssetPerfPlugin(),
    react(),
    remoteWebModeMeta(),
    ramulusWorkbenchBootPlugin(),
    devAcceptFaultPlugin(),
    shellServiceWorker(),
  ],
  resolve: { dedupe: ["react", "react-dom"] },
  // Vite normally inherits server.proxy in preview. The production shell pairs on the Host itself.
  preview: { proxy: {} },
  server: {
    proxy: {
      "/api": {
        target: hostUrl,
        changeOrigin: true,
        ws: true,
        configure(proxy) {
          const isAuthorizedLocalDevRequest = (incoming: IncomingMessage): boolean => {
            if (command !== "serve" || !localHost) return false;
            const { host, origin, "sec-fetch-site": site } = incoming.headers;
            const address = incoming.socket.remoteAddress;
            if (!address || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address)) return false;
            const devOrigin = host ? URL.parse(`http://${host}`) : null;
            if (
              !devOrigin ||
              !loopbackHosts.includes(devOrigin.hostname) ||
              (origin !== undefined && origin !== devOrigin.origin) ||
              (site !== undefined && site !== "same-origin" && site !== "none")
            ) {
              return false;
            }
            return true;
          };
          proxy.on("proxyReq", (req, incoming) => {
            if (req.getHeader("authorization") || !isAuthorizedLocalDevRequest(incoming)) return;
            const token = devToken();
            // Use the local operator scheme on loopback dev requests so Host management routes
            // (vault, profiles, account pools, software) work identically to Desktop / prod-h5.
            if (token) req.setHeader("authorization", `Ramulus-Host ${token}`);
          });
          proxy.on("proxyReqWs", (req, incoming, socket) => {
            if (!isAuthorizedLocalDevRequest(incoming)) {
              if (incoming.headers.origin !== undefined) {
                try {
                  socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
                } catch {
                  // Ignore write errors on already closing sockets.
                }
                socket.destroy();
              }
              return;
            }
            const fault = readDevAcceptFault();
            if (fault?.offline || fault?.dropWs) {
              try {
                socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
              } catch {
                // Ignore write errors on already closing sockets.
              }
              socket.destroy();
              return;
            }
            if (req.getHeader("authorization")) return;
            const token = devToken();
            if (token) req.setHeader("authorization", `Bearer ${token}`);
          });
          // SSE: keep the stream unbuffered and uncompressed end to end
          proxy.on("proxyRes", (res, _request, downstream) => {
            if (String(res.headers["content-type"] ?? "").includes("text/event-stream")) {
              res.headers["cache-control"] = "no-cache, no-transform";
              res.headers["x-accel-buffering"] = "no";
              // A replaced Host can close the socket without a final chunk. Otherwise the
              // browser sees an open, silent stream until its heartbeat watchdog expires.
              res.once("close", () => {
                if (!res.complete && !downstream.writableEnded) downstream.destroy();
              });
            }
          });
        },
      },
      "/media-stream": {
        target: hostUrl,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: mode === "fixtures" ? "dist-fixtures" : "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        ...(mode === "fixtures" ? { fixtures: resolve(import.meta.dirname, "fixtures.html") } : {}),
      },
      output: {
        manualChunks: ramulusManualChunks,
      },
    },
  },
}));
