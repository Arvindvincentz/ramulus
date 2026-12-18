const surfaces = [
  [/^packages\/workbench-ui\/src\/shell\/UpdateNotice\./, "Update card"],
  [/^packages\/workbench-ui\/src\/workbench\/(markdown-editor\/|FileView\.)/, "Document editor"],
  [/^packages\/workbench-ui\/src\/(destinations\/[Ll]ibrary|styles\/library)/, "Library"],
  [/^packages\/workbench-ui\/src\/(studio\/|styles\/studio)/, "Video Studio"],
  [/^packages\/workbench-ui\/src\/destinations\/computer/, "Computer"],
  [/^packages\/workbench-ui\/src\/(shell\/|styles\/(shell|sidebar|mobile))/, "Shell and navigation"],
  [/^packages\/workbench-ui\/src\/(settings\/|styles\/settings)/, "Settings"],
  [
    /^packages\/workbench-ui\/src\/(?:.*\.(?:tsx|jsx|css|svg|png|webp)|.*(?:hover|drag|swipe|theme|layout|motion).*\.ts)$/,
    "Workbench",
  ],
  [/^apps\/desktop\/src\/(renderer\/|main\/(?:live-capsule|.*overlay|.*\.html|.*\.css))/, "Desktop"],
  [/^apps\/mobile\/(src|ios|android)\//, "Mobile"],
  [/^apps\/web\/(?:.*\.(?:tsx|jsx|html|css|svg|png|webp)|src\/viewport\.ts)$/, "Web"],
  [/^(?:apps\/)?(?:site|website)\//, "Website"],
  [/^packages\/i18n\/src\/catalogs\//, "Localized text"],
];

export function visualSurfaces(files) {
  const result = new Set();
  for (const file of files) {
    if (/(?:^|\/)(?:__tests__|tests?|fixtures|__fixtures__)(?:\/|\.)|\.(?:test|spec|stories|d)\./.test(file)) continue;
    if (!/\.(?:tsx?|jsx?|css|html|svg|png|webp|astro|vue|swift|storyboard|kt|xml)$/.test(file)) continue;
    const surface = surfaces.find(([pattern]) => pattern.test(file));
    if (surface) result.add(surface[1]);
  }
  return [...result].sort();
}

export function coverageGaps(targets, items) {
  if (items.some((item) => item.source === "local")) return [];
  const scenarios = new Set(items.filter((item) => item.source === "ci").map((item) => item.scenario));
  return targets.filter((target) => {
    if (target === "Library") return !scenarios.has("library");
    if (target === "Shell and navigation") return !scenarios.has("shell") && !scenarios.has("navigation");
    return !["Workbench", "Web", "Localized text"].includes(target);
  });
}

const start = "<!-- ramulus-visual:start -->";
const end = "<!-- ramulus-visual:end -->";
const heading = "## Visual changes";
const asset = "https://github\\.com/user-attachments/assets/[a-f\\d]{8}-(?:[a-f\\d]{4}-){3}[a-f\\d]{12}";
const image = new RegExp(`!\\[([^\\]\\n]+)\\]\\((${asset})\\)`, "gi");
const htmlImage = new RegExp(`<img\\b[^>]*\\ssrc=["'](${asset})["'][^>]*>`, "gi");
const video = new RegExp(`^(${asset})$`, "i");
const digestMarker = /^<!-- visual-sha256:([a-f0-9]{64}) -->$/;

function visibleLines(body) {
  let fence = "";
  let comment = false;
  return body.split("\n").map((line) => {
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().replaceAll(fence[0], "")) fence = "";
      return "";
    }
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!comment && delimiter) {
      fence = delimiter[1];
      return "";
    }
    if (comment || line.includes("<!--")) {
      comment = line.lastIndexOf("<!--") > line.lastIndexOf("-->");
      return "";
    }
    return /^(?: {4}|\t|>)/.test(line) ? "" : line.trim();
  });
}

