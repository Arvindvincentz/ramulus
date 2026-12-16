// SSRF-hardened web_search (Tavily / Brave / Exa / SearXNG / zero-key DuckDuckGo fallback)
// and fetch_url (redirect-checked, HTML-to-Markdown readable extraction).
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, isIPv4, isIPv6 } from "node:net";

const MAX_SEARCH_RESULTS = 8;
const DEFAULT_SEARCH_RESULTS = 6;
const SEARCH_TIMEOUT_MS = 12_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const MAX_RAW_FETCH_BYTES = 512 * 1024;
const MAX_FETCH_OUTPUT_CHARS = 32 * 1024;
const USER_AGENT = "Mozilla/5.0 (compatible; RamulusEngine/1.0; +https://ramulus.dev)";

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface WebToolOptions {
  env?: NodeJS.ProcessEnv | undefined;
  signal: AbortSignal;
  fetch?: typeof globalThis.fetch | undefined;
  lookup?: DnsLookupFn | undefined;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string | undefined;
}

export interface WebSearchResponse {
  provider: "tavily" | "brave" | "exa" | "searxng" | "duckduckgo";
  query: string;
  results: WebSearchResultItem[];
  /** Present when an earlier configured search provider failed and execution fell back to a secondary provider. */
  fallbackNote?: string | undefined;
}

export interface FetchUrlResult {
  url: string;
  status: number;
  contentType: string;
  title?: string | undefined;
  text: string;
  truncated: boolean;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  const [a, b, c, d] = nums;
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return [a, b, c, d];
}

function expandIpv6Groups(rawIp: string): number[] | null {
  const noZone = rawIp.split("%")[0]?.trim().toLowerCase() ?? "";
  if (!noZone) return null;

  let ip = noZone;
  // Convert embedded trailing IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups.
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleParts = ip.split("::");
  if (doubleParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (doubleParts.length === 1) {
    const groups = parseSide(doubleParts[0] ?? "");
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleParts[0] ?? "");
  const right = parseSide(doubleParts[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(g6: number, g7: number): string {
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
}

/**
 * Returns `true` if `ip` belongs to loopback, RFC1918, link-local / cloud metadata,
 * CGNAT, ULA, unspecified (`0.0.0.0/8`, `::`), or multicast/reserved ranges.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned =
    ip
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  if (!cleaned) return true;

  if (isIPv4(cleaned)) {
    const octets = parseIpv4Octets(cleaned);
    if (!octets) return true;
    const [a, b] = octets;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
    if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
    return false;
  }

  if (isIPv6(cleaned)) {
    const groups = expandIpv6Groups(cleaned);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
    // :: (unspecified) and ::1 (loopback)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
      // Deprecated IPv4-compatible ::w.x.y.z
      if (g6 !== 0 || g7 > 1) return isPrivateOrReservedIp(groupsToIpv4(g6, g7));
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPrivateOrReservedIp(groupsToIpv4(g6, g7));
    }
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIp(groupsToIpv4(g6, g7));
    }
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
    if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 (site-local)
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
    return false;
  }

  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    host === "metadata" ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  return false;
}

/**
 * Validate a URL against strict SSRF rules: only `http:` / `https:`, non-local hostnames,
 * non-private IP literals, and DNS-resolved IP verification via `dns.lookup(..., { all: true })`.
 */
export async function assertSafeFetchUrl(rawUrl: string, lookupFn: DnsLookupFn = dnsLookup): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked URL protocol "${parsed.protocol}": only http: and https: are allowed.`);
  }

  const bareHost = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (isBlockedHostname(bareHost)) {
    throw new Error(`Blocked internal/local hostname: ${parsed.hostname}`);
  }

  if (isIP(bareHost) !== 0) {
    if (isPrivateOrReservedIp(bareHost)) {
      throw new Error(`Blocked private or reserved IP address: ${bareHost}`);
    }
    return parsed;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupFn(bareHost, { all: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to resolve host "${bareHost}": ${msg}`);
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`Host "${bareHost}" did not resolve to any IP address.`);
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error(`Blocked host "${bareHost}" resolving to private or reserved IP: ${entry.address}`);
    }
  }

  return parsed;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function resolveHref(href: string, baseUrl?: string): string | null {
  const cleaned = decodeHtmlEntities(href).trim();
  if (!cleaned || cleaned.startsWith("#") || /^(javascript|data|vbscript):/i.test(cleaned)) {
    return null;
  }
  if (!baseUrl) return cleaned;
  try {
    return new URL(cleaned, baseUrl).toString();
  } catch {
    return cleaned;
  }
}

