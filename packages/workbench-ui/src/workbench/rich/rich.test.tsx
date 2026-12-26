// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { Markdown, sanitizeMarkdownHtml, stabilizeStreamingMarkdown } from "../../markdown.tsx";
import { ShellContext, TabVisibilityContext } from "../../shell/context.ts";
import { DebouncedMaterialsWriter, loadPersistedMaterials } from "../../state/draft-store.ts";
import { OverlayProvider } from "../../ui/overlays.tsx";
import { useViewportZoomPan, type ViewportTransform } from "../../ui/use-viewport-zoom-pan.ts";
import { buildInlineDiffRows, InlineDiff } from "../InlineDiff.tsx";
import { diffCounts } from "../model/entries.ts";
import { highlightCodeToChunks, loadLanguageByHint, StreamingCodeHighlighter } from "../preview/source-highlight.ts";
import { advancePastActiveVisualFence } from "../use-smooth-stream.ts";
import { hasAnsiCodes, parseAnsiSegments, stripAnsiCodes } from "./ansi.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { ImageLightboxProvider, type LightboxImageItem, useImageLightbox } from "./ImageLightbox.tsx";
import { ImageStage } from "./ImageStage.tsx";
import {
  applyStaticHtmlCsp,
  InlineHtmlCard,
  sanitizeUntrustedSvg,
  shouldDefaultHtmlPreview,
} from "./InlineHtmlCard.tsx";
import { InlineImage } from "./InlineImage.tsx";
import { InlineMermaid } from "./InlineMermaid.tsx";
import { clearDecodedImageCacheForTest, markUrlDecoded } from "./image-decode-cache.ts";
import {
  desiredWorkspaceThumbEdge,
  shouldLoadFullInlineAttachment,
  shouldLoadFullWorkspaceImage,
  shouldMobileOptimizeUpload,
} from "./image-policy.ts";
import { computeThumbnailDimensions, MOBILE_COMPRESS_THRESHOLD, sha256Hex } from "./image-processor.ts";
import { LruCache, textRenderCache } from "./lru.ts";
import { mediaUrlPool } from "./media-pool.ts";
import { ensureSvgStandaloneMarkup, prepareImageBlobForImg } from "./svg-utils.ts";
import { resolveWorkspaceHref } from "./workspace-href.ts";

afterEach(cleanup);

function wrap(ui: React.ReactNode) {
  return <I18nProvider i18n={createI18n("zh-CN")}>{ui}</I18nProvider>;
}

