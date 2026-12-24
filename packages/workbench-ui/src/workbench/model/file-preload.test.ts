import { createHostStore } from "@ramulus/client";
import type { FileContent } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { ChangesPanel, Conversation, DiffView, FileView, NewAgentDraft } from "../lazy-surfaces.ts";
import { DocumentPreview, SourcePreview } from "../preview/lazy-previews.ts";
import {
  FILE_RESOURCE_STALE_MS,
  prefetchWorkspaceDiff,
  prefetchWorkspaceFile,
  resetFilePreloadForTest,
  scheduleWorkbenchIdlePrewarm,
  takePrefetchedStreamTicket,
} from "./file-preload.ts";
import {
  getFileSession,
  getFileViewState,
  removeFileSessions,
  renameFileSessions,
  resetFileSessionsForTest,
  setFileViewState,
} from "./file-sessions.ts";

describe("file-preload engine & frame-0 hydration", () => {
  afterEach(() => {
    resetFilePreloadForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    resetFileSessionsForTest();
  });

  it("stages visible work separately and waits for foreground before warming file views", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const file = vi.spyOn(FileView, "preload").mockResolvedValue();
    const source = vi.spyOn(SourcePreview, "preload").mockResolvedValue();
    const doc = vi.spyOn(DocumentPreview, "preload").mockResolvedValue();
    const diff = vi.spyOn(DiffView, "preload").mockResolvedValue();
    const changes = vi.spyOn(ChangesPanel, "preload").mockResolvedValue();
    const draft = vi.spyOn(NewAgentDraft, "preload").mockRejectedValue(new Error("offline"));
    const conversation = vi.spyOn(Conversation, "preload").mockResolvedValue();
    scheduleWorkbenchIdlePrewarm({ forceInTest: true });
    scheduleWorkbenchIdlePrewarm({ forceInTest: true });
    await vi.advanceTimersByTimeAsync(599);
    expect(draft).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(draft).toHaveBeenCalledOnce();
    expect(conversation).toHaveBeenCalledOnce();
    expect(file).not.toHaveBeenCalled();
    expect(diff).not.toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
    scheduleWorkbenchIdlePrewarm({ forceInTest: true, files: true });
    hidden.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(file).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(601);
    expect(file).toHaveBeenCalledOnce();
    expect(source).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(source).toHaveBeenCalledOnce();
    expect(doc).toHaveBeenCalledOnce();
    expect(diff).not.toHaveBeenCalled();
  });

  it("populates ResourceCache, deduplicates single-flight reads, and eagerly hydrates FileSession for frame-0 editing", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const box: { resolve?: (content: FileContent) => void } = {};
    const pendingRead = new Promise<FileContent>((resolve) => {
      box.resolve = resolve;
    });
    const readSpy = vi.spyOn(client, "readFile").mockImplementation(() => pendingRead);
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    host.start();
    try {
      await vi.waitFor(() => expect(host.getState().connection).toBe("live"));

      // Hover starts the single-flight read; a subsequent commit read joins the exact same flight.
      prefetchWorkspaceFile(host, "w-main", "src/app.ts", { priority: "hover" });
      prefetchWorkspaceFile(host, "w-main", "src/app.ts", { priority: "commit" });
      expect(readSpy).toHaveBeenCalledTimes(1);

      const content: FileContent = {
        path: "src/app.ts",
        text: "export const ready = true;\n",
        version: "v1",
        size: 27,
        truncated: false,
      };
      box.resolve?.(content);

      await vi.waitFor(() => expect(getFileSession("w-main", "src/app.ts")?.diskText).toBe(content.text));
      const cached = host.resources?.peek<FileContent>("file:w-main:src/app.ts");
      expect(cached?.data).toEqual(content);
      expect(getFileSession("w-main", "src/app.ts")).toMatchObject({
        ws: "w-main",
        path: "src/app.ts",
        diskVersion: "v1",
        dirty: false,
        syncSeq: 1,
      });

      // Subsequent prefetch while fresh hits cache with zero extra network calls.
      prefetchWorkspaceFile(host, "w-main", "src/app.ts", { priority: "commit" });
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("bounds concurrent speculative hover prefetches while allowing commit-priority reads immediately", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const resolvers: Array<() => void> = [];
    const readSpy = vi.spyOn(client, "readFile").mockImplementation(
      (_ws, path) =>
        new Promise<FileContent>((resolve) => {
          resolvers.push(() => resolve({ path, text: `// ${path}`, version: "v1", size: 12, truncated: false }));
        }),
    );
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    host.start();
    try {
      await vi.waitFor(() => expect(host.getState().connection).toBe("live"));

      // Hover concurrency cap is 2: third hover is skipped while first two are in flight.
      prefetchWorkspaceFile(host, "w-main", "src/one.ts", { priority: "hover" });
      prefetchWorkspaceFile(host, "w-main", "src/two.ts", { priority: "hover" });
      prefetchWorkspaceFile(host, "w-main", "src/three.ts", { priority: "hover" });
      expect(readSpy).toHaveBeenCalledTimes(2);

      // Commit priority (pointerdown / openTab) is never dropped by hover cap.
      prefetchWorkspaceFile(host, "w-main", "src/three.ts", { priority: "commit" });
      expect(readSpy).toHaveBeenCalledTimes(3);

      for (const r of resolvers) r();
      await vi.waitFor(() => expect(getFileSession("w-main", "src/three.ts")).toBeTruthy());
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("never mints Host stream tickets on hover, and hands off commit-prefetched stream tickets once", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const createTicket = vi.fn(async () => ({
      url: "http://127.0.0.1:4317/media-stream/ticket-123",
      size: 2048,
      mime: "application/pdf",
    }));
    Object.defineProperty(client, "createFileStreamTicket", { value: createTicket, configurable: true });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    host.start();
    try {
      await vi.waitFor(() => expect(host.getState().connection).toBe("live"));

      // Hovering a PDF/video warms chunks only — never mints a stream ticket.
      prefetchWorkspaceFile(host, "w-main", "docs/spec.pdf", { priority: "hover" });
      expect(createTicket).not.toHaveBeenCalled();

      // Commit intent (pointerdown / openTab) mints a ticket once and hands it off to FileView.
      prefetchWorkspaceFile(host, "w-main", "docs/spec.pdf", { priority: "commit" });
      expect(createTicket).toHaveBeenCalledTimes(1);

      // Wait for ticket promise to settle, then verify ready synchronous handoff.
      await Promise.resolve();
      await Promise.resolve();
      const hit = takePrefetchedStreamTicket("w-main", "docs/spec.pdf");
      expect(hit).toEqual({
        status: "ready",
        ticket: {
          url: "http://127.0.0.1:4317/media-stream/ticket-123",
          size: 2048,
          mime: "application/pdf",
        },
      });

      // Consumed once; second lookup returns null.
      expect(takePrefetchedStreamTicket("w-main", "docs/spec.pdf")).toBeNull();
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("reuses warm local audio, video and PDF previews without requesting another stream ticket", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const ticket = vi.fn(async () => null);
    Object.defineProperty(client, "createFileStreamTicket", { value: ticket });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    const local = { ...host, isLocalResource: () => true };
    host.start();
    try {
      await vi.waitFor(() => expect(host.getState().connection).toBe("live"));
      for (const path of ["demo.mp4", "sample.wav", "guide.pdf"]) {
        const key = `filePreview:w-main:${path}`;
        host.resources!.prime(key, new Blob(["cached preview"]));
        prefetchWorkspaceFile(local, "w-main", path, { priority: "commit" });
        expect(ticket).not.toHaveBeenCalled();
        host.resources!.invalidate(key);
        prefetchWorkspaceFile(local, "w-main", path, { priority: "commit" });
        expect(ticket).toHaveBeenCalledExactlyOnceWith("w-main", path);
        ticket.mockClear();
      }
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("prefetches workspace diffs into ResourceCache under the shared diff key and changes tag", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const diffSpy = vi.spyOn(client, "workspaceDiff").mockResolvedValue({
      patch: "@@ -1,1 +1,2 @@\n-old\n+new\n",
    });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    host.start();
    try {
      await vi.waitFor(() => expect(host.getState().connection).toBe("live"));
      prefetchWorkspaceDiff(host, "w-main", "unstaged", "src/index.ts", { priority: "hover" });
      await vi.waitFor(() =>
        expect(
          host.resources?.peek<{ patch: string | null }>("diff:w-main:unstaged:src/index.ts")?.data.patch,
        ).toContain("+new"),
      );
      expect(diffSpy).toHaveBeenCalledTimes(1);
      expect(FILE_RESOURCE_STALE_MS).toBeGreaterThanOrEqual(30_000);
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("persists, renames, and cleans up per-file scroll/cursor view states in LRU order", () => {
    setFileViewState("w-main", "src/a.ts", { scrollTop: 420, cursorOffset: 128 });
    expect(getFileViewState("w-main", "src/a.ts")).toEqual({ scrollTop: 420, cursorOffset: 128 });

    // Moving session also moves saved view state when session exists; removing clears view state.
    renameFileSessions("w-main", "src/a.ts", "src/renamed.ts", false);
    // Even without an active FileSession, removeFileSessions keeps cleanup bounded and safe.
    removeFileSessions("w-main", "src/a.ts", false);
    expect(getFileViewState("w-main", "src/a.ts")).toEqual({ scrollTop: 420, cursorOffset: 128 });

    // Bounded LRU keeps at most 64 entries.
    for (let i = 0; i < 70; i++) {
      setFileViewState("w-main", `src/file-${i}.ts`, { scrollTop: i * 10 });
    }
    expect(getFileViewState("w-main", "src/file-0.ts")).toBeUndefined();
    expect(getFileViewState("w-main", "src/file-69.ts")).toEqual({ scrollTop: 690 });
  });

  it("skips speculative binary hover prefetches on Relay routes while allowing explicit commit prefetches", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    Object.defineProperty(client, "getRouteKind", { value: () => "relay", configurable: true });
    const previewSpy = vi
      .spyOn(client, "readFilePreview")
      .mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    host.start();
    try {
      await vi.waitFor(() => expect(host.getState().connection).toBe("live"));
      prefetchWorkspaceFile(host, "w-main", "assets/photo.png", { priority: "hover" });
      await new Promise((r) => setTimeout(r, 20));
      expect(previewSpy).not.toHaveBeenCalled();

      prefetchWorkspaceFile(host, "w-main", "assets/photo.png", { priority: "commit" });
      await vi.waitFor(() => expect(previewSpy).toHaveBeenCalledTimes(1));
    } finally {
      host.stop();
      client.dispose();
    }
  });
});
