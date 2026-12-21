import type { BrowserDiscoveredServer, BrowserInspectedElement } from "../../platform.ts";
import type {
  BrowserAnnotation,
  BrowserBookmark,
  BrowserHistoryItem,
  BrowserSearchEngine,
  BrowserTab,
} from "../../state/ui-store.ts";
import type { BrowserViewportSpec, OmniboxSuggestion, SuggestedSite } from "./types.ts";
import { displayHost } from "./url-host.ts";

export { displayHost };

export const BROWSER_ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

export const SEARCH_ENGINES: Record<BrowserSearchEngine, { label: string; buildUrl: (query: string) => string }> = {
  google: {
    label: "Google",
    buildUrl: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  },
  bing: {
    label: "Bing",
    buildUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  },
  duckduckgo: {
    label: "DuckDuckGo",
    buildUrl: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
  },
  baidu: {
    label: "Baidu",
    buildUrl: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`,
  },
};

export const VIEWPORT_PRESETS: readonly BrowserViewportSpec[] = [
  { id: "responsive", width: null, height: null, rotatable: false },
  { id: "desktop", width: 1440, height: 900, rotatable: false },
  { id: "laptop", width: 1280, height: 800, rotatable: false },
  { id: "tablet", width: 820, height: 1180, rotatable: true },
  { id: "phone", width: 390, height: 844, rotatable: true },
] as const;

export type OmniboxResolution =
  | { kind: "empty" }
  | { kind: "url"; url: string }
  | { kind: "search"; url: string; query: string }
  | { kind: "invalid" };

const EXPLICIT_SCHEME_RE = /^([a-z][a-z\d+.-]*):\/\//i;
const DANGEROUS_SCHEME_RE = /^(javascript|data|vbscript|file|blob):/i;
const PORT_ONLY_RE = /^:(\d{1,5})(\/.*)?$/;
const LOOPBACK_OR_IPV4_RE =
  /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|(?:\d{1,3}\.){3}\d{1,3})(:\d{1,5})?(\/.*)?$/i;
const DOMAIN_LIKE_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(:\d{1,5})?([/?#].*)?$/i;

export function normalizeComparableUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const parsed = URL.parse(trimmed);
  if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    return parsed.href;
  }
  return trimmed;
}

export function resolveOmniboxInput(raw: string, searchEngine: BrowserSearchEngine = "google"): OmniboxResolution {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "empty" };
  if (DANGEROUS_SCHEME_RE.test(trimmed)) return { kind: "invalid" };

  // Shorthand `:3000` or `:5173/path` -> http://127.0.0.1:3000
  const portOnly = PORT_ONLY_RE.exec(trimmed);
  if (portOnly) {
    const port = Number(portOnly[1]);
    if (port > 0 && port <= 65535) {
      const parsed = URL.parse(`http://127.0.0.1:${port}${portOnly[2] ?? ""}`);
      if (parsed) return { kind: "url", url: parsed.href };
    }
    return { kind: "invalid" };
  }

  const explicit = EXPLICIT_SCHEME_RE.exec(trimmed);
  if (explicit) {
    const scheme = (explicit[1] ?? "").toLowerCase();
    if (scheme !== "http" && scheme !== "https") return { kind: "invalid" };
    if (/[\s\\]/u.test(trimmed)) return { kind: "invalid" };
    const parsed = URL.parse(trimmed);
    if (!parsed || parsed.username || parsed.password) return { kind: "invalid" };
    return { kind: "url", url: parsed.href };
  }

  if (!/\s/u.test(trimmed)) {
    if (LOOPBACK_OR_IPV4_RE.test(trimmed)) {
      const parsed = URL.parse(`http://${trimmed}`);
      if (parsed && !parsed.username && !parsed.password) return { kind: "url", url: parsed.href };
    }
    if (DOMAIN_LIKE_RE.test(trimmed)) {
      const parsed = URL.parse(`https://${trimmed}`);
      if (parsed && !parsed.username && !parsed.password) return { kind: "url", url: parsed.href };
    }
  }

  const engine = SEARCH_ENGINES[searchEngine] ?? SEARCH_ENGINES.google;
  return { kind: "search", url: engine.buildUrl(trimmed), query: trimmed };
}

