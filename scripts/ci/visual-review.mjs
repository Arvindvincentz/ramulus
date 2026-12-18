// Compare reviewed captures only. Byte changes flag a review, never auto-update a baseline.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const sizes = [
  [1440, 900, "wide"],
  [1180, 820, "wide"],
  [1024, 640, "medium-dock"],
  [860, 640, "medium-dock"],
  [820, 1180, "medium-sheet"],
  [390, 844, "mobile"],
  [844, 390, "mobile"],
];
export const themes = [
  ["light", "en"],
  ["dark", "zh-CN"],
];
export function indexVisuals(dir, scenario) {
  const data = JSON.parse(readFileSync(join(dir, "visual.json"), "utf8"));
  if (!data.ok || data.version !== 1 || data.scenario !== scenario || !["all", "library", "shell"].includes(scenario))
    throw new Error("Mismatched visual report");
  const files = new Map();
  for (const name of scenario === "all" ? ["shell", "library"] : [scenario]) {
    for (const [width, height, tier] of sizes)
      for (const [appearance, locale] of themes) {
        const file = `${[name, `${width}x${height}`, appearance, locale].join("-")}.png`;
        const shot = data.shots.find((s) => s.file === file);
        const path = join(dir, file);
        if (!shot?.valid || shot.state?.tier !== tier || !lstatSync(path).isFile())
          throw new Error(`Missing visual check ${file}`);
        const bytes = readFileSync(path);
        if (
          bytes.length < 1024 ||
          bytes.toString("ascii", 1, 4) !== "PNG" ||
          createHash("sha256").update(bytes).digest("hex") !== shot.sha256
        )
          throw new Error(`Damaged capture ${file}`);
        files.set(file, shot.sha256);
      }
  }
  if (files.size !== data.shots.length) throw new Error("Unexpected visual entries");
  return files;
}

export function compareVisuals(current, baseline, scenario, root) {
  const before = indexVisuals(baseline, scenario);
  const after = indexVisuals(current, scenario);
  const changed = [...after.keys()].filter((k) => after.get(k) !== before.get(k));
  const panels = changed.map((file) => {
    const image = (dir) => `data:image/png;base64,${readFileSync(join(dir, file)).toString("base64")}`;
    return `<section><h2>${file}</h2><div><img alt="Baseline" src="${image(baseline)}"><img alt="Current" src="${image(current)}"></div></section>`;
  });
  const html = `<!doctype html><meta charset="utf-8"><title>Visual review</title><style>body{font:16px system-ui;margin:2rem;color-scheme:light dark}div{display:flex;gap:1%}img{width:49%;object-fit:contain}section{margin-block:3rem}</style><h1>Baseline and current captures</h1><p>${changed.length} changed. Review each image before accepting.</p>${panels.join("")}`;
  writeFileSync(join(root, "comparison.html"), html);
  return { changed, total: after.size, review: "pending" };
}
