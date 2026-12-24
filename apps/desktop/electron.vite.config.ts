import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { workbenchBuildLimit } from "@ramulus/workbench-ui/vite-build-limit";
import { ramulusAssetPerfPlugin, ramulusManualChunks } from "@ramulus/workbench-ui/vite-perf";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

const rendererRoot = resolve(import.meta.dirname, "src/renderer");
const buildValue = (viteName: string, runtimeName: string, alternateRuntimeName?: string): string =>
  process.env[viteName] ??
  process.env[runtimeName] ??
  (alternateRuntimeName ? process.env[alternateRuntimeName] : undefined) ??
  "";

const rendererBuildMetadata = {
  "import.meta.env.VITE_RAMULUS_DISTRIBUTION": JSON.stringify(
    buildValue("VITE_RAMULUS_DISTRIBUTION", "RAMULUS_DISTRIBUTION"),
  ),
  "import.meta.env.VITE_RAMULUS_RELEASE_VERSION": JSON.stringify(
    buildValue("VITE_RAMULUS_RELEASE_VERSION", "RAMULUS_RELEASE_VERSION"),
  ),
  "import.meta.env.VITE_RAMULUS_BUILD_SHA": JSON.stringify(buildValue("VITE_RAMULUS_BUILD_SHA", "RAMULUS_BUILD_SHA")),
  "import.meta.env.VITE_RAMULUS_BUILD_DATE": JSON.stringify(
    buildValue("VITE_RAMULUS_BUILD_DATE", "RAMULUS_BUILD_DATE"),
  ),
  "import.meta.env.VITE_RAMULUS_BUILD_SUMMARY": JSON.stringify(
    buildValue("VITE_RAMULUS_BUILD_SUMMARY", "RAMULUS_BUILD_SUMMARY", "RAMULUS_RELEASE_SUMMARY"),
  ),
};

function ignoreZodPureWarning<T extends { code?: string | undefined; id?: string | undefined }>(
  warning: T,
  warn: (warning: T) => void,
) {
  // Zod v4 ships documentation comments mentioning @__PURE__ that Rollup warns on harmlessly.
  if (warning.code === "INVALID_ANNOTATION" && warning.id?.includes("/zod/")) return;
  warn(warning);
}

// Packaged Desktop apps (`electron-builder.yml` `files: [out/**, package.json]` and `package:local`)
// do not ship `node_modules/` inside `app.asar` / `Resources/app/`. Disable electron-vite's default
// `externalizeDeps` (`build.externalizeDeps: false`) so `main` and `preload` are 100% self-contained
// (only `electron` and Node built-ins remain external) and newly added dependencies can never break
// packaged startup.
export default defineConfig({
  main: {
    define: {
      __RAMULUS_FRONTEND_KEYS__: readFileSync(
        resolve(import.meta.dirname, "../../infra/releases-worker/frontend-keys.json"),
        "utf8",
      ),
      "import.meta.env.VITE_RAMULUS_BUILD_SHA": JSON.stringify(
        buildValue("VITE_RAMULUS_BUILD_SHA", "RAMULUS_BUILD_SHA"),
      ),
    },
    build: {
      externalizeDeps: false,
      minify: "esbuild",
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/main/index.ts"),
          supervisor: resolve(import.meta.dirname, "../../packages/host-service/src/supervisor.ts"),
        },
        onwarn: ignoreZodPureWarning,
      },
    },
  },
  preload: {
    build: {
      externalizeDeps: false,
      minify: "esbuild",
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, "src/preload/index.ts") },
        // Sandboxed preload scripts must be CommonJS.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: rendererRoot,
    define: rendererBuildMetadata,
    plugins: [
      workbenchBuildLimit(),
      ramulusAssetPerfPlugin(),
      react(),
      {
        name: "ramulus-desktop-content-security-policy",
        apply: "build",
        transformIndexHtml(_html, ctx) {
          const tags: Array<{ tag: string; attrs: Record<string, string>; injectTo: "head-prepend" | "head" }> = [
            {
              tag: "meta",
              attrs: {
                "http-equiv": "Content-Security-Policy",
                content: "script-src 'self'; object-src 'none'; frame-src 'self' ramulus-sandbox:; base-uri 'none'",
              },
              injectTo: "head-prepend",
            },
          ];
          // Preload the dynamically imported bootstrap chunk, its static vendor imports, and its CSS
          // directly from index.html so Chromium fetches/parses them in parallel with the minimal boot stub.
          const bundle = ctx.bundle;
          if (bundle) {
            const seenHref = new Set<string>();
            const bootstrapChunk = Object.values(bundle).find(
              (item): item is Extract<typeof item, { type: "chunk" }> =>
                item.type === "chunk" && item.name === "bootstrap",
            );
            if (bootstrapChunk) {
              const queue = [bootstrapChunk.fileName, ...bootstrapChunk.imports];
              while (queue.length > 0) {
                const fileName = queue.shift();
                if (!fileName) continue;
                const href = `./${fileName}`;
                if (seenHref.has(href)) continue;
                seenHref.add(href);
                tags.push({
                  tag: "link",
                  attrs: { rel: "modulepreload", crossorigin: "", href },
                  injectTo: "head",
                });
                const chunk = bundle[fileName];
                if (chunk && chunk.type === "chunk") {
                  for (const dep of chunk.imports) {
                    if (!seenHref.has(`./${dep}`)) queue.push(dep);
                  }
                  const importedCss = (chunk as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata
                    ?.importedCss;
                  if (importedCss) {
                    for (const cssFile of importedCss) {
                      const cssHref = `./${cssFile}`;
                      if (seenHref.has(cssHref)) continue;
                      seenHref.add(cssHref);
                      tags.push({
                        tag: "link",
                        attrs: { rel: "preload", as: "style", crossorigin: "", href: cssHref },
                        injectTo: "head",
                      });
                    }
                  }
                }
              }
            }
          }
          return tags;
        },
      },
    ],
    resolve: { dedupe: ["react", "react-dom"] },
    optimizeDeps: {
      // Include dynamically imported bootstrap entry so cold-cache dep discovery finishes before first paint.
      entries: [resolve(rendererRoot, "index.html"), resolve(rendererRoot, "bootstrap.ts")],
    },
    server: {
      warmup: {
        clientFiles: ["./main.ts", "./bootstrap.ts"],
      },
    },
    build: {
      minify: "esbuild",
      cssMinify: "esbuild",
      rollupOptions: {
        input: resolve(rendererRoot, "index.html"),
        onwarn: ignoreZodPureWarning,
        output: {
          manualChunks: ramulusManualChunks,
        },
      },
    },
  },
});