export function stepBrowserZoom(current: number, direction: -1 | 0 | 1): number {
  if (direction === 0) return 1;
  const maxZoom = BROWSER_ZOOMS[BROWSER_ZOOMS.length - 1] ?? 2;
  if (direction > 0) {
    return BROWSER_ZOOMS.find((z) => z > current + 0.01) ?? maxZoom;
  }
  for (let i = BROWSER_ZOOMS.length - 1; i >= 0; i -= 1) {
    const candidate = BROWSER_ZOOMS[i] as number;
    if (candidate < current - 0.01) return candidate;
  }
  return BROWSER_ZOOMS[0];
}

export function resolveViewportDimensions(tab: Pick<BrowserTab, "viewport" | "customViewport" | "rotated">): {
  width: number;
  height: number;
} | null {
  if (tab.viewport === "responsive") return null;
  if (tab.viewport === "custom") {
    const w = Math.max(280, Math.min(3840, Math.round(tab.customViewport?.width ?? 1280)));
    const h = Math.max(320, Math.min(2400, Math.round(tab.customViewport?.height ?? 800)));
    return tab.rotated ? { width: h, height: w } : { width: w, height: h };
  }
  const preset = VIEWPORT_PRESETS.find((p) => p.id === tab.viewport);
  if (!preset?.width || !preset.height) return null;
  return tab.rotated && preset.rotatable
    ? { width: preset.height, height: preset.width }
    : { width: preset.width, height: preset.height };
}

export function fitViewportScale(availableW: number, availableH: number, vpW: number, vpH: number): number {
  const padW = Math.max(180, availableW - 40);
  const padH = Math.max(180, availableH - 44);
  const ratio = Math.min(1, padW / vpW, padH / vpH);
  return Math.max(0.2, Math.round(ratio * 1000) / 1000);
}

export function monogramOf(title: string, url: string): string {
  const label = (title.trim() || displayHost(url)).replace(/^[^a-zA-Z0-9\u4e00-\u9fff]+/u, "");
  return (label[0] ?? "•").toUpperCase();
}

export function profileIdFromName(name: string, existingIds: string[]): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 22);
  const base = slug || "profile";
  const taken = new Set(existingIds);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base.slice(0, 26)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `p-${Date.now().toString(36).slice(-8)}`;
}

export function recordHistoryVisit(
  history: BrowserHistoryItem[],
  entry: { url: string; title?: string; favicon?: string | null; visitedAt?: number },
  max = 300,
): BrowserHistoryItem[] {
  const parsed = URL.parse(entry.url);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return history;
  const href = parsed.href;
  const existing = history.find((item) => item.url === href);
  const next: BrowserHistoryItem = {
    url: href,
    title: (entry.title ?? "").trim() || existing?.title || displayHost(href),
    favicon: entry.favicon ?? existing?.favicon ?? null,
    visitedAt: entry.visitedAt ?? Date.now(),
    visits: (existing?.visits ?? 0) + 1,
  };
  return [next, ...history.filter((item) => item.url !== href)].sort((a, b) => b.visitedAt - a.visitedAt).slice(0, max);
}