/**
 * Convert HTML into readable Markdown / plain text, stripping `<script>`, `<style>`,
 * `<noscript>`, `<svg>`, `<nav>`, and comments while preserving headings, links,
 * lists, code blocks, and paragraphs.
 */
function stripHtmlComments(input: string): string {
  let out = input;
  let searchFrom = 0;
  while (true) {
    const idx = out.indexOf("<!--", searchFrom);
    if (idx === -1) break;
    const end = out.indexOf("-->", idx + 4);
    if (end === -1) break;
    out = out.slice(0, idx) + out.slice(end + 3);
    searchFrom = Math.max(0, idx - 3);
  }
  return out;
}

function stripRepeated(input: string, pattern: RegExp, replacement = ""): string {
  let out = input;
  let prev: string;
  do {
    prev = out;
    out = out.replace(pattern, replacement);
  } while (out !== prev);
  return out;
}

export function htmlToReadableMarkdown(html: string, baseUrl?: string): { title?: string | undefined; text: string } {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? stripTags(titleMatch[1]) : undefined;

  let body = stripRepeated(
    stripHtmlComments(html),
    /<(script|style|noscript|svg|nav|template)\b[^>]*>[\s\S]*?<\/\1[^>]*>/gi,
    "\n",
  );

  const mainMatch = body.match(/<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i);
  if (mainMatch?.[2] && stripTags(mainMatch[2]).length >= 80) {
    body = mainMatch[2];
  } else {
    const bodyMatch = body.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch?.[1]) body = bodyMatch[1];
  }

  // Code blocks first so inner spacing is preserved cleanly.
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const code = decodeHtmlEntities(stripRepeated(inner, /<[^<>]+>/g)).trim();
    return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "\n";
  });

  // Inline code
  body = body.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const code = stripTags(inner);
    return code ? `\`${code}\`` : "";
  });

  // Headings h1..h6
  body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
    const heading = stripTags(inner);
    if (!heading) return "\n";
    return `\n\n${"#".repeat(Number(level))} ${heading}\n\n`;
  });

  // Links
  body = body.replace(
    /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, dq: string | undefined, sq: string | undefined, uq: string | undefined, inner: string) => {
      const label = stripTags(inner);
      if (!label) return "";
      const resolved = resolveHref(dq ?? sq ?? uq ?? "", baseUrl);
      return resolved ? `[${label}](${resolved})` : label;
    },
  );

  // List items & block elements
  body = body.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
    const item = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    return item ? `\n- ${item}` : "";
  });

  body = stripRepeated(
    body
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<hr\s*\/?>/gi, "\n\n---\n\n")
      .replace(/<\/(p|div|section|header|blockquote|tr|ul|ol|table|dl|dt|dd)>/gi, "\n\n")
      .replace(/<(p|div|section|blockquote|tr|ul|ol|table)\b[^>]*>/gi, "\n")
      .replace(/<\/(td|th)>/gi, " | "),
    /<[^<>]+>/g,
  );

  const decoded = decodeHtmlEntities(body);
  const lines = decoded.split(/\r?\n/).map((line) => line.replace(/[ \t]+/g, " ").trimEnd());

  const collapsed = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { ...(title ? { title } : {}), text: collapsed };
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; bytesTruncated: boolean }> {
  if (!res.body) {
    const full = await res.text();
    return { text: full, bytesTruncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let bytesTruncated = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        bytesTruncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return { text: combined.toString("utf8"), bytesTruncated };
}

/**
 * Fetch a remote HTTP/HTTPS URL safely with SSRF checks on the initial URL and every
 * redirect target, HTML-to-Markdown conversion, 15s timeout, and 32 KB output cap.
 */
export async function fetchUrlSafely(rawUrl: string, options: WebToolOptions): Promise<FetchUrlResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const lookupFn = options.lookup ?? dnsLookup;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);

  let currentUrl = (await assertSafeFetchUrl(rawUrl, lookupFn)).toString();
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
      },
      signal,
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) {
        response = res;
        break;
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Too many redirects (exceeded ${MAX_REDIRECTS}) while fetching ${rawUrl}`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = (await assertSafeFetchUrl(nextUrl, lookupFn)).toString();
      continue;
    }

    response = res;
    break;
  }

  if (!response) {
    throw new Error(`Failed to fetch URL: ${rawUrl}`);
  }

  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || "text/plain";
  if (!response.ok) {
    const snippet = (await response.text().catch(() => "")).trim().slice(0, 400);
    throw new Error(`HTTP ${response.status} fetching ${currentUrl}${snippet ? `: ${snippet}` : ""}`);
  }

  const isHtml = contentType.includes("html") || contentType.includes("xhtml");
  const isTextLike =
    isHtml ||
    contentType.startsWith("text/") ||
    contentType.includes("json") ||
    contentType.includes("xml") ||
    contentType.includes("javascript") ||
    contentType.includes("yaml");

  if (!isTextLike) {
    await response.body?.cancel().catch(() => undefined);
    const len = response.headers.get("content-length");
    return {
      url: currentUrl,
      status: response.status,
      contentType,
      text: `[Binary response (${contentType}${len ? `, ${len} bytes` : ""}) — not rendered as text.]`,
      truncated: false,
    };
  }

  const { text: rawText, bytesTruncated } = await readResponseTextBounded(response, MAX_RAW_FETCH_BYTES);
  let title: string | undefined;
  let rendered = rawText;

  if (isHtml) {
    const converted = htmlToReadableMarkdown(rawText, currentUrl);
    title = converted.title;
    rendered = converted.text;
  } else if (contentType.includes("json")) {
    try {
      rendered = JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      rendered = rawText;
    }
  }

  let truncated = bytesTruncated;
  if (rendered.length > MAX_FETCH_OUTPUT_CHARS) {
    rendered = `${rendered.slice(0, MAX_FETCH_OUTPUT_CHARS)}\n\n[... truncated at ${MAX_FETCH_OUTPUT_CHARS} chars]`;
    truncated = true;
  } else if (bytesTruncated) {
    rendered = `${rendered}\n\n[... response body truncated at ${MAX_RAW_FETCH_BYTES} bytes]`;
  }

  return {
    url: currentUrl,
    status: response.status,
    contentType,
    ...(title ? { title } : {}),
    text: rendered || "(empty page)",
    truncated,
  };
}

function unwrapDuckDuckGoUrl(rawHref: string): string | null {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) return null;
  let resolved: URL;
  try {
    resolved = new URL(decoded, "https://duckduckgo.com");
  } catch {
    return null;
  }
  const host = resolved.hostname.toLowerCase();
  const isDuckDuckGo = host === "duckduckgo.com" || host.endsWith(".duckduckgo.com");
  if (isDuckDuckGo && resolved.pathname.startsWith("/y.js")) {
    return null;
  }
  if (isDuckDuckGo && resolved.pathname.startsWith("/l/")) {
    const target = resolved.searchParams.get("uddg");
    if (!target) return null;
    try {
      const inner = new URL(target);
      return inner.protocol === "http:" || inner.protocol === "https:" ? inner.toString() : null;
    } catch {
      return null;
    }
  }
  return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.toString() : null;
}

/**
 * Parse DuckDuckGo HTML (`html.duckduckgo.com/html/`) or Lite (`lite.duckduckgo.com/lite/`)
 * response pages into clean `{ title, url, snippet }` records.
 */
export function parseDuckDuckGoHtml(html: string, limit = DEFAULT_SEARCH_RESULTS): WebSearchResultItem[] {
  const max = Math.max(1, Math.min(MAX_SEARCH_RESULTS, limit));
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();

  const pushUnique = (titleRaw: string, hrefRaw: string, snippetRaw: string) => {
    if (results.length >= max) return;
    const url = unwrapDuckDuckGoUrl(hrefRaw);
    const title = stripTags(titleRaw);
    if (!url || !title || seen.has(url)) return;
    seen.add(url);
    results.push({ title, url, snippet: stripTags(snippetRaw) });
  };

  // Format 1: html.duckduckgo.com/html/ — anchors with class="result__a" and snippets class="result__snippet"
  const htmlAnchorRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const htmlAnchorReAlt = /<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const htmlMatches: Array<{ index: number; href: string; title: string }> = [];
  for (const re of [htmlAnchorRe, htmlAnchorReAlt]) {
    let m: RegExpExecArray | null = re.exec(html);
    while (m) {
      const href = m[1];
      const title = m[2];
      if (href && title) htmlMatches.push({ index: m.index, href, title });
      m = re.exec(html);
    }
  }
  htmlMatches.sort((a, b) => a.index - b.index);

  for (let i = 0; i < htmlMatches.length && results.length < max; i++) {
    const cur = htmlMatches[i];
    if (!cur) continue;
    const nextIdx = htmlMatches[i + 1]?.index ?? Math.min(html.length, cur.index + 2500);
    const windowHtml = html.slice(cur.index, nextIdx);
    const snippetMatch = windowHtml.match(
      /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i,
    );
    pushUnique(cur.title, cur.href, snippetMatch?.[1] ?? "");
  }

  if (results.length > 0) return results;

  // Format 2: lite.duckduckgo.com/lite/ — anchors with class="result-link" and td class="result-snippet"
  const liteAnchorRe = /<a\b[^>]*class="[^"]*\bresult-link\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const liteAnchorReAlt = /<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*\bresult-link\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const liteMatches: Array<{ index: number; href: string; title: string }> = [];
  for (const re of [liteAnchorRe, liteAnchorReAlt]) {
    let m: RegExpExecArray | null = re.exec(html);
    while (m) {
      const href = m[1];
      const title = m[2];
      if (href && title) liteMatches.push({ index: m.index, href, title });
      m = re.exec(html);
    }
  }
  liteMatches.sort((a, b) => a.index - b.index);

  for (let i = 0; i < liteMatches.length && results.length < max; i++) {
    const cur = liteMatches[i];
    if (!cur) continue;
    const nextIdx = liteMatches[i + 1]?.index ?? Math.min(html.length, cur.index + 2500);
    const windowHtml = html.slice(cur.index, nextIdx);
    const snippetMatch = windowHtml.match(/<td\b[^>]*class="[^"]*\bresult-snippet\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
    pushUnique(cur.title, cur.href, snippetMatch?.[1] ?? "");
  }

  return results;
}

/**
 * Execute a web search using the highest-priority configured provider in `env`
 * (`TAVILY_API_KEY`, `BRAVE_API_KEY`, `EXA_API_KEY`, `SEARXNG_BASE_URL`), falling back
 * to zero-key DuckDuckGo HTML/Lite search when no provider key is set.
 */
export async function runWebSearch(
  query: string,
  options: WebToolOptions & { maxResults?: number | undefined },
): Promise<WebSearchResponse> {
  const cleanedQuery = query.trim();
  if (!cleanedQuery) {
    throw new Error("Search query must not be empty.");
  }
  const maxResults = Math.max(
    1,
    Math.min(MAX_SEARCH_RESULTS, Math.trunc(options.maxResults ?? DEFAULT_SEARCH_RESULTS)),
  );
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]);

  const failedProviders: string[] = [];
  const withFallbackNote = (res: WebSearchResponse): WebSearchResponse =>
    failedProviders.length > 0
      ? {
          ...res,
          fallbackNote: `Primary search provider(s) failed (${failedProviders.join("; ")}); fell back to ${res.provider}.`,
        }
      : res;

  // 1. Tavily
  const tavilyKey = env.TAVILY_API_KEY?.trim();
  if (tavilyKey) {
    try {
      const res = await fetchImpl("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: tavilyKey,
          query: cleanedQuery,
          max_results: maxResults,
          search_depth: "basic",
          include_answer: false,
        }),
        signal,
      });
      if (!res.ok) {
        throw new Error(`Tavily HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
      }
      const json = (await res.json()) as {
        results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
      };
      const results: WebSearchResultItem[] = (json.results ?? [])
        .filter((r): r is typeof r & { url: string } => typeof r.url === "string" && r.url.length > 0)
        .slice(0, maxResults)
        .map((r) => ({
          title: (r.title ?? r.url).trim(),
          url: r.url.trim(),
          snippet: (r.content ?? "").trim().slice(0, 500),
          ...(r.published_date ? { publishedAt: r.published_date } : {}),
        }));
      return withFallbackNote({ provider: "tavily", query: cleanedQuery, results });
    } catch (error) {
      if (options.signal.aborted) throw error;
      failedProviders.push(error instanceof Error ? error.message : String(error));
    }
  }

  // 2. Brave Search
  const braveKey = env.BRAVE_API_KEY?.trim();
  if (braveKey) {
    try {
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(cleanedQuery)}&count=${maxResults}`;
      const res = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json", "X-Subscription-Token": braveKey },
        signal,
      });
      if (!res.ok) {
        throw new Error(`Brave HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
      }
      const json = (await res.json()) as {
        web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> };
      };
      const results: WebSearchResultItem[] = (json.web?.results ?? [])
        .filter((r): r is typeof r & { url: string } => typeof r.url === "string" && r.url.length > 0)
        .slice(0, maxResults)
        .map((r) => ({
          title: (r.title ?? r.url).trim(),
          url: r.url.trim(),
          snippet: (r.description ?? "").trim().slice(0, 500),
          ...(r.age ? { publishedAt: r.age } : {}),
        }));
      return withFallbackNote({ provider: "brave", query: cleanedQuery, results });
    } catch (error) {
      if (options.signal.aborted) throw error;
      failedProviders.push(error instanceof Error ? error.message : String(error));
    }
  }

  // 3. Exa
  const exaKey = env.EXA_API_KEY?.trim();
  if (exaKey) {
    try {
      const res = await fetchImpl("https://api.exa.ai/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": exaKey },
        body: JSON.stringify({
          query: cleanedQuery,
          numResults: maxResults,
          contents: { text: { maxCharacters: 400 } },
        }),
        signal,
      });
      if (!res.ok) {
        throw new Error(`Exa HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
      }
      const json = (await res.json()) as {
        results?: Array<{ title?: string; url?: string; text?: string; publishedDate?: string }>;
      };
      const results: WebSearchResultItem[] = (json.results ?? [])
        .filter((r): r is typeof r & { url: string } => typeof r.url === "string" && r.url.length > 0)
        .slice(0, maxResults)
        .map((r) => ({
          title: (r.title ?? r.url).trim(),
          url: r.url.trim(),
          snippet: (r.text ?? "").trim().slice(0, 500),
          ...(r.publishedDate ? { publishedAt: r.publishedDate } : {}),
        }));
      return withFallbackNote({ provider: "exa", query: cleanedQuery, results });
    } catch (error) {
      if (options.signal.aborted) throw error;
      failedProviders.push(error instanceof Error ? error.message : String(error));
    }
  }

  // 4. SearXNG
  const searxBase = env.SEARXNG_BASE_URL?.trim();
  if (searxBase) {
    try {
      const url = `${trimSlash(searxBase)}/search?q=${encodeURIComponent(cleanedQuery)}&format=json`;
      const res = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
        signal,
      });
      if (!res.ok) {
        throw new Error(`SearXNG HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
      }
      const json = (await res.json()) as {
        results?: Array<{ title?: string; url?: string; content?: string; publishedDate?: string }>;
      };
      const results: WebSearchResultItem[] = (json.results ?? [])
        .filter((r): r is typeof r & { url: string } => typeof r.url === "string" && r.url.length > 0)
        .slice(0, maxResults)
        .map((r) => ({
          title: (r.title ?? r.url).trim(),
          url: r.url.trim(),
          snippet: (r.content ?? "").trim().slice(0, 500),
          ...(r.publishedDate ? { publishedAt: r.publishedDate } : {}),
        }));
      return withFallbackNote({ provider: "searxng", query: cleanedQuery, results });
    } catch (error) {
      if (options.signal.aborted) throw error;
      failedProviders.push(error instanceof Error ? error.message : String(error));
    }
  }

  // 5. Zero-key default fallback: DuckDuckGo HTML → DuckDuckGo Lite
  const ddgEndpoints = [
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanedQuery)}`,
    `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(cleanedQuery)}`,
  ];
  let lastError: string | null = null;
  for (const endpoint of ddgEndpoints) {
    if (signal.aborted) break;
    try {
      const res = await fetchImpl(endpoint, {
        method: "GET",
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal,
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
      const { text: html } = await readResponseTextBounded(res, MAX_RAW_FETCH_BYTES);
      const parsed = parseDuckDuckGoHtml(html, maxResults);
      if (parsed.length > 0) {
        return withFallbackNote({ provider: "duckduckgo", query: cleanedQuery, results: parsed });
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  if (lastError || failedProviders.length > 0) {
    const details = [...failedProviders, ...(lastError ? [`DuckDuckGo: ${lastError}`] : [])].join("; ");
    throw new Error(`Web search failed across all providers (${details}).`);
  }
  return withFallbackNote({ provider: "duckduckgo", query: cleanedQuery, results: [] });
}

export function formatWebSearchOutput(res: WebSearchResponse): string {
  const note = res.fallbackNote ? `[Note: ${res.fallbackNote}]\n` : "";
  if (res.results.length === 0) {
    return `${note}No web search results found for "${res.query}" (via ${res.provider}).`;
  }
  const lines = [`${note}Web search results for "${res.query}" (via ${res.provider}):`];
  for (let i = 0; i < res.results.length; i++) {
    const item = res.results[i];
    if (!item) continue;
    const meta = item.publishedAt ? ` (${item.publishedAt})` : "";
    lines.push(`${i + 1}. ${item.title}${meta}\n   URL: ${item.url}${item.snippet ? `\n   ${item.snippet}` : ""}`);
  }
  return lines.join("\n\n");
}
