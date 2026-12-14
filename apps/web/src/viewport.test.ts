// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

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
