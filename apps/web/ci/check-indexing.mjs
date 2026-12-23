// Inspect the production shell before JavaScript runs, including hosted and Nightly builds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.argv[2] ?? resolve(import.meta.dirname, "../dist"));
const read = (path) => readFileSync(resolve(root, path), "utf8");
const html = read("index.html");
const head = html.split("</head>")[0];
assert.match(head, /<meta name="robots" content="noindex, nofollow, nosnippet"/);
assert.match(head, /<meta name="referrer" content="no-referrer"/);
assert.doesNotMatch(head, /<link rel="canonical"|<meta property="og:|<script type="application\/ld\+json"/);
const robots = read("robots.txt");
assert.match(robots, /^User-agent: \*$/m);
assert.deepEqual(robots.match(/^Disallow: .+$/gm), [
  "Disallow: /api/",
  "Disallow: /media-stream/",
  "Disallow: /v1/",
  "Disallow: /push/",
  "Disallow: /hooks/",
]);
const worker = JSON.parse(/^const build = (\{.*\});$/m.exec(read("sw.js"))[1]);
assert.ok(head.includes(`name="ramulus-shell" content="${worker.id}"`));
assert.ok(head.includes(`rel="manifest" href="${worker.manifestPath}"`));
assert.equal(JSON.parse(read(worker.manifestPath.slice(1))).scope, "/");
assert.equal(worker.remote, head.includes('name="ramulus-web-mode" content="remote"'));
console.log(`Verified noindex and PWA entry for ${worker.remote ? "remote" : "same-origin"} Web ${worker.id}`);
