import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { npmNotices } from "../../distribution-notices.mjs";

// Each entry is a self-contained, offline-installable artifact. The workspace
// manifests stay private and their TypeScript exports never reach consumers.
const packages = [
  {
    id: "sdk",
    description: "Typed Node.js access to local Ramulus projects, workspaces, Agents, receipts and events",
    sources: ["../packages/client"],
  },
  {
    id: "relay",
    description: "Self-hosted Ramulus Relay for encrypted Host and device connections",
    sources: ["relay"],
    bin: "ramulus-relay",
  },
  {
    id: "plugin-sdk",
    description: "Build external text Agents for Ramulus using ACP over stdio",
    sources: ["../packages/agents"],
  },
  {
    id: "create-plugin",
    description: "Create a local ACP text Agent for Ramulus",
    sources: [],
    bin: "create-ramulus-plugin",
    extra: ["agent.mjs"],
  },
];

export async function buildDeveloper({ root, dir, version }) {
  const { build } = createRequire(join(root, "apps/host/package.json"))("esbuild");
  mkdirSync(dir, { recursive: true });
  for (const { id, description, sources, bin, extra = [] } of packages) {
    const source = join(import.meta.dirname, id);
    const output = join(dir, id);
    mkdirSync(output);
    const files = ["README.md", "README.zh-CN.md", ...(bin ? [] : ["index.d.mts"]), ...extra];
    for (const file of files) copyFileSync(join(source, file), join(output, file));
    const outfile = join(output, "index.mjs");
    await build({
      absWorkingDir: root,
      entryPoints: [join(source, "index.mjs")],
      outfile,
      nodePaths: [join(root, "apps/host/node_modules"), join(root, "packages/agents/node_modules")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node24",
      minify: true,
      keepNames: true,
      legalComments: "inline",
      banner: {
        js: [
          ...(bin ? ["#!/usr/bin/env node"] : []),
          // The Relay bundles ws, which calls require() for Node built-ins.
          ...(id === "relay"
            ? ['import {createRequire} from "node:module";const require=createRequire(import.meta.url);']
            : []),
        ].join("\n"),
      },
    });
    if (bin) chmodSync(outfile, 0o755);
    const manifest = {
      name: `@ramulus-ai/${id}`,
      version,
      description,
      type: "module",
      license: "Apache-2.0",
      homepage: "https://ramulus.dev",
      bugs: { url: "https://github.com/ramulus-ai/ramulus/issues" },
      repository: {
        type: "git",
        url: "git+https://github.com/ramulus-ai/ramulus.git",
        directory: `scripts/npm/developer/${id}`,
      },
      keywords: ["ramulus", "ai", "coding-agent", "acp", id],
      engines: { node: ">=24.22.2" },
      publishConfig: { access: "public" },
      files: ["LICENSE", "legal", "index.mjs", ...files],
      ...(bin
        ? { bin: { [bin]: "index.mjs" } }
        : {
            types: "./index.d.mts",
            exports: { ".": { types: "./index.d.mts", import: "./index.mjs" } },
          }),
    };
    writeFileSync(join(output, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    npmNotices(output, sources);
  }
}
