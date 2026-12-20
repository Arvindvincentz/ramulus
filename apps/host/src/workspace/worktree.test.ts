import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverWorktreeBootstrap } from "./worktree.ts";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe("discoverWorktreeBootstrap", () => {
  it("uses a cache-friendly pnpm command for lockfile workspaces", () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-worktree-bootstrap-"));
    roots.push(root);
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");

    expect(discoverWorktreeBootstrap(root, null, null)).toMatchObject({
      source: "heuristic",
      setupCommand: "pnpm install --frozen-lockfile --prefer-offline --optimistic-repeat-install",
      trusted: false,
      autoRun: false,
    });
  });

  it("keeps an explicit repository setup command unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-worktree-bootstrap-"));
    roots.push(root);
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    mkdirSync(join(root, ".ramulus"));
    writeFileSync(
      join(root, ".ramulus", "worktree.json"),
      JSON.stringify({ setup: "pnpm install --frozen-lockfile" }),
      "utf8",
    );

    expect(discoverWorktreeBootstrap(root, null, null)).toMatchObject({
      source: "repo_config",
      setupCommand: "pnpm install --frozen-lockfile",
    });
  });
});