export function buildSuggestedSites(
  history: BrowserHistoryItem[],
  bookmarks: BrowserBookmark[],
  dismissed: string[],
  limit = 8,
): SuggestedSite[] {
  const blocked = new Set(dismissed);
  const byKey = new Map<string, SuggestedSite & { score: number }>();
  const now = Date.now();

  for (const item of history) {
    if (blocked.has(item.url)) continue;
    const ageHours = Math.max(0.5, (now - item.visitedAt) / 3_600_000);
    const score = item.visits * 2 + 12 / Math.log2(ageHours + 2);
    byKey.set(item.url, {
      url: item.url,
      title: item.title || displayHost(item.url),
      favicon: item.favicon ?? null,
      host: displayHost(item.url),
      source: "history",
      score,
    });
  }

  for (const bm of bookmarks) {
    if (blocked.has(bm.url)) continue;
    const existing = byKey.get(bm.url);
    if (existing) {
      existing.score += 4;
      if (!existing.favicon && bm.favicon) existing.favicon = bm.favicon;
    } else {
      byKey.set(bm.url, {
        url: bm.url,
        title: bm.title || displayHost(bm.url),
        favicon: bm.favicon ?? null,
        host: displayHost(bm.url),
        source: "bookmark",
        score: 5,
      });
    }
  }

  return [...byKey.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _score, ...site }) => site);
}

export type HistoryBucket = "today" | "yesterday" | "week" | "older";

export function groupHistoryByDate(
  history: BrowserHistoryItem[],
  now = Date.now(),
): { bucket: HistoryBucket; items: BrowserHistoryItem[] }[] {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();
  const yesterdayMs = todayMs - 86_400_000;
  const weekMs = todayMs - 6 * 86_400_000;

  const groups: Record<HistoryBucket, BrowserHistoryItem[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  };

  for (const item of history) {
    if (item.visitedAt >= todayMs) groups.today.push(item);
    else if (item.visitedAt >= yesterdayMs) groups.yesterday.push(item);
    else if (item.visitedAt >= weekMs) groups.week.push(item);
    else groups.older.push(item);
  }

  return (["today", "yesterday", "week", "older"] as const)
    .filter((bucket) => groups[bucket].length > 0)
    .map((bucket) => ({ bucket, items: groups[bucket] }));
}

export function parseBookmarksHtml(html: string, now = Date.now()): BrowserBookmark[] {
  const results: BrowserBookmark[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorRe)) {
    const attrs = match[1] ?? "";
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const rawHref = hrefMatch?.[1]?.trim() ?? "";
    const parsed = URL.parse(rawHref);
    if (
      !parsed ||
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      continue;
    }
    if (seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    const iconMatch = /\bicon\s*=\s*["'](data:image\/[^"']+)["']/i.exec(attrs);
    let strippedTitle = match[2] ?? "";
    let prevTitle: string;
    do {
      prevTitle = strippedTitle;
      strippedTitle = strippedTitle.replace(/<[^<>]+>/g, "");
    } while (strippedTitle !== prevTitle);
    const rawTitle = strippedTitle.replace(/\s+/g, " ").trim();
    results.push({
      url: parsed.href,
      title: rawTitle || displayHost(parsed.href),
      favicon: iconMatch?.[1] ?? null,
      addedAt: now,
    });
    if (results.length >= 200) break;
  }
  return results;
}

/** An empty filter means all sites to Desktop. Reject incomplete scoped requests before submission. */
export function parseImportDomains(input: string): string[] | undefined {
  const domains = new Set<string>();
  // Accept both ASCII and fullwidth commas without normalizing the domains themselves.
  for (const item of input.split(/[,\uFF0C\s]+/u)) {
    if (!item) continue;
    const url = URL.parse(EXPLICIT_SCHEME_RE.test(item) ? item : `https://${item}`);
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      return undefined;
    }
    const host = url.hostname.replace(/^\.+|\.+$/gu, "");
    if (!host || host.includes("..")) return undefined;
    domains.add(host);
  }
  return domains.size ? [...domains] : undefined;
}

export interface CookieImportPreview {
  count: number;
  format: "json" | "netscape" | "curl" | "header" | "unknown";
  detectedUrl?: string | null;
}