describe("Step 6 rich rendering primitives", () => {
  it("stabilizes unclosed fences, math blocks, bold, inline code, and links during streaming", () => {
    expect(stabilizeStreamingMarkdown("```ts\nconst x = 1")).toContain("```ts\nconst x = 1\n```");
    expect(stabilizeStreamingMarkdown("$$\nx^2 + y^2")).toContain("\n$$");
    expect(stabilizeStreamingMarkdown("Hello **world")).toBe("Hello **world**");
    expect(stabilizeStreamingMarkdown("Hello **world*")).toBe("Hello **world**");
    expect(stabilizeStreamingMarkdown("Hello **")).toBe("Hello ");
    expect(stabilizeStreamingMarkdown("Hello *")).toBe("Hello ");
    expect(stabilizeStreamingMarkdown("Hello *italic*")).toBe("Hello *italic*");
    expect(stabilizeStreamingMarkdown("Hello ~~old~")).toBe("Hello ~~old~~");
    expect(stabilizeStreamingMarkdown("Hello ~~")).toBe("Hello ");
    expect(stabilizeStreamingMarkdown("Use `a**b` done")).toBe("Use `a**b` done");
    expect(stabilizeStreamingMarkdown("Use `foo")).toBe("Use `foo`");
    expect(stabilizeStreamingMarkdown("Use `")).toBe("Use ");
    expect(stabilizeStreamingMarkdown("Intro\n\n``")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("See [docs](https://example.com")).toBe("See [docs](https://example.com)");
  });

  it("evicts oldest entries in O(1) LruCache", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
  });

  it("budgets source and rendered strings together, including overwrites and oversized blocks", () => {
    const cache = textRenderCache(500, 32);
    cache.set("aa", "1234");
    cache.set("bb", "1234");
    expect(cache.get("aa")).toBe("1234");
    cache.set("cc", "1234");
    expect(cache.get("bb")).toBeUndefined();
    cache.set("cc", "x".repeat(20));
    expect(cache.get("cc")).toBeUndefined();
    expect(cache.get("aa")).toBe("1234");
    cache.clear();
    cache.set("dd", "x".repeat(14));
    expect(cache.get("dd")).toHaveLength(14);
  });

  it("parses ANSI SGR escape sequences cleanly and strips control codes", () => {
    const raw = "\x1b[1;32mPASS\x1b[0m \x1b[31mFAIL\x1b[0m plain";
    expect(hasAnsiCodes(raw)).toBe(true);
    const segs = parseAnsiSegments(raw);
    expect(segs.map((s) => s.text).join("")).toBe("PASS FAIL plain");
    expect(segs[0]?.cls).toContain("ansi-bold");
    expect(segs[0]?.cls).toContain("ansi-fg-green");
    expect(segs[2]?.cls).toContain("ansi-fg-red");
  });

  it("parses Codex unified patch diffs and counts added/removed lines accurately", () => {
    const patch = [
      "@@ -10,3 +10,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " export { a, b };",
    ].join("\n");
    const fileDiff = { path: "src/math.ts", oldText: "", newText: "", patch, changeKind: "edit" as const };
    expect(diffCounts(fileDiff)).toEqual({ add: 2, del: 1 });

    const { rows, truncated } = buildInlineDiffRows(fileDiff);
    expect(truncated).toBe(false);
    expect(rows.some((r) => r.kind === "del" && r.text === "const b = 2;")).toBe(true);
    expect(rows.some((r) => r.kind === "add" && r.text === "const b = 20;")).toBe(true);
    expect(rows.some((r) => r.kind === "add" && r.text === "const c = 30;")).toBe(true);
  });

  it("renders clickable line numbers, MultiEdit aggregation, and word-diff marks in InlineDiff", () => {
    const onOpenFull = vi.fn();
    const onOpenAtLine = vi.fn();
    const { container } = render(
      wrap(
        <InlineDiff
          diffs={[
            {
              path: "src/app.ts",
              oldText: "const title = 'old';",
              newText: "const title = 'new';",
            },
            {
              path: "src/app.ts",
              oldText: "const count = 1;",
              newText: "const count = 2;",
            },
          ]}
          onOpenFull={onOpenFull}
          onOpenAtLine={onOpenAtLine}
        />,
      ),
    );
    expect(container.querySelectorAll(".idiff-mark").length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".idiff-row.is-gap").length).toBe(1);
    const lineBtn = container.querySelector<HTMLButtonElement>(".idiff-ln-btn");
    expect(lineBtn).not.toBeNull();
    fireEvent.click(lineBtn!);
    expect(onOpenAtLine).toHaveBeenCalledWith(1);
  });

  it("applies restrained HTML preview trigger and NEVER grants allow-same-origin", () => {
    // Short 1-line unstyled fragment defaults to source view until user clicks Preview.
    expect(shouldDefaultHtmlPreview("<div>Hello</div>", "html")).toBe(false);
    expect(shouldDefaultHtmlPreview("<div>Hello</div>", "html preview")).toBe(true);
    expect(shouldDefaultHtmlPreview("<!doctype html><html><body>Hi</body></html>", "html")).toBe(true);

    const { container } = render(
      wrap(
        <InlineHtmlCard
          code="<!doctype html><html><body><h1>Hello</h1><script>window.x=1</script></body></html>"
          lang="html"
        />,
      ),
    );
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");

    // Toggle scripts on: still strictly sandbox="allow-scripts allow-forms", never allow-same-origin
    const scriptBtn = screen.getByRole("button", { name: /允许交互脚本/ });
    fireEvent.click(scriptBtn);
    const iframeAfter = container.querySelector("iframe");
    expect(iframeAfter?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(iframeAfter?.getAttribute("sandbox")).not.toContain("allow-same-origin");

    // Moderate static/interactive HTML cards must never show premature expand controls or hibernation play buttons
    expect(container.querySelector(".rich-html-hibernate")).toBeNull();
    expect(screen.queryByRole("button", { name: "展开高度" })).toBeNull();

    // Reporting a tall-but-reasonable height (980px <= 1400px trigger) stays unclipped with no expand button
    const nonce = /var n="([^"]+)"/.exec(iframeAfter?.getAttribute("srcdoc") ?? "")?.[1] ?? "";
    expect(nonce).toBeTruthy();
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframeAfter!.contentWindow,
          data: { __ramulusHtmlHeight: true, nonce, height: 980 },
        }),
      );
    });
    expect(screen.queryByRole("button", { name: "展开高度" })).toBeNull();

    // Only extreme heights (> 1200 + 200 = 1400px) trigger height folding
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframeAfter!.contentWindow,
          data: { __ramulusHtmlHeight: true, nonce, height: 1850 },
        }),
      );
    });
    expect(screen.getByRole("button", { name: "展开高度" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "展开高度" }));
    expect(screen.getByRole("button", { name: "收起高度" })).toBeTruthy();
  });

  it("re-evaluates HTML preview mode once streaming completes from a 1-line partial token", () => {
    const { container, rerender } = render(wrap(<InlineHtmlCard code="<div" lang="html" streaming />));
    expect(container.querySelector("iframe")).toBeNull();
    rerender(
      wrap(
        <InlineHtmlCard
          code={`<div style="padding:12px">\n  <h2>Live Streamed Card</h2>\n  <p>Rendered on completion</p>\n</div>`}
          lang="html"
          streaming={false}
        />,
      ),
    );
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("");
  });

  it("streams previewable HTML in a strict nonce-CSP shell, streams SVG progressively, and flags truncated outputs", () => {
    // 1. Progressive HTML streaming uses strict `script-src 'nonce-...'` shell then settles to canonical zero-script `sandbox=""`
    const partialHtml = `<div style="padding:12px"><h2>Progressive HTML</h2><p>Line 1</p><script>alert(1)`;
    const { container, rerender } = render(
      wrap(<InlineHtmlCard code={partialHtml} lang="html" streaming fenceClosed={false} />),
    );
    const streamIframe = container.querySelector("iframe.rich-html-frame");
    expect(streamIframe).not.toBeNull();
    expect(streamIframe?.getAttribute("srcdoc")).toMatch(/script-src 'nonce-rams-[^']+'/);
    expect(streamIframe?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(streamIframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(container.querySelector(".rich-stream-prog")).not.toBeNull();

    // If stream ends truncated (fenceClosed: false), settles to canonical sandbox="" with sanitized partial HTML + completeness bar
    const onFillComposer = vi.fn();
    rerender(
      wrap(
        <InlineHtmlCard
          code={partialHtml}
          lang="html"
          streaming={false}
          fenceClosed={false}
          onFillComposer={onFillComposer}
        />,
      ),
    );
    const settledIframe = container.querySelector("iframe.rich-html-frame");
    expect(settledIframe?.getAttribute("sandbox")).toBe("");
    expect(settledIframe?.getAttribute("srcdoc")).toContain("Progressive HTML");
    expect(settledIframe?.getAttribute("srcdoc")).not.toContain("alert(1)");
    expect(container.querySelector('[data-html-incomplete="true"]')).not.toBeNull();

    // 2. Progressive SVG draws completed shapes live via isolated blob: <img> while streaming
    const partialSvg = `<svg viewBox="0 0 80 40"><circle cx="20" cy="20" r="14" fill="#2f6b55"/><rect x="45" y=`;
    const svgView = render(wrap(<InlineHtmlCard code={partialSvg} lang="svg" streaming fenceClosed={false} />));
    expect(svgView.container.querySelector(".rich-stream-prog")).not.toBeNull();
    expect(svgView.container.querySelector("img.rich-svg-img")?.getAttribute("src")).toMatch(/^blob:/);
    svgView.rerender(wrap(<InlineHtmlCard code={partialSvg} lang="svg" streaming={false} fenceClosed={false} />));
    expect(svgView.container.querySelector('[data-html-incomplete="true"]')).not.toBeNull();

    // 3. Visual fence fast-forward skips typewriter pacing inside genui/html/svg fences while preserving prose & normal code fences
    const mdWithGenui = `Intro text\n\n\`\`\`genui title="Fast"\n<div class="rm-card">Hello</div>\n\`\`\`\n\nAfter prose`;
    const insideGenuiIdx = mdWithGenui.indexOf("<div") + 2;
    const afterCloseIdx = mdWithGenui.indexOf("After prose") - 1;
    expect(advancePastActiveVisualFence(mdWithGenui, insideGenuiIdx)).toBe(afterCloseIdx);
    const openGenui = `Intro\n\n\`\`\`genui\n<div class="rm-card">Streaming`;
    expect(advancePastActiveVisualFence(openGenui, openGenui.indexOf("<div") + 1)).toBe(openGenui.length);
    const tsCode = `Intro\n\n\`\`\`ts\nconst x = 1;\n\`\`\``;
    expect(advancePastActiveVisualFence(tsCode, tsCode.indexOf("const") + 2)).toBe(tsCode.indexOf("const") + 2);
  });

  it("renders pure SVG on a transparent backdrop and switches backgrounds on demand", () => {
    const { container } = render(
      wrap(<InlineHtmlCard code='<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>' lang="svg" />),
    );
    const stage = container.querySelector(".rich-svg-stage");
    expect(stage?.getAttribute("data-bg")).toBe("surface");
    fireEvent.click(screen.getByRole("button", { name: "网格" }));
    expect(stage?.getAttribute("data-bg")).toBe("checker");
    fireEvent.click(screen.getByRole("button", { name: "深底" }));
    expect(stage?.getAttribute("data-bg")).toBe("dark");
  });

  it("preserves currency amounts and env vars as plain text (never misparsed as KaTeX math)", () => {
    const { container } = render(wrap(<Markdown text="Price is $10 to $20 and path is $HOME/bin with $PATH." />));
    expect(container.querySelector(".math-inline")).toBeNull();
    expect(container.textContent).toContain("$10 to $20");
    expect(container.textContent).toContain("$HOME/bin");
  });

  it("renders GitHub Alerts, RichTable, and validated file:line & #Lline refs in Markdown", () => {
    const onOpenFile = vi.fn();
    const md = [
      "> [!WARNING]",
      "> Watch out in `src/runtime/loop.ts:42` and `src/ui/app.ts#L19`, ignore `fake/missing.ts:9`.",
      "",
      "| Key | Value |",
      "| --- | --- |",
      "| Mode | Fast |",
      "| 联系人 | hello@example.org |",
      "| Site | www.example.org |",
    ].join("\n");
    const knownFiles = new Set(["src/runtime/loop.ts", "src/ui/app.ts"]);
    const { container } = render(
      wrap(<Markdown text={md} workspaceId="ws1" knownFiles={knownFiles} onOpenFile={onOpenFile} />),
    );
    expect(container.querySelector(".md-alert.is-warning")).not.toBeNull();
    expect(container.querySelector(".rich-table table thead th")).not.toBeNull();
    const scroll = container.querySelector<HTMLElement>(".rich-table-scroll")!;
    const body = scroll.querySelector("tbody")!;
    scroll.scrollTop = 25;
    fireEvent.scroll(scroll);
    expect(body.style.clipPath).toBe("inset(25px 0 0)");
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);
    expect(body.style.clipPath).toBe("");
    const table = container.querySelector(".rich-table table");
    expect(table?.textContent).toContain("联系人");
    expect(table?.querySelector('a[href="mailto:hello@example.org"]')).not.toBeNull();
    expect(table?.querySelector('a[href="http://www.example.org"]')).not.toBeNull();
    const fileRefs = Array.from(container.querySelectorAll<HTMLAnchorElement>(".md-file-ref"));
    expect(fileRefs).toHaveLength(2);
    fireEvent.click(fileRefs[0]!);
    expect(onOpenFile).toHaveBeenCalledWith("src/runtime/loop.ts", 42);
    fireEvent.click(fileRefs[1]!);
    expect(onOpenFile).toHaveBeenCalledWith("src/ui/app.ts", 19);
  });

  it("tracks RichTable column count and horizontal scroll edge fades across wide tables", () => {
    const md = [
      "| 检查项 | Nightly | Stable | 结论 |",
      "| --- | --- | --- | --- |",
      "| `/invite` & `/pair` | `HTTP 200` | `HTTP 200` | 正常 |",
      "| `/device` | `HTTP 404` | `HTTP 200` | 缺白名单 |",
    ].join("\n");
    const { container } = render(wrap(<Markdown text={md} />));
    const card = container.querySelector<HTMLElement>(".rich-table")!;
    const frame = container.querySelector<HTMLElement>(".rich-table-frame")!;
    const scroll = container.querySelector<HTMLElement>(".rich-table-scroll")!;
    expect(card.dataset.cols).toBe("4");

    Object.defineProperty(scroll, "clientWidth", { value: 360, configurable: true });
    Object.defineProperty(scroll, "scrollWidth", { value: 840, configurable: true });

    scroll.scrollLeft = 0;
    fireEvent.scroll(scroll);
    expect(frame.dataset.fadeLeft).toBeUndefined();
    expect(frame.dataset.fadeRight).toBe("true");

    scroll.scrollLeft = 200;
    fireEvent.scroll(scroll);
    expect(frame.dataset.fadeLeft).toBe("true");
    expect(frame.dataset.fadeRight).toBe("true");

    scroll.scrollLeft = 480;
    fireEvent.scroll(scroll);
    expect(frame.dataset.fadeLeft).toBe("true");
    expect(frame.dataset.fadeRight).toBeUndefined();
  });

  it("persists draft material metadata with ephemeral blob URLs stripped and downgrades interrupted uploads", () => {
    const key = "ramulus.test.materials.v1";
    const writer = new DebouncedMaterialsWriter(key, 0);
    writer.schedule({
      "agent:a1": [
        {
          id: "m1",
          kind: "image",
          name: "shot.png",
          mime: "image/png",
          size: 1024,
          localUrl: "blob:http://localhost/abc",
          blobKey: "agent:a1:m1",
          status: "uploading",
        },
      ],
    });
    writer.flush();
    const loaded = loadPersistedMaterials(key);
    expect(loaded["agent:a1"]).toHaveLength(1);
    const first = loaded["agent:a1"]?.[0];
    expect(first?.kind === "image" && first.localUrl).toBe("");
    expect(first?.kind === "image" && first.status).toBe("error");
    expect(first?.kind === "image" && first.error).toBe("Interrupted");
    localStorage.removeItem(`${key}.materials`);
  });

  it("isolates inline SVG in a blob <img>, neutralizes CSS/SSRF/data-attr injection, and enforces byte-0 CSP", () => {
    const safeSvg = `<svg viewBox="0 0 80 40"><circle cx="20" cy="20" r="14" fill="#2f6b55"/></svg>`;
    const { container } = render(wrap(<InlineHtmlCard code={safeSvg} lang="svg" />));
    // Pure SVG renders through an isolated <img src="blob:..."> with zero inline <svg> DOM injection
    const stage = container.querySelector(".rich-svg-stage");
    expect(stage).not.toBeNull();
    expect(stage?.querySelector("svg")).toBeNull();
    expect(stage?.querySelector("img.rich-svg-img")?.getAttribute("src")).toMatch(/^blob:/);

    // Untrusted SVG sanitizer strips @import, external url(), scripts, and injects xmlns + viewBox dimensions
    const evilCssSvg = `<svg viewBox="0 0 10 10"><style>@import url("https://evil.example/a.css"); rect{fill:url(https://evil.example/b.png)}</style><script>alert(1)</script><rect width="10" height="10"/></svg>`;
    const sanitized = sanitizeUntrustedSvg(evilCssSvg);
    expect(sanitized).not.toContain("@import");
    expect(sanitized).not.toContain("evil.example");
    expect(sanitized).not.toContain("<script");
    if (sanitized) {
      expect(sanitized).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(sanitized).toContain('width="10" height="10"');
    }

    // Comment-based <head> trick cannot neutralize byte-0 CSP injection
    const trickyHtml = `<!-- <head> --><img src="https://evil.example/track.gif">`;
    const wrapped = applyStaticHtmlCsp(trickyHtml);
    expect(wrapped.indexOf("Content-Security-Policy")).toBeLessThan(wrapped.indexOf("<!-- <head> -->"));

    // Markdown sanitizer strips raw data-file-path and external <img> src
    const cleanMd = sanitizeMarkdownHtml(
      `<a href="#f" data-file-path="secret.env">leak</a><img src="https://evil.example/x.png">`,
    );
    expect(cleanMd).not.toContain("data-file-path");
    expect(cleanMd).not.toContain("evil.example");
  });

  it("computes standard FIPS 180-4 SHA-256 even when crypto.subtle is unavailable (LAN HTTP)", async () => {
    const origCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
    try {
      const digest = await sha256Hex(new TextEncoder().encode("abc").buffer);
      expect(digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: origCrypto, configurable: true });
    }
  });

  it("handles ANSI carriage-return progress overwrites and 256-color codes cleanly", () => {
    const raw = "Loading 10%\rLoading 100%\n\x1b[38;5;196mERR\x1b[0m \x1b[9mstale\x1b[0m";
    expect(stripAnsiCodes(raw)).toBe("Loading 100%\nERR stale");
    const segs = parseAnsiSegments(raw);
    expect(segs.some((s) => s.text === "ERR" && s.cls.includes("ansi-fg-red"))).toBe(true);
    expect(segs.some((s) => s.text === "stale" && s.cls.includes("ansi-strike"))).toBe(true);
  });

  it("does not oscillate or infinitely refetch when a workspace InlineImage fails and IntersectionObserver reports detach", async () => {
    const origIO = globalThis.IntersectionObserver;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    // Simulate real Chromium IntersectionObserver: fires isIntersecting=true on observe,
    // and fires isIntersecting=false when the observed element is detached from the DOM.
    const observed = new Map<Element, IntersectionObserverCallback>();
    const flushDetachNotifications = () => {
      for (const [el, cb] of [...observed.entries()]) {
        if (!el.isConnected) {
          cb([{ isIntersecting: false, target: el } as IntersectionObserverEntry], {} as IntersectionObserver);
        }
      }
    };
    class MockIO {
      private cb: IntersectionObserverCallback;
      private els = new Set<Element>();
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        this.els.add(el);
        observed.set(el, this.cb);
        queueMicrotask(() => {
          if (this.els.has(el)) {
            this.cb(
              [{ isIntersecting: el.isConnected, target: el } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            );
          }
        });
      }
      unobserve(el: Element) {
        this.els.delete(el);
        observed.delete(el);
      }
      disconnect() {
        for (const el of this.els) observed.delete(el);
        this.els.clear();
      }
      takeRecords() {
        return [];
      }
    }
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
    URL.createObjectURL = vi.fn(() => "blob:mock-recovered-svg");
    URL.revokeObjectURL = vi.fn();

    let attempt = 0;
    const readFilePreview = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("404 not found");
      return new Blob(['<svg viewBox="0 0 120 80"><circle cx="60" cy="40" r="30"/></svg>'], {
        type: "image/svg+xml",
      });
    });

    const fakeState = { host: { id: "h1", dataEpoch: "e1" } };
    const fakeHost = {
      getState: () => fakeState,
      subscribe: () => () => {},
      subscribeTree: () => () => {},
      client: { readFilePreview },
    };

    try {
      const { container } = render(
        <I18nProvider i18n={createI18n("zh-CN")}>
          <HostProvider store={fakeHost as never}>
            <ShellContext.Provider value={{ host: fakeHost } as never}>
              <InlineImage
                source={{ kind: "workspace", workspaceId: "ws1", path: "pelican.svg", alt: "鹈鹕骑自行车的浏览器预览" }}
              />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      await waitFor(() => expect(container.querySelector(".inline-img-broken")).not.toBeNull());
      // Trigger detach notification as Chromium does on DOM removal and verify zero oscillation / refetch loop.
      flushDetachNotifications();
      await new Promise((r) => setTimeout(r, 30));
      expect(readFilePreview).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".inline-img-broken")).not.toBeNull();
      expect(container.querySelector(".inline-img-tile")).toBeNull();
      const failedSlot = container.querySelector<HTMLElement>(".inline-img-broken")!;
      expect(failedSlot.classList.contains("inline-img-frame")).toBe(true);
      expect(failedSlot.style.aspectRatio).toBe("4 / 3");

      // Clicking Retry recovers cleanly with normalized SVG blob URL.
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      const img = await waitFor(() => {
        const el = container.querySelector<HTMLImageElement>(".inline-img-tile img");
        if (!el) throw new Error("recovered image not mounted");
        return el;
      });
      expect(readFilePreview).toHaveBeenCalledTimes(2);
      expect(img.getAttribute("src")).toBe("blob:mock-recovered-svg");
      expect(img.parentElement?.style.aspectRatio).toBe(failedSlot.style.aspectRatio);
    } finally {
      globalThis.IntersectionObserver = origIO;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("resolves workspace-internal absolute/file:// paths and flags outside-workspace local paths cleanly", () => {
    expect(resolveWorkspaceHref("/Users/demo/proj/pelican.png", "/Users/demo/proj")).toEqual({
      kind: "relative",
      path: "pelican.png",
    });
    expect(resolveWorkspaceHref("file:///Users/demo/proj/dir/my%20shot.png#L12", "/Users/demo/proj")).toEqual({
      kind: "relative",
      path: "dir/my shot.png",
      line: 12,
    });
    expect(resolveWorkspaceHref("/private/tmp/ws/a.png?v=2", "/tmp/ws")).toEqual({
      kind: "relative",
      path: "a.png",
    });
    expect(resolveWorkspaceHref("/tmp/outside.png", "/Users/demo/proj")).toEqual({
      kind: "external-local",
      path: "/tmp/outside.png",
    });
    expect(resolveWorkspaceHref("file:///var/folders/ab/shot.png", "/Users/demo/proj")).toEqual({
      kind: "external-local",
      path: "/var/folders/ab/shot.png",
    });
    expect(resolveWorkspaceHref("../escape.png", "/Users/demo/proj")).toEqual({
      kind: "external-local",
      path: "../escape.png",
    });
  });

  it("renders mixed text + single-newline images, multi-image galleries, outside-workspace Host images, and unresolvable local paths", async () => {
    const origIO = globalThis.IntersectionObserver;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    globalThis.IntersectionObserver = class {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        this.cb(
          [{ target: el, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;
    URL.createObjectURL = vi.fn(() => "blob:mock-outside-shot");
    URL.revokeObjectURL = vi.fn();

    const fakeState = { host: { id: "h1", dataEpoch: "e1" } };
    const fakeHost = {
      getState: () => fakeState,
      subscribe: () => () => {},
      subscribeTree: () => () => {},
      client: {
        readFilePreview: vi.fn(async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" })),
      },
    };
    const md = [
      "已查看实际渲染。\n![预览](data:image/png;base64,iVBORw0KGgo=)",
      "",
      "![图1](data:image/png;base64,iVBORw0KGgo=)\n![图2](data:image/png;base64,iVBORw0KGgo=)",
      "",
      "![外部截图](/tmp/outside-shot.png)",
    ].join("\n");

    try {
      const { container, unmount } = render(
        <I18nProvider i18n={createI18n("zh-CN")}>
          <HostProvider store={fakeHost as never}>
            <ShellContext.Provider value={{ host: fakeHost } as never}>
              <Markdown text={md} workspaceId="ws1" workspacePath="/Users/demo/proj" />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      expect(container.textContent).toContain("已查看实际渲染。");
      expect(container.querySelector(".img-gallery")).not.toBeNull();
      // Absolute outside-workspace image routes through Host filesystem virtual root (`hostfs_root`).
      await waitFor(() =>
        expect(fakeHost.client.readFilePreview).toHaveBeenCalledWith(
          "hostfs_root",
          "tmp/outside-shot.png",
          expect.anything(),
        ),
      );
      await waitFor(() => expect(container.querySelectorAll(".inline-img-tile img")).toHaveLength(4));
      unmount();

      // Unresolvable relative escape with no workspacePath still falls back to a calm static unavailable pill.
      const fakeHost2 = {
        getState: () => fakeState,
        subscribe: () => () => {},
        subscribeTree: () => () => {},
        client: { readFilePreview: vi.fn() },
      };
      const { container: c2 } = render(
        <I18nProvider i18n={createI18n("zh-CN")}>
          <HostProvider store={fakeHost2 as never}>
            <ShellContext.Provider value={{ host: fakeHost2 } as never}>
              <Markdown text="![缺失路径](../../outside-shot.png)" workspaceId="ws1" />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );
      const broken = c2.querySelector(".inline-img-broken");
      expect(broken).not.toBeNull();
      expect(broken?.textContent).toContain("缺失路径");
      expect(broken?.querySelector("button")).toBeNull();
      expect(fakeHost2.client.readFilePreview).not.toHaveBeenCalled();
    } finally {
      globalThis.IntersectionObserver = origIO;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("normalizes standalone SVG markup/blobs (xmlns, xlink, percentage width/height) and allows safe local <use>", async () => {
    const pctSvg = '<svg width="100%" viewBox="0 0 800 600"><rect width="800" height="600"/></svg>';
    const norm = ensureSvgStandaloneMarkup(pctSvg);
    expect(norm).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(norm).toContain('width="800"');
    expect(norm).toContain('height="600"');

    const prepared = await prepareImageBlobForImg(new Blob([pctSvg], { type: "image/svg+xml" }));
    expect(await prepared.text()).toContain('xmlns="http://www.w3.org/2000/svg"');

    // External <use> is always stripped (even in happy-dom where DOMPurify skips SVG subtree hooks).
    const svgWithUse =
      '<svg viewBox="0 0 100 100"><defs><circle id="w" r="10"/></defs><use href="#w" x="20" y="20"/><use href="https://evil.example/a.svg#x"/></svg>';
    const clean = sanitizeUntrustedSvg(svgWithUse);
    expect(clean).toContain('href="#w"');
    expect(clean).not.toContain("evil.example");
  });

  it("renders inline math alongside inline code, supports \\(...\\) and \\[...\\], avoids $10-$20 false positives, and splits embedded $$ blocks", async () => {
    expect(stabilizeStreamingMarkdown("\\[\nx^2 + 1")).toContain("\\]");

    const md = [
      "价格范围是 $10-$20，环境变量 `$HOME` 与 $PATH 保持原样；而 `mergeSort` 的复杂度为 $O(n \\log n)$，质能方程为 \\(E = mc^2\\)。",
      "",
      "Formula:\n$$\na^2 + b^2 = c^2\n$$",
      "",
      "\\[\\int_0^1 x^2 \\, dx = \\frac{1}{3}\\]",
    ].join("\n");

    const { container } = render(wrap(<Markdown text={md} />));

    // Currency & env stay plain text without math nodes.
    expect(container.textContent).toContain("$10-$20");
    expect(container.textContent).toContain("$HOME");
    expect(container.textContent).toContain("$PATH");

    await waitFor(() => {
      // Inline code and both inline math segments coexist cleanly without swallowing currency across backticks.
      const codes = Array.from(container.querySelectorAll("code")).map((el) => el.textContent);
      expect(codes).toContain("$HOME");
      expect(codes).toContain("mergeSort");
      expect(container.querySelectorAll(".math-inline").length).toBe(2);
      // Both embedded $$ and standalone \[...\] render as display math cards.
      expect(container.querySelectorAll(".rich-math .math-display").length).toBe(2);
    });
  });

  it("does not mount <img src=''> in ImageStage while a Lightbox blob URL is initializing", () => {
    const { container } = render(
      wrap(
        <ImageStage
          src=""
          fallbackSrc={null}
          alt="diagram.svg"
          imageKey="m1"
          zoom="fit"
          rotation={0}
          bg="checker"
          onZoomChange={() => {}}
        />,
      ),
    );
    expect(container.querySelector("img")).toBeNull();
  });

  it("falls back to error banner + source view when an InlineHtmlCard SVG fails to decode", () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-bad-svg");
    URL.revokeObjectURL = vi.fn();
    try {
      const { container } = render(
        wrap(<InlineHtmlCard code='<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>' lang="svg" />),
      );
      const img = container.querySelector<HTMLImageElement>("img.rich-svg-img");
      expect(img).not.toBeNull();
      fireEvent.error(img!);
      expect(container.querySelector(".rich-err-banner")).not.toBeNull();
      expect(container.querySelector(".rich-code")).not.toBeNull();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("detects renderable React/JSX fences in Markdown and renders an offline strict-CSP preview with Source toggle", async () => {
    const md = [
      "```tsx",
      "import { useState } from 'react';",
      "export default function Counter() {",
      "  const [count, setCount] = useState<number>(0);",
      "  return <button onClick={() => setCount(c => c + 1)}>Count: {count}</button>;",
      "}",
      "```",
    ].join("\n");

    const { container } = render(wrap(<Markdown text={md} />));
    const iframe = await waitFor(() => {
      const frame = container.querySelector<HTMLIFrameElement>("iframe.rich-html-frame");
      expect(frame).not.toBeNull();
      return frame;
    });
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    const srcDoc = iframe?.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Content-Security-Policy");
    expect(srcDoc).toContain("default-src 'none'");
    expect(srcDoc).not.toContain("https://");
    expect(srcDoc).toContain("createRoot");
    expect(srcDoc).toContain("PRIORITY_ATTRS");
    expect(srcDoc).toContain('el.tagName === "SELECT"');

    // Toggle to Source view cleanly
    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    expect(container.querySelector("iframe.rich-html-frame")).toBeNull();
    expect(container.querySelector(".rich-code")).not.toBeNull();
  });

  it("renders ImageLightbox studio chrome with traffic-light clearance, visual backdrop swatches, cumulative rotation, and zoom pill", async () => {
    const saveFile = vi.fn(async () => true);
    const slides: LightboxImageItem[] = [
      {
        id: "img-1",
        name: "graphic.svg",
        previewUrl: "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='1000' height='760'></svg>",
        width: 1000,
        height: 760,
        size: 13107,
      },
      {
        id: "img-2",
        name: "preview.png",
        previewUrl: "data:image/png;base64,iVBORw0KGgo=",
        width: 800,
        height: 600,
        size: 4096,
      },
    ];

    function Launcher() {
      const lb = useImageLightbox();
      return (
        <button type="button" onClick={() => lb?.open(slides, 0)}>
          Open Studio Lightbox
        </button>
      );
    }

    render(
      wrap(
        <OverlayProvider>
          <ImageLightboxProvider
            platform={{ window: { trafficLights: true, draggableTitleBar: true }, device: { saveFile } }}
          >
            <Launcher />
          </ImageLightboxProvider>
        </OverlayProvider>,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Open Studio Lightbox" }));

    const dialog = screen.getByRole("dialog", { name: "graphic.svg" });
    expect(dialog.getAttribute("data-lights")).toBe("on");
    expect(dialog.getAttribute("data-drag")).toBe("on");
    expect(dialog.getAttribute("data-gallery")).toBe("true");
    expect(dialog.querySelector(".img-lb-ext")?.textContent).toBe("SVG");
    expect(dialog.querySelector(".img-lb-count")?.textContent).toBe("1 / 2");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      fireEvent.click(screen.getByRole("button", { name: "下载原图" }));
      await waitFor(() =>
        expect(saveFile).toHaveBeenCalledWith({ filename: "graphic.svg", url: slides[0]!.previewUrl }),
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    // Backdrop defaults to studio surface and scopes strictly to .preview-image-mat (not full viewport .preview-image)
    await waitFor(() => expect(dialog.querySelector(".preview-image")).toBeTruthy());
    const stage = dialog.querySelector<HTMLElement>(".preview-image");
    const mat = dialog.querySelector<HTMLElement>(".preview-image-mat");
    expect(stage?.getAttribute("data-variant")).toBe("lightbox");
    expect(stage?.getAttribute("data-bg")).toBeNull();
    expect(mat?.getAttribute("data-bg")).toBe("surface");

    // Visual backdrop swatch switching + B keyboard shortcut
    fireEvent.click(screen.getByRole("button", { name: "透明格" }));
    expect(mat?.getAttribute("data-bg")).toBe("checker");
    fireEvent.keyDown(window, { key: "b" });
    expect(mat?.getAttribute("data-bg")).toBe("light");

    // Cumulative clockwise rotation (270 -> 360 instead of spinning backwards to 0)
    const rotBtn = screen.getByRole("button", { name: "旋转 90°" });
    fireEvent.click(rotBtn);
    expect(mat?.style.transform).toBe("rotate(90deg)");
    expect(dialog.querySelector(".img-lb-rot-deg")?.textContent).toBe("90°");
    fireEvent.click(rotBtn);
    fireEvent.click(rotBtn);
    expect(mat?.style.transform).toBe("rotate(270deg)");
    fireEvent.click(rotBtn);
    expect(mat?.style.transform).toBe("rotate(360deg)");
    expect(dialog.querySelector(".img-lb-rot-deg")).toBeNull();

    // Zoom pill toggles cleanly between Fit and 100%, and + / - step zoom
    const zoomPill = dialog.querySelector<HTMLButtonElement>(".img-lb-zoom-pill");
    expect(zoomPill?.textContent).toBe("适应");
    fireEvent.click(zoomPill!);
    expect(zoomPill?.textContent).toBe("100%");
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(zoomPill?.textContent).toBe("125%");
    fireEvent.click(zoomPill!);
    expect(zoomPill?.textContent).toBe("适应");

    // Switching gallery slide keeps sticky backdrop choice while resetting rotation/zoom
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(dialog.getAttribute("aria-label")).toBe("preview.png");
    expect(dialog.querySelector(".img-lb-ext")?.textContent).toBe("PNG");
    expect(dialog.querySelector(".img-lb-mat, .preview-image-mat")?.getAttribute("data-bg")).toBe("light");

    const workbenchKeydown = vi.fn();
    window.addEventListener("keydown", workbenchKeydown);
    try {
      fireEvent.keyDown(dialog, { key: "Tab", ctrlKey: true, shiftKey: true });
      expect(dialog.getAttribute("aria-label")).toBe("graphic.svg");
      act(() => {
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true }));
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true }));
      });
      expect(dialog.getAttribute("aria-label")).toBe("graphic.svg");
      expect(workbenchKeydown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", workbenchKeydown);
    }
  });

  it("keeps blank lines, the final newline and the fold boundary in large historical code", () => {
    const code = `one\n\nthree\n${"long line\n".repeat(8000)}`;
    const { container } = render(wrap(<CodeBlock code={code} foldVisible={3} />));
    const body = container.querySelector("code")!;
    const toggle = container.querySelector(".rich-fold-btn")!;
    expect(body.textContent).toBe("one\n\nthree");
    fireEvent.click(toggle);
    expect(body.textContent).toBe(code);
    fireEvent.click(toggle);
    expect(body.textContent).toBe("one\n\nthree");
  });

  it("releases hidden incremental parsers and resumes with the latest text", async () => {
    const update = vi.spyOn(StreamingCodeHighlighter.prototype, "update");
    const view = (hidden: boolean, code: string) =>
      wrap(
        <TabVisibilityContext.Provider value={hidden}>
          <CodeBlock code={code} lang="ts" streaming />
        </TabVisibilityContext.Provider>,
      );
    try {
      const { container, rerender } = render(view(false, "const first = 1"));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      const firstParser = update.mock.contexts[0];
      rerender(view(true, "const hidden = 2"));
      rerender(view(true, "const latest = 3"));
      expect(update).toHaveBeenCalledTimes(1);
      rerender(view(false, "const latest = 3"));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
      expect(update.mock.contexts[1]).not.toBe(firstParser);
      expect(container.querySelector("code")?.textContent).toBe("const latest = 3");
      const huge = "x".repeat(64_001);
      rerender(view(false, huge));
      expect(container.querySelector("code")?.textContent).toBe(huge);
      expect(container.querySelector(".rich-code-chunk")).toBeNull();
    } finally {
      update.mockRestore();
    }
  });

  it("highlights streaming code incrementally into stable block chunks with empty-line fidelity", async () => {
    const support = await loadLanguageByHint("svg");
    expect(support).not.toBeNull();
    if (!support) return;

    // Empty line on a chunk boundary preserves visual height with `<br>`.
    const emptyEdge = await highlightCodeToChunks("<svg>\n\n<g/>\n</svg>", "svg", 2);
    expect(emptyEdge).toHaveLength(2);
    expect(emptyEdge?.[0]).toContain("<br>");

    // Trailing newline on a chunk boundary allocates an empty trailing chunk for seamless streaming tail append.
    const trailNl = await highlightCodeToChunks("<svg>\n<g/>\n", "svg", 2);
    expect(trailNl).toHaveLength(2);
    expect(trailNl?.[1]).toBe("");

    // StreamingCodeHighlighter matches full highlightCodeToChunks across incremental appends while freezing settled chunks.
    const lines = ["<svg>", ...Array.from({ length: 34 }, (_, i) => `  <circle cx="${i}" r="4"/>`), "</svg>"];
    const fullCode = lines.join("\n");
    const inc = new StreamingCodeHighlighter("svg", support, 16);
    const p1 = inc.update(lines.slice(0, 20).join("\n"), { timeoutMs: 200 });
    const p2 = inc.update(lines.slice(0, 30).join("\n"), { timeoutMs: 200 });
    const settled = inc.update(fullCode, { full: true, timeoutMs: 200 });
    expect(p1?.length).toBe(2);
    expect(p2?.length).toBe(2);
    expect(p2?.[0]).toBe(p1?.[0]);
    const ref = await highlightCodeToChunks(fullCode, "svg", 16);
    expect(settled).toEqual(ref);

    // CodeBlock preserves the exact DOM node of settled prefix chunk 0 across streaming appends and stream end.
    const prefix1 = lines.slice(0, 20).join("\n");
    const prefix2 = lines.slice(0, 22).join("\n");
    const { container, rerender } = render(wrap(<CodeBlock code={prefix1} lang="svg" streaming />));
    await waitFor(() => expect(container.querySelectorAll(".rich-code-chunk").length).toBe(2));
    const chunk0Node = container.querySelectorAll(".rich-code-chunk")[0];
    const chunk0Inline = chunk0Node?.firstElementChild;

    rerender(wrap(<CodeBlock code={prefix2} lang="svg" streaming />));
    expect(container.querySelectorAll(".rich-code-chunk")[0]).toBe(chunk0Node);
    expect(container.querySelectorAll(".rich-code-chunk")[0]?.firstElementChild).toBe(chunk0Inline);
    expect(container.querySelector(".rich-code-chunk:last-child .rich-code-tail")?.textContent).toBe(
      prefix2.slice(prefix1.length),
    );

    rerender(wrap(<CodeBlock code={fullCode} lang="svg" streaming={false} />));
    await waitFor(() => expect(container.querySelectorAll(".rich-code-chunk").length).toBe(3));
    expect(container.querySelectorAll(".rich-code-chunk")[0]).toBe(chunk0Node);
  });

  it("defers React re-renders during pointermove/wheel when deferStateDuringGesture is enabled and commits once on settle", () => {
    vi.useFakeTimers();
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    const flushRaf = () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(performance.now());
    };

    try {
      let renders = 0;
      const liveCalls: Array<{ t: ViewportTransform; interacting: boolean }> = [];
      let latestApi: ReturnType<typeof useViewportZoomPan> | null = null;

      function DeferredHarness() {
        renders += 1;
        const vp = useViewportZoomPan({
          minScale: 0.25,
          maxScale: 8,
          allowPanAtBase: true,
          deferStateDuringGesture: true,
          clampTransform: (next) => ({
            scale: next.scale,
            x: Math.max(-200, Math.min(200, next.x)),
            y: Math.max(-200, Math.min(200, next.y)),
          }),
          onLiveTransform: (t, meta) => {
            liveCalls.push({ t, interacting: meta.interacting });
          },
        });
        latestApi = vp;
        return (
          <div
            data-testid="deferred-vp"
            data-scale={vp.transform.scale.toFixed(3)}
            data-x={vp.transform.x.toFixed(1)}
            data-y={vp.transform.y.toFixed(1)}
            onPointerDown={vp.onPointerDown}
            onPointerMove={vp.onPointerMove}
            onPointerUp={vp.onPointerUp}
            onPointerCancel={vp.onPointerCancel}
          />
        );
      }

      render(<DeferredHarness />);
      const el = screen.getByTestId("deferred-vp");
      expect(renders).toBe(1);

      fireEvent.pointerDown(el, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 });
      const rendersAfterDown = renders;

      // 5 high-frequency pointermove events inside one frame: ZERO React re-renders, single coalesced rAF callback!
      for (let i = 1; i <= 5; i++) {
        fireEvent.pointerMove(el, { pointerId: 1, pointerType: "mouse", clientX: 100 + i * 20, clientY: 100 + i * 10 });
      }
      expect(renders).toBe(rendersAfterDown);
      expect(globalThis.requestAnimationFrame).toHaveBeenCalledTimes(1);

      act(() => {
        flushRaf();
      });
      expect(renders).toBe(rendersAfterDown);
      expect(liveCalls).toHaveLength(1);
      expect(liveCalls[0]).toEqual({ t: { scale: 1, x: 100, y: 50 }, interacting: true });

      // Overshooting clamp bounds is clamped before live emission and commit
      fireEvent.pointerMove(el, { pointerId: 1, pointerType: "mouse", clientX: 600, clientY: 100 });
      fireEvent.pointerUp(el, { pointerId: 1, pointerType: "mouse", clientX: 600, clientY: 100 });
      expect(renders).toBe(rendersAfterDown + 1);
      expect(Number(el.getAttribute("data-x"))).toBe(200);
      expect(liveCalls[liveCalls.length - 1]).toEqual({ t: { scale: 1, x: 200, y: 0 }, interacting: false });

      // Wheel zoom ticks do NOT re-render until 120ms debounce settle
      const rendersBeforeWheel = renders;
      act(() => {
        latestApi?.zoomByWheel(-10, 50, 50, { ctrlKey: true });
        latestApi?.zoomByWheel(-10, 50, 50, { ctrlKey: true });
        flushRaf();
      });
      expect(renders).toBe(rendersBeforeWheel);
      expect(liveCalls[liveCalls.length - 1]?.interacting).toBe(true);
      expect(liveCalls[liveCalls.length - 1]?.t.scale).toBeGreaterThan(1.1);
      expect(liveCalls[liveCalls.length - 1]?.t.scale).toBeLessThan(1.3);

      act(() => {
        vi.advanceTimersByTime(130);
      });
      expect(renders).toBe(rendersBeforeWheel + 1);
      expect(Number(el.getAttribute("data-scale"))).toBeGreaterThan(1.1);
      expect(liveCalls[liveCalls.length - 1]?.interacting).toBe(false);

      // pointercancel clears pending rAF cleanly
      fireEvent.pointerDown(el, { pointerId: 2, pointerType: "touch", clientX: 50, clientY: 50 });
      fireEvent.pointerMove(el, { pointerId: 2, pointerType: "touch", clientX: 80, clientY: 80 });
      expect(rafQueue.size).toBe(1);
      fireEvent.pointerCancel(el, { pointerId: 2, pointerType: "touch", clientX: 80, clientY: 80 });
      expect(rafQueue.size).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      vi.useRealTimers();
    }
  });

  it("applies continuous GPU wheel zoom in ImageStage without jumping to 300% or mutating img width", () => {
    vi.useFakeTimers();
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    globalThis.cancelAnimationFrame = vi.fn();

    try {
      const onZoomChange = vi.fn();
      const percents: number[] = [];
      const { container } = render(
        wrap(
          <ImageStage
            src="data:image/png;base64,iVBORw0KGgo="
            alt="gpu-stage.png"
            imageKey="gpu-1"
            zoom="fit"
            rotation={0}
            bg="surface"
            onZoomChange={onZoomChange}
            onEffectivePercentChange={(p) => percents.push(p)}
          />,
        ),
      );

      const stage = container.querySelector<HTMLElement>(".preview-image")!;
      const frame = container.querySelector<HTMLElement>(".preview-image-frame")!;
      const img = container.querySelector<HTMLImageElement>("img")!;
      const initialImgWidth = img.style.width;

      // Simulate 5 small macOS trackpad pinch ticks (ctrlKey + small deltaY): should scale smoothly, never jump to 300%!
      for (let i = 0; i < 5; i++) {
        const wheelEv = Object.assign(new WheelEvent("wheel", { deltaY: -8, bubbles: true, cancelable: true }), {
          ctrlKey: true,
          clientX: 120,
          clientY: 80,
        });
        stage.dispatchEvent(wheelEv);
      }
      act(() => {
        while (rafQueue.length) rafQueue.shift()?.(performance.now());
      });

      expect(onZoomChange).not.toHaveBeenCalled();
      expect(stage.getAttribute("data-interacting")).toBe("true");
      expect(frame.style.transform).toContain("translate3d(");
      expect(frame.style.transform).toContain("scale(");
      const scaleMatch = /scale\(([^)]+)\)/.exec(frame.style.transform);
      const liveScale = Number(scaleMatch?.[1]);
      expect(liveScale).toBeGreaterThan(1.2);
      expect(liveScale).toBeLessThan(1.6);
      expect(img.style.width).toBe(initialImgWidth);
      expect(percents[percents.length - 1]).toBeGreaterThan(120);
      expect(percents[percents.length - 1]).toBeLessThan(160);

      // After settle debounce, interacting clears and transform remains pinned at the continuous scale
      act(() => {
        vi.advanceTimersByTime(140);
      });
      expect(stage.getAttribute("data-interacting")).toBeNull();
      expect(frame.style.transform).toContain(`scale(${liveScale}`);

      // Double-tap while zoomed resets smoothly back to Fit (unified gesture, no conflicting onDoubleClick)
      fireEvent.pointerDown(stage, { pointerId: 10, pointerType: "mouse", button: 0, clientX: 120, clientY: 80 });
      fireEvent.pointerUp(stage, { pointerId: 10, pointerType: "mouse", button: 0, clientX: 120, clientY: 80 });
      act(() => {
        vi.advanceTimersByTime(100);
      });
      fireEvent.pointerDown(stage, { pointerId: 10, pointerType: "mouse", button: 0, clientX: 120, clientY: 80 });
      fireEvent.pointerUp(stage, { pointerId: 10, pointerType: "mouse", button: 0, clientX: 120, clientY: 80 });
      expect(stage.getAttribute("data-animating")).toBe("true");
      expect(stage.getAttribute("data-fit")).toBe("true");
      expect(frame.style.transform).toBe("");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      vi.useRealTimers();
    }
  });

  it("pre-decodes full-res slides before swapping in ImageLightbox, reuses pooled warm URLs, and toggles crisp pixels via P", async () => {
    mediaUrlPool.purgeScope("lightbox");
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origDecode = HTMLImageElement.prototype.decode;

    let urlSeq = 0;
    URL.createObjectURL = vi.fn(() => `blob:lb-full-${++urlSeq}`);
    URL.revokeObjectURL = vi.fn();

    let resolvePreDecode: (() => void) | null = null;
    const decodeSpy = vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(function (
      this: HTMLImageElement,
    ) {
      if (this.src === "blob:lb-full-1" && !resolvePreDecode) {
        return new Promise<void>((resolve) => {
          resolvePreDecode = resolve;
        });
      }
      return Promise.resolve();
    });

    const loadFull1 = vi.fn(async () => new Blob(["full-1"], { type: "image/png" }));
    const loadFull2 = vi.fn(async () => new Blob(["full-2"], { type: "image/png" }));

    const slides: LightboxImageItem[] = [
      { id: "pre-1", name: "sprite.png", previewUrl: "data:image/png;base64,thumb1", loadFull: loadFull1 },
      { id: "pre-2", name: "icon.png", previewUrl: "data:image/png;base64,thumb2", loadFull: loadFull2 },
    ];

    function Launcher() {
      const lb = useImageLightbox();
      return (
        <button type="button" onClick={() => lb?.open(slides, 0)}>
          Open PreDecode Lightbox
        </button>
      );
    }

    try {
      render(
        wrap(
          <OverlayProvider>
            <ImageLightboxProvider>
              <Launcher />
            </ImageLightboxProvider>
          </OverlayProvider>,
        ),
      );

      fireEvent.click(screen.getByRole("button", { name: "Open PreDecode Lightbox" }));
      const dialog = screen.getByRole("dialog", { name: "sprite.png" });

      // Wait until loadFull1 ran and offscreen decode() is pending: visible <img> MUST still display previewUrl (no swap yet!)
      await waitFor(() => expect(resolvePreDecode).not.toBeNull());
      const img = dialog.querySelector<HTMLImageElement>(".preview-image-mat > img")!;
      expect(img.getAttribute("src")).toBe("data:image/png;base64,thumb1");

      // Resolve offscreen decode() -> swaps atomically to pooled full-res URL
      act(() => {
        resolvePreDecode?.();
      });
      await waitFor(() => expect(img.getAttribute("src")).toBe("blob:lb-full-1"));
      expect(loadFull1).toHaveBeenCalledTimes(1);

      // Toggle crisp pixel mode via keyboard shortcut P and dock button
      const stage = dialog.querySelector<HTMLElement>(".preview-image")!;
      const pixelBtn = screen.getByRole("button", { name: "像素清晰模式" });
      expect(stage.getAttribute("data-pixelated")).toBeNull();
      expect(pixelBtn.getAttribute("aria-pressed")).toBe("false");

      fireEvent.keyDown(window, { key: "p" });
      expect(stage.getAttribute("data-pixelated")).toBe("true");
      expect(img.getAttribute("data-pixelated")).toBe("true");
      expect(pixelBtn.getAttribute("aria-pressed")).toBe("true");

      fireEvent.click(pixelBtn);
      expect(stage.getAttribute("data-pixelated")).toBeNull();
      expect(pixelBtn.getAttribute("aria-pressed")).toBe("false");

      // Navigate to slide 2 then back to slide 1: pooled full-res URL returns instantly with ZERO extra loadFull1 call!
      fireEvent.keyDown(window, { key: "ArrowRight" });
      await waitFor(() => expect(loadFull2).toHaveBeenCalledTimes(1));
      fireEvent.keyDown(window, { key: "ArrowLeft" });
      await waitFor(() =>
        expect(dialog.querySelector<HTMLImageElement>(".preview-image-mat > img")?.getAttribute("src")).toBe(
          "blob:lb-full-1",
        ),
      );
      expect(loadFull1).toHaveBeenCalledTimes(1);
    } finally {
      decodeSpy.mockRestore();
      HTMLImageElement.prototype.decode = origDecode;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      mediaUrlPool.purgeScope("lightbox");
    }
  });

  it("prefers DPR-aware readFileThumbnail for remote workspace InlineImage tiles and full readFilePreview for local Hosts & Lightbox", async () => {
    mediaUrlPool.purgeScope("*");
    const origIO = globalThis.IntersectionObserver;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    globalThis.IntersectionObserver = class {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        this.cb(
          [{ target: el, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;

    const thumbBlob = new Blob(["thumb-hidpi"], { type: "image/png" });
    const fullBlob = new Blob(["full-4k"], { type: "image/png" });
    URL.createObjectURL = vi.fn((blob: Blob) => (blob === thumbBlob ? "blob:ws-thumb-hidpi" : "blob:ws-full-4k"));
    URL.revokeObjectURL = vi.fn();

    const readFileThumbnail = vi.fn(async () => thumbBlob);
    const readFilePreview = vi.fn(async () => fullBlob);
    const cacheReadCalls: Array<{ key: string; tags?: string[] }> = [];
    const cacheMap = new Map<string, Blob>();
    const fakeResources = {
      peek: <T,>(key: string) => (cacheMap.has(key) ? { data: cacheMap.get(key) as T, stale: false } : null),
      read: async <T,>(
        key: string,
        fetcher: (sig: AbortSignal) => Promise<T>,
        opts?: { tags?: string[]; signal?: AbortSignal },
      ) => {
        cacheReadCalls.push({ key, ...(opts?.tags ? { tags: opts.tags } : {}) });
        const ac = new AbortController();
        const data = await fetcher(opts?.signal ?? ac.signal);
        cacheMap.set(key, data as unknown as Blob);
        return data;
      },
    };

    const fakeState = { host: { id: "h-thumb", dataEpoch: "e1" } };
    const fakeRemoteHost = {
      getState: () => fakeState,
      subscribe: () => () => {},
      subscribeTree: () => () => {},
      isLocalResource: () => false,
      resources: fakeResources,
      client: { readFileThumbnail, readFilePreview },
    };

    let capturedLbItem: LightboxImageItem | null = null;

    try {
      const { container, unmount } = render(
        <I18nProvider i18n={createI18n("zh-CN")}>
          <HostProvider store={fakeRemoteHost as never}>
            <ShellContext.Provider value={{ host: fakeRemoteHost } as never}>
              <InlineImage
                source={{ kind: "workspace", workspaceId: "ws-thumb", path: "assets/hero.png", alt: "Hero" }}
                onClick={(item) => {
                  capturedLbItem = item;
                }}
              />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      // Remote stream tile fetches DPR-aware thumbnail (>= 960px single tile) cached under fileThumb:<ws>:<path>
      let resolveImgDecode: (() => void) | null = null;
      const imgDecodeSpy = vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveImgDecode = resolve;
          }),
      );
      try {
        const img = await waitFor(() => {
          const el = container.querySelector<HTMLImageElement>(".inline-img-tile img");
          if (!el) throw new Error("thumb img not mounted");
          return el;
        });
        expect(img.getAttribute("src")).toBe("blob:ws-thumb-hidpi");
        expect(readFileThumbnail).toHaveBeenCalledWith(
          "ws-thumb",
          "assets/hero.png",
          expect.objectContaining({ maxEdge: desiredWorkspaceThumbEdge("single") }),
        );
        expect(readFilePreview).not.toHaveBeenCalled();
        expect(cacheReadCalls[0]).toEqual({
          key: "fileThumb:ws-thumb:assets/hero.png",
          tags: ["files:ws-thumb"],
        });

        // Cold load waits for img.decode() before flipping .is-loaded for jank-free LQIP crossfade
        const tile = container.querySelector<HTMLButtonElement>(".inline-img-tile")!;
        fireEvent.load(img);
        expect(resolveImgDecode).not.toBeNull();
        expect(tile.classList.contains("is-loaded")).toBe(false);
        act(() => {
          resolveImgDecode?.();
        });
        await waitFor(() => expect(tile.classList.contains("is-loaded")).toBe(true));
      } finally {
        imgDecodeSpy.mockRestore();
      }

      // Clicking the tile builds a Lightbox item whose loadFull reads full-resolution original via readFilePreview!
      fireEvent.click(container.querySelector<HTMLButtonElement>(".inline-img-tile")!);
      expect(capturedLbItem).not.toBeNull();
      expect(capturedLbItem!.previewUrl).toBe("blob:ws-thumb-hidpi");
      const loadedFull = await capturedLbItem!.loadFull?.(new AbortController().signal);
      expect(loadedFull).toBe(fullBlob);
      expect(readFilePreview).toHaveBeenCalledWith("ws-thumb", "assets/hero.png", expect.anything(), undefined, {
        allowLarge: true,
      });
      expect(cacheReadCalls[1]).toEqual({
        key: "filePreview:ws-thumb:assets/hero.png",
        tags: ["files:ws-thumb"],
      });
      unmount();

      // Local loopback Host bypasses thumbnailing altogether and reads original readFilePreview directly!
      readFileThumbnail.mockClear();
      readFilePreview.mockClear();
      cacheMap.clear();
      mediaUrlPool.purgeScope("*");
      const fakeLocalHost = {
        ...fakeRemoteHost,
        isLocalResource: () => true,
      };
      const localView = render(
        <I18nProvider i18n={createI18n("zh-CN")}>
          <HostProvider store={fakeLocalHost as never}>
            <ShellContext.Provider value={{ host: fakeLocalHost } as never}>
              <InlineImage
                source={{ kind: "workspace", workspaceId: "ws-local", path: "assets/local.png", alt: "Local" }}
              />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );
      const localImg = await waitFor(() => {
        const el = localView.container.querySelector<HTMLImageElement>(".inline-img-tile img");
        if (!el) throw new Error("local full img not mounted");
        return el;
      });
      expect(localImg.getAttribute("src")).toBe("blob:ws-full-4k");
      expect(readFilePreview).toHaveBeenCalledWith("ws-local", "assets/local.png", expect.anything());
      expect(readFileThumbnail).not.toHaveBeenCalled();
    } finally {
      globalThis.IntersectionObserver = origIO;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      mediaUrlPool.purgeScope("*");
    }
  });

  it("enforces local-first image policy, protects Desktop uploads and long screenshots, and keeps small inline tiles unstretched", async () => {
    // 1. Desktop & local Hosts NEVER compress originals; only mobile/weak-network remote uploads >3MB optimize.
    expect(
      shouldMobileOptimizeUpload({
        fileSize: 6 * 1024 * 1024,
        thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
        platformKind: "desktop",
        isLocalHost: true,
      }),
    ).toBe(false);
    expect(
      shouldMobileOptimizeUpload({
        fileSize: 6 * 1024 * 1024,
        thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
        platformKind: "desktop",
        isLocalHost: false,
        saveData: false,
        slowNetwork: false,
      }),
    ).toBe(false);
    expect(
      shouldMobileOptimizeUpload({
        fileSize: 6 * 1024 * 1024,
        thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
        platformKind: "mobile",
        isLocalHost: false,
        saveData: false,
        slowNetwork: false,
      }),
    ).toBe(true);
    expect(
      shouldMobileOptimizeUpload({
        fileSize: 6 * 1024 * 1024,
        thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
        platformKind: "mobile",
        isLocalHost: true,
      }),
    ).toBe(false);
    // Compact mobile H5 browsers over remote Hosts (e.g. phone Safari over Tailscale) also optimize >1.5 MiB uploads,
    // while desktop Web browsers stay lossless unless Save-Data / slow cellular is active.
    expect(
      shouldMobileOptimizeUpload({
        fileSize: 2 * 1024 * 1024,
        thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
        platformKind: "web",
        compactViewport: true,
        isLocalHost: false,
        saveData: false,
        slowNetwork: false,
      }),
    ).toBe(true);
    expect(
      shouldMobileOptimizeUpload({
        fileSize: 2 * 1024 * 1024,
        thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
        platformKind: "web",
        compactViewport: false,
        isLocalHost: false,
        saveData: false,
        slowNetwork: false,
      }),
    ).toBe(false);

    // 2. Local attachments up to 8 MiB and remote extreme-aspect screenshots up to 2 MiB load full-res directly.
    expect(shouldLoadFullInlineAttachment({ isLocalHost: true, saveData: false, sizeBytes: 5 * 1024 * 1024 })).toBe(
      true,
    );
    expect(shouldLoadFullInlineAttachment({ isLocalHost: true, saveData: true, sizeBytes: 100_000 })).toBe(false);
    expect(
      shouldLoadFullInlineAttachment({
        isLocalHost: false,
        saveData: false,
        sizeBytes: 900_000,
        width: 1000,
        height: 3200,
      }),
    ).toBe(true);
    expect(shouldLoadFullWorkspaceImage({ isLocalHost: true, saveData: false })).toBe(true);
    expect(shouldLoadFullWorkspaceImage({ isLocalHost: false, saveData: false })).toBe(false);

    // 3. DPR-aware thumbnail sizing & aspect-ratio-safe client thumbnail dimensions.
    expect(desiredWorkspaceThumbEdge("single", 2)).toBe(1040);
    expect(desiredWorkspaceThumbEdge("document", 2)).toBe(1960);
    expect(desiredWorkspaceThumbEdge("single", 3, true)).toBeLessThanOrEqual(960);
    expect(desiredWorkspaceThumbEdge("gallery", 3, true)).toBeLessThanOrEqual(640);
    expect(desiredWorkspaceThumbEdge("document", 3, true)).toBeLessThanOrEqual(1280);
    expect(computeThumbnailDimensions(1000, 750)).toBeNull();
    expect(computeThumbnailDimensions(2560, 1600)).toEqual({ width: 1280, height: 800 });
    expect(computeThumbnailDimensions(1000, 3200)).toEqual({ width: 800, height: 2560 });

    // 4. Local attachment InlineImage loads variant="full" and clamps small raster tiles to natural width.
    mediaUrlPool.purgeScope("*");
    const origIO = globalThis.IntersectionObserver;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    globalThis.IntersectionObserver = class {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        this.cb(
          [{ target: el, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;

    const fullBlob = new Blob(["small-png"], { type: "image/png" });
    URL.createObjectURL = vi.fn(() => "blob:att-local-full");
    URL.revokeObjectURL = vi.fn();
    const readAttachment = vi.fn(async () => fullBlob);
    const localState = { host: { id: "h-local", dataEpoch: "e1" } };
    const localHost = {
      getState: () => localState,
      subscribe: () => () => {},
      subscribeTree: () => () => {},
      isLocalResource: () => true,
      client: { readAttachment },
    };

    try {
      const { container } = render(
        <I18nProvider i18n={createI18n("zh-CN")}>
          <HostProvider store={localHost as never}>
            <ShellContext.Provider value={{ host: localHost } as never}>
              <InlineImage
                source={{
                  kind: "attachment",
                  ref: {
                    id: "att-1",
                    kind: "image",
                    name: "badge.png",
                    mime: "image/png",
                    size: 42_000,
                    sha256: "abc",
                    width: 180,
                    height: 120,
                  },
                }}
              />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      await waitFor(() =>
        expect(readAttachment).toHaveBeenCalledWith("att-1", expect.objectContaining({ variant: "full" })),
      );
      const tile = container.querySelector<HTMLButtonElement>(".inline-img-tile")!;
      expect(tile.style.maxWidth).toBe("min(180px, 100%)");
      expect(tile.style.getPropertyValue("--image-ratio")).toBe("1.5");
    } finally {
      globalThis.IntersectionObserver = origIO;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      mediaUrlPool.purgeScope("*");
    }
  });

  it("caps raster Fit scale at 100%, scales vector SVGs freely, and commits crisp native img dimensions when zoom settles", () => {
    vi.useFakeTimers();
    const origRO = globalThis.ResizeObserver;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    globalThis.cancelAnimationFrame = vi.fn();
    globalThis.ResizeObserver = class {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        Object.defineProperty(el, "clientWidth", { configurable: true, value: 1200 });
        Object.defineProperty(el, "clientHeight", { configurable: true, value: 800 });
        this.cb([], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      // 1. Small raster image (400x300) inside 1200x800 stage: Fit NEVER upscales past 400x300 (100%)!
      const fitPercents: number[] = [];
      const { container, rerender } = render(
        wrap(
          <ImageStage
            src="data:image/png;base64,iVBORw0KGgo="
            alt="small.png"
            imageKey="small-raster"
            zoom="fit"
            rotation={0}
            bg="surface"
            onZoomChange={() => {}}
            onFitPercentChange={(p) => fitPercents.push(p)}
          />,
        ),
      );
      const stage = container.querySelector<HTMLElement>(".preview-image")!;
      const frame = container.querySelector<HTMLElement>(".preview-image-frame")!;
      const img = container.querySelector<HTMLImageElement>("img")!;
      Object.defineProperty(img, "naturalWidth", { configurable: true, value: 400 });
      Object.defineProperty(img, "naturalHeight", { configurable: true, value: 300 });
      fireEvent.load(img);

      expect(img.style.width).toBe("400px");
      expect(img.style.height).toBe("300px");
      expect(fitPercents.at(-1)).toBe(100);

      // 2. Active wheel zoom keeps img fixed at 400px (120fps GPU), then commits crisp native width on settle!
      for (let i = 0; i < 6; i++) {
        const wheelEv = Object.assign(new WheelEvent("wheel", { deltaY: -12, bubbles: true, cancelable: true }), {
          ctrlKey: true,
          clientX: 600,
          clientY: 400,
        });
        stage.dispatchEvent(wheelEv);
      }
      act(() => {
        while (rafQueue.length) rafQueue.shift()?.(performance.now());
      });
      expect(stage.getAttribute("data-interacting")).toBe("true");
      expect(img.style.width).toBe("400px");
      expect(frame.style.transform).toContain("scale(");

      act(() => {
        vi.advanceTimersByTime(140);
      });
      expect(stage.getAttribute("data-interacting")).toBeNull();
      expect(Number.parseFloat(img.style.width)).toBeGreaterThan(600);
      expect(frame.style.transform).not.toContain("scale(");

      // 3. Vector SVG (48x48) scales up freely to fill the 1200x800 stage (800x800).
      rerender(
        wrap(
          <ImageStage
            src="data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='48' height='48'/>"
            alt="icon.svg"
            imageKey="small-svg"
            isVector
            zoom="fit"
            rotation={0}
            bg="surface"
            onZoomChange={() => {}}
          />,
        ),
      );
      const svgImg = container.querySelector<HTMLImageElement>("img")!;
      Object.defineProperty(svgImg, "naturalWidth", { configurable: true, value: 48 });
      Object.defineProperty(svgImg, "naturalHeight", { configurable: true, value: 48 });
      fireEvent.load(svgImg);
      expect(svgImg.style.width).toBe("800px");
      expect(svgImg.style.height).toBe("800px");
    } finally {
      globalThis.ResizeObserver = origRO;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      vi.useRealTimers();
    }
  });

  it("keeps user message image galleries flush right without intrinsic-width drift, loading CLS, or wide-strip letterboxing", () => {
    const richCss = readFileSync(resolve(import.meta.dirname, "../../styles/rich.css"), "utf8");
    const threadCss = readFileSync(resolve(import.meta.dirname, "../../styles/thread.css"), "utf8");

    // Definite inline sizing prevents CSS Grid intrinsic max-content inflation from drifting images left.
    expect(threadCss).toMatch(/\.message-materials\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*86%;/s);
    expect(threadCss).toMatch(/\.message-images\s*\{[^}]*width:\s*100%;/s);
    expect(threadCss).not.toMatch(/\.message-images\s*\{[^}]*width:\s*246px;/s);

    // User gallery alignment must target .m.user .img-gallery (sibling .message-materials), not only .m.user > .bubble.
    expect(richCss).toMatch(/\.img-gallery\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s);
    expect(richCss).toMatch(
      /\.img-gallery\.is-single\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);[^}]*max-width:\s*420px;/s,
    );
    expect(richCss).toMatch(/\.m\.user\s+\.img-gallery\s*\{[^}]*justify-content:\s*end;[^}]*margin:\s*0;/s);
    expect(richCss).toMatch(/\.m\.user\s+\.img-gallery\.is-single\s*\{[^}]*justify-items:\s*end;/s);

    // Single wide screenshots keep >= 44px touch height without forcing 84px gray letterbox bars.
    expect(richCss).toMatch(/\.inline-img-tile\.is-single\s*\{[^}]*min-height:\s*44px;/s);
    expect(richCss).toMatch(/\.inline-img-tile\.is-savedata\s*\{[^}]*min-height:\s*84px;/s);
  });

  it("holds the previous image without blank flashing and plays directional WAAPI cross-slide transitions in ImageStage", async () => {
    clearDecodedImageCacheForTest();
    const origAnimate = HTMLElement.prototype.animate;
    const origMatchMedia = window.matchMedia;
    const animCalls: Array<{
      cls: string;
      keyframes: Keyframe[];
      options: KeyframeAnimationOptions | number | undefined;
      finish: () => void;
    }> = [];

    HTMLElement.prototype.animate = vi.fn(function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      const anim = {
        cancel: vi.fn(),
        onfinish: null as (() => void) | null,
        oncancel: null as (() => void) | null,
        finished: Promise.resolve(),
      };
      animCalls.push({
        cls: this.className,
        keyframes: Array.isArray(keyframes) ? keyframes : [],
        options,
        finish: () => anim.onfinish?.(),
      });
      return anim as unknown as Animation;
    });
    window.matchMedia = vi.fn(
      (query: string) =>
        ({
          matches: false,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );

    const decodeSpy = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    try {
      const src1 = "blob:stage-slide-1";
      const src2 = "blob:stage-slide-2";

      const { container, rerender } = render(
        wrap(
          <ImageStage
            src={src1}
            alt="one.png"
            imageKey="slide-1"
            zoom="fit"
            rotation={0}
            bg="surface"
            onZoomChange={() => {}}
          />,
        ),
      );

      // 1. Load & decode Slide 1.
      const img1 = container.querySelector<HTMLImageElement>(".preview-image-mat > img")!;
      Object.defineProperty(img1, "naturalWidth", { configurable: true, value: 800 });
      Object.defineProperty(img1, "naturalHeight", { configurable: true, value: 600 });
      fireEvent.load(img1);
      await waitFor(() => expect(img1.getAttribute("data-loaded")).toBe("true"));
      expect(container.querySelector(".preview-image-ghost")).toBeNull();

      // 2. Switch forward (+1) to cold Slide 2: Slide 1 stays cleanly held in .preview-image-ghost (zero blank flash!).
      rerender(
        wrap(
          <ImageStage
            src={src2}
            alt="two.png"
            imageKey="slide-2"
            transitionDirection={1}
            zoom="fit"
            rotation={0}
            bg="surface"
            onZoomChange={() => {}}
          />,
        ),
      );

      const ghostHolding = container.querySelector<HTMLElement>(".preview-image-ghost");
      expect(ghostHolding).not.toBeNull();
      expect(ghostHolding?.getAttribute("data-phase")).toBe("holding");
      expect(ghostHolding?.querySelector("img")?.getAttribute("src")).toBe(src1);
      expect(animCalls).toHaveLength(0);

      // 3. Slide 2 finishes decoding -> ghost exits to the left (-X), Slide 2 enters from the right (+X).
      const img2 = container.querySelector<HTMLImageElement>(".preview-image-mat > img")!;
      Object.defineProperty(img2, "naturalWidth", { configurable: true, value: 1000 });
      Object.defineProperty(img2, "naturalHeight", { configurable: true, value: 700 });
      fireEvent.load(img2);
      await waitFor(() => expect(img2.getAttribute("data-loaded")).toBe("true"));

      const ghostExit = animCalls.find((c) => c.cls.includes("preview-image-ghost"));
      const slideEnter = animCalls.find((c) => c.cls.includes("preview-image-slide"));
      expect(ghostExit).toBeDefined();
      expect(slideEnter).toBeDefined();
      expect(String(ghostExit?.keyframes[1]?.transform)).toMatch(/translate3d\(-\d+px,/);
      expect(String(slideEnter?.keyframes[0]?.transform)).toMatch(/translate3d\(\d+px,/);

      // Finishing exit animation removes the transient ghost cleanly.
      act(() => {
        ghostExit?.finish();
      });
      expect(container.querySelector(".preview-image-ghost")).toBeNull();

      // 4. Switch backward (-1) back to ALREADY DECODED Slide 1: renders loaded on Frame 0 and slides left-to-right!
      animCalls.length = 0;
      rerender(
        wrap(
          <ImageStage
            src={src1}
            alt="one.png"
            imageKey="slide-1"
            transitionDirection={-1}
            zoom="fit"
            rotation={0}
            bg="surface"
            onZoomChange={() => {}}
          />,
        ),
      );
      const imgBack = container.querySelector<HTMLImageElement>(".preview-image-mat > img")!;
      expect(imgBack.getAttribute("data-loaded")).toBe("true");
      expect(imgBack.getAttribute("data-instant")).toBe("true");
      const backGhostExit = animCalls.find((c) => c.cls.includes("preview-image-ghost"));
      const backSlideEnter = animCalls.find((c) => c.cls.includes("preview-image-slide"));
      expect(String(backGhostExit?.keyframes[1]?.transform)).toMatch(/translate3d\(\d+px,/);
      expect(String(backSlideEnter?.keyframes[0]?.transform)).toMatch(/translate3d\(-\d+px,/);

      // 5. Reduced motion skips WAAPI and clears ghost immediately without stalling.
      act(() => {
        backGhostExit?.finish();
      });
      animCalls.length = 0;
      window.matchMedia = vi.fn(
        (query: string) =>
          ({
            matches: query.includes("prefers-reduced-motion"),
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          }) as unknown as MediaQueryList,
      );
      markUrlDecoded(src2, { width: 1000, height: 700 });
      rerender(
        wrap(
          <ImageStage
            src={src2}
            alt="two.png"
            imageKey="slide-2"
            transitionDirection={1}
            zoom="fit"
            rotation={0}
            bg="surface"
            onZoomChange={() => {}}
          />,
        ),
      );
      expect(animCalls).toHaveLength(0);
      expect(container.querySelector(".preview-image-ghost")).toBeNull();
    } finally {
      decodeSpy.mockRestore();
      HTMLElement.prototype.animate = origAnimate;
      window.matchMedia = origMatchMedia;
      clearDecodedImageCacheForTest();
    }
  });

  it("opens an image context menu with Copy image, Quote in composer, Download, and Preview on inline conversation images without bubbling to parent menus", async () => {
    const origIO = globalThis.IntersectionObserver;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origClipboardItem = globalThis.ClipboardItem;
    const origClipboard = navigator.clipboard;

    globalThis.IntersectionObserver = class {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        this.cb(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    URL.createObjectURL = vi.fn(() => "blob:inline-ctx-test");
    URL.revokeObjectURL = vi.fn();

    const writtenItems: unknown[] = [];
    class FakeClipboardItem {
      readonly data: Record<string, Blob | Promise<Blob>>;
      constructor(data: Record<string, Blob | Promise<Blob>>) {
        this.data = data;
      }
    }
    globalThis.ClipboardItem = FakeClipboardItem as unknown as typeof ClipboardItem;
    const clipboardWrite = vi.fn(async (items: unknown[]) => {
      for (const item of items) {
        const record = (item as FakeClipboardItem).data;
        for (const v of Object.values(record)) await v;
      }
      writtenItems.push(...items);
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: clipboardWrite },
    });

    try {
      const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
      const readAttachment = vi.fn(async () => pngBlob);
      const localState = { host: { id: "h-ctx", dataEpoch: "e1", remote: false }, connection: "live" };
      const host = {
        getState: () => localState,
        subscribe: () => () => {},
        subscribeTree: () => () => {},
        isLocalResource: () => true,
        scopeForResource: () => ({ hostId: "h-ctx", dataEpoch: "e1", grantId: null }),
        client: { readAttachment },
      };
      let capturedMenu: { items: Array<{ label?: string; run?: () => void }> } | null = null;
      const toasts: Array<{ message: string; kind?: string }> = [];
      const parentContextMenu = vi.fn();
      const onQuote = vi.fn();
      const onClick = vi.fn();

      const shell = {
        host,
        overlays: {
          menu: (_anchor: HTMLElement, items: Array<{ label?: string; run?: () => void }>) => {
            capturedMenu = { items };
          },
          toast: (message: string, opts?: { kind?: string }) => {
            toasts.push({ message, ...(opts?.kind ? { kind: opts.kind } : {}) });
          },
        },
        platform: {
          browser: { copyImage: vi.fn(async (_dataUrl: string) => {}) },
        },
      };

      const { container } = render(
        <I18nProvider i18n={createI18n("en")}>
          <HostProvider store={host as never}>
            <ShellContext.Provider value={shell as never}>
              {/* biome-ignore lint/a11y/noStaticElementInteractions: test wrapper verifying contextmenu stopPropagation */}
              <div onContextMenu={parentContextMenu}>
                <InlineImage
                  source={{
                    kind: "attachment",
                    ref: {
                      id: "att-ctx-1",
                      kind: "image",
                      name: "mobile-shot.png",
                      mime: "image/png",
                      size: 4096,
                      sha256: "d".repeat(64),
                      width: 687,
                      height: 118,
                    },
                    onQuote,
                  }}
                  onClick={onClick}
                />
              </div>
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      await waitFor(() => expect(readAttachment).toHaveBeenCalled());
      const tile = container.querySelector<HTMLButtonElement>(".inline-img-tile")!;
      fireEvent.contextMenu(tile, { clientX: 120, clientY: 80 });

      // Must NOT bubble to parent conversation context menu.
      expect(parentContextMenu).not.toHaveBeenCalled();
      expect(capturedMenu).not.toBeNull();
      const labels = capturedMenu!.items.map((item) => item.label).filter(Boolean);
      expect(labels).toEqual(["Copy image", "Quote in composer", "Download original", "Preview attachment"]);

      // Clicking "Copy image" writes PNG to clipboard and shows confirmation toast.
      const copyItem = capturedMenu!.items.find((item) => item.label === "Copy image")!;
      copyItem.run?.();
      await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(toasts).toContainEqual({ message: "Image copied", kind: "ok" }));
      expect(writtenItems).toHaveLength(1);

      // Clicking "Quote in composer" invokes onQuote.
      capturedMenu!.items.find((item) => item.label === "Quote in composer")?.run?.();
      expect(onQuote).toHaveBeenCalledTimes(1);

      // Clicking "Preview attachment" opens preview.
      capturedMenu!.items.find((item) => item.label === "Preview attachment")?.run?.();
      expect(onClick).toHaveBeenCalledTimes(1);

      // Fallback to Electron native platform.browser.copyImage when Web Clipboard API is unavailable.
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      copyItem.run?.();
      await waitFor(() => expect(shell.platform.browser.copyImage).toHaveBeenCalledTimes(1));
      expect(shell.platform.browser.copyImage.mock.calls[0]?.[0]).toMatch(/^data:image\/png;base64,/);
    } finally {
      globalThis.IntersectionObserver = origIO;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      globalThis.ClipboardItem = origClipboardItem;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
      mediaUrlPool.purgeScope("*");
    }
  });

  it("replaces stripped markdown <img> tags with plain alt text and never leaves bare broken <img> nodes", () => {
    const withAlt = sanitizeMarkdownHtml('<p>Before <img src="https://evil.example/a.png" alt="Diagram"> after</p>');
    expect(withAlt).not.toContain("<img");
    expect(withAlt).not.toContain("evil.example");
    expect(withAlt).toContain("Diagram");

    const withoutAlt = sanitizeMarkdownHtml('<p><img src="./local.png"></p>');
    expect(withoutAlt).not.toContain("<img");
  });

  it("renders a CodeBlock instead of an infinite loading spinner for empty or whitespace-only Mermaid fences", () => {
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <InlineMermaid code={"   \n\t "} />
      </I18nProvider>,
    );
    expect(container.querySelector(".rich-loading")).toBeNull();
    expect(container.querySelector(".code-block, pre")).not.toBeNull();
  });

  it("unlocks HTML streaming patches on iframe onLoad even if __ramulusGenuiShellReady raced, and keeps scripted HTML srcDoc stable on theme change", async () => {
    const initialHtml = [
      "<div>",
      "  <h1>Hello</h1>",
      "  <p>One</p>",
      "  <p>Two</p>",
      "  <p>Three</p>",
      "  <p>Four</p>",
      "</div>",
    ].join("\n");
    const updatedHtml = `${initialHtml}\n<p>Five</p>\n<script>console.log(1)</script>`;

    const { container, rerender } = render(
      <I18nProvider i18n={createI18n("en")}>
        <InlineHtmlCard code={initialHtml} lang="html" streaming />
      </I18nProvider>,
    );
    const streamFrame = await waitFor(() => {
      const f = container.querySelector<HTMLIFrameElement>("iframe.rich-html-frame");
      expect(f).not.toBeNull();
      return f!;
    });
    const postMessage = vi.fn();
    Object.defineProperty(streamFrame, "contentWindow", { configurable: true, value: { postMessage } });

    // Simulate iframe load completing without the parent having received __ramulusGenuiShellReady yet.
    fireEvent.load(streamFrame);
    const afterLoadCalls = postMessage.mock.calls.filter(
      (c) => (c[0] as { __ramulusGenuiStreamPatch?: boolean })?.__ramulusGenuiStreamPatch,
    ).length;
    expect(afterLoadCalls).toBeGreaterThanOrEqual(1);

    // Subsequent streaming chunks must NOT be dropped.
    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <InlineHtmlCard code={updatedHtml} lang="html" streaming />
      </I18nProvider>,
    );
    await waitFor(() => {
      const patches = postMessage.mock.calls.filter(
        (c) => (c[0] as { __ramulusGenuiStreamPatch?: boolean })?.__ramulusGenuiStreamPatch,
      );
      expect(patches.length).toBeGreaterThan(afterLoadCalls);
    });

    // Settled scripted HTML must not rebuild srcDoc on dark-mode toggle (live theme sync via postMessage instead).
    document.documentElement.dataset.appearance = "light";
    const settledView = render(
      <I18nProvider i18n={createI18n("en")}>
        <InlineHtmlCard code={updatedHtml} lang="html" streaming={false} />
      </I18nProvider>,
    );
    try {
      const toggleBtn = settledView.getByRole("button", { name: /Enable scripts/i });
      fireEvent.click(toggleBtn);
      const frame = settledView.container.querySelector<HTMLIFrameElement>("iframe.rich-html-frame")!;
      const initialSrcDoc = frame.getAttribute("srcdoc");
      expect(initialSrcDoc).toContain("__ramulusHtmlMeasure");

      act(() => {
        document.documentElement.dataset.appearance = "dark";
      });
      settledView.rerender(
        <I18nProvider i18n={createI18n("en")}>
          <InlineHtmlCard code={updatedHtml} lang="html" streaming={false} />
        </I18nProvider>,
      );
      expect(
        settledView.container.querySelector<HTMLIFrameElement>("iframe.rich-html-frame")?.getAttribute("srcdoc"),
      ).toBe(initialSrcDoc);
    } finally {
      delete document.documentElement.dataset.appearance;
      settledView.unmount();
    }
  });

  it("clears previous-slide holdover ghost in ImageStage when the next cold slide fails with empty src", async () => {
    const src1 =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    markUrlDecoded(src1, { width: 100, height: 100 });
    const { container, rerender } = render(
      <ImageStage
        src={src1}
        alt="Slide 1"
        imageKey="s1"
        zoom="fit"
        rotation={0}
        bg="surface"
        onZoomChange={() => {}}
      />,
    );
    // Step to a cold slide with no src yet -> captures Slide 1 as holdover ghost.
    rerender(
      <ImageStage
        src=""
        alt="Slide 2"
        imageKey="s2"
        zoom="fit"
        rotation={0}
        bg="surface"
        failed={false}
        onZoomChange={() => {}}
      />,
    );
    expect(container.querySelector(".preview-image-ghost")).not.toBeNull();

    // Slide 2's loader rejects -> failed={true} must immediately dismiss the frozen Slide 1 ghost.
    rerender(
      <ImageStage
        src=""
        alt="Slide 2"
        imageKey="s2"
        zoom="fit"
        rotation={0}
        bg="surface"
        failed
        onZoomChange={() => {}}
      />,
    );
    await waitFor(() => expect(container.querySelector(".preview-image-ghost")).toBeNull());
  });
});
