// Subpath import hygiene guard (inspired by Paseo architecture.md):
// Ensures lightweight resident/supervising subpaths never accidentally pull in heavy runtime barrels
// (`@ramulus/core` value imports, `zod`, `hono`, `better-sqlite3`, `electron`, etc.).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

const LIGHTWEIGHT_SUBPATHS = [
  "ipc-endpoint.ts",
  "pty-holder-protocol.ts",
  "pty-vt-state.ts",
  "hang-watchdog.ts",
  "terminal-activity-hooks.ts",
  "agent-relay-cursor.ts",
  "agent-relay-protocol.ts",
];

const FORBIDDEN_RUNTIME_IMPORTS = [
  /from\s+["']@ramulus\/core["']/,
  /from\s+["']zod["']/,
  /from\s+["']hono(?:\/[^"']*)?["']/,
  /from\s+["']better-sqlite3["']/,
  /from\s+["']electron["']/,
];

function stripTypeOnlyImports(source: string): string {
  return source
    .replace(/^\s*import\s+type\s+[\s\S]*?from\s+["'][^"']+["'];?/gm, "")
    .replace(/^\s*export\s+type\s+[\s\S]*?from\s+["'][^"']+["'];?/gm, "");
}

describe("host-service subpath import hygiene", () => {
  for (const file of LIGHTWEIGHT_SUBPATHS) {
    it(`${file} has zero heavy runtime imports`, () => {
      const source = readFileSync(join(SRC_DIR, file), "utf8");
      const runtimeOnly = stripTypeOnlyImports(source);
      for (const pattern of FORBIDDEN_RUNTIME_IMPORTS) {
        expect(runtimeOnly).not.toMatch(pattern);
      }
    });
  }
});