export function inspectCookieImportInput(rawText: string, defaultUrl?: string): CookieImportPreview {
  const text = rawText.trim();
  if (!text) return { count: 0, format: "unknown" };
  if (/^curl\s+/iu.test(text)) {
    const flat = text.replace(/\\\r?\n/gu, " ");
    const urlMatch = /(?:^|\s)['"]?(https?:\/\/[^\s'"]+)['"]?/iu.exec(flat);
    const detectedUrl = urlMatch?.[1] ?? defaultUrl ?? null;
    const chunks: string[] = [];
    for (const m of flat.matchAll(/(?:-H|--header)\s+(['"])([\s\S]*?)\1/giu)) {
      const h = /^cookie\s*:\s*(.+)$/iu.exec((m[2] ?? "").trim());
      if (h?.[1]) chunks.push(h[1].trim());
    }
    for (const m of flat.matchAll(/(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/giu)) {
      const b = (m[2] ?? "").trim();
      if (b.includes("=")) chunks.push(b);
    }
    const count = chunks
      .join("; ")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => {
        const eq = s.indexOf("=");
        return eq > 0 && !/[\s;]/u.test(s.slice(0, eq).trim());
      }).length;
    return { count, format: "curl", detectedUrl };
  }
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown[] }).cookies)
          ? (parsed as { cookies: unknown[] }).cookies
          : [parsed];
      const count = list.filter(
        (item) =>
          item &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).name === "string" &&
          Boolean((item as Record<string, unknown>).name) &&
          (typeof (item as Record<string, unknown>).domain === "string" ||
            typeof (item as Record<string, unknown>).url === "string"),
      ).length;
      return { count, format: "json" };
    } catch {
      return { count: 0, format: "unknown" };
    }
  }
  const lines = text.split(/\r?\n/u);
  if (lines.some((l) => l.includes("\t"))) {
    let count = 0;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
      const clean = line.startsWith("#HttpOnly_") ? line.slice("#HttpOnly_".length) : line;
      const parts = clean.split("\t");
      if (parts.length >= 7 && parts[0]?.trim() && parts[5]?.trim()) count += 1;
    }
    return { count, format: "netscape" };
  }
  if (/^cookie\s*:/iu.test(text) || /^[^=\s;]+=.+/u.test(text)) {
    const cleaned = text.replace(/^cookie\s*:\s*/iu, "").trim();
    const count = cleaned
      .split(";")
      .map((s) => s.trim())
      .filter((s) => {
        const eq = s.indexOf("=");
        return eq > 0 && !/[\s;]/u.test(s.slice(0, eq).trim());
      }).length;
    return { count, format: "header", detectedUrl: defaultUrl ?? null };
  }
  return { count: 0, format: "unknown" };
}

export function countImportableCookies(rawText: string, defaultUrl?: string): number {
  return inspectCookieImportInput(rawText, defaultUrl).count;
}

export function buildOmniboxSuggestions(
  query: string,
  servers: BrowserDiscoveredServer[],
  history: BrowserHistoryItem[],
  bookmarks: BrowserBookmark[],
  searchEngine: BrowserSearchEngine,
): OmniboxSuggestion[] {
  const q = query.trim().toLowerCase();
  const suggestions: OmniboxSuggestion[] = [];
  const seenUrls = new Set<string>();

  if (q) {
    const resolved = resolveOmniboxInput(query, searchEngine);
    if (resolved.kind === "url") {
      suggestions.push({
        id: `nav:${resolved.url}`,
        kind: "navigate",
        title: resolved.url,
        subtitle: displayHost(resolved.url),
        url: resolved.url,
      });
      seenUrls.add(resolved.url);
    } else if (resolved.kind === "search") {
      suggestions.push({
        id: `search:${resolved.query}`,
        kind: "search",
        title: resolved.query,
        subtitle: SEARCH_ENGINES[searchEngine].label,
        url: resolved.url,
      });
    }
  }

  for (const s of servers) {
    if (seenUrls.has(s.url)) continue;
    const runtime = s.framework || s.process;
    if (q && !`${s.title} ${s.url} ${runtime} ${s.projectName ?? ""} ${s.port}`.toLowerCase().includes(q)) continue;
    seenUrls.add(s.url);
    const meta = [s.projectName, runtime].filter(Boolean).join(" · ");
    suggestions.push({
      id: `srv:${s.url}`,
      kind: "server",
      title: s.title,
      subtitle: meta ? `${s.host}:${s.port} · ${meta}` : `${s.host}:${s.port}`,
      url: s.url,
      favicon: s.favicon ?? null,
      live: true,
    });
  }

  for (const item of history) {
    if (suggestions.length >= 7) break;
    if (seenUrls.has(item.url)) continue;
    if (q && !`${item.title} ${item.url}`.toLowerCase().includes(q)) continue;
    seenUrls.add(item.url);
    suggestions.push({
      id: `hist:${item.url}`,
      kind: "history",
      title: item.title || displayHost(item.url),
      subtitle: item.url,
      url: item.url,
      favicon: item.favicon ?? null,
    });
  }

  for (const bm of bookmarks) {
    if (suggestions.length >= 8) break;
    if (seenUrls.has(bm.url)) continue;
    if (q && !`${bm.title} ${bm.url}`.toLowerCase().includes(q)) continue;
    seenUrls.add(bm.url);
    suggestions.push({
      id: `bm:${bm.url}`,
      kind: "bookmark",
      title: bm.title || displayHost(bm.url),
      subtitle: bm.url,
      url: bm.url,
      favicon: bm.favicon ?? null,
    });
  }

  return suggestions.slice(0, 7);
}

