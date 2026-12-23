// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";

it.each(["index.html", "fixtures.html"])("keeps every %s navigation private before boot", (page) => {
  const html = readFileSync(resolve(import.meta.dirname, "..", page), "utf8");
  const { head } = new DOMParser().parseFromString(html, "text/html");
  expect(head.querySelector('meta[name="robots"]')?.getAttribute("content")).toBe("noindex, nofollow, nosnippet");
  expect(head.querySelector('meta[name="referrer"]')?.getAttribute("content")).toBe("no-referrer");
  expect(head.querySelector('link[rel="canonical"], meta[property="og:url"]')).toBeNull();
});

it.each(["index.html", "fixtures.html"])("resizes the layout with the keyboard in %s", (page) => {
  const html = readFileSync(resolve(import.meta.dirname, "..", page), "utf8");
  const doc = new DOMParser().parseFromString(html, "text/html");
  const viewport = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  // Panning only the visual viewport can move the header before the first JS scroll event.
  expect(viewport?.content.split(/\s*,\s*/)).toContain("interactive-widget=resizes-content");
});

it.each(["index.html", "fixtures.html"])("declares light and dark media theme-color defaults in %s", (page) => {
  const html = readFileSync(resolve(import.meta.dirname, "..", page), "utf8");
  const doc = new DOMParser().parseFromString(html, "text/html");
  const metas = Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  expect(metas.map((m) => [m.getAttribute("media"), m.content])).toEqual([
    ["(prefers-color-scheme: light)", "#ffffff"],
    ["(prefers-color-scheme: dark)", "#18191e"],
  ]);
});

it("omits static theme_color from manifest.webmanifest so installed PWAs defer to dynamic document theme-color", () => {
  const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "../public/manifest.webmanifest"), "utf8")) as {
    theme_color?: string;
    background_color?: string;
  };
  expect(manifest.theme_color).toBeUndefined();
  expect(manifest.background_color).toBe("#ffffff");
});

it("injects ramulus-web-mode=remote early in <head> before the inline boot script for hosted remote Web builds", () => {
  const viteConfig = readFileSync(resolve(import.meta.dirname, "../vite.config.ts"), "utf8");
  expect(viteConfig).toContain("ramulus-remote-web-mode-meta");
  expect(viteConfig).toContain('<meta name="ramulus-web-mode" content="remote" />');
  expect(viteConfig.indexOf("remoteWebModeMeta()")).toBeLessThan(viteConfig.indexOf("ramulusWorkbenchBootPlugin()"));
});

it("keeps ShareViewer theme-color strictly dual-media and re-synced across OS flips and resume", () => {
  const shareViewer = readFileSync(resolve(import.meta.dirname, "ShareViewer.tsx"), "utf8");
  expect(shareViewer).toContain('["(prefers-color-scheme: light)", "(prefers-color-scheme: dark)"]');
  expect(shareViewer).not.toContain('["(prefers-color-scheme: light)", "(prefers-color-scheme: dark)", null]');
  expect(shareViewer).toContain("visibilitychange");
  expect(shareViewer).toContain("pageshow");
});

it("cancels retired share downloads and never decrypts a stale response", async () => {
  const requests: { id: string; signal: AbortSignal; resolve: (value: unknown) => void }[] = [];
  const getEncryptedShare = (id: string, signal: AbortSignal) =>
    new Promise((resolve) => requests.push({ id, signal, resolve }));
  const decryptShareSnapshot = vi.fn(async () => ({ title: "Current share", content: "current", createdAt: 1 }));
  vi.doMock("@ramulus/client", () => ({ createCloudClient: () => ({ getEncryptedShare }), decryptShareSnapshot }));
  const { mountShareViewer } = await import("./ShareViewer.tsx");
  const root = document.createElement("div");
  const initial = location.href;
  const changeKey = (hash: string) => {
    history.replaceState(null, "", hash);
    window.dispatchEvent(new Event("hashchange"));
  };
  changeKey("#k=first");
  const unmount = mountShareViewer(root, "item");
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    changeKey("#k=second");
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(requests[1]?.id).toBe("item");
    const envelope = { kind: "note", ciphertext: "data", iv: "iv", expiresAt: Date.now() + 10000 };
    requests[0]?.resolve(envelope);
    requests[1]?.resolve(envelope);
    await vi.waitFor(() => expect(root.textContent).toContain("Current share"));
    expect(decryptShareSnapshot).toHaveBeenCalledExactlyOnceWith("note", "data", "iv", "second");
    changeKey("#k=second&extra=1");
    expect(requests).toHaveLength(2);
    changeKey("#k=");
    await vi.waitFor(() => expect(root.textContent).not.toContain("Current share"));
    expect(requests).toHaveLength(2);
    changeKey("#k=third");
  } finally {
    unmount();
    history.replaceState(null, "", initial);
    vi.doUnmock("@ramulus/client");
  }
  expect(requests[2]?.signal.aborted).toBe(true);
});