function section(body) {
  const lines = body.split("\n");
  const visible = visibleLines(body);
  const headings = visible.flatMap((line, index) => (line === heading ? [index] : []));
  const first = lines.indexOf(start);
  const last = lines.indexOf(end);
  const managed = first !== -1 || last !== -1;
  if (
    headings.length > 1 ||
    (managed &&
      (first < 0 ||
        last <= first ||
        lines.lastIndexOf(start) !== first ||
        lines.lastIndexOf(end) !== last ||
        headings[0] !== first + 1 ||
        visible.slice(first + 2, last).some((line) => /^#{1,2} /.test(line))))
  )
    throw new Error("Ambiguous Visual changes section. Repair its heading or markers before continuing.");
  const from = headings[0];
  const next = visible.findIndex((line, index) => index > from && /^#{1,2} /.test(line));
  const until = managed ? last : next < 0 ? lines.length : next;
  return {
    lines,
    visible,
    first,
    last,
    managed,
    from,
    content: from === undefined ? visible : visible.slice(from + 1, until),
    raw: managed ? lines.slice(first + 2, last) : [],
  };
}

function attachments(line) {
  if (line.includes("`") || line.includes("\\![") || line.includes("\\<")) return [];
  if (video.test(line)) return [line];
  const urls = [];
  for (const match of line.matchAll(image)) if (match[1].trim()) urls.push(match[2]);
  for (const html of line.matchAll(htmlImage))
    if (/\salt=["'][^"']*[^"'\s][^"']*["']/i.test(html[0])) urls.push(html[1]);
  return urls;
}

export function uploaded(body) {
  const { raw } = section(body);
  const urls = new Map();
  for (const [index, line] of raw.entries()) {
    const hash = digestMarker.exec(line)?.[1];
    if (!hash) continue;
    const matches = attachments(raw[index + 2] ?? "");
    if (matches.length === 1) urls.set(hash, matches[0]);
  }
  return urls;
}

export function visualBody(body, head, items) {
  const { lines, visible, managed, first, last, from } = section(body);
  if (!managed && from !== undefined)
    throw new Error("Preserve the manual Visual changes section. Add markers to manage it.");
  const block = [start, heading, ""];
  for (const { hash, file, caption, url, revision, source } of items) {
    const clip = file.endsWith(".mp4");
    block.push(caption, "");
    if (revision) block.push(`<!-- visual-source:${source}:${revision} -->`);
    block.push(
      `<!-- visual-sha256:${hash} -->`,
      "",
      clip && url ? url : `![${clip ? "" : caption}](${url ?? `./${file}`})`,
      "",
    );
  }
  block.push(`Reviewed at \`${head}\``, end);
  if (managed) lines.splice(first, last - first + 1, ...block);
  else {
    const summary = visible.indexOf("## Summary");
    const next = visible.findIndex((line, index) => index > summary && /^#{1,2} /.test(line));
    const at = summary < 0 ? 0 : next < 0 ? lines.length : next;
    lines.splice(at, 0, ...(at && lines[at - 1] ? [""] : []), ...block, "");
  }
  return lines.join("\n");
}

export function inspectVisuals(body, head, files, draft) {
  const targets = visualSurfaces(files);
  const { content, raw, from } = section(body);
  const media = content.flatMap(attachments);
  const expected = raw.filter((line) => digestMarker.test(line)).length;
  const reviewed =
    content.includes(`Reviewed at \`${head}\``) ||
    (from === undefined &&
      content.some((line) => line.startsWith(`Tested revision \`${head}\``) || line === `| PR head | \`${head}\` |`));
  const exempt = from !== undefined && content.some((line) => /^No visible change — [^<>\s][^<>]{7,}$/.test(line));
  const pending = (reason) => ({ targets, status: draft ? "pending" : "missing", reason });
  if (!targets.length && !expected && !media.length && !exempt) return { targets, status: "unaffected" };
  if (!media.length && !exempt) return pending("Attach the changed state or explain why there is no visible change.");
  if (expected && (uploaded(body).size !== expected || media.length !== expected))
    return pending("Some selected attachments are missing. Reconcile the PR before retrying.");
  if (
    content.some((line) => video.test(line)) &&
    !content.some((line) => line && !video.test(line) && !line.startsWith("Reviewed at "))
  )
    return pending("Describe the recorded interaction.");
  if (!reviewed) return pending("Review the visuals or exemption again and record the current head.");
  return { targets, status: media.length ? "attached" : "exempt", attachments: media.length };
}
