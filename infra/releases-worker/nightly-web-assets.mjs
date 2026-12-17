export const hostedNightlyOrigin = "https://nightly.ramulus.app";
export const webRequired = [
  "index.html", "sw.js", "manifest-nightly.webmanifest", "favicon.ico", "favicon.svg", "apple-touch-icon.png",
  "icon-192.png", "icon-512.png", "icon-maskable-192.png", "icon-maskable-512.png",
  "icon-monochrome-192.png", "icon-monochrome-512.png", "legal/LICENSE", "legal/computer-LICENSE.md",
  "legal/THIRD_PARTY_NOTICES.md", "legal/TRADEMARKS.md", "legal/dependencies.txt",
];
const types = {
  js: "text/javascript; charset=utf-8", mjs:"text/javascript; charset=utf-8", css:"text/css; charset=utf-8",
  webmanifest:"application/manifest+json", png:"image/png", svg:"image/svg+xml", ico:"image/x-icon",
  wasm:"application/wasm", ttf:"font/ttf", woff2:"font/woff2", woff:"font/woff", bcmap:"application/octet-stream",
  pfb:"application/octet-stream", webp:"image/webp", gif:"image/gif", jpg:"image/jpeg", json:"application/json",
  mp3:"audio/mpeg", wav:"audio/wav", ogg:"audio/ogg", avif:"image/avif", txt:"text/plain; charset=utf-8",
};
export function webContentType(name) {
  if (name === "index.html") return "text/html; charset=utf-8";
  if (name.startsWith("legal/")) return "text/plain; charset=utf-8";
  const ext = name.split(".").at(-1);
  return Object.hasOwn(types, ext) ? types[ext] : null;
}
