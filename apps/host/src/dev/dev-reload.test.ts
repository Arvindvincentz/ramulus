import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildReloadGraph,
  canonicalPath,
  classifyReload,
  discoverWatchedDirs,
  extractRuntimeRelativeImports,
  isWatchedSourceFile,
} from "./graph.ts";
import { createHostDevRunner, type DevRunnerEvent } from "./runner.ts";

const hostDir = canonicalPath(resolve(dirname(fileURLToPath(import.meta.url)), "../.."));
const srcDir = canonicalPath(join(hostDir, "src"));
const repoRoot = canonicalPath(resolve(hostDir, "../.."));

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe("dev reload graph classifier", () => {
  it("extracts only runtime relative imports and skips type-only imports and comments", () => {
    const sample = `
      // import "./commented.ts";
      /* export * from "./block-commented.ts"; */
      import type { Foo } from "./type-only.ts";
      import { type A, type B } from "./all-types.ts";
      import { type A, realFn } from "./mixed.ts";
      import defaultVal from "./default.ts";
      import "./side-effect.ts";
      export type { Bar } from "./export-type.ts";
      import "./no-semi.ts"
      export type { Baz } from "./export-type-no-semi.ts"
      export { type X, liveHelper } from "./reexport-mixed.ts";
      export * from "./star.ts";
      import { z } from "zod";
      const mod = await import("./dynamic.ts");
    `;
    expect(extractRuntimeRelativeImports(sample).sort()).toEqual([
      "./default.ts",
      "./dynamic.ts",
      "./mixed.ts",
      "./no-semi.ts",
      "./reexport-mixed.ts",
      "./side-effect.ts",
      "./star.ts",
    ]);
  });

  it("partitions apps/host/src cleanly into disjoint L1 hot-swap and L2 kernel sets", () => {
    const graph = buildReloadGraph(srcDir);
    for (const file of graph.hotFiles) {
      expect(graph.kernelFiles.has(file)).toBe(false);
    }

    // Stateless HTTP/command/workspace handlers are L1 hot-swappable
    const expectedHot = [
      "server.ts",
      "application/commands.ts",
      "studio/service.ts",
      "application/library.ts",
      "computer/http.ts",
      "workspace/files.ts",
      "workspace/changes.ts",
    ];
    for (const rel of expectedHot) {
      const decision = classifyReload([join(srcDir, rel)], graph);
      expect(decision.kind, rel).toBe("hot");
    }

    // Stateful kernel modules, shared error classes and workspace packages are L2 restart
    const expectedRestart = [
      join(srcDir, "main.ts"),
      join(srcDir, "host.ts"),
      join(srcDir, "studio/runtime.ts"),
      join(srcDir, "application/command-error.ts"),
      join(srcDir, "application/agents/runtime.ts"),
      join(srcDir, "connections/scope.ts"),
      join(srcDir, "application/agents/executors.ts"),
      join(srcDir, "application/scheduling/scheduler.ts"),
      join(srcDir, "application/companion/index.ts"),
      join(srcDir, "workspace/terminals.ts"),
      join(srcDir, "computer/coordinator.ts"),
      join(srcDir, "storage/db.ts"),
      join(srcDir, "dev/hot-swap.ts"),
      join(repoRoot, "packages/agents/src/claude.ts"),
      join(repoRoot, "packages/core/src/events.ts"),
    ];
    for (const file of expectedRestart) {
      const decision = classifyReload([file], graph);
      expect(decision.kind, file).toBe("restart");
    }

    // Mixed L1 + L2 batch upgrades cleanly to L2 restart
    expect(classifyReload([join(srcDir, "server.ts"), join(srcDir, "host.ts")], graph).kind).toBe("restart");
  });

  it("ignores tests and discovers workspace dependency source directories", () => {
    expect(isWatchedSourceFile(join(srcDir, "server.ts"))).toBe(true);
    expect(isWatchedSourceFile(join(srcDir, "host.test.ts"))).toBe(false);
    expect(isWatchedSourceFile(join(srcDir, "testing/controlled-adapter.ts"))).toBe(false);
    expect(isWatchedSourceFile(join(srcDir, ".tmp.ts"))).toBe(false);

    const watched = discoverWatchedDirs(hostDir);
    expect(watched).toContain(srcDir);
    expect(watched).toContain(canonicalPath(join(repoRoot, "packages/core/src")));
    expect(watched).toContain(canonicalPath(join(repoRoot, "packages/agents/src")));
  });
});

