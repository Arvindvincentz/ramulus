import { createClientCacheStorage, createHostStore, type GitHubAvatarFetchResult } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { purgeGitHubAvatars, refreshGitHubAvatar } from "../model/github-avatar.ts";
import { webPlatform } from "../platform.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { EntityAvatar } from "../ui/EntityAvatar.tsx";
import { Workbench } from "../Workbench.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function deferredAvatar() {
  let resolve!: (result: GitHubAvatarFetchResult) => void;
  const promise = new Promise<GitHubAvatarFetchResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("Project & Worktree identity avatars", () => {
  it("shares ready images across remounts and keeps the last image until a shared refresh succeeds", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const fixtureFetch = client.fetchGitHubAvatar!;
    const fetchAvatar = vi.spyOn(client, "fetchGitHubAvatar");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const api = { host: store } as ShellApi;
    const avatars = (showWorktree: boolean) => (
      <ShellContext.Provider value={api}>
        <EntityAvatar name="Project" githubOwner="Ramulus" resourceId="p-ramulus" />
        {showWorktree ? <EntityAvatar name="Worktree" githubOwner="ramulus" resourceId="w-renderer" /> : null}
      </ShellContext.Provider>
    );

    store.start();
    try {
      const { container, rerender } = render(avatars(true));
      const images = () => [...container.querySelectorAll<HTMLImageElement>(".eav.has-img img")].map((img) => img.src);
      await waitFor(() => expect(images()).toHaveLength(2));
      const original = images()[0];
      expect(images()).toEqual([original, original]);
      expect(fetchAvatar).toHaveBeenCalledTimes(1);
      rerender(avatars(false));
      rerender(avatars(true));
      expect(images()).toEqual([original, original]);
      expect(container.querySelector(".eav-mono")).toBeNull();
      expect(fetchAvatar).toHaveBeenCalledTimes(1);

      const missing = deferredAvatar();
      fetchAvatar.mockImplementationOnce(() => missing.promise);
      const failedRefresh = refreshGitHubAvatar(store, "ramulus", "p-ramulus");
      const concurrentRefresh = refreshGitHubAvatar(store, "Ramulus", "w-renderer");
      expect(images()).toEqual([original, original]);
      await act(async () => {
        missing.resolve({ status: "not_found" });
        expect(await Promise.all([failedRefresh, concurrentRefresh])).toEqual([null, null]);
      });
      expect(fetchAvatar).toHaveBeenCalledTimes(2);
      expect(images()).toEqual([original, original]);

      fetchAvatar.mockImplementationOnce(() => fixtureFetch("vercel"));
      await act(async () => {
        expect(await refreshGitHubAvatar(store, "ramulus", "p-ramulus")).not.toBe(original);
      });
      expect(images()).toHaveLength(2);
      expect(images()[0]).not.toBe(original);
      expect(images()[0]).toBe(images()[1]);

      const late = deferredAvatar();
      fetchAvatar.mockImplementationOnce(() => late.promise);
      const purgedRefresh = refreshGitHubAvatar(store, "ramulus", "p-ramulus");
      await act(async () => {
        purgeGitHubAvatars(store, "*");
        late.resolve(await fixtureFetch("ramulus"));
        expect(await purgedRefresh).toBeNull();
      });
      expect(images()).toEqual([]);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders stale cached GitHub avatars immediately and swaps automatically after background ETag revalidation", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const fixtureFetch = client.fetchGitHubAvatar!;
    const fetchAvatar = vi.spyOn(client, "fetchGitHubAvatar");
    const cache = createClientCacheStorage();
    const store = createHostStore(client, { reconnectDelayMs: 50, cache });
    const api = { host: store } as ShellApi;

    store.start();
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const host = store.getState().host!;
      const scope = { hostId: host.id, dataEpoch: host.dataEpoch ?? "", grantId: null };
      const oldAvatar = await fixtureFetch("github");
      expect(oldAvatar.status).toBe("ok");
      if (oldAvatar.status !== "ok") return;

      // Seed a stale cached avatar (>15m old) with an old ETag.
      await cache.putMedia(scope, "gh-avatar:ramulus-ai", oldAvatar.blob, { etag: '"gh-old"' });
      const origGetRecord = cache.getMediaRecord!.bind(cache);
      const staleTs = Date.now() - 25 * 60_000;
      vi.spyOn(cache, "getMediaRecord").mockImplementationOnce(async (s, k) => {
        const rec = await origGetRecord(s, k);
        return rec ? { ...rec, cachedAt: staleTs } : null;
      });

      const pendingRevalidate = deferredAvatar();
      fetchAvatar.mockImplementationOnce(() => pendingRevalidate.promise);

      const { container } = render(
        <ShellContext.Provider value={api}>
          <EntityAvatar name="ramulus.dev" githubOwner="ramulus-ai" resourceId="w-main" />
          <EntityAvatar name="ramulus-cloud" githubOwner="ramulus-ai" resourceId="w-renderer" />
        </ShellContext.Provider>,
      );

      const images = () => [...container.querySelectorAll<HTMLImageElement>(".eav.has-img img")].map((img) => img.src);

      // Frame 0 local-first hydration shows the cached avatar immediately before Host responds.
      await waitFor(() => expect(images()).toHaveLength(2));
      const staleSrc = images()[0];
      expect(staleSrc).toBeTruthy();
      expect(images()).toEqual([staleSrc, staleSrc]);

      // Background revalidation sent If-None-Match with the cached ETag.
      await waitFor(() => expect(fetchAvatar).toHaveBeenCalledTimes(1));
      expect(fetchAvatar).toHaveBeenCalledWith("ramulus-ai", expect.objectContaining({ ifNoneMatch: '"gh-old"' }));

      // Host responds with the new avatar -> both workspaces swap seamlessly in place.
      const freshAvatar = await fixtureFetch("ramulus-ai");
      await act(async () => {
        pendingRevalidate.resolve(freshAvatar);
      });
      await waitFor(() => {
        const srcs = images();
        expect(srcs).toHaveLength(2);
        expect(srcs[0]).not.toBe(staleSrc);
        expect(srcs[0]).toBe(srcs[1]);
      });

      // Persisted cache record now carries the fresh ETag and timestamp.
      const persisted = await origGetRecord(scope, "gh-avatar:ramulus-ai");
      expect(persisted?.etag).toBe('"fixture-ramulus-ai"');
      expect(persisted?.cachedAt).toBeGreaterThan(staleTs);
    } finally {
      store.stop();
      client.dispose();
      cache.close();
    }
  });

  it("handles 304 Not Modified during background SWR revalidation by touching media metadata without rewriting blobs", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const fixtureFetch = client.fetchGitHubAvatar!;
    const fetchAvatar = vi.spyOn(client, "fetchGitHubAvatar");
    const cache = createClientCacheStorage();
    const store = createHostStore(client, { reconnectDelayMs: 50, cache });
    const api = { host: store } as ShellApi;

    store.start();
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const host = store.getState().host!;
      const scope = { hostId: host.id, dataEpoch: host.dataEpoch ?? "", grantId: null };
      const initialAvatar = await fixtureFetch("ramulus-ai");
      expect(initialAvatar.status).toBe("ok");
      if (initialAvatar.status !== "ok") return;

      await cache.putMedia(scope, "gh-avatar:ramulus-ai", initialAvatar.blob, { etag: '"fixture-ramulus-ai"' });
      const origGetRecord = cache.getMediaRecord!.bind(cache);
      const staleTs = Date.now() - 25 * 60_000;
      vi.spyOn(cache, "getMediaRecord").mockImplementationOnce(async (s, k) => {
        const rec = await origGetRecord(s, k);
        return rec ? { ...rec, cachedAt: staleTs } : null;
      });
      const touchSpy = vi.spyOn(cache, "touchMedia");
      const putSpy = vi.spyOn(cache, "putMedia");

      const { container } = render(
        <ShellContext.Provider value={api}>
          <EntityAvatar name="ramulus.dev" githubOwner="ramulus-ai" resourceId="w-main" />
        </ShellContext.Provider>,
      );

      await waitFor(() => expect(container.querySelector(".eav.has-img img")).not.toBeNull());
      const srcBefore = container.querySelector<HTMLImageElement>(".eav.has-img img")?.src;

      await waitFor(() => expect(touchSpy).toHaveBeenCalledTimes(1));
      expect(fetchAvatar).toHaveBeenCalledWith(
        "ramulus-ai",
        expect.objectContaining({ ifNoneMatch: '"fixture-ramulus-ai"' }),
      );
      expect(putSpy).not.toHaveBeenCalled();
      expect(container.querySelector<HTMLImageElement>(".eav.has-img img")?.src).toBe(srcBefore);
    } finally {
      store.stop();
      client.dispose();
      cache.close();
    }
  });

  it("renders 2-char monogram fallback, icon, emoji, and custom image variants", () => {
    const { container, rerender } = render(<EntityAvatar name="长文写作" size="md" />);
    expect(container.querySelector(".eav-mono")?.textContent).toBe("长文");

    rerender(<EntityAvatar name="feat/skill-cli" isBranch size="md" />);
    expect(container.querySelector(".eav-mono")?.textContent).toBe("SC");

    rerender(<EntityAvatar name="Demo" avatar={{ kind: "monogram", text: "RM", tone: "jade" }} size="lg" />);
    expect(container.querySelector(".eav-mono")?.textContent).toBe("RM");
    expect(container.querySelector(".eav")?.getAttribute("data-tone")).toBe("jade");

    rerender(<EntityAvatar name="Demo" avatar={{ kind: "icon", icon: "branch", tone: "amber" }} size="lg" />);
    expect(container.querySelector(".eav-ic svg[data-ic='branch']")).not.toBeNull();

    rerender(<EntityAvatar name="Demo" avatar={{ kind: "emoji", emoji: "🚀", tone: "iris" }} size="lg" />);
    expect(container.querySelector(".eav-em")?.textContent).toBe("🚀");

    rerender(
      <EntityAvatar name="Demo" avatar={{ kind: "image", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }} size="lg" />,
    );
    expect(container.querySelector("img.eav-img")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("auto-fetches GitHub avatar by default, falls back to 2-char monogram, and saves custom identities via Identity Studio", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);

      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => {
        expect(container.querySelector('.row[data-node="p:p-ramulus"]')).not.toBeNull();
        expect(container.querySelector('.row[data-node="p:p-essay"]')).not.toBeNull();
      });

      // Non-GitHub project "长文写作" automatically falls back to 2-char monogram "长文".
      const essayRow = container.querySelector('.row[data-node="p:p-essay"]');
      expect(essayRow?.querySelector(".eav-mono")?.textContent).toBe("长文");

      // GitHub-linked project "Ramulus" automatically resolves a GitHub avatar image.
      await waitFor(() => {
        const ramulusRow = container.querySelector('.row[data-node="p:p-ramulus"]');
        expect(ramulusRow?.querySelector("img.eav-img")).not.toBeNull();
      });

      // Open ProjectDetail tab for Ramulus and open Identity Studio by clicking the hero avatar.
      const detailBtn = container.querySelector('.row[data-node="p:p-ramulus"] button[aria-label="项目详情"]');
      expect(detailBtn).not.toBeNull();
      if (detailBtn) fireEvent.click(detailBtn);

      await waitFor(
        () => {
          expect(container.querySelector(".proj-hero-av-btn")).not.toBeNull();
        },
        { timeout: 10_000 },
      );

      const heroBtn = container.querySelector(".proj-hero-av-btn");
      if (heroBtn) fireEvent.click(heroBtn);

      // Identity Studio opens in GitHub mode by default, showing auto-detected repo, refresh action, and sidebar preview.
      await waitFor(() => {
        expect(document.querySelector(".dlg.dlg-identity")).not.toBeNull();
      });
      expect(document.querySelector(".dlg-identity .id-sb-preview")).not.toBeNull();
      const autoRefreshBtn = screen.getByRole("button", { name: "刷新头像" });
      expect(autoRefreshBtn).not.toBeNull();
      fireEvent.click(autoRefreshBtn);
      await waitFor(() => {
        expect(document.querySelector(".id-auto-actions .id-gh-notice.is-ok")).not.toBeNull();
      });

      // Test manual GitHub fetch for an unavailable owner: shows graceful 2-char fallback notice.
      const ghInput = document.querySelector<HTMLInputElement>(".dlg-identity .input-wrap input");
      expect(ghInput).not.toBeNull();
      if (ghInput) fireEvent.change(ghInput, { target: { value: "nonexistent-org-xyz" } });
      fireEvent.click(screen.getByRole("button", { name: "拉取头像" }));
      await waitFor(() => {
        expect(document.querySelector(".id-gh-notice.is-warn")).not.toBeNull();
      });

      // Switch to 2-character Monogram mode, set custom text "RM", and save.
      fireEvent.click(screen.getByRole("tab", { name: "字符" }));
      const monoInput = document.querySelector<HTMLInputElement>(".id-mono-input");
      expect(monoInput).not.toBeNull();
      if (monoInput) fireEvent.change(monoInput, { target: { value: "RM" } });
      fireEvent.click(screen.getByRole("button", { name: "保存外观" }));

      await waitFor(() => {
        expect(store.getState().projects.find((p) => p.id === "p-ramulus")?.avatar).toEqual({
          kind: "monogram",
          text: "RM",
          tone: "auto",
        });
      });

      // Click the worktree workspace avatar in ProjectDetail, pick an icon, and save.
      const wtAvBtn = container.querySelector(".proj-ws-row.is-wt-child .proj-ws-av-btn");
      expect(wtAvBtn).not.toBeNull();
      if (wtAvBtn) fireEvent.click(wtAvBtn);

      await waitFor(() => {
        expect(document.querySelector(".dlg.dlg-identity")).not.toBeNull();
      });
      fireEvent.click(screen.getByRole("tab", { name: "图标" }));
      const sparklesCell = document.querySelector<HTMLButtonElement>('.id-icon-cell[aria-label="sparkles"]');
      expect(sparklesCell).not.toBeNull();
      if (sparklesCell) fireEvent.click(sparklesCell);
      fireEvent.click(screen.getByRole("button", { name: "保存外观" }));

      await waitFor(() => {
        expect(store.getState().workspaces.find((w) => w.id === "w-renderer")?.avatar).toEqual({
          kind: "icon",
          icon: "sparkles",
          tone: "auto",
        });
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("provides mobile Workspace Quick-Rail, rich MobileScopeSheet, active workspace context card, and mobile Project/Identity sheets", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });
    window.dispatchEvent(new Event("resize"));

    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Threads shows the horizontal workspace rail in the All Workspaces Hub.
      fireEvent.click(await screen.findByRole("button", { name: "工作台视图 · 工作树" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /^对话/ }));
      await waitFor(() => expect(document.querySelector(".mob-ws-rail")).not.toBeNull());
      expect(document.querySelectorAll(".mob-ws-rail .mob-ws-chip").length).toBeGreaterThanOrEqual(3);

      // Welcome banner & long-press CoachHint are never stacked together.
      expect(document.querySelector(".mob-welcome-banner")).not.toBeNull();
      expect(document.querySelector(".coach-hint")).toBeNull();

      // Open rich MobileScopeSheet from the top scope pill.
      const scopePill = document.querySelector<HTMLButtonElement>(".mob-scope-pill");
      expect(scopePill).not.toBeNull();
      if (scopePill) fireEvent.click(scopePill);

      await waitFor(() => expect(document.querySelector(".mob-scope-sheet-body")).not.toBeNull());
      expect(document.querySelector(".mob-scope-ws-row.is-wt-child")).not.toBeNull();

      // Select a single workspace -> shows Active Workspace Context Card (.mob-ws-ctx).
      const primaryBtn = [...document.querySelectorAll<HTMLButtonElement>(".mob-scope-ws-main")].find((b) =>
        b.textContent?.includes("主检出"),
      );
      expect(primaryBtn).toBeTruthy();
      if (primaryBtn) fireEvent.click(primaryBtn);

      await waitFor(() => expect(document.querySelector(".mob-ws-ctx")).not.toBeNull());

      // Open ProjectDetail directly from the active workspace context card.
      const manageBtn = [...document.querySelectorAll<HTMLButtonElement>(".mob-ws-ctx button")].find((b) =>
        b.getAttribute("aria-label")?.includes("管理"),
      );
      expect(manageBtn).toBeTruthy();
      if (manageBtn) fireEvent.click(manageBtn);

      await waitFor(() => expect(document.querySelector(".proj-detail")).not.toBeNull());

      // Tap Hero Avatar to open compact mobile Identity Studio sheet.
      const heroAv = document.querySelector<HTMLButtonElement>(".proj-hero-av-btn");
      expect(heroAv).not.toBeNull();
      if (heroAv) fireEvent.click(heroAv);

      await waitFor(() => expect(document.querySelector(".dlg.wiz-compact.dlg-identity")).not.toBeNull());
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: prevH });
      window.dispatchEvent(new Event("resize"));
      store.stop();
      client.dispose();
    }
  });

  it("renders sidebar-style TreeRails stems, Bézier elbows, and ancestor through-guides in ProjectDetail worktree families", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Add a depth-2 nested worktree under w-renderer and a second depth-1 sibling under w-main.
      await store.command("worktree.create", {
        sourceWorkspaceId: "w-renderer",
        branch: "feat/sub-rails",
        createBranch: true,
        baseRef: "rebuild-desktop-renderer",
        path: null,
        name: null,
        projectId: "p-ramulus",
        grantToCaller: false,
      });
      await store.command("worktree.create", {
        sourceWorkspaceId: "w-main",
        branch: "feat/sibling-rails",
        createBranch: true,
        baseRef: "main",
        path: null,
        name: null,
        projectId: "p-ramulus",
        grantToCaller: false,
      });

      await waitFor(() =>
        expect(store.getState().workspaces.some((w) => w.branch === "feat/sibling-rails")).toBe(true),
      );

      const detailBtn = container.querySelector('.row[data-node="p:p-ramulus"] button[aria-label="项目详情"]');
      expect(detailBtn).not.toBeNull();
      if (detailBtn) fireEvent.click(detailBtn);

      await waitFor(() => {
        expect(container.querySelectorAll(".proj-ws-family .proj-wt-node").length).toBe(4);
      });

      const nodes = [...container.querySelectorAll<HTMLElement>(".proj-ws-family .proj-wt-node")];
      expect(nodes.map((n) => n.dataset.d)).toEqual(["1", "2", "3", "2"]);

      // Root (d=1) emits a downward stem at column g=2 with no legacy elbow spans.
      expect(nodes[0]?.querySelector(':scope > i.guide.stem[data-g="2"]')).not.toBeNull();
      expect(container.querySelector(".proj-wt-elbow, .proj-wt-thru")).toBeNull();

      // Depth-1 child with both a nested child and a later sibling emits mid elbow, up/tail guides, and g=3 stem.
      expect(nodes[1]?.querySelector(':scope > svg.elbow.mid[data-g="2"]')).not.toBeNull();
      expect(nodes[1]?.querySelector(':scope > i.guide.up[data-g="2"]')).not.toBeNull();
      expect(nodes[1]?.querySelector(':scope > i.guide.tail[data-g="2"]')).not.toBeNull();
      expect(nodes[1]?.querySelector(':scope > i.guide.stem[data-g="3"]')).not.toBeNull();

      // Depth-2 grandchild carries the g=2 ancestor through-guide and its own g=3 end elbow.
      expect(nodes[2]?.querySelector(':scope > i.guide[data-g="2"]')).not.toBeNull();
      expect(nodes[2]?.querySelector(':scope > svg.elbow.end[data-g="3"]')).not.toBeNull();
      expect(nodes[2]?.querySelector(':scope > i.guide.up.end[data-g="3"]')).not.toBeNull();

      // Last depth-1 sibling closes the g=2 trunk cleanly with an end elbow.
      expect(nodes[3]?.querySelector(':scope > svg.elbow.end[data-g="2"]')).not.toBeNull();
      expect(nodes[3]?.querySelector(':scope > i.guide.up.end[data-g="2"]')).not.toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("recovers transient GitHub avatar errors immediately on window online event", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const fixtureFetch = client.fetchGitHubAvatar!;
    let attempts = 0;
    const fetchAvatar = vi.spyOn(client, "fetchGitHubAvatar").mockImplementation(async (owner, opts) => {
      attempts += 1;
      if (attempts === 1) return { status: "error", retryAfterMs: 15_000 };
      return fixtureFetch(owner, opts);
    });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const api = { host: store } as ShellApi;

    store.start();
    try {
      const { container } = render(
        <ShellContext.Provider value={api}>
          <EntityAvatar name="Recoverable" githubOwner="ramulus-ai" resourceId="p-recover" />
        </ShellContext.Provider>,
      );

      // First attempt hits transient error -> falls back to monogram while unavailable.
      await waitFor(() => expect(fetchAvatar).toHaveBeenCalledTimes(1));
      expect(container.querySelector(".eav-mono")).not.toBeNull();

      // Network comes back online -> immediately clears backoff and renders the real GitHub avatar.
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => expect(container.querySelector(".eav.has-img img")).not.toBeNull());
      expect(fetchAvatar).toHaveBeenCalledTimes(2);
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
