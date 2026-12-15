import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceChangesWatcher, type WorkspaceDirtyReason } from "./watcher.ts";

describe("WorkspaceChangesWatcher", () => {
  it("emits debounced dirty events for workspace edits and git index changes while ignoring noisy dirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-watcher-"));
    execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });

    const events: {
      workspaceId: string;
      reason: WorkspaceDirtyReason;
      paths?: string[];
      fileSizes?: Record<string, number | null>;
    }[] = [];
    const watcher = new WorkspaceChangesWatcher({
      resolveWorkspace: (id) => (id === "w1" ? { id, path: root, archived: false, unavailable: null } : null),
      onDirty: (workspaceId, _path, reason, paths, fileSizes) => {
        events.push({ workspaceId, reason, ...(paths && { paths }), ...(fileSizes && { fileSizes }) });
      },
      debounceMs: 60,
      maxWaitMs: 250,
      idleTtlMs: 10_000,
    });

    try {
      watcher.setStreamWorkspace("op:s1", "w1");
      expect(watcher.activeCount()).toBe(1);

      // Allow initial FSEvents + canary probe to settle cleanly without spurious dirty signals.
      await new Promise((r) => setTimeout(r, 300));
      events.length = 0;

      // Ignored noise inside node_modules should NOT fire.
      await writeFile(join(root, "node_modules", "pkg", "index.js"), "ignored");
      await new Promise((r) => setTimeout(r, 180));
      expect(events).toEqual([]);

      // Real source edit should fire "fs".
      await writeFile(join(root, "src", "main.ts"), "export const ok = true;\n");
      await vi.waitFor(
        () => {
          expect(
            events.some((e) => e.workspaceId === "w1" && e.reason === "fs" && e.paths?.includes("src/main.ts")),
          ).toBe(true);
        },
        { timeout: 5000 },
      );

      events.length = 0;
      watcher.acknowledgeMutation("w1", ["src/main.ts"]);
      await writeFile(join(root, "src", "main.ts"), "text");
      await writeFile(join(root, "src", "other.ts"), "other");
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.fileSizes?.["src/main.ts"] === 4)).toBe(true);
          expect(events.some((e) => e.paths?.includes("src/other.ts"))).toBe(true);
        },
        { timeout: 5000 },
      );

      const countBeforeGit = events.length;
      execFileSync("git", ["add", "src/main.ts"], { cwd: root });
      await new Promise((r) => setTimeout(r, 220));
      expect(events.length).toBeGreaterThan(countBeforeGit);

      watcher.removeStream("op:s1");
      await watcher.dropWorkspaceAsync("w1");
      expect(watcher.activeCount()).toBe(0);
      expect(watcher.getDiagnostics().watchedHandles).toBe(0);
    } finally {
      await watcher.closeAsync();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses ignore-pruned directory watchers on Linux and repairs newly created subtrees without watching node_modules", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-watcher-linux-"));
    execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
    await mkdir(join(root, "src", "sub"), { recursive: true });
    await mkdir(join(root, "node_modules", "deep", "a", "b"), { recursive: true });
    await mkdir(join(root, "dist", "chunks"), { recursive: true });

    const events: Array<{ reason: WorkspaceDirtyReason; paths?: string[] }> = [];
    const watcher = new WorkspaceChangesWatcher({
      platform: "linux",
      resolveWorkspace: (id) => (id === "w-linux" ? { id, path: root, archived: false, unavailable: null } : null),
      onDirty: (_wsId, _path, reason, paths) => {
        events.push({ reason, ...(paths ? { paths } : {}) });
      },
      debounceMs: 50,
      maxWaitMs: 200,
      enableCanary: false,
    });

    try {
      watcher.setStreamWorkspace("s1", "w-linux");
      const diag = watcher.getDiagnostics();
      expect(diag.platform).toBe("linux");
      expect(diag.activeObservations).toBe(1);
      expect(diag.degradedWorkspaces).toBe(0);
      // Only root + src + src/sub (+ .git + refs/heads) should be watched, NOT node_modules or dist subtrees.
      expect(diag.watchedHandles).toBeLessThanOrEqual(6);

      await new Promise((r) => setTimeout(r, 150));
      events.length = 0;

      // Edits in ignored trees are never watched.
      await writeFile(join(root, "node_modules", "deep", "a", "b", "x.js"), "nope");
      await new Promise((r) => setTimeout(r, 150));
      expect(events).toEqual([]);

      // Creating a brand-new directory attaches a watcher via trailing repair and catches files inside it.
      await mkdir(join(root, "src", "fresh"), { recursive: true });
      await new Promise((r) => setTimeout(r, 250));
      events.length = 0;
      await writeFile(join(root, "src", "fresh", "hello.ts"), "export const x = 1;\n");
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.paths?.includes("src/fresh/hello.ts"))).toBe(true);
        },
        { timeout: 5000 },
      );

      // Awaited teardown guarantees zero callbacks after workspace removal.
      await watcher.dropWorkspaceAsync("w-linux");
      events.length = 0;
      await writeFile(join(root, "src", "fresh", "after-close.ts"), "x");
      await new Promise((r) => setTimeout(r, 150));
      expect(events).toEqual([]);
    } finally {
      await watcher.closeAsync();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("degrades smoothly to bounded polling when Linux directory watcher cap is exceeded", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-watcher-cap-"));
    await mkdir(join(root, "a"), { recursive: true });
    await mkdir(join(root, "b"), { recursive: true });
    await mkdir(join(root, "c"), { recursive: true });

    const events: WorkspaceDirtyReason[] = [];
    const watcher = new WorkspaceChangesWatcher({
      platform: "linux",
      maxDirWatchers: 2,
      degradedPollBaseMs: 60,
      degradedPollMaxMs: 240,
      debounceMs: 30,
      maxWaitMs: 100,
      enableCanary: false,
      resolveWorkspace: (id) => (id === "w-cap" ? { id, path: root, archived: false, unavailable: null } : null),
      onDirty: (_wsId, _path, reason) => events.push(reason),
    });

    try {
      watcher.setStreamWorkspace("s1", "w-cap");
      expect(watcher.isDegraded("w-cap")).toBe(true);
      expect(watcher.getDiagnostics().degradedWorkspaces).toBe(1);
      expect(watcher.getDiagnostics().watchedHandles).toBe(0);

      // Wait for initial degraded baseline poll, then mutate a file and verify polling picks it up.
      await new Promise((r) => setTimeout(r, 100));
      events.length = 0;
      await writeFile(join(root, "c", "poll-test.txt"), "changed");
      await writeFile(join(root, "top-level.txt"), "top");
      await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: 3000 });
    } finally {
      await watcher.closeAsync();
      await rm(root, { recursive: true, force: true });
    }
  });
});
