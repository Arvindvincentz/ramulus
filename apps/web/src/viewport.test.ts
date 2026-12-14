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
