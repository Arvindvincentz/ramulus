import { describe, expect, it } from "vitest";
import {
  buildOmniboxSuggestions,
  buildSuggestedSites,
  countImportableCookies,
  fitViewportScale,
  formatAnnotationsForClipboard,
  formatElementForClipboard,
  groupHistoryByDate,
  inspectCookieImportInput,
  normalizeComparableUrl,
  parseBookmarksHtml,
  parseImportDomains,
  profileIdFromName,
  recordHistoryVisit,
  resolveOmniboxInput,
  resolveViewportDimensions,
  stepBrowserZoom,
} from "./model.ts";

describe("browser omnibox & navigation model", () => {
  it("keeps custom cookie imports scoped and rejects invalid filters instead of requesting every site", () => {
    expect(parseImportDomains("Example.test，https://example.test/home localhost:8080")).toEqual([
      "example.test",
      "localhost",
    ]);
    for (const input of ["", " , ", "...", "https://", "example.test, .", "file:///a", "user@example.test"]) {
      expect(parseImportDomains(input)).toBeUndefined();
    }
  });

  it("resolves URLs, loopback shorthands, domains, search queries, and blocks dangerous schemes", () => {
    expect(resolveOmniboxInput("")).toEqual({ kind: "empty" });
    expect(resolveOmniboxInput("https://github.com/anomalyco/opencode")).toEqual({
      kind: "url",
      url: "https://github.com/anomalyco/opencode",
    });
    expect(resolveOmniboxInput("localhost:5173")).toEqual({ kind: "url", url: "http://localhost:5173/" });
    expect(resolveOmniboxInput("127.0.0.1:4317/workbench")).toEqual({
      kind: "url",
      url: "http://127.0.0.1:4317/workbench",
    });
    expect(resolveOmniboxInput(":3000/api")).toEqual({ kind: "url", url: "http://127.0.0.1:3000/api" });
    expect(resolveOmniboxInput("github.com/anomalyco")).toEqual({ kind: "url", url: "https://github.com/anomalyco" });
    expect(resolveOmniboxInput("react useEffect cleanup", "duckduckgo")).toEqual({
      kind: "search",
      query: "react useEffect cleanup",
      url: "https://duckduckgo.com/?q=react%20useEffect%20cleanup",
    });
    expect(resolveOmniboxInput("javascript:alert(1)")).toEqual({ kind: "invalid" });
    expect(resolveOmniboxInput("file:///etc/passwd")).toEqual({ kind: "invalid" });
    expect(resolveOmniboxInput("https://user:pass@example.com")).toEqual({ kind: "invalid" });
  });

  it("steps zoom cleanly across presets and resets to 1", () => {
    expect(stepBrowserZoom(1, 1)).toBe(1.1);
    expect(stepBrowserZoom(1, -1)).toBe(0.9);
    expect(stepBrowserZoom(1.5, 0)).toBe(1);
    expect(stepBrowserZoom(2, 1)).toBe(2);
    expect(stepBrowserZoom(0.5, -1)).toBe(0.5);
  });

  it("computes viewport dimensions with rotation and fit scaling", () => {
    expect(resolveViewportDimensions({ viewport: "responsive" })).toBeNull();
    expect(resolveViewportDimensions({ viewport: "phone" })).toEqual({ width: 390, height: 844 });
    expect(resolveViewportDimensions({ viewport: "phone", rotated: true })).toEqual({ width: 844, height: 390 });
    expect(resolveViewportDimensions({ viewport: "custom", customViewport: { width: 1024, height: 768 } })).toEqual({
      width: 1024,
      height: 768,
    });
    expect(fitViewportScale(600, 700, 1440, 900)).toBeLessThan(0.5);
    expect(fitViewportScale(1600, 1200, 820, 1180)).toBeLessThanOrEqual(1);
  });

  it("ranks suggested sites, records visits, groups history by date, and parses bookmarks/cookies", () => {
    const now = new Date("2026-12-01T15:00:00Z").getTime();
    let history = recordHistoryVisit([], {
      url: "https://github.com/anomalyco/opencode",
      title: "opencode",
      visitedAt: now,
    });
    history = recordHistoryVisit(history, {
      url: "https://github.com/anomalyco/opencode",
      title: "opencode",
      visitedAt: now,
    });
    history = recordHistoryVisit(history, {
      url: "https://example.com/",
      title: "Example",
      visitedAt: now - 86_400_000,
    });
    expect(history[0]?.visits).toBe(2);

    const grouped = groupHistoryByDate(history, now);
    expect(grouped.map((g) => g.bucket)).toEqual(["today", "yesterday"]);

    const suggested = buildSuggestedSites(
      history,
      [{ url: "https://docs.example.com/", title: "Docs", favicon: null, addedAt: now }],
      ["https://example.com/"],
    );
    expect(suggested.map((s) => s.url)).toEqual(["https://github.com/anomalyco/opencode", "https://docs.example.com/"]);

    const bookmarks = parseBookmarksHtml(
      '<DT><A HREF="https://ramulus.dev/" ICON="data:image/png;base64,AA">Ramulus</A><DT><A HREF="javascript:void(0)">Skip</A>',
      now,
    );
    expect(bookmarks).toEqual([
      { url: "https://ramulus.dev/", title: "Ramulus", favicon: "data:image/png;base64,AA", addedAt: now },
    ]);

    expect(countImportableCookies('[{"name":"a","value":"1","domain":"example.com"}]')).toBe(1);
    expect(countImportableCookies("# comment\n.example.com\tTRUE\t/\tTRUE\t0\tsid\txyz\n")).toBe(1);
    expect(inspectCookieImportInput("curl 'https://github.com/org' -H 'cookie: a=1; b=2'")).toEqual({
      count: 2,
      format: "curl",
      detectedUrl: "https://github.com/org",
    });
    expect(inspectCookieImportInput("Cookie: sid=abc; pref=dark", "https://linear.app")).toEqual({
      count: 2,
      format: "header",
      detectedUrl: "https://linear.app",
    });
  });

  it("generates unique safe profile IDs and formats omnibox/element/annotation exports", () => {
    expect(profileIdFromName("Staging QA", ["default"])).toBe("staging-qa");
    expect(profileIdFromName("Default", ["default"])).toBe("default-2");

    const suggestions = buildOmniboxSuggestions(
      "5173",
      [
        {
          url: "http://127.0.0.1:5173",
          host: "127.0.0.1",
          port: 5173,
          process: "node",
          title: "Ramulus",
          workspaceMatch: true,
        },
      ],
      [],
      [],
      "google",
    );
    expect(suggestions.some((s) => s.kind === "server" && s.url === "http://127.0.0.1:5173")).toBe(true);

    const elText = formatElementForClipboard("https://github.com/anomalyco/opencode", "opencode", {
      tagName: "h1",
      id: "title",
      classes: ["heading"],
      selector: "#title",
      role: "heading",
      ariaLabel: "",
      text: "opencode",
      outerHtml: '<h1 id="title">opencode</h1>',
      rect: { x: 24, y: 120, width: 320, height: 36 },
      styles: {
        fontFamily: "system-ui",
        fontSize: "24px",
        fontWeight: "600",
        color: "rgb(20, 20, 20)",
        backgroundColor: "rgba(0, 0, 0, 0)",
        display: "block",
        padding: "0px",
        borderRadius: "0px",
      },
      ancestors: [{ selector: "#title", tagName: "h1" }],
      depth: 0,
    });
    expect(elText).toContain("Selector: #title");
    expect(elText).toContain("320×36px");

    const notesText = formatAnnotationsForClipboard("https://example.com/", "Example", [
      {
        id: "n1",
        number: 1,
        url: "https://example.com/",
        x: 100,
        y: 200,
        label: "button.cta",
        selector: "button.cta",
        note: "Increase contrast",
        createdAt: 1,
      },
    ]);
    expect(notesText).toContain("1. **button.cta** (`button.cta`): Increase contrast");
  });

  it("canonicalizes HTTP/HTTPS URLs consistently for trailing-slash, host case, and default port comparisons", () => {
    expect(normalizeComparableUrl("http://127.0.0.1:5173")).toBe("http://127.0.0.1:5173/");
    expect(normalizeComparableUrl("http://127.0.0.1:5173/")).toBe("http://127.0.0.1:5173/");
    expect(normalizeComparableUrl("https://Example.COM:443")).toBe("https://example.com/");
    expect(normalizeComparableUrl("http://LOCALHOST:80/docs?a=1#top")).toBe("http://localhost/docs?a=1#top");
    expect(normalizeComparableUrl("about:blank")).toBe("about:blank");
    expect(normalizeComparableUrl("   ")).toBe("");
  });
});
