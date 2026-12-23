// Regression & integration tests for file link parsing, Markdown rendering, FileView jumps,
// cross-worktree file navigation/images/tool-locations, and WorktreeDiffView.
// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { companionFsWorkspaceId, type FileContent, type Workspace, type WorktreeDiffResult } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { Markdown, openEntityChipContextMenu } from "../markdown.tsx";
import { resolveLocalWorkspaceFilePath } from "../model/file-reveal.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../shell/context.ts";
import type { TabInfo } from "../shell/types.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { FileView } from "./FileView.tsx";
import { workbenchDest } from "./index.tsx";
import { openWorkspaceFileLink, resolveToolPathTarget, toWorkspaceCandidates } from "./model/file-navigation.ts";
import { getFileSession, resetFileSessionsForTest, setFileDraft, takePreloadLine } from "./model/file-sessions.ts";
import DocumentPreview from "./preview/DocumentPreview.tsx";
import {
  isNonFileUriScheme,
  isSafeLocalFileHref,
  resolveFileTarget,
  resolveWorkspaceHref,
  type WorkspacePathCandidate,
} from "./rich/workspace-href.ts";
import { type ThreadActions, ThreadView } from "./Thread.tsx";
import { WorktreeDiffView } from "./WorktreeDiffView.tsx";

afterEach(() => {
  cleanup();
  resetFileSessionsForTest();
});

const SAMPLE_WORKSPACES: WorkspacePathCandidate[] = [
  {
    id: "w-main",
    path: "/Users/dev/dev/ramulus",
    hostId: "h-local",
    repoKey: "repo1234567890ab",
    branch: "main",
    name: "ramulus",
    archived: false,
  },
  {
    id: "w-feat",
    path: "/Users/dev/dev/ramulus-feat",
    hostId: "h-local",
    repoKey: "repo1234567890ab",
    branch: "feat/cross-tree",
    name: "ramulus-feat",
    archived: false,
  },
  {
    id: "w-other",
    path: "/Users/dev/Ramulus/Personal",
    hostId: "h-local",
    repoKey: null,
    branch: null,
    name: "Personal Space",
    archived: false,
  },
  {
    id: "remote~w-remote",
    path: "/Users/dev/dev/ramulus-remote",
    hostId: "h-remote",
    repoKey: "repo1234567890ab",
    branch: "feat/remote",
    name: "remote-wt",
    archived: false,
  },
];

describe("workspace-href & cross-worktree path resolution", () => {
  it("parses file:// URLs with :line, :line:col, :line-endLine, #L, ?line, editor URLs, and Windows drives", () => {
    // Exact Codex citation format observed in live desktop app
    expect(
      resolveWorkspaceHref("file:///Users/dev/dev/ramulus/packages/engine/src/index.ts:181", "/Users/dev/dev/ramulus"),
    ).toEqual({
      kind: "relative",
      path: "packages/engine/src/index.ts",
      line: 181,
    });

    expect(
      resolveWorkspaceHref("file:///Users/dev/dev/ramulus/apps/host/src/server.ts:42:12", "/Users/dev/dev/ramulus"),
    ).toEqual({
      kind: "relative",
      path: "apps/host/src/server.ts",
      line: 42,
      col: 12,
    });

    expect(
      resolveWorkspaceHref(
        "file:///Users/dev/dev/ramulus/apps/host/src/server.ts:42:4-58:10",
        "/Users/dev/dev/ramulus",
      ),
    ).toEqual({
      kind: "relative",
      path: "apps/host/src/server.ts",
      line: 42,
      col: 4,
      endLine: 58,
    });

    expect(
      resolveWorkspaceHref("vscode://file/Users/dev/dev/ramulus/README.md:15:3", "/Users/dev/dev/ramulus"),
    ).toEqual({
      kind: "relative",
      path: "README.md",
      line: 15,
      col: 3,
    });

    expect(resolveWorkspaceHref("file:///C:/Users/dev/proj/src/app.ts:99:5", "C:/Users/dev/proj")).toEqual({
      kind: "relative",
      path: "src/app.ts",
      line: 99,
      col: 5,
    });

    expect(resolveWorkspaceHref("src/app.ts#L12C4-L20C8", "/Users/dev/dev/ramulus")).toEqual({
      kind: "relative",
      path: "src/app.ts",
      line: 12,
      col: 4,
      endLine: 20,
    });

    expect(resolveWorkspaceHref("src/app.ts?line=33&col=7", "/Users/dev/dev/ramulus")).toEqual({
      kind: "relative",
      path: "src/app.ts",
      line: 33,
      col: 7,
    });
  });

  it("distinguishes bare README.md:41 file:line refs from URI schemes and preserves Markdown heading anchors", () => {
    expect(isNonFileUriScheme("README.md:41")).toBe(false);
    expect(isNonFileUriScheme("index.ts:181:4")).toBe(false);
    expect(isNonFileUriScheme("javascript:alert(1)")).toBe(true);
    expect(isNonFileUriScheme("javascript:123")).toBe(true);
    expect(isNonFileUriScheme("mailto:test@example.com")).toBe(true);
    expect(isSafeLocalFileHref("README.md:41")).toBe(true);
    expect(isSafeLocalFileHref("file:///Users/dev/dev/ramulus/README.md:41")).toBe(true);
    expect(isSafeLocalFileHref("javascript:alert(1)")).toBe(false);

    expect(resolveWorkspaceHref("README.md:41", "/Users/dev/dev/ramulus")).toEqual({
      kind: "relative",
      path: "README.md",
      line: 41,
    });

    expect(resolveWorkspaceHref("DESIGN.md#visual-language-and-craft", "/Users/dev/dev/ramulus")).toEqual({
      kind: "relative",
      path: "DESIGN.md",
      anchor: "visual-language-and-craft",
    });

    expect(
      resolveWorkspaceHref(
        "../architecture/layering.md#package-boundaries",
        "/Users/dev/dev/ramulus",
        "docs/en/product/work-model.md",
      ),
    ).toEqual({
      kind: "relative",
      path: "docs/en/architecture/layering.md",
      anchor: "package-boundaries",
    });
  });

  it("resolves cross-worktree absolute, file://, ../ sibling, and ~/ paths while enforcing Host boundaries", () => {
    // 1. Absolute path inside sibling worktree
    expect(
      resolveFileTarget({
        href: "file:///Users/dev/dev/ramulus-feat/packages/core/src/model.ts:62",
        activeWorkspaceId: "w-main",
        workspaces: SAMPLE_WORKSPACES,
      }),
    ).toEqual({
      kind: "workspace",
      workspaceId: "w-feat",
      path: "packages/core/src/model.ts",
      line: 62,
      crossWorkspace: true,
      isSiblingWorktree: true,
    });

    // 2. Relative `../` escape into sibling worktree
    expect(
      resolveFileTarget({
        href: "../ramulus-feat/packages/core/src/model.ts:15-24",
        activeWorkspaceId: "w-main",
        workspaces: SAMPLE_WORKSPACES,
      }),
    ).toEqual({
      kind: "workspace",
      workspaceId: "w-feat",
      path: "packages/core/src/model.ts",
      line: 15,
      endLine: 24,
      crossWorkspace: true,
      isSiblingWorktree: true,
    });

    // 3. `~/` path from Personal Space into ramulus repo
    expect(
      resolveFileTarget({
        href: "~/dev/ramulus/README.md:10",
        activeWorkspaceId: "w-other",
        workspaces: SAMPLE_WORKSPACES,
      }),
    ).toEqual({
      kind: "workspace",
      workspaceId: "w-main",
      path: "README.md",
      line: 10,
      crossWorkspace: true,
      isSiblingWorktree: false,
    });

    // 4. Multi-Host safety: NEVER match workspace on a different Host
    expect(
      resolveFileTarget({
        href: "/Users/dev/dev/ramulus-remote/src/secret.ts:5",
        activeWorkspaceId: "w-main",
        workspaces: SAMPLE_WORKSPACES,
      }),
    ).toEqual({
      kind: "external-local",
      absPath: "/Users/dev/dev/ramulus-remote/src/secret.ts",
      line: 5,
    });
  });
});