describe("Host dev runner end-to-end", () => {
  it("hot-swaps L1 routes while keeping SSE, PTY terminals, PID and instanceId alive, then restarts cleanly on L2", {
    timeout: 30_000,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-dev-runner-"));
    const home = join(dir, "home");
    const personalDir = join(dir, "workspace");
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const events: DevRunnerEvent[] = [];
    const runner = createHostDevRunner({
      hostDir,
      args: ["--listen", "127.0.0.1", "--port", "0"],
      env: {
        ...process.env,
        RAMULUS_HOME: home,
        RAMULUS_PERSONAL_DIR: personalDir,
        RAMULUS_RELAY_URL: "",
        RAMULUS_RELAY_REGISTRATION_TOKEN: "",
        RAMULUS_RELAY_ACCESS_TOKEN: "",
      },
      ttyKeys: false,
      quietChildStdio: true,
      log: () => {},
      onEvent: (event) => events.push(event),
    });
    cleanup.push(() => runner.stop());

    const initial = await runner.start();
    expect(initial?.url).toBeTruthy();
    if (!initial?.url) throw new Error("Expected dev Host listening URL");
    const token = readFileSync(join(home, "host", "token"), "utf8").trim();
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    // 1. Open SSE stream and verify x-ramulus-instance-id header
    const sseAbort = new AbortController();
    cleanup.push(() => sseAbort.abort());
    const sseResponse = await fetch(`${initial.url}/api/events?since=0`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    expect(sseResponse.status).toBe(200);
    expect(sseResponse.headers.get("x-ramulus-instance-id")).toBe(initial.instanceId);
    const reader = sseResponse.body?.getReader();
    expect(reader).toBeTruthy();
    // Wait for initial `: connected` frame
    const firstChunk = await reader?.read();
    expect(firstChunk?.done).toBe(false);

    // 2. Open a real PTY terminal in the personal workspace
    const snapRes = await fetch(`${initial.url}/api/snapshot`, { headers: authHeaders });
    const snap = (await snapRes.json()) as { workspaces: { id: string }[] };
    const wsId = snap.workspaces[0]?.id;
    expect(wsId).toBeTruthy();
    const termRes = await fetch(`${initial.url}/api/workspaces/${wsId}/terminals`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    expect(termRes.status).toBe(200);
    const term = (await termRes.json()) as { id: string; running: boolean };
    expect(term.running).toBe(true);

    // 3. Trigger L1 hot-swap (server.ts) — PID, instanceId, SSE and PTY must all survive
    await runner.notifyChanges([join(srcDir, "server.ts")]);
    const swapEvent = events.find((e) => e.type === "hotSwapped");
    expect(swapEvent).toMatchObject({ type: "hotSwapped", ok: true, generation: 1 });
    expect(runner.current()?.pid).toBe(initial.pid);
    expect(runner.current()?.instanceId).toBe(initial.instanceId);

    // Verify PTY is still alive after L1 hot-swap
    const inputRes = await fetch(`${initial.url}/api/terminals/${term.id}/input`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ data: "\n" }),
    });
    expect(inputRes.status).toBe(200);

    // Verify SSE stream is still open and receives a live event triggered after hot-swap
    const renameRes = await fetch(`${initial.url}/api/commands`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        type: "workspace.rename",
        commandId: "hot-swap-sse-check",
        workspaceId: wsId,
        name: "热替换后的空间",
      }),
    });
    expect(renameRes.status).toBe(200);
    const decoder = new TextDecoder();
    let seen = "";
    const deadline = Date.now() + 5_000;
    while (!seen.includes("热替换后的空间") && Date.now() < deadline) {
      const chunk = await reader?.read();
      if (!chunk || chunk.done) break;
      seen += decoder.decode(chunk.value, { stream: true });
    }
    expect(seen).toContain("热替换后的空间");
    sseAbort.abort();

    // 4. Trigger L2 restart (host.ts) — PID and instanceId must rotate cleanly
    await runner.notifyChanges([join(srcDir, "host.ts")]);
    const restarted = runner.current();
    expect(restarted?.url).toBeTruthy();
    expect(restarted?.pid).not.toBe(initial.pid);
    expect(restarted?.instanceId).not.toBe(initial.instanceId);

    // Verify restarted Host advertises the new x-ramulus-instance-id
    const postRestartSse = new AbortController();
    cleanup.push(() => postRestartSse.abort());
    const nextEvents = await fetch(`${restarted?.url}/api/events?since=0`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      signal: postRestartSse.signal,
    });
    expect(nextEvents.status).toBe(200);
    expect(nextEvents.headers.get("x-ramulus-instance-id")).toBe(restarted?.instanceId);
    postRestartSse.abort();
  });
});
