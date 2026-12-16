import { describe, expect, it } from "vitest";
import {
  checkGenuiCompleteness,
  extractCompleteCssPrefix,
  extractGenuiDirectives,
  extractGenuiFences,
  formatGenuiDirective,
  GenuiPublishInput,
  GenuiSurfaceMeta,
  inferGenuiTitleFromHtml,
  isAbsoluteLocalPath,
  isGenuiFenceLang,
  isGenuiHtmlWithinLimit,
  isIncompleteGenuiDirectiveLine,
  lintGenuiHtml,
  MAX_GENUI_HTML_BYTES,
  MAX_GENUI_PER_MESSAGE,
  normalizeLocalFileUri,
  parseGenuiDirectiveLine,
  parseGenuiFenceHeader,
  stabilizeStreamingHtml,
  stabilizeStreamingSvg,
  stripGenuiHtmlToText,
} from "./genui.ts";
import { degradeRamulusMarkup } from "./identifiers.ts";

describe("ramulus-genui core contracts & directive parser", () => {
  it("validates GenuiPublishInput defaults, deduplicates all 6 offline libs, and enforces HTML byte ceiling", () => {
    const parsed = GenuiPublishInput.parse({
      title: "  Latency comparison  ",
      html: "<div>Hello</div>",
      libs: ["chart", "d3", "katex", "marked", "react", "three", "chart"],
    });
    expect(parsed.title).toBe("Latency comparison");
    expect(parsed.kind).toBe("custom");
    expect(parsed.libs).toEqual(["chart", "d3", "katex", "marked", "react", "three"]);
    expect(() =>
      GenuiPublishInput.parse({ title: "Bad lib", html: "<div>x</div>", libs: ["unknown-cdn" as never] }),
    ).toThrow();

    const oversized = "a".repeat(MAX_GENUI_HTML_BYTES + 1);
    expect(() => GenuiPublishInput.parse({ title: "Too big", html: oversized })).toThrow();
  });

  it("formats and round-trips standalone ::genui{...} directives safely", () => {
    const line = formatGenuiDirective("gen_01abc", 'Q4 "Latency" \\ Overview');
    expect(line).toBe('::genui{id="gen_01abc" title="Q4 \\"Latency\\" \\\\ Overview"}');
    expect(parseGenuiDirectiveLine(line)).toEqual({
      id: "gen_01abc",
      title: 'Q4 "Latency" \\ Overview',
    });

    expect(parseGenuiDirectiveLine("  ::genui{id=\"host1~gen_42\" height=320 title='Metrics'}  ")).toEqual({
      id: "host1~gen_42",
      title: "Metrics",
      height: 320,
    });

    expect(parseGenuiDirectiveLine('::genui{id="../bad"}')).toBeNull();
    expect(parseGenuiDirectiveLine('prefix ::genui{id="gen_01abc"}')).toBeNull();
    expect(parseGenuiDirectiveLine('::genui{title="missing id"}')).toBeNull();
  });

  it("detects incomplete streaming directive prefixes and ignores directives inside code fences", () => {
    expect(isIncompleteGenuiDirectiveLine(":")).toBe(true);
    expect(isIncompleteGenuiDirectiveLine("::ge")).toBe(true);
    expect(isIncompleteGenuiDirectiveLine('::genui{id="gen_1')).toBe(true);
    expect(isIncompleteGenuiDirectiveLine('::genui{id="gen_1"}')).toBe(false);
    expect(isIncompleteGenuiDirectiveLine("Normal prose")).toBe(false);

    const md = [
      "Intro",
      "",
      "```md",
      '::genui{id="gen_inside_fence" title="Ignored"}',
      "```",
      "",
      ...Array.from({ length: MAX_GENUI_PER_MESSAGE + 2 }, (_, i) => `::genui{id="gen_00${i}" title="Card ${i}"}`),
    ].join("\n");

    const extracted = extractGenuiDirectives(md);
    expect(extracted).toHaveLength(MAX_GENUI_PER_MESSAGE);
    expect(extracted[0]?.id).toBe("gen_000");
    expect(extracted.some((d) => d.id === "gen_inside_fence")).toBe(false);
  });

  it("parses fenced ```genui info headers, infers HTML titles, and enforces size limits", () => {
    expect(isGenuiFenceLang("genui")).toBe(true);
    expect(isGenuiFenceLang('genui title="Latency" kind=chart libs=chart,katex height=340')).toBe(true);
    expect(isGenuiFenceLang("ramulus-genui:diagram Architecture Overview")).toBe(true);
    expect(isGenuiFenceLang("html")).toBe(false);
    expect(isGenuiFenceLang("genui-example")).toBe(false);

    expect(
      parseGenuiFenceHeader('genui title="Latency & Throughput" kind=chart libs=chart,d3,unknown height=360'),
    ).toEqual({
      title: "Latency & Throughput",
      kind: "chart",
      libs: ["chart", "d3"],
      height: 360,
    });
    expect(parseGenuiFenceHeader("genui:diagram Architecture Overview")).toEqual({
      title: "Architecture Overview",
      kind: "diagram",
      libs: [],
    });
    expect(parseGenuiFenceHeader("ramulus-genui")).toEqual({
      kind: "custom",
      libs: [],
    });
    expect(parseGenuiFenceHeader("html")).toBeNull();

    expect(
      inferGenuiTitleFromHtml(
        '<script>const x = "<h1>Ignore</h1>";</script><div class="rm-card"><div class="rm-title">Q4 &amp; Forecast</div></div>',
      ),
    ).toBe("Q4 & Forecast");
    expect(inferGenuiTitleFromHtml("<h1>Latency Matrix</h1>")).toBe("Latency Matrix");
    expect(inferGenuiTitleFromHtml("<div>plain</div>")).toBeNull();
    expect(isGenuiHtmlWithinLimit("<div>ok</div>")).toBe(true);
    expect(isGenuiHtmlWithinLimit("a".repeat(MAX_GENUI_HTML_BYTES + 1))).toBe(false);
  });

  it("extracts inline ```genui fences with summary + visible text and preserves summary during markup degradation", () => {
    const md = [
      "Overview:",
      "",
      '```genui title="Region P95" summary="US 42ms vs EU 68ms" kind=chart libs=chart',
      '<style>.x{color:red}</style><div class="rm-card"><h2>Region P95</h2><p>US 42ms · EU 68ms</p></div><script>console.log("hidden")</script>',
      "```",
    ].join("\n");

    const fences = extractGenuiFences(md);
    expect(fences).toHaveLength(1);
    expect(fences[0]?.title).toBe("Region P95");
    expect(fences[0]?.summary).toBe("US 42ms vs EU 68ms");
    expect(fences[0]?.kind).toBe("chart");
    expect(fences[0]?.libs).toEqual(["chart"]);
    expect(fences[0]?.plainText).toBe("Region P95 US 42ms · EU 68ms");
    expect(stripGenuiHtmlToText("<script>x()</script><p>Hello &amp; world</p>")).toBe("Hello & world");

    expect(degradeRamulusMarkup(md, "rich-markdown")).toContain("> **Region P95** — US 42ms vs EU 68ms");
    expect(degradeRamulusMarkup(md, "plain")).toContain("[Visual: Region P95 — US 42ms vs EU 68ms]");
    expect(degradeRamulusMarkup(md, "speech")).toContain("Region P95：US 42ms vs EU 68ms");
  });

  it("lints relative paths, raw local media src, file:// URIs, blocked local fetches, and local links cleanly", () => {
    expect(normalizeLocalFileUri("file:///Users/demo/my%20shot.png")).toBe("/Users/demo/my shot.png");
    expect(normalizeLocalFileUri("file://localhost/tmp/a.png")).toBe("/tmp/a.png");
    expect(normalizeLocalFileUri("file:///C:/Shots/a.png")).toBe("C:/Shots/a.png");
    expect(normalizeLocalFileUri("/abs/path.png")).toBe("/abs/path.png");

    expect(isAbsoluteLocalPath("/abs/shot.png")).toBe(true);
    expect(isAbsoluteLocalPath("C:/Shots/a.png")).toBe(true);
    expect(isAbsoluteLocalPath("C:\\Shots\\a.png")).toBe(true);
    expect(isAbsoluteLocalPath("./shot.png")).toBe(false);
    expect(isAbsoluteLocalPath("shots/a.png")).toBe(false);
    expect(isAbsoluteLocalPath("//cdn.example.com/a.png")).toBe(false);

    // Clean card with exact absolute media path + clean workspace-root code path emits zero issues
    const clean = lintGenuiHtml(
      [
        '<div class="rm-card" data-rm-showcase>',
        '  <div class="rm-title">Acceptance</div>',
        '  <figure data-rm-shot data-src="/Volumes/Data/verify/desktop.png" data-file="packages/core/src/genui.ts">',
        "    <figcaption>Desktop Light</figcaption>",
        "  </figure>",
        '  <div data-rm-code data-path="packages/core/src/genui.ts" data-lines="1-20"></div>',
        '  <img src="data:image/png;base64,iVBORw0KGgo=" alt="inline" />',
        '  <a href="#details">Jump</a>',
        "</div>",
      ].join("\n"),
    );
    expect(clean.errors).toEqual([]);
    expect(clean.warnings).toEqual([]);
    expect(clean.localMediaRefs).toEqual(["/Volumes/Data/verify/desktop.png"]);

    // Problematic card hits every path diagnostic accurately
    const bad = lintGenuiHtml(
      [
        '<link rel="stylesheet" href="./card.css">',
        '<script src="./helper.js"></script>',
        '<div class="rm-card">',
        '  <img src="./local-shot.png" alt="bad raw img" />',
        '  <img data-rm-img="shots/rel.png" />',
        '  <figure data-rm-shot data-src="file:///tmp/shot.png"></figure>',
        '  <video data-rm-video data-src="/tmp/clip.mp4"></video>',
        '  <div data-rm-code data-path="../other/file.ts"></div>',
        '  <a href="./README.md">Docs</a>',
        "</div>",
        '<script>fetch("./metrics.json"); window.ramulus.loadImage("./lazy.png");</script>',
      ].join("\n"),
    );
    const errCodes = bad.errors.map((e) => e.code);
    const warnCodes = bad.warnings.map((w) => w.code);
    expect(errCodes).toContain("raw_local_media_src");
    expect(errCodes).toContain("local_script_or_stylesheet_src");
    expect(warnCodes).toContain("relative_fetch_blocked");
    expect(warnCodes).toContain("raw_local_href");
    expect(warnCodes).toContain("empty_media_attr_with_data_src");
    expect(warnCodes).toContain("file_uri_media_path");
    expect(warnCodes).toContain("relative_media_path");
    expect(warnCodes).toContain("relative_code_traversal");
    expect(bad.localMediaRefs).toEqual(["shots/rel.png", "file:///tmp/shot.png", "/tmp/clip.mp4", "./lazy.png"]);

    // GenuiSurfaceMeta accepts optional warnings array
    const meta = GenuiSurfaceMeta.parse({
      id: "gen-1234",
      ownerKind: "agent",
      ownerId: "a-1",
      workspaceId: "w-1",
      turnId: null,
      title: "Test",
      summary: null,
      kind: "card",
      libs: [],
      heightHint: null,
      sha256: "a".repeat(64),
      sizeBytes: 32,
      createdAt: 1,
      ref: '::genui{id="gen-1234" title="Test"}',
      warnings: ["[relative_media_path] Relative media path detected"],
    });
    expect(meta.warnings).toHaveLength(1);
  });

  it("stabilizes streaming HTML/CSS/SVG prefixes safely without leaking scripts, half-tags, or partial CSS", () => {
    // Partial CSS rules inside unclosed <style> trim cleanly at the last balanced `}`
    expect(extractCompleteCssPrefix(`.a { color: red; } @media (max-width: 600px) { .a { color: blue; }`)).toBe(
      `.a { color: red; }`,
    );
    expect(extractCompleteCssPrefix(`.a { color: red; } .b { padding: 12px; } .c { mar`)).toBe(
      `.a { color: red; } .b { padding: 12px; }`,
    );

    // Pure empty mount container + streaming script does not claim renderable content yet
    const reactOnly = stabilizeStreamingHtml(
      `<div id="app"></div><script type="text/babel">function App(){ return <div`,
    );
    expect(reactOnly.hasScripts).toBe(true);
    expect(reactOnly.insideScript).toBe(true);
    expect(reactOnly.hasRenderableContent).toBe(false);
    expect(reactOnly.bodyHtml).not.toContain("<script");
    expect(reactOnly.bodyHtml).not.toContain("function App");

    // Partial HTML card strips inline handlers, trims partial trailing tag/entity, marks open containers, and balances tags
    const mid = stabilizeStreamingHtml(
      `<style>.x{gap:8px}.y{col</style><div class="rm-card" onclick="boom()"><div class="rm-title">Compare &amp; Pick</div><div data-rm-mermaid>flowchart TD\nA --> B<div class="half`,
    );
    expect(mid.styles).toContain(".x{gap:8px}");
    expect(mid.hasRenderableContent).toBe(true);
    expect(mid.truncatedTag).toBe(true);
    expect(mid.bodyHtml).not.toContain("onclick");
    expect(mid.bodyHtml).not.toContain('class="half');
    expect(mid.bodyHtml).toContain('data-rm-mermaid data-rm-stream-open="1"');
    expect(mid.bodyHtml).toContain('class="rm-card" data-rm-stream-open="1"');
    expect(mid.bodyHtml.endsWith("</div></div>")).toBe(true);

    // Partial SVG waits for <defs> to close before painting incomplete defs, then streams shapes cleanly
    expect(stabilizeStreamingSvg(`<svg viewBox="0 0 100 100"><defs><linearGradient id="g">`)).toBeNull();
    const midSvg = stabilizeStreamingSvg(
      `<svg viewBox="0 0 100 100"><defs><linearGradient id="g"></linearGradient></defs><g><circle cx="20" cy="20" r="10"/><rect x="40" y="`,
    );
    expect(midSvg).not.toBeNull();
    expect(midSvg).toContain('<circle cx="20" cy="20" r="10" />');
    expect(midSvg).not.toContain('<rect x="40"');
    expect(midSvg?.endsWith("</g></svg>")).toBe(true);

    // Every arbitrary byte prefix of a rich GenUI document stays script-free and never leaks partial tags
    const fullDoc = [
      `<style>.k{display:grid;gap:8px}</style>`,
      `<div class="rm-card">`,
      `  <div class="rm-title" title="A > B">Latency &amp; Throughput</div>`,
      `  <div data-rm-mermaid>flowchart LR\nA["Start"] --> B["End"]</div>`,
      `  <canvas id="c" height="180"></canvas>`,
      `  <a href="javascript:alert(1)" onclick="bad()">Ignore</a>`,
      `</div>`,
      `<script>window.ramulus.chart("c", { type: "bar", data: { labels: ["A"], datasets: [{ data: [1] }] } });</script>`,
    ].join("\n");
    for (let cut = 1; cut <= fullDoc.length; cut += 7) {
      const res = stabilizeStreamingHtml(fullDoc.slice(0, cut));
      expect(res.bodyHtml).not.toMatch(/<script\b/i);
      expect(res.bodyHtml).not.toMatch(/\bonclick\s*=/i);
      expect(res.bodyHtml).not.toMatch(/javascript:/i);
      // Every prefix must never end with an unclosed `<tag` or unclosed comment
      expect(res.bodyHtml).not.toMatch(/<[A-Za-z][^>]*$/);
      expect(res.bodyHtml).not.toContain("<!--");
      // Re-stabilizing already stabilized output must be completely idempotent with zero open tags left
      const recheck = stabilizeStreamingHtml(res.bodyHtml, { markOpenWidgets: false });
      expect(recheck.truncatedTag).toBe(false);
      expect(recheck.openTags).toEqual([]);
    }
  });

  it("validates structural completeness accurately across complete, truncated, and script-bearing payloads", () => {
    const clean = [
      `<style>.row{display:flex}</style>`,
      `<div class="rm-card"><p>Valid HTML5 paragraph without explicit close`,
      `<div class="row"><span>A</span></div></div>`,
      `<script>const re = /\\{test\\}/g; const x = 10 / 2; const s = \`ok \${x + 1}\`;</script>`,
    ].join("\n");
    expect(checkGenuiCompleteness(clean, { fenceClosed: true })).toEqual({
      complete: true,
      issues: [],
      unclosedTags: [],
    });

    // Unclosed fence + truncated tag + unclosed script
    const cut = checkGenuiCompleteness(
      `<div class="rm-card"><div class="rm-title">Title</div><script>const a = [1, 2`,
      {
        fenceClosed: false,
      },
    );
    expect(cut.complete).toBe(false);
    expect(cut.issues.map((i) => i.code)).toContain("unclosed_fence");
    expect(cut.issues.map((i) => i.code)).toContain("unclosed_script");
    expect(cut.issues.map((i) => i.code)).toContain("unbalanced_tags");

    // Closed script tag whose JS body was truncated
    const badScript = checkGenuiCompleteness(
      `<div>Ok</div><script>function init() { const x = "unterminated;</script>`,
      {
        fenceClosed: true,
      },
    );
    expect(badScript.complete).toBe(false);
    expect(badScript.issues.map((i) => i.code)).toContain("unbalanced_script_syntax");

    // Pure SVG missing </svg>
    const cutSvg = checkGenuiCompleteness(`<svg viewBox="0 0 80 40"><circle cx="20" cy="20" r="10"/>`, {
      fenceClosed: true,
      isSvg: true,
    });
    expect(cutSvg.complete).toBe(false);
    expect(cutSvg.issues.map((i) => i.code)).toContain("unclosed_svg");

    // React/JSX with apostrophes and globs passes when fence is closed, fails when fence is unclosed
    const jsx = `export default function App() { const glob = "src/*"; return <div>Don't panic: {glob}</div>; }`;
    expect(checkGenuiCompleteness(jsx, { fenceClosed: true, isReact: true }).complete).toBe(true);
    expect(checkGenuiCompleteness(jsx, { fenceClosed: false, isReact: true }).complete).toBe(false);
  });

  it("warns when window.ramulus.icon() SVG HTML string is passed to DOM Node or text APIs", () => {
    const direct = `<div class="rm-card"><i id="x"></i></div><script>document.getElementById("x").replaceWith(window.ramulus.icon("check", { size: 14 }));</script>`;
    expect(lintGenuiHtml(direct).warnings.map((w) => w.code)).toContain("icon_string_as_dom_node");

    const bound = `<div class="rm-card"><i id="x"></i></div><script>const svg = window.ramulus.icon("check", { size: 14 }); if (svg) el.replaceWith(svg);</script>`;
    expect(lintGenuiHtml(bound).warnings.map((w) => w.code)).toContain("icon_string_as_dom_node");

    const textAssign = `<div class="rm-card"><span id="x"></span></div><script>el.textContent = ramulus.icon("spark");</script>`;
    expect(lintGenuiHtml(textAssign).warnings.map((w) => w.code)).toContain("icon_string_as_dom_node");

    // Proper innerHTML / outerHTML / template interpolation produces zero icon warnings
    const good = `<div class="rm-card"><i id="x"></i></div><script>const svg = window.ramulus.icon("check", { size: 14 }); el.innerHTML = svg; box.innerHTML = '<span>' + ramulus.icon("spark") + '</span>';</script>`;
    expect(lintGenuiHtml(good).warnings.map((w) => w.code)).not.toContain("icon_string_as_dom_node");
  });

  it("avoids double-unescaping entities, strips nested comments, and handles spaced script end tags", () => {
    expect(inferGenuiTitleFromHtml("<title>A &amp;lt; B</title>")).toBe("A &lt; B");
    expect(stripGenuiHtmlToText("<!<!-- inner -->--><div>Visible &amp;gt; text</div>")).toBe("Visible &gt; text");
    const spacedEnd = `<div class="rm-card"><i id="x"></i></div><script>el.textContent = ramulus.icon("spark");</script foo>`;
    expect(lintGenuiHtml(spacedEnd).warnings.map((w) => w.code)).toContain("icon_string_as_dom_node");
  });
});