export function formatElementForClipboard(url: string, title: string, el: BrowserInspectedElement): string {
  const lines = [
    `Page: ${title || displayHost(url)} (${url})`,
    `Selector: ${el.selector}`,
    `Element: <${el.tagName}> · ${Math.round(el.rect.width)}×${Math.round(el.rect.height)}px at (${Math.round(el.rect.x)}, ${Math.round(el.rect.y)})`,
  ];
  if (el.role || el.ariaLabel) {
    lines.push(
      `Accessibility: ${[el.role && `role="${el.role}"`, el.ariaLabel && `aria-label="${el.ariaLabel}"`].filter(Boolean).join(" ")}`,
    );
  }
  if (el.text) lines.push(`Text: ${el.text}`);
  const styleSummary = [
    el.styles.fontSize && `font: ${el.styles.fontWeight} ${el.styles.fontSize}`,
    el.styles.color && `color: ${el.styles.color}`,
    el.styles.backgroundColor && el.styles.backgroundColor !== "rgba(0, 0, 0, 0)" && `bg: ${el.styles.backgroundColor}`,
  ]
    .filter(Boolean)
    .join(" · ");
  if (styleSummary) lines.push(`Styles: ${styleSummary}`);
  if (el.outerHtml) {
    lines.push("", "```html", el.outerHtml, "```");
  }
  return lines.join("\n");
}

export function formatAnnotationsForClipboard(url: string, title: string, notes: BrowserAnnotation[]): string {
  const lines = [`Page: ${title || displayHost(url)} (${url})`, ""];
  for (const n of notes) {
    const loc = n.selector
      ? `\`${n.selector}\``
      : n.width && n.height
        ? `region ${Math.round(n.width)}×${Math.round(n.height)} at (${Math.round(n.x)}, ${Math.round(n.y)})`
        : `point (${Math.round(n.x)}, ${Math.round(n.y)})`;
    lines.push(`${n.number}. **${n.label}** (${loc}): ${n.note}`);
  }
  return lines.join("\n");
}

export function formatBrowserContextForAgent(input: {
  url: string;
  title: string;
  element?: BrowserInspectedElement | null;
  annotations?: BrowserAnnotation[];
  screenshotNote?: string | null;
}): string {
  const blocks: string[] = [];
  if (input.element) {
    blocks.push(formatElementForClipboard(input.url, input.title, input.element));
  } else if (input.annotations?.length) {
    blocks.push(formatAnnotationsForClipboard(input.url, input.title, input.annotations));
  } else {
    blocks.push(`Page: ${input.title || displayHost(input.url)}\nURL: ${input.url}`);
  }
  if (input.screenshotNote) blocks.push(input.screenshotNote);
  return `${blocks.join("\n\n")}\n`;
}