describe("Markdown file links, DOMPurify preservation & cross-worktree inline refs", () => {
  it("shows the decoded file destination on hover without following the link", async () => {
    const onLink = vi.fn();
    const { container } = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <OverlayProvider>
          <OverlayLayer />
          <Markdown
            text={
              "`file:///tmp/my%20scripts/draw.cjs:17:3` `scripts/arch.cjs#L32-L48` [site](https://example.com/test.js) [bad](javascript:alert(1))"
            }
            knownFiles={new Set(["scripts/arch.cjs"])}
            onOpenFile={vi.fn()}
            onLink={onLink}
          />
        </OverlayProvider>
      </I18nProvider>,
    );
    const draw = screen.getByText("file:///tmp/my%20scripts/draw.cjs:17:3");
    const arch = screen.getByText("scripts/arch.cjs#L32-L48");
    expect(container.querySelectorAll("[data-tip-file]")).toHaveLength(2);
    vi.spyOn(arch.closest("a")!, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 200, 160, 20));
    vi.spyOn(draw.closest("a")!, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 4, 230, 20));
    fireEvent.mouseOver(draw);
    fireEvent.mouseOver(arch);
    const tip = await screen.findByRole("tooltip");
    expect(tip.style.left).toBe("80px");
    expect(tip.style.top).toBe(`${200 - tip.offsetHeight - 8}px`);
    expect(tip.textContent).toContain("arch.cjs");
    expect(tip.textContent).toContain("scripts/");
    expect(tip.textContent).toContain("L32–48");
    expect(arch.closest("a")?.hasAttribute("title")).toBe(false);
    fireEvent.scroll(container);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseOver(draw);
    const next = await screen.findByRole("tooltip");
    expect(next.style.left).toBe("80px");
    expect(next.style.top).toBe("32px");
    expect(next.textContent).toContain("/tmp/my scripts/");
    expect(next.textContent).toContain("L17:3");
    expect(onLink).not.toHaveBeenCalled();
    fireEvent.keyDown(draw, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(draw);
    expect(onLink).toHaveBeenCalledWith("file:///tmp/my%20scripts/draw.cjs:17:3");
  });

  it("preserves file:///...:line and README.md:41 Markdown links through DOMPurify and linkifies top-level + cross-worktree inline refs", () => {
    const onLink = vi.fn();
    const onOpenFile = vi.fn();
    const knownFiles = new Set(["README.md", "packages/engine/src/index.ts"]);
    const md = [
      "See [内置系统提示词](file:///Users/dev/dev/ramulus/packages/engine/src/index.ts:181) and [写入范围](README.md:41).",
      "",
      "Inline: `README.md:41`, `packages/engine/src/index.ts:12:4-20`, and `/Users/dev/dev/ramulus-feat/src/new.ts:9`.",
      "",
      "Ignored: `127.0.0.1:4317`, `v1.2.3`, and [bad](javascript:alert(1)).",
    ].join("\n");

    const { container } = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <Markdown
          text={md}
          workspaceId="w-main"
          workspacePath="/Users/dev/dev/ramulus"
          workspaces={SAMPLE_WORKSPACES}
          knownFiles={knownFiles}
          onLink={onLink}
          onOpenFile={onOpenFile}
        />
      </I18nProvider>,
    );

    // 1. Both Markdown anchors survive DOMPurify and pass exact href to onLink
    const engineLink = screen.getByRole("link", { name: "内置系统提示词" });
    fireEvent.click(engineLink);
    expect(onLink).toHaveBeenCalledWith("file:///Users/dev/dev/ramulus/packages/engine/src/index.ts:181");

    const readmeLink = screen.getByRole("link", { name: "写入范围" });
    fireEvent.click(readmeLink);
    expect(onLink).toHaveBeenCalledWith("README.md:41");

    // 2. Dangerous javascript: URL was stripped cleanly
    const badEl = screen.getByText("bad");
    expect(badEl.getAttribute("href")).toBeNull();
    expect(badEl.getAttribute("data-file-href")).toBeNull();

    // 3. Inline code refs: top-level README.md:41, line+col+endLine range, and cross-worktree absolute path
    const refs = Array.from(container.querySelectorAll<HTMLAnchorElement>(".md-file-ref"));
    expect(refs).toHaveLength(3);
    fireEvent.click(refs[0]!);
    expect(onOpenFile).toHaveBeenCalledWith("README.md", 41);

    fireEvent.click(refs[1]!);
    expect(onOpenFile).toHaveBeenCalledWith("packages/engine/src/index.ts", 12, { col: 4, endLine: 20 });

    fireEvent.click(refs[2]!);
    expect(onOpenFile).toHaveBeenCalledWith("src/new.ts", 9, { workspaceId: "w-feat" });
    expect(refs[2]!.classList.contains("is-cross-ws")).toBe(true);
    expect(refs[2]!.dataset.tip).toBe("feat/cross-tree");
  });
});

describe("FileView, DocumentPreview, Thread & WorktreeDiffView cross-worktree integration", () => {
  function makeTestShell(overrides?: {
    workspaces?: Workspace[];
    readFile?: (ws: string, path: string) => Promise<FileContent>;
    worktreeDiff?: (
      base: string,
      target: string,
      opts?: { mode?: "three-dot" | "two-dot"; stat?: boolean; path?: string },
    ) => Promise<WorktreeDiffResult>;
    workspaceLocate?: NonNullable<ShellApi["host"]["client"]["workspaceLocate"]>;
    command?: ShellApi["host"]["client"]["command"];
  }) {
    const baseClient = createFixtureClient({ latencyMs: 0, script: false });
    const client = {
      ...baseClient,
      ...(overrides?.readFile ? { readFile: overrides.readFile } : {}),
      ...(overrides?.worktreeDiff ? { worktreeDiff: overrides.worktreeDiff } : {}),
      ...(overrides?.workspaceLocate ? { workspaceLocate: overrides.workspaceLocate } : {}),
      ...(overrides?.command ? { command: overrides.command } : {}),
    };
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const openTab = vi.fn();
    const replaceKey = vi.fn();
    const confirm = vi.fn(async () => true);
    const toast = vi.fn();
    const menu = vi.fn();
    const i18n = createI18n("zh-CN");
    const api = {
      host: store,
      ui,
      t: i18n.t,
      openTab,
      replaceKey,
      closeTab: vi.fn(),
      overlays: { confirm, toast, menu, dialog: vi.fn(), popover: vi.fn() },
      platform: { openExternal: vi.fn(), revealPath: vi.fn() },
    } as unknown as ShellApi;
    return { client, store, ui, api, i18n, openTab, replaceKey, confirm, toast, menu };
  }

  it("reveals the scoped Companion source from the file header, its menu and a Markdown link", async () => {
    const path = "exports/video.mp4";
    const owner = "local~companion-ramulus";
    const ws = companionFsWorkspaceId(owner);
    const ctx = makeTestShell();
    ctx.store.start();
    try {
      await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
      const state = ctx.store.getState();
      const companion = { ...state.companions?.[0], companionId: owner, workspacePath: "/companions/demo" };
      const local = vi.fn((id = "") => id.startsWith("local~"));
      const projection = {
        ...state,
        allCompanions: [companion],
        companions: [],
        workspaces: [...state.workspaces, { id: "local~win", path: "C:\\Project" }],
      };
      Object.assign(ctx.store, {
        getState: () => projection,
        isLocalResource: local,
      });
      const full = `/companions/demo/${path}`;
      expect(resolveLocalWorkspaceFilePath(ctx.store, ws, path)).toBe(full);
      expect(resolveLocalWorkspaceFilePath(ctx.store, "local~win", "images/example.png")).toBe(
        "C:\\Project\\images\\example.png",
      );
      expect(resolveLocalWorkspaceFilePath(ctx.store, "local~hostfs_c", "project/demo.png")).toBe(
        "C:/project/demo.png",
      );
      expect(resolveLocalWorkspaceFilePath(ctx.store, ws, "../video.mp4")).toBeNull();
      expect(resolveLocalWorkspaceFilePath(ctx.store, ws, "exports\\..\\video.mp4")).toBeNull();
      expect(resolveLocalWorkspaceFilePath(ctx.store, ws, "/outside/video.mp4")).toBeNull();
      expect(resolveLocalWorkspaceFilePath(ctx.store, "local~hostfs_root", "companions/demo/exports/video.mp4")).toBe(
        full,
      );
      expect(
        resolveLocalWorkspaceFilePath(ctx.store, "local~hostfs_root", "companions/demo-other/video.mp4"),
      ).toBeNull();
      expect(
        resolveLocalWorkspaceFilePath(ctx.store, "peer~hostfs_root", "companions/demo/exports/video.mp4"),
      ).toBeNull();
      render(
        <I18nProvider i18n={ctx.i18n}>
          <UiContext.Provider value={ctx.ui}>
            <HostProvider store={ctx.store}>
              <ShellContext.Provider value={ctx.api}>
                <FileView ws={ws} path={path} />
                <a
                  href={path}
                  data-file-path={path}
                  onContextMenu={(e) => openEntityChipContextMenu(e, ctx.api, ws, ctx.api.t)}
                >
                  Video
                </a>
              </ShellContext.Provider>
            </HostProvider>
          </UiContext.Provider>
        </I18nProvider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: /在文件管理器中显示|在访达中显示/ }));
      expect(ctx.api.platform.revealPath).toHaveBeenCalledWith(full);
      fireEvent.click(screen.getByRole("button", { name: ctx.i18n.t("file.actions") }));
      const runReveal = () => {
        const items = ctx.menu.mock.calls.at(-1)?.[1] as Array<{ label?: string; run?: () => void }>;
        const matches = items.filter((item) => item.label === ctx.i18n.t("ws.reveal"));
        expect(matches).toHaveLength(1);
        matches[0]?.run?.();
        expect(ctx.api.platform.revealPath).toHaveBeenLastCalledWith(full);
      };
      runReveal();
      fireEvent.contextMenu(screen.getByRole("link", { name: "Video" }));
      runReveal();
      expect(ctx.menu).toHaveBeenCalledTimes(2);
      expect(ctx.api.platform.revealPath).toHaveBeenCalledTimes(3);
      local.mockReturnValue(false);
      expect(resolveLocalWorkspaceFilePath(ctx.store, ws, path)).toBeNull();
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  it.each([true, false])(
    "saves binary files without a preview, and only reveals a local source (local = %s)",
    async (local) => {
      const path = "dist/output.tar.gz";
      const ctx = makeTestShell({
        readFile: async () => ({ path, text: null, size: 123, truncated: false, version: "v1" }),
      });
      const saveFile = vi.fn(async () => ({ saved: true }));
      const ticket = vi.fn(async () => null);
      const raw = new Blob([new Uint8Array([0, 255, 1])]);
      const readFilePreview = vi.fn(async () => raw);
      Object.assign(ctx.api.platform, { kind: "desktop", device: { saveFile } });
      Object.assign(ctx.store, { isLocalResource: () => local, isLocalWorkspace: () => local });
      Object.assign(ctx.client, { createFileStreamTicket: ticket, readFilePreview });
      ctx.store.start();
      try {
        await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
        const ws = ctx.store.getState().workspaces[0]!;
        render(
          <I18nProvider i18n={ctx.i18n}>
            <UiContext.Provider value={ctx.ui}>
              <HostProvider store={ctx.store}>
                <ShellContext.Provider value={ctx.api}>
                  <FileView ws={ws.id} path={path} />
                </ShellContext.Provider>
              </HostProvider>
            </UiContext.Provider>
          </I18nProvider>,
        );
        const download = await screen.findByRole("button", { name: ctx.i18n.t("preview.download") });
        expect(ticket).not.toHaveBeenCalled();
        expect(readFilePreview).not.toHaveBeenCalled();
        fireEvent.click(download, { altKey: true });
        await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
        const reveal = screen.queryByRole("button", { name: /在文件管理器中显示|在访达中显示/ });
        const localPath = `${ws.path}/${path}`;
        if (local) {
          expect(ticket).not.toHaveBeenCalled();
          expect(readFilePreview).not.toHaveBeenCalled();
          fireEvent.click(reveal!);
          expect(ctx.api.platform.revealPath).toHaveBeenCalledWith(localPath);
        } else {
          expect(reveal).toBeNull();
          expect(ticket).toHaveBeenCalledWith(ws.id, path, { download: true });
          expect(readFilePreview).toHaveBeenCalledWith(ws.id, path, undefined, undefined, {
            allowLarge: true,
            download: true,
          });
        }
        expect(saveFile).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: "output.tar.gz",
            mode: "save-as",
            ...(local ? { localPath } : { blob: raw }),
          }),
        );
      } finally {
        ctx.store.stop();
        ctx.client.dispose();
      }
    },
  );

  it("auto-heals a stale FileView tab with embedded `:line` suffix (e.g. `index.ts:181`) on 404", async () => {
    const readFile = vi.fn(async (_ws: string, p: string): Promise<FileContent> => {
      if (p === "packages/engine/src/index.ts:181") {
        throw new Error("找不到这个文件");
      }
      return {
        path: p,
        text: Array.from({ length: 200 }, (_, i) => `// line ${i + 1}`).join("\n"),
        version: "v1",
        size: 1200,
        truncated: false,
      };
    });
    const ctx = makeTestShell({ readFile });
    ctx.store.start();
    await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
    const wsId = ctx.store.getState().workspaces[0]!.id;

    try {
      render(
        <I18nProvider i18n={ctx.i18n}>
          <UiContext.Provider value={ctx.ui}>
            <HostProvider store={ctx.store}>
              <ShellContext.Provider value={ctx.api}>
                <FileView ws={wsId} path="packages/engine/src/index.ts:181" />
              </ShellContext.Provider>
            </HostProvider>
          </UiContext.Provider>
        </I18nProvider>,
      );

      await waitFor(() => {
        expect(ctx.replaceKey).toHaveBeenCalledWith(
          `file:${wsId}:packages/engine/src/index.ts:181`,
          `file:${wsId}:packages/engine/src/index.ts`,
        );
      });
      const pending = takePreloadLine(wsId, "packages/engine/src/index.ts");
      expect(pending?.line).toBe(181);
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  it("reconciles a hidden file once on reveal and keeps a conflicting draft", async () => {
    const path = "src/notes.txt";
    const previous: FileContent = { path, text: "original", version: "v1", size: 8, truncated: false };
    const updated: FileContent = { ...previous, text: "external edit", version: "v2", size: 13 };
    const readFile = vi.fn(async () => previous);
    const ctx = makeTestShell({ readFile });
    ctx.store.start();

    try {
      await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
      const ws = ctx.store.getState().workspaces[0]!.id;
      const view = (hidden: boolean) => (
        <I18nProvider i18n={ctx.i18n}>
          <UiContext.Provider value={ctx.ui}>
            <HostProvider store={ctx.store}>
              <ShellContext.Provider value={ctx.api}>
                <TabVisibilityContext.Provider value={hidden}>
                  <FileView ws={ws} path={path} />
                </TabVisibilityContext.Provider>
              </ShellContext.Provider>
            </HostProvider>
          </UiContext.Provider>
        </I18nProvider>
      );
      const { rerender } = render(view(false));
      await waitFor(() => expect(getFileSession(ws, path)?.diskVersion).toBe("v1"));
      act(() => setFileDraft(ws, path, "local draft"));

      rerender(view(true));
      readFile.mockResolvedValue(updated);
      act(() => ctx.store.invalidateWorkspaceFiles?.(ws, [path]));
      act(() => ctx.store.invalidateWorkspaceFiles?.(ws, [path]));
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(getFileSession(ws, path)).toMatchObject({ draftText: "local draft", diskVersion: "v1", conflict: null });

      rerender(view(false));
      await waitFor(() => expect(getFileSession(ws, path)?.conflict).toEqual(updated));
      expect(getFileSession(ws, path)).toMatchObject({ draftText: "local draft", diskVersion: "v1", dirty: true });
      expect(readFile).toHaveBeenCalledTimes(2);
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  it("opens DocumentPreview links with `:line` and `#heading` cleanly without 404 or dropped anchors", async () => {
    const ctx = makeTestShell();
    ctx.store.start();
    await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
    const wsId = ctx.store.getState().workspaces[0]!.id;

    try {
      const html = `<p><a href="packages/engine/src/index.ts:181">Engine</a> · <a href="README.md:41">ReadmeLine</a> · <a href="DESIGN.md#visual-craft">DesignSection</a></p>`;
      render(
        <I18nProvider i18n={ctx.i18n}>
          <HostProvider store={ctx.store}>
            <ShellContext.Provider value={ctx.api}>
              <DocumentPreview html={html} ws={wsId} path="AGENTS.md" paneId="p1" />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      fireEvent.click(screen.getByRole("link", { name: "Engine" }));
      expect(ctx.openTab).toHaveBeenCalledWith(`file:${wsId}:packages/engine/src/index.ts`, {
        dest: "workbench",
        beside: { paneId: "p1" },
      });
      expect(takePreloadLine(wsId, "packages/engine/src/index.ts")?.line).toBe(181);

      fireEvent.click(screen.getByRole("link", { name: "ReadmeLine" }));
      expect(ctx.openTab).toHaveBeenCalledWith(`file:${wsId}:README.md`, {
        dest: "workbench",
        beside: { paneId: "p1" },
      });
      expect(takePreloadLine(wsId, "README.md")?.line).toBe(41);

      fireEvent.click(screen.getByRole("link", { name: "DesignSection" }));
      expect(ctx.openTab).toHaveBeenCalledWith(`file:${wsId}:DESIGN.md`, {
        dest: "workbench",
        beside: { paneId: "p1" },
      });
      expect(takePreloadLine(wsId, "DESIGN.md")?.anchor).toBe("visual-craft");
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  it("prompts to register and open an unregistered sibling worktree discovered via workspaceLocate", async () => {
    const workspaceLocate = vi.fn(async () => ({
      inputPath: "/Users/dev/dev/ramulus-unreg/src/foo.ts",
      resolvedPath: "/Users/dev/dev/ramulus-unreg/src/foo.ts",
      exists: true,
      entryKind: "file" as const,
      relativePath: "src/foo.ts",
      matchedWorkspace: null,
      unregisteredWorktree: {
        path: "/Users/dev/dev/ramulus-unreg",
        relativePath: "src/foo.ts",
        branch: "feat/unreg",
        primary: false,
        projectId: "p-ramulus",
        projectName: "ramulus",
        primaryWorkspaceId: "w-main",
      },
      git: null,
      branch: "feat/unreg",
      worktree: true,
      siblingWorktrees: [],
      activeAgentCount: 0,
      attentionCount: 0,
    }));
    const command = vi.fn(async () => ({
      commandId: "cmd-1",
      status: "accepted" as const,
      at: Date.now(),
      result: { workspaceId: "w-new-wt" },
      error: null,
    }));
    const ctx = makeTestShell({ workspaceLocate, command });
    ctx.store.start();
    await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
    const mainWs = ctx.store.getState().workspaces[0]!;

    try {
      openWorkspaceFileLink(ctx.api, {
        href: "file:///Users/dev/dev/ramulus-unreg/src/foo.ts:27",
        activeWorkspaceId: mainWs.id,
        activeWorkspacePath: mainWs.path,
        paneId: "p1",
      });

      await waitFor(() => expect(ctx.confirm).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(ctx.openTab).toHaveBeenCalledWith("file:w-new-wt:src/foo.ts", {
          dest: "workbench",
          beside: { paneId: "p1" },
        }),
      );
      expect(takePreloadLine("w-new-wt", "src/foo.ts")?.line).toBe(27);
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  function outsideLocate(path: string, entryKind: "file" | "directory" | null) {
    return vi.fn(async () => ({
      inputPath: path,
      resolvedPath: entryKind ? path : null,
      exists: entryKind !== null,
      entryKind,
      relativePath: null,
      matchedWorkspace: null,
      unregisteredWorktree: null,
      git: null,
      branch: null,
      worktree: false,
      siblingWorktrees: [],
      activeAgentCount: 0,
      attentionCount: 0,
    }));
  }

  it("opens an existing file outside every registered workspace as a Host file tab", async () => {
    const abs = "/Volumes/Data/verification/pelican/pelican-bicycle-preview.png";
    const ctx = makeTestShell({ workspaceLocate: outsideLocate(abs, "file") });
    ctx.store.start();
    await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
    const mainWs = ctx.store.getState().workspaces[0]!;

    try {
      openWorkspaceFileLink(ctx.api, {
        href: `file://${abs}`,
        activeWorkspaceId: mainWs.id,
        activeWorkspacePath: mainWs.path,
        paneId: "p1",
      });
      await waitFor(() =>
        expect(ctx.openTab).toHaveBeenCalledWith(
          "file:hostfs_root:Volumes/Data/verification/pelican/pelican-bicycle-preview.png",
          { dest: "workbench", beside: { paneId: "p1" } },
        ),
      );
      expect(ctx.toast).not.toHaveBeenCalled();
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  it("omits outside-workspace badges on Host file headers and tabs while keeping full paths", async () => {
    const readFile = vi.fn(
      async (_ws: string, p: string): Promise<FileContent> => ({
        path: p,
        text: "# Outside note\n",
        version: "v1",
        size: 15,
        truncated: false,
      }),
    );
    const ctx = makeTestShell({ readFile });
    (ctx.api as unknown as { scope: (s: unknown, d: string) => string }).scope = () => "workbench:w-main";
    ctx.store.start();
    await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
    const workspaces = ctx.store.getState().workspaces;
    const mainWs = workspaces[0]!;
    const otherWs = workspaces[1];
    ctx.ui.getState().set(() => ({ ws: mainWs.id }));

    const dest = workbenchDest();
    const tabs = dest.tabs!;
    let tabInfo: TabInfo | null = null;
    function TabInfoProbe({ tabKey }: { tabKey: string }) {
      tabInfo = tabs.useInfo(tabKey);
      return null;
    }

    try {
      const relPath = "Volumes/Data/verification/pelican/report.md";
      const absPath = `/${relPath}`;
      const { container } = render(
        <I18nProvider i18n={ctx.i18n}>
          <UiContext.Provider value={ctx.ui}>
            <HostProvider store={ctx.store}>
              <ShellContext.Provider value={ctx.api}>
                <TabInfoProbe tabKey={`file:hostfs_root:${relPath}`} />
                <FileView ws="hostfs_root" path={relPath} />
              </ShellContext.Provider>
            </HostProvider>
          </UiContext.Provider>
        </I18nProvider>,
      );

      await waitFor(() => expect(readFile).toHaveBeenCalledWith("hostfs_root", relPath, expect.anything()));
      expect(container.querySelector(".fv-wt-pill")).toBeNull();
      const pathEl = container.querySelector<HTMLElement>(".fv-path");
      expect(pathEl?.getAttribute("title")).toBe(absPath);
      expect(pathEl?.textContent).toBe(absPath);
      const originalClipboard = navigator.clipboard;
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      try {
        const nameBtn = container.querySelector<HTMLButtonElement>(".fv-name-btn");
        expect(nameBtn).toBeTruthy();
        fireEvent.click(nameBtn!);
        await waitFor(() => expect(nameBtn?.getAttribute("data-copied")).toBe("true"));
        expect(writeText).toHaveBeenCalledWith("report.md");
        expect(ctx.toast).toHaveBeenCalledWith("已复制文件名", { kind: "ok" });
      } finally {
        Object.defineProperty(navigator, "clipboard", {
          value: originalClipboard,
          configurable: true,
        });
      }
      expect(tabInfo).toMatchObject({
        title: "report.md",
        tip: absPath,
      });
      expect((tabInfo as TabInfo | null)?.badge).toBeUndefined();

      if (otherWs) {
        cleanup();
        const cross = render(
          <I18nProvider i18n={ctx.i18n}>
            <UiContext.Provider value={ctx.ui}>
              <HostProvider store={ctx.store}>
                <ShellContext.Provider value={ctx.api}>
                  <FileView ws={otherWs.id} path="README.md" />
                </ShellContext.Provider>
              </HostProvider>
            </UiContext.Provider>
          </I18nProvider>,
        );
        await waitFor(() => expect(cross.container.querySelector(".fv-wt-pill.is-cross")).not.toBeNull());
        expect(cross.container.querySelector(".fv-wt-pill.is-cross")?.textContent).toContain(
          otherWs.branch || otherWs.name,
        );
      }
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  it("explains missing files and outside folders with short copy and a useful action", async () => {
    const missing = "/Volumes/Data/verification/pelican/gone.png";
    const ctx = makeTestShell({ workspaceLocate: outsideLocate(missing, null) });
    ctx.store.start();
    await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
    const mainWs = ctx.store.getState().workspaces[0]!;

    try {
      openWorkspaceFileLink(ctx.api, { href: missing, activeWorkspaceId: mainWs.id, activeWorkspacePath: mainWs.path });
      await waitFor(() =>
        expect(ctx.toast).toHaveBeenCalledWith(
          "找不到「gone.png」",
          expect.objectContaining({
            kind: "err",
            detail: missing,
            action: expect.objectContaining({ label: "复制完整路径" }),
          }),
        ),
      );
      expect(ctx.openTab).not.toHaveBeenCalled();
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }

    const folder = "/Volumes/Data/verification/pelican";
    const ctx2 = makeTestShell({ workspaceLocate: outsideLocate(folder, "directory") });
    const addWorkspace = vi.fn();
    (ctx2.api as unknown as { actions: { addWorkspace: typeof addWorkspace } }).actions = { addWorkspace };
    ctx2.store.start();
    await waitFor(() => expect(ctx2.store.getState().connection).toBe("live"));
    const ws2 = ctx2.store.getState().workspaces[0]!;
    try {
      openWorkspaceFileLink(ctx2.api, { href: folder, activeWorkspaceId: ws2.id, activeWorkspacePath: ws2.path });
      await waitFor(() => expect(ctx2.toast).toHaveBeenCalledTimes(1));
      const [msg, opts] = ctx2.toast.mock.calls[0] as unknown as [
        string,
        { action: { label: string; run: () => void } },
      ];
      expect(msg).toBe("「pelican」是工作区外的文件夹");
      expect(opts.action.label).toBe("添加为工作区");
      opts.action.run();
      expect(addWorkspace).toHaveBeenCalledWith(null, { initialPath: folder });
    } finally {
      ctx2.store.stop();
      ctx2.client.dispose();
    }
  });

  it("resolves external tool paths outside workspaces to Host file targets with absolute display paths", () => {
    const target = resolveToolPathTarget("/tmp/out/report.md", true, "src~w-main", [
      {
        id: "src~w-main",
        path: "/Users/dev/dev/ramulus",
        hostId: "h1",
        repoKey: null,
        branch: null,
        name: "ramulus",
        archived: false,
      },
    ]);
    expect(target).toMatchObject({
      workspaceId: "src~hostfs_root",
      path: "tmp/out/report.md",
      displayPath: "/tmp/out/report.md",
      hostFs: true,
      crossWorkspace: true,
    });
  });

  it("linkifies inline outside-workspace file code refs while leaving bare shell binaries plain", () => {
    const onOpenFile = vi.fn();
    const onLink = vi.fn();
    const md =
      "运行 `/bin/zsh` 后输出 `/Volumes/Data/verification/pelican/pelican-bicycle-preview.png` 和 `/tmp/out/notes.ts:12`。";
    const { container } = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <Markdown
          text={md}
          workspaceId="w-main"
          workspacePath="/Users/dev/dev/ramulus"
          onOpenFile={onOpenFile}
          onLink={onLink}
        />
      </I18nProvider>,
    );
    const refs = Array.from(container.querySelectorAll<HTMLAnchorElement>(".md-file-ref"));
    expect(refs).toHaveLength(2);
    expect(refs[0]?.textContent).toBe("/Volumes/Data/verification/pelican/pelican-bicycle-preview.png");
    expect(refs[1]?.textContent).toBe("/tmp/out/notes.ts:12");
    fireEvent.click(refs[0]!);
    expect(onLink).toHaveBeenCalledWith("/Volumes/Data/verification/pelican/pelican-bicycle-preview.png");
    fireEvent.click(refs[1]!);
    expect(onLink).toHaveBeenCalledWith("/tmp/out/notes.ts:12");
  });

  it("renders WorktreeDiffView with three-dot/two-dot toggle and dual base/target click-to-open-at-line", async () => {
    const worktreeDiff = vi.fn(
      async (
        base: string,
        target: string,
        opts?: { mode?: "three-dot" | "two-dot"; stat?: boolean; path?: string },
      ): Promise<WorktreeDiffResult> => ({
        repoKey: "repo1234567890ab",
        baseWorkspaceId: base,
        targetWorkspaceId: target,
        baseBranch: "main",
        targetBranch: "feat/cross-tree",
        mergeBase: "aaa1111",
        targetHead: "bbb2222",
        stat: "src/app.ts | 2 +-",
        files: [{ path: "src/app.ts", status: "M", additions: 1, deletions: 1 }],
        patch: opts?.stat
          ? null
          : [
              "diff --git a/src/app.ts b/src/app.ts",
              "--- a/src/app.ts",
              "+++ b/src/app.ts",
              "@@ -10,3 +10,3 @@ export function boot()",
              " const keep = true;",
              "-const mode = 'old';",
              "+const mode = 'new';",
              " export default mode;",
            ].join("\n"),
        targetDirtyFiles: ["README.md"],
      }),
    );

    const ctx = makeTestShell({ worktreeDiff });
    ctx.store.start();
    await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
    const workspaces = ctx.store.getState().workspaces;
    const baseWs = workspaces[0]!.id;
    const targetWs = workspaces[1]?.id ?? baseWs;

    try {
      render(
        <I18nProvider i18n={ctx.i18n}>
          <UiContext.Provider value={ctx.ui}>
            <HostProvider store={ctx.store}>
              <ShellContext.Provider value={ctx.api}>
                <WorktreeDiffView baseWs={baseWs} targetWs={targetWs} path="src/app.ts" paneId="p-diff" />
              </ShellContext.Provider>
            </HostProvider>
          </UiContext.Provider>
        </I18nProvider>,
      );

      // Renders dirty warning and hunk lines
      await waitFor(() => expect(screen.getByText(/未提交修改/)).toBeTruthy());
      await waitFor(() => expect(screen.getByRole("button", { name: "main:10" })).toBeTruthy());

      // Clicking the file name copies only the file name
      const originalClipboard = navigator.clipboard;
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      try {
        const nameBtn = document.querySelector<HTMLButtonElement>(".wtdiff-view .fv-head .fv-name-btn");
        expect(nameBtn).toBeTruthy();
        fireEvent.click(nameBtn!);
        await waitFor(() => expect(nameBtn?.getAttribute("data-copied")).toBe("true"));
        expect(writeText).toHaveBeenCalledWith("app.ts");
        expect(ctx.toast).toHaveBeenCalledWith("已复制文件名", { kind: "ok" });
      } finally {
        Object.defineProperty(navigator, "clipboard", {
          value: originalClipboard,
          configurable: true,
        });
      }

      // Clicking hunk base button opens file in baseWs at line 10; target button opens in targetWs at line 10
      fireEvent.click(screen.getByRole("button", { name: "main:10" }));
      expect(ctx.openTab).toHaveBeenCalledWith(`file:${baseWs}:src/app.ts`, {
        dest: "workbench",
        beside: { paneId: "p-diff" },
      });
      expect(takePreloadLine(baseWs, "src/app.ts")?.line).toBe(10);

      fireEvent.click(screen.getByRole("button", { name: "feat/cross-tree:10" }));
      expect(ctx.openTab).toHaveBeenCalledWith(`file:${targetWs}:src/app.ts`, {
        dest: "workbench",
        beside: { paneId: "p-diff" },
      });
      expect(takePreloadLine(targetWs, "src/app.ts")?.line).toBe(10);

      // WorktreeDiffView renders a single top header without a second .preview-tools bar
      expect(document.querySelector(".wtdiff-view .preview-tools")).toBeNull();

      // Switching compare mode via the unified overflow menu fires a two-dot diff request
      fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
      const menuItems = (ctx.menu.mock.calls.at(-1)?.[1] ?? []) as Array<{ label?: string; run?: () => void }>;
      const twoDotItem = menuItems.find((item) => item.label === "直接对比 (..)");
      expect(twoDotItem).toBeTruthy();
      act(() => twoDotItem?.run?.());
      await waitFor(() =>
        expect(worktreeDiff).toHaveBeenCalledWith(
          baseWs,
          targetWs,
          expect.objectContaining({ mode: "two-dot", path: "src/app.ts" }),
        ),
      );
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  it("keeps the Worktree overview and patch on disconnect and only revalidates when visible and authorized", async () => {
    const path = "src/app.ts";
    const worktreeDiff = vi.fn(
      async (base: string, target: string, opts?: { stat?: boolean }): Promise<WorktreeDiffResult> => ({
        repoKey: "repo1234567890ab",
        baseWorkspaceId: base,
        targetWorkspaceId: target,
        baseBranch: "main",
        targetBranch: "sibling",
        mergeBase: null,
        targetHead: null,
        stat: "src/app.ts | 2 +-",
        files: [{ path, status: "M", additions: 1, deletions: 1 }],
        patch: opts?.stat ? null : "@@ -1 +1 @@\n-original line\n+sibling edit",
        targetDirtyFiles: [],
      }),
    );
    const ctx = makeTestShell({ worktreeDiff });
    ctx.store.start();

    try {
      await waitFor(() => expect(ctx.store.getState().connection).toBe("live"));
      const [base, target] = ctx.store.getState().workspaces;
      const baseWs = base!.id;
      const targetWs = target!.id;
      let baseConnection: ReturnType<NonNullable<typeof ctx.store.connectionForWorkspace>> = "live";
      ctx.store.connectionForWorkspace = (id) => (id === baseWs ? baseConnection : "live");
      const view = (hidden: boolean) => (
        <I18nProvider i18n={ctx.i18n}>
          <UiContext.Provider value={ctx.ui}>
            <HostProvider store={ctx.store}>
              <ShellContext.Provider value={ctx.api}>
                <TabVisibilityContext.Provider value={hidden}>
                  <WorktreeDiffView baseWs={baseWs} targetWs={targetWs} path={null} />
                </TabVisibilityContext.Provider>
              </ShellContext.Provider>
            </HostProvider>
          </UiContext.Provider>
        </I18nProvider>
      );
      const { rerender } = render(view(false));
      await screen.findByRole("button", { name: "sibling:1" });
      expect(await screen.findByTitle(path)).toBeTruthy();
      expect(worktreeDiff).toHaveBeenCalledTimes(2);

      rerender(view(true));
      act(() => ctx.store.invalidateWorkspaceFiles?.(baseWs, [path]));
      expect(worktreeDiff).toHaveBeenCalledTimes(2);

      baseConnection = "reconnecting";
      rerender(view(false));
      expect(screen.getByText("Host 已断开")).toBeTruthy();
      expect(screen.getByRole("button", { name: "sibling:1" })).toBeTruthy();
      expect(await screen.findByTitle(path)).toBeTruthy();
      expect(worktreeDiff).toHaveBeenCalledTimes(2);

      baseConnection = "live";
      rerender(view(false));
      await waitFor(() => expect(worktreeDiff).toHaveBeenCalledTimes(4));
      expect(screen.getByRole("button", { name: "sibling:1" })).toBeTruthy();

      baseConnection = "unauthorized";
      rerender(view(false));
      expect(screen.queryByRole("button", { name: "sibling:1" })).toBeNull();
      expect(screen.queryByText("sibling edit")).toBeNull();
      expect(worktreeDiff).toHaveBeenCalledTimes(4);
    } finally {
      ctx.store.stop();
      ctx.client.dispose();
    }
  });

  it("keeps sibling-worktree external tool locations clickable in ThreadView with branch badge", async () => {
    const openFile = vi.fn();
    const openDiff = vi.fn();
    const ctx = makeTestShell();
    const actions: ThreadActions = {
      agent: {
        id: "a1",
        workspaceId: "w-main",
        workspacePath: "/Users/dev/dev/ramulus",
        executor: "codex",
        title: "Main Agent",
      },
      workspaces: SAMPLE_WORKSPACES,
      openFile,
      openDiff,
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: false,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      copy: vi.fn(),
      onLink: vi.fn(),
    };

    render(
      <I18nProvider i18n={ctx.i18n}>
        <UiContext.Provider value={ctx.ui}>
          <ShellContext.Provider value={ctx.api}>
            <ThreadView
              entries={[
                {
                  k: "tool",
                  id: "tc1",
                  live: false,
                  item: {
                    id: "tc1",
                    kind: "tool_call",
                    agentId: "a1",
                    turnId: "turn1",
                    order: 0,
                    callId: "call1",
                    toolKind: "read",
                    title: "Read sibling file",
                    status: "completed",
                    input: null,
                    output: "ok",
                    outputTruncated: false,
                    outputTotalBytes: 2,
                    exitCode: 0,
                    locations: [{ path: "/Users/dev/dev/ramulus-feat/src/shared.ts", line: 34, external: true }],
                    diffs: [],
                    createdAt: 1000,
                    completedAt: 1500,
                  },
                },
              ]}
              actions={actions}
              freshIds={new Set()}
              meta={{
                unresolvedTurnId: null,
                checkingTurn: null,
                restorableTurnId: null,
                requestErrors: {},
                pendingRequests: new Set(),
              }}
            />
          </ShellContext.Provider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    // Expand the tool row to inspect locations
    fireEvent.click(screen.getByRole("button", { name: /Read sibling file/ }));
    const locBtn = await screen.findByRole("button", { name: /feat\/cross-tree.*src\/shared\.ts:34/ });
    expect((locBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(locBtn);
    expect(openFile).toHaveBeenCalledWith("src/shared.ts", 34, { workspaceId: "w-feat" });
    ctx.client.dispose();
  });

  it("converts Host workspaces to lightweight candidates cleanly", () => {
    const out = toWorkspaceCandidates([
      {
        id: "w1",
        projectId: "p1",
        hostId: "h1",
        name: "main",
        path: "/repo",
        branch: "main",
        primary: true,
        worktree: false,
        git: {
          gitCommonDir: "/repo/.git",
          repoKey: "0123456789abcdef",
          primaryPath: "/repo",
          headCommit: "abc",
          detached: false,
        },
        role: null,
        unavailable: null,
        archived: false,
        createdAt: 1,
      },
    ]);
    expect(out[0]).toEqual({
      id: "w1",
      path: "/repo",
      hostId: "h1",
      repoKey: "0123456789abcdef",
      branch: "main",
      name: "main",
      archived: false,
    });
  });
});
