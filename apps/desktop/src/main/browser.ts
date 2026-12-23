// Electron main-process browser controller: guest `<webview>` hardening, owned-guest IPC,
// isolated-world element inspection, capture/clipboard/save, CDP appearance emulation,
// cookie import, profile storage management, unpacked Chrome extensions, and workspace server discovery.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import {
  type BrowserDiscoveredServer,
  detectDevServerFramework,
  evaluateDevServerHttpProbe,
  extractHtmlHeadMeta,
  IGNORED_DEV_SERVER_PROCESSES,
  type ListeningSocketRow,
  normalizeProcessKey,
  type ProcessMeta,
  parseLsofCwd,
  parseLsofListening,
  parsePsProcessTable,
  parseWindowsNetstatListening,
  parseWindowsProcessJson,
  parseWindowsTasklistCsv,
  resolveDevServerPresentation,
  shouldIgnoreDevServerCandidate,
} from "@ramulus/core";
import type { Locale } from "@ramulus/i18n/runtime";
import type {
  BrowserActivityAction,
  BrowserAppearanceOverride,
  BrowserCaptureResult,
  BrowserCookieImportResult,
  BrowserDevToolsOptions,
  BrowserElementRect,
  BrowserExtensionInfo,
  BrowserHoverHit,
  BrowserInspectedElement,
  BrowserInspectionTarget,
  BrowserLocalImportRequest,
  BrowserLocalImportResult,
  DetectedLocalBrowser,
} from "@ramulus/workbench-ui";
import { resolveShortcutEvent, type ShortcutPrefs } from "@ramulus/workbench-ui/shortcuts";
import {
  type BrowserWindow,
  clipboard,
  dialog,
  ClipboardItem as ElectronClipboardItem,
  session,
  type WebContents,
} from "electron";
import { createBrowserActivity } from "./browser-activity.ts";
import { detectLocalBrowsers, importFromLocalBrowser } from "./browser-import.ts";
import { attachBrowserPage } from "./browser-page.ts";
import { attachWebAuthnPicker, watchPasskeyClick } from "./browser-webauthn.ts";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";
import { webLink } from "./renderer-url.ts";

const execFileAsync = promisify(execFile);

const PROFILE_ID_RE = /^[a-z0-9_-]{1,32}$/i;
const PARTITION_RE = /^persist:ramulus-browser-([a-z0-9_-]{1,32})$/;
const DEVTOOLS_PARTITION = "persist:ramulus-devtools";
const ISOLATED_WORLD_ID = 42;
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_BYTES = 24 * 1024 * 1024;
const SERVER_CACHE_MS = 2500;
const PROBE_TIMEOUT_MS = 450;
const PROBE_MAX_BYTES = 32 * 1024;
const MAX_PROBE_CANDIDATES = 16;

const WEBVIEW_EDIT_KEYS = new Set(["c", "v", "x", "a", "z"]);

export interface WebviewInputLike {
  type: string;
  key: string;
  code?: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
  isComposing?: boolean;
  modifiers?: string[];
}

/**
 * Decides whether a keyDown event inside an embedded `<webview>` should be intercepted and forwarded
 * to the Ramulus host renderer so global & browser-chrome shortcuts never die inside the guest.
 * Preserves normal webpage editing keys (Cmd/Ctrl+C/V/X/A/Z) inside guest inputs.
 */
export function shouldForwardWebviewInput(
  input: WebviewInputLike,
  isMac = process.platform === "darwin",
  prefs?: ShortcutPrefs,
): boolean {
  if (input.type !== "keyDown" || input.isComposing) return false;
  const key = input.key.toLowerCase();
  if (["meta", "control", "alt", "shift", "os", "process", "unidentified"].includes(key)) return false;
  if (!input.control && !input.meta && !/^f([1-9]|1[0-2])$/.test(key)) return false;
  if (input.modifiers?.some((mod) => /^(altgr|altgraph|fn)$/i.test(mod))) return false;
  if (!input.alt && WEBVIEW_EDIT_KEYS.has(key) && !(key === "c" && input.shift)) return false;
  return (
    resolveShortcutEvent(
      {
        key: input.key,
        ...(input.code ? { code: input.code } : {}),
        metaKey: input.meta,
        ctrlKey: input.control,
        altKey: input.alt,
        shiftKey: input.shift,
      },
      prefs,
      { mac: isMac, scopes: ["browser", "global", "tabs"] },
    ) !== null
  );
}

export function browserPartition(profileId: unknown): string | null {
  if (typeof profileId !== "string") return null;
  const trimmed = profileId.trim().toLowerCase();
  if (!PROFILE_ID_RE.test(trimmed)) return null;
  return `persist:ramulus-browser-${trimmed}`;
}

export function isAllowedBrowserPartition(partition: unknown): partition is string {
  return typeof partition === "string" && PARTITION_RE.test(partition);
}

export function isDevToolsPartition(partition: unknown): boolean {
  return partition === DEVTOOLS_PARTITION;
}

export interface ParsedCookieInput {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
}

function normalizeSameSite(raw: unknown): ParsedCookieInput["sameSite"] | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "none" || v === "no_restriction") return "no_restriction";
  if (v === "lax") return "lax";
  if (v === "strict") return "strict";
  if (v === "unspecified") return "unspecified";
  return undefined;
}

function cookieUrlFor(domain: string, path: string, secure: boolean): string | null {
  const host = domain.replace(/^\.+/, "").trim();
  if (!host || /[\s/@:?#\\]/u.test(host)) return null;
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const proto = secure ? "https" : "http";
  const parsed = URL.parse(`${proto}://${host}${cleanPath}`);
  return parsed ? parsed.href : null;
}

function extractCurlCookiesAndUrl(rawText: string): { url: string | null; header: string | null } {
  const flat = rawText.replace(/\\\r?\n/gu, " ").trim();
  if (!/^curl\s+/iu.test(flat)) return { url: null, header: null };
  const urlMatch = /(?:^|\s)['"]?(https?:\/\/[^\s'"]+)['"]?/iu.exec(flat);
  const url = urlMatch?.[1] ? webLink(urlMatch[1]) : null;
  const headerChunks: string[] = [];
  for (const m of flat.matchAll(/(?:-H|--header)\s+(['"])([\s\S]*?)\1/giu)) {
    const body = m[2] ?? "";
    const cookieHeader = /^cookie\s*:\s*(.+)$/iu.exec(body.trim());
    if (cookieHeader?.[1]) headerChunks.push(cookieHeader[1].trim());
  }
  for (const m of flat.matchAll(/(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/giu)) {
    const body = (m[2] ?? "").trim();
    if (body && body.includes("=")) headerChunks.push(body);
  }
  return { url, header: headerChunks.length ? headerChunks.join("; ") : null };
}

function parseCookieHeaderPairs(headerValue: string, targetUrl: string): ParsedCookieInput[] {
  const parsedUrl = URL.parse(targetUrl);
  if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) return [];
  const secure = parsedUrl.protocol === "https:";
  const baseUrl = `${parsedUrl.origin}/`;
  const cleaned = headerValue.replace(/^cookie\s*:\s*/iu, "").trim();
  const out: ParsedCookieInput[] = [];
  for (const seg of cleaned.split(";")) {
    const part = seg.trim();
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || /[\s;]/u.test(name)) continue;
    out.push({ url: baseUrl, name, value, path: "/", secure });
  }
  return out;
}

export function parseCookiesInput(
  rawText: string,
  defaultUrl?: string,
): {
  cookies: ParsedCookieInput[];
  skipped: number;
  errors: string[];
} {
  const text = rawText.trim();
  if (!text) return { cookies: [], skipped: 0, errors: [] };
  const cookies: ParsedCookieInput[] = [];
  let skipped = 0;
  const errors: string[] = [];

  // Copied cURL command (`curl 'https://...' -H 'cookie: a=1; b=2'` or `-b 'a=1; b=2'`)
  if (/^curl\s+/iu.test(text)) {
    const extracted = extractCurlCookiesAndUrl(text);
    const targetUrl = extracted.url ?? (defaultUrl ? webLink(defaultUrl) : null);
    if (!extracted.header) {
      return { cookies: [], skipped: 0, errors: ["No Cookie header found in cURL command."] };
    }
    if (!targetUrl) {
      return { cookies: [], skipped: 0, errors: ["Enter a target URL (or include one in the cURL command)."] };
    }
    const parsed = parseCookieHeaderPairs(extracted.header, targetUrl);
    return {
      cookies: parsed,
      skipped: 0,
      errors: parsed.length ? [] : ["Could not find any valid name=value cookie pairs."],
    };
  }

  if (text.startsWith("[") || text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { cookies: [], skipped: 0, errors: ["Invalid JSON cookie payload."] };
    }
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown[] }).cookies)
        ? (parsed as { cookies: unknown[] }).cookies
        : [parsed];
    for (const item of list) {
      if (!item || typeof item !== "object") {
        skipped += 1;
        continue;
      }
      const row = item as Record<string, unknown>;
      const name = typeof row.name === "string" ? row.name.trim() : "";
      const value = typeof row.value === "string" ? row.value : "";
      if (!name) {
        skipped += 1;
        continue;
      }
      const secure = row.secure === true;
      const path = typeof row.path === "string" && row.path.trim() ? row.path.trim() : "/";
      const domain = typeof row.domain === "string" ? row.domain.trim() : "";
      const explicitUrl = typeof row.url === "string" ? webLink(row.url) : null;
      const url = explicitUrl ?? (domain ? cookieUrlFor(domain, path, secure) : null);
      if (!url) {
        skipped += 1;
        continue;
      }
      const expRaw =
        typeof row.expirationDate === "number"
          ? row.expirationDate
          : typeof row.expires === "number"
            ? row.expires
            : undefined;
      const sameSite = normalizeSameSite(row.sameSite);
      const entry: ParsedCookieInput = {
        url,
        name,
        value,
        path,
        secure,
        httpOnly: row.httpOnly === true,
        ...(domain ? { domain } : {}),
        ...(typeof expRaw === "number" && Number.isFinite(expRaw) && expRaw > 0 ? { expirationDate: expRaw } : {}),
        ...(sameSite ? { sameSite } : {}),
      };
      cookies.push(entry);
    }
    return { cookies, skipped, errors };
  }

  // Netscape HTTP Cookie File format (`domain \t includeSubdomains \t path \t secure \t expiry \t name \t value`)
  const lines = text.split(/\r?\n/u);
  const looksTabSeparated = lines.some((l) => l.includes("\t"));
  if (looksTabSeparated) {
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
      const httpOnly = line.startsWith("#HttpOnly_");
      const clean = httpOnly ? line.slice("#HttpOnly_".length) : line;
      const parts = clean.split("\t");
      if (parts.length < 7) {
        skipped += 1;
        continue;
      }
      const [domain = "", , path = "/", secureFlag = "FALSE", expStr = "0", name = "", ...rest] = parts;
      const value = rest.join("\t");
      const secure = secureFlag.toUpperCase() === "TRUE";
      const url = cookieUrlFor(domain, path, secure);
      if (!name.trim() || !url) {
        skipped += 1;
        continue;
      }
      const exp = Number(expStr);
      cookies.push({
        url,
        name: name.trim(),
        value,
        domain: domain.trim(),
        path: path.trim() || "/",
        secure,
        httpOnly,
        ...(Number.isFinite(exp) && exp > 0 ? { expirationDate: exp } : {}),
      });
    }
    return { cookies, skipped, errors };
  }

  // Raw HTTP Cookie header (`Cookie: a=1; b=2` or `a=1; b=2`) bound to defaultUrl
  const targetUrl = defaultUrl ? webLink(defaultUrl) : null;
  if (/^cookie\s*:/iu.test(text) || /^[^=\s;]+=.+/u.test(text)) {
    if (!targetUrl) {
      return { cookies: [], skipped: 0, errors: ["Enter a target site URL to import a raw Cookie header."] };
    }
    const headerCookies = parseCookieHeaderPairs(text, targetUrl);
    if (headerCookies.length > 0) return { cookies: headerCookies, skipped: 0, errors: [] };
  }

  return { cookies, skipped: lines.filter((l) => l.trim() && !l.trim().startsWith("#")).length, errors };
}

export {
  extractHtmlHeadMeta,
  parseLsofCwd,
  parseLsofListening,
  parseWindowsNetstatListening,
  parseWindowsProcessJson,
  parseWindowsTasklistCsv,
};

interface EnrichedDesktopServerCandidate extends ListeningSocketRow {
  ppid: number;
  commandLine: string;
  cwd: string;
  workspaceMatch: boolean;
  framework: string | null;
  isKnownDevServer: boolean;
}

function cleanLoopbackUrl(rawUrl: string, fallbackUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl || fallbackUrl);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
      return null;
    }
    if (parsed.pathname === "/" && !parsed.search && !parsed.hash) {
      return parsed.origin;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

async function probeLocalHttpServer(
  candidate: EnrichedDesktopServerCandidate,
  workspacePath: string | null,
): Promise<BrowserDiscoveredServer | null> {
  const baseUrl = `http://${candidate.host}:${candidate.port}`;
  try {
    const response = await fetch(`${baseUrl}/`, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { Accept: "text/html,application/xhtml+xml,application/json;q=0.8,*/*;q=0.5" },
    });
    const finalUrl = cleanLoopbackUrl(response.url, baseUrl);
    if (!finalUrl) return null;

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const detected = detectDevServerFramework(candidate.process, candidate.commandLine, {
      poweredBy: response.headers.get("x-powered-by"),
      server: response.headers.get("server"),
    });
    const framework = detected.framework ?? candidate.framework;
    const isKnownDevServer = candidate.isKnownDevServer || detected.isKnownDevServer;

    const decision = evaluateDevServerHttpProbe({
      status: response.status,
      contentType,
      workspaceMatch: candidate.workspaceMatch,
      isKnownDevServer,
    });
    if (!decision.accept) return null;

    let html = "";
    if (decision.kind === "web" && contentType.includes("html") && response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < PROBE_MAX_BYTES) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      html = Buffer.concat(chunks).toString("utf8");
    } else if (response.body) {
      await response.body.cancel().catch(() => {});
    }

    const meta = html ? extractHtmlHeadMeta(html, finalUrl) : { title: null, favicon: null };
    const presentation = resolveDevServerPresentation({
      htmlTitle: meta.title,
      framework,
      process: candidate.process,
      cwd: candidate.cwd,
      workspacePath,
      workspaceMatch: candidate.workspaceMatch,
      port: candidate.port,
    });
    return {
      url: finalUrl,
      host: candidate.host,
      port: candidate.port,
      process: candidate.process,
      pid: candidate.pid,
      cwd: candidate.cwd,
      title: presentation.title,
      favicon: meta.favicon,
      workspaceMatch: candidate.workspaceMatch,
      framework,
      projectName: presentation.projectName,
      kind: decision.kind,
    };
  } catch {
    return null;
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

// The isolated world has a fresh inspector for each guest document.
// Fast hover path caches the last hovered Element (WeakRef) + rect and skips styles, outerHTML,
// textContent, and ancestor enumeration until click-lock or lazy Copy/Send resolution.
const INSPECTOR_SCRIPT = `(() => {
    let locked;
    let lastHover;
    let lastHoverTag = "";
    let lastHoverSel = "";
    let lastHoverRect = null;
    function deepElementFromPoint(root, cx, cy) {
      let el = root.elementFromPoint(cx, cy);
      let guard = 0;
      while (el && el.shadowRoot && guard++ < 8) {
        const nested = el.shadowRoot.elementFromPoint(cx, cy);
        if (!nested || nested === el) break;
        el = nested;
      }
      return el;
    }
    function cleanClasses(el) {
      const cl = el.classList;
      if (!cl || !cl.length) return [];
      const out = [];
      for (let i = 0; i < cl.length && out.length < 6; i += 1) {
        const c = cl[i];
        if (c && c.length <= 48 && !/^[0-9]/.test(c)) out.push(c);
      }
      return out;
    }
    function shortSelector(el) {
      if (!el || el.nodeType !== 1) return "";
      const tag = el.tagName.toLowerCase();
      if (el.id && /^[A-Za-z_][\\w-]{0,60}$/.test(el.id)) return "#" + el.id;
      const testId = el.getAttribute && (el.getAttribute("data-testid") || el.getAttribute("data-test-id"));
      if (testId && testId.length <= 48) return tag + '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
      const cl = el.classList;
      if (cl && cl.length) {
        let c1 = "";
        let c2 = "";
        for (let i = 0; i < cl.length; i += 1) {
          const c = cl[i];
          if (c && c.length <= 48 && !/^[0-9]/.test(c)) {
            if (!c1) c1 = c;
            else { c2 = c; break; }
          }
        }
        if (c1) return c2 ? tag + "." + c1 + "." + c2 : tag + "." + c1;
      }
      const parent = el.parentElement;
      if (parent) {
        let index = 1;
        let hasDup = false;
        let sib = el.previousElementSibling;
        while (sib) {
          if (sib.tagName === el.tagName) { index += 1; hasDup = true; }
          sib = sib.previousElementSibling;
        }
        if (!hasDup) {
          sib = el.nextElementSibling;
          while (sib) {
            if (sib.tagName === el.tagName) { hasDup = true; break; }
            sib = sib.nextElementSibling;
          }
        }
        if (hasDup) return tag + ":nth-of-type(" + index + ")";
      }
      return tag;
    }
    function fullSelector(el) {
      const parts = [];
      let cur = el;
      let steps = 0;
      while (cur && cur.nodeType === 1 && steps++ < 4) {
        const seg = shortSelector(cur);
        parts.unshift(seg);
        if (seg.startsWith("#") || seg.includes("[data-testid")) break;
        cur = cur.parentElement;
      }
      return parts.join(" > ");
    }
    return (target, measure = false) => {
      if (!target) return null;
      if (target.detail === "hover" && !("depth" in target) && !("cachedHover" in target)) {
        const hit = deepElementFromPoint(document, target.x, target.y);
        if (!hit?.isConnected) {
          lastHover = undefined;
          lastHoverRect = null;
          return null;
        }
        const b = hit.getBoundingClientRect();
        const rect = { x: b.x, y: b.y, width: b.width, height: b.height };
        if (lastHover?.deref() === hit) {
          if (
            lastHoverRect &&
            Math.abs(rect.x - lastHoverRect.x) < 0.5 &&
            Math.abs(rect.y - lastHoverRect.y) < 0.5 &&
            Math.abs(rect.width - lastHoverRect.width) < 0.5 &&
            Math.abs(rect.height - lastHoverRect.height) < 0.5
          ) {
            return { tagName: lastHoverTag, selector: lastHoverSel, rect: lastHoverRect, unchanged: true };
          }
          lastHoverRect = rect;
          return { tagName: lastHoverTag, selector: lastHoverSel, rect };
        }
        lastHover = new WeakRef(hit);
        lastHoverTag = hit.tagName.toLowerCase();
        lastHoverSel = fullSelector(hit);
        lastHoverRect = rect;
        return { tagName: lastHoverTag, selector: lastHoverSel, rect };
      }
      const fromCachedHover = Boolean(target.cachedHover);
      const anchored = "depth" in target;
      const hit = fromCachedHover
        ? lastHover?.deref()
        : anchored
          ? locked?.deref()
          : deepElementFromPoint(document, target.x, target.y);
      if (!hit?.isConnected) return null;
      if (!anchored && !fromCachedHover && target.lock) locked = new WeakRef(hit);
      const chain = [];
      let walk = hit;
      while (walk && walk.nodeType === 1 && chain.length < 10) {
        chain.push(walk);
        if (walk === document.body) break;
        walk = walk.parentElement ?? walk.getRootNode().host;
      }
      const clampedDepth = anchored ? Math.min(chain.length - 1, target.depth) : 0;
      const el = chain[clampedDepth] || hit;
      const { x, y, width, height } = el.getBoundingClientRect();
      const rect = { x, y, width, height };
      if (measure) return rect;
      const cs = getComputedStyle(el);
      let rawHtml = "";
      if (el.childElementCount > 40) {
        const clone = el.cloneNode(false);
        rawHtml = (clone && "outerHTML" in clone ? String(clone.outerHTML) : "").replace(/\\s+/g, " ").trim();
      } else {
        rawHtml = (el.outerHTML || "").replace(/\\s+/g, " ").trim();
      }
      const outerHtml = rawHtml.length > 1800 ? rawHtml.slice(0, 1800) + "…" : rawHtml;
      const text = String(el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 320);
      return {
        tagName: el.tagName.toLowerCase(),
        id: el.id || "",
        classes: cleanClasses(el),
        selector: fullSelector(el),
        role: el.getAttribute("role") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
        text,
        outerHtml,
        rect,
        styles: {
          fontFamily: cs.fontFamily || "",
          fontSize: cs.fontSize || "",
          fontWeight: cs.fontWeight || "",
          color: cs.color || "",
          backgroundColor: cs.backgroundColor || "",
          display: cs.display || "",
          padding: cs.padding || "",
          borderRadius: cs.borderRadius || "",
        },
        ancestors: chain.map((node) => ({ selector: shortSelector(node), tagName: node.tagName.toLowerCase() })),
        depth: clampedDepth,
      };
    };
  })()`;

const INSPECTOR_UNINIT = "__RAMULUS_INSPECTOR_UNINITIALIZED__";

function buildFastInspectScript(target: BrowserInspectionTarget): string {
  return `(typeof globalThis.ramulusInspect==="function"?globalThis.ramulusInspect(${JSON.stringify(target)}):"${INSPECTOR_UNINIT}")`;
}

function buildInspectScript(target: BrowserInspectionTarget): string {
  return `(globalThis.ramulusInspect ??= ${INSPECTOR_SCRIPT})(${JSON.stringify(target)})`;
}

function buildWarmInspectorScript(): string {
  return `((globalThis.ramulusInspect ??= ${INSPECTOR_SCRIPT}), true)`;
}

function inspectionDepth(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) ? Math.max(0, Math.min(9, value)) : 0;
}

interface StoredExtensionsDoc {
  profiles: Record<string, string[]>;
}

// Executed in the guest only. Leave silent previews and live call streams alone.
function pausePlayingMedia() {
  for (const media of document.querySelectorAll<HTMLMediaElement>("audio, video")) {
    if (!media.paused && !media.ended && !media.muted && media.volume > 0 && !media.srcObject) media.pause();
  }
}

const pauseMediaScript = `(${pausePlayingMedia.toString()})()`;

function pauseBackgroundMedia(guest: WebContents) {
  const main = guest.mainFrame;
  for (const frame of main.framesInSubtree) {
    if (frame.isDestroyed() || frame.detached || !webLink(frame.url)) continue;
    // Embedded players can live in a cross-origin frame. WebFrameMain only supports
    // the page world, so the script is constant, takes no data and grants no gesture.
    const paused =
      frame === main
        ? guest.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: pauseMediaScript }])
        : frame.executeJavaScript(pauseMediaScript);
    void paused.catch(() => {}); // The frame may have navigated or closed.
  }
}

export interface BrowserControllerDeps {
  getShortcuts?: () => ShortcutPrefs;
  desktopData: string;
  handle: <A extends unknown[], R>(channel: string, fn: (win: BrowserWindow, ...args: A) => R) => void;
  isQuitting: () => boolean;
  getLocale?: () => Locale;
}

export function createDesktopBrowserController(deps: BrowserControllerDeps) {
  const ownedGuests = new WeakMap<BrowserWindow, Set<WebContents>>();
  const guestOwners = new WeakMap<WebContents, BrowserWindow>();
  const tabVisibility = new WeakMap<WebContents, boolean>();
  const playingMedia = new WeakSet<WebContents>();
  const activities = new WeakMap<Electron.Session, ReturnType<typeof createBrowserActivity>>();
  const windows = new Set<BrowserWindow>();
  const attachedDebuggers = new WeakSet<WebContents>();
  const dockedDevToolsByGuest = new WeakMap<WebContents, WebContents>();
  const boundGuestsBySession = new Map<string, WebContents>();
  const canDetach = new WeakMap<WebContents, () => boolean>();
  type Reservation = { id: string; owner: WebContents; target: BrowserWindow; guest?: WebContents };
  const transfers = new Map<string, Reservation>();
  function reserveSessions(source: BrowserWindow, target: BrowserWindow, ids: string[]) {
    const candidates = [...new Set(ids)].map((id): Reservation => {
      const owner = boundGuestsBySession.get(id);
      if (!owner || guestOwners.get(owner) !== source || !canDetach.get(owner)?.() || transfers.has(id))
        throw Error("Browser session unavailable");
      return { id, owner, target };
    });
    for (const candidate of candidates) transfers.set(candidate.id, candidate);
    return {
      ready: () =>
        candidates.every(({ id, owner, guest }) => {
          return (
            getBoundGuest(id) === owner &&
            canDetach.get(owner)?.() &&
            guest &&
            !guest.isDestroyed() &&
            guestOwners.get(guest) === target &&
            sessionIdByGuest.get(guest) === id
          );
        }),
      release(commit: boolean) {
        for (const candidate of candidates) {
          const { id, guest } = candidate;
          if (transfers.get(id) !== candidate) continue;
          transfers.delete(id);
          if (commit && guest && !guest.isDestroyed() && sessionIdByGuest.get(guest) === id) {
            boundGuestsBySession.set(id, guest);
            onSessionAttach?.(id, guest);
          }
        }
      },
    };
  }
  const sessionIdByGuest = new WeakMap<WebContents, string>();
  let onSessionAttach: ((sessionId: string, wc: WebContents) => void) | null = null;
  const extensionsFile = join(deps.desktopData, "browser-extensions.json");
  let serverCache: { key: string; at: number; data: BrowserDiscoveredServer[] } | null = null;

  async function readStoredExtensions(): Promise<StoredExtensionsDoc> {
    try {
      const raw = await readFile(extensionsFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredExtensionsDoc>;
      if (!parsed || typeof parsed.profiles !== "object" || !parsed.profiles) return { profiles: {} };
      const profiles: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(parsed.profiles)) {
        if (PROFILE_ID_RE.test(k) && Array.isArray(v)) {
          profiles[k] = v.filter((p): p is string => typeof p === "string" && isAbsolute(p));
        }
      }
      return { profiles };
    } catch {
      return { profiles: {} };
    }
  }

  async function writeStoredExtensions(doc: StoredExtensionsDoc): Promise<void> {
    await mkdir(deps.desktopData, { recursive: true, mode: 0o700 });
    const tmp = `${extensionsFile}.tmp`;
    await writeFile(tmp, JSON.stringify(doc, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, extensionsFile);
  }

  function configureSession(ses: Electron.Session, partition: string) {
    if (activities.has(ses)) return;
    attachWebAuthnPicker(
      ses,
      (guest) => guestOwners.get(guest),
      () => normalizeDesktopLocale(deps.getLocale?.()),
    );
    const profileId = PARTITION_RE.exec(partition)?.[1];
    if (profileId) {
      activities.set(
        ses,
        createBrowserActivity({
          session: ses,
          profile: profileId,
          directory: deps.desktopData,
          owner: (guest) => guestOwners.get(guest),
          locale: () => normalizeDesktopLocale(deps.getLocale?.()),
          changed: (count) => {
            for (const win of windows)
              if (!deps.isQuitting() && !win.isDestroyed())
                win.webContents.send("ramulus:browser-activity-changed", profileId, count);
          },
        }),
      );
      void readStoredExtensions()
        .then(async (doc) => {
          const dirs = doc.profiles[profileId] ?? [];
          for (const dir of dirs) {
            if (!existsSync(join(dir, "manifest.json"))) continue;
            await ses.extensions.loadExtension(dir, { allowFileAccess: false }).catch(() => {});
          }
        })
        .catch(() => {});
    }
  }

  function getSessionForProfile(profileId: unknown): { ses: Electron.Session; id: string; partition: string } {
    const partition = browserPartition(profileId);
    if (!partition) throw new Error("Invalid browser profile");
    const ses = session.fromPartition(partition);
    configureSession(ses, partition);
    return { ses, id: String(profileId).trim().toLowerCase(), partition };
  }

  function findOwnedGuest(win: BrowserWindow, guestId: unknown): WebContents | undefined {
    if (typeof guestId !== "number" || !Number.isInteger(guestId)) throw new Error("Invalid browser guest");
    const set = ownedGuests.get(win);
    if (!set) return undefined;
    for (const guest of set) {
      if (guest.id === guestId && !guest.isDestroyed()) return guest;
    }
    return undefined;
  }

  function getOwnedGuest(win: BrowserWindow, guestId: unknown): WebContents {
    const guest = findOwnedGuest(win, guestId);
    if (!guest) throw new Error("Unknown browser guest");
    return guest;
  }

  function attachWindow(win: BrowserWindow) {
    const guests = new Set<WebContents>();
    ownedGuests.set(win, guests);
    windows.add(win);
    win.once("closed", () => {
      guests.clear();
      windows.delete(win);
    });

    win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
      // Always strip any renderer-supplied preload and force isolated sandboxed guest execution.
      delete webPreferences.preload;
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      webPreferences.webSecurity = true;
      webPreferences.allowRunningInsecureContent = false;
      webPreferences.webviewTag = false;
      // Performance & anti-jump defaults for embedded browser guests:
      // throttle background tabs, never steal focus on redirects/background loads,
      // prevent modal dialog loops, disable unused spellcheck, enable native macOS scroll bounce & V8 code cache.
      webPreferences.backgroundThrottling = true;
      webPreferences.focusOnNavigation = false;
      webPreferences.safeDialogs = true;
      webPreferences.navigateOnDragDrop = false;
      webPreferences.spellcheck = false;
      webPreferences.scrollBounce = process.platform === "darwin";
      webPreferences.v8CacheOptions = "code";

      const src = typeof params.src === "string" ? params.src.trim() : "";
      if (isDevToolsPartition(params.partition)) {
        if (src && src !== "about:blank") {
          event.preventDefault();
        }
        return;
      }
      if (!isAllowedBrowserPartition(params.partition)) {
        event.preventDefault();
        return;
      }
      if (src && src !== "about:blank" && !webLink(src)) {
        event.preventDefault();
        return;
      }
      configureSession(session.fromPartition(params.partition), params.partition);
    });

    win.webContents.on("did-attach-webview", (_event, guest) => {
      guests.add(guest);
      guestOwners.set(guest, win);
      if (process.platform === "darwin") {
        guest.on("dom-ready", () => {
          if (!webLink(guest.getURL())) return;
          const frame = guest.mainFrame;
          void guest
            .executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: `(${watchPasskeyClick.toString()})()` }])
            .then((clicked) => {
              if (
                clicked === true &&
                !deps.isQuitting() &&
                !win.isDestroyed() &&
                !guest.isDestroyed() &&
                guest.mainFrame === frame
              ) {
                win.webContents.send("ramulus:browser-passkey-hint", guest.id);
              }
            })
            .catch(() => {}); // Guest navigated or closed.
        });
      }
      // Isolate per-tab zoom so zooming one tab or changing app display scale never jumps sibling tabs of the same origin.
      try {
        (
          guest as WebContents & { setZoomMode?: (mode: "default" | "isolated" | "manual" | "disabled") => void }
        ).setZoomMode?.("isolated");
      } catch {
        // Ignore if mocked or unavailable.
      }
      let errorCount = 0;
      let warningCount = 0;
      let lastEmittedErrors = 0;
      let lastEmittedWarnings = 0;
      let errorEmitTimer: ReturnType<typeof setTimeout> | null = null;
      const flushErrorCount = () => {
        if (errorEmitTimer !== null) {
          clearTimeout(errorEmitTimer);
          errorEmitTimer = null;
        }
        if (errorCount === lastEmittedErrors && warningCount === lastEmittedWarnings) return;
        lastEmittedErrors = errorCount;
        lastEmittedWarnings = warningCount;
        if (!deps.isQuitting() && !win.isDestroyed()) {
          win.webContents.send("ramulus:browser-error-count", {
            guestId: guest.id,
            errors: errorCount,
            warnings: warningCount,
          });
        }
      };
      const scheduleErrorCount = () => {
        if (errorCount === lastEmittedErrors && warningCount === lastEmittedWarnings) return;
        if (errorEmitTimer !== null) return;
        errorEmitTimer = setTimeout(() => {
          errorEmitTimer = null;
          flushErrorCount();
        }, 250);
        errorEmitTimer.unref?.();
      };
      guest.once("destroyed", () => {
        if (errorEmitTimer !== null) {
          clearTimeout(errorEmitTimer);
          errorEmitTimer = null;
        }
        guests.delete(guest);
        guestOwners.delete(guest);
        attachedDebuggers.delete(guest);
        dockedDevToolsByGuest.delete(guest);
        const boundSid = sessionIdByGuest.get(guest);
        if (boundSid && boundGuestsBySession.get(boundSid) === guest) {
          boundGuestsBySession.delete(boundSid);
        }
        sessionIdByGuest.delete(guest);
      });
      guest.on("did-navigate", () => {
        playingMedia.delete(guest);
        if (errorCount > 0 || warningCount > 0 || lastEmittedErrors > 0 || lastEmittedWarnings > 0) {
          errorCount = 0;
          warningCount = 0;
          flushErrorCount();
        }
      });
      guest.on("console-message", (event: unknown, legacyLevel?: unknown) => {
        const level =
          typeof legacyLevel === "number"
            ? legacyLevel
            : typeof (event as { level?: unknown })?.level === "number"
              ? (event as { level: number }).level
              : typeof (event as { level?: unknown })?.level === "string"
                ? (event as { level: string }).level === "error"
                  ? 3
                  : (event as { level: string }).level === "warning"
                    ? 2
                    : 0
                : 0;
        if (level >= 3) {
          const next = Math.min(999, errorCount + 1);
          if (next !== errorCount) {
            errorCount = next;
            scheduleErrorCount();
          }
        } else if (level === 2) {
          const next = Math.min(999, warningCount + 1);
          if (next !== warningCount) {
            warningCount = next;
            scheduleErrorCount();
          }
        }
      });
      guest.on("devtools-opened", () => {
        if (!deps.isQuitting() && !win.isDestroyed()) {
          win.webContents.send("ramulus:browser-devtools-changed", { guestId: guest.id, open: true });
        }
      });
      guest.on("devtools-closed", () => {
        if (!deps.isQuitting() && !win.isDestroyed()) {
          win.webContents.send("ramulus:browser-devtools-changed", { guestId: guest.id, open: false });
        }
      });
      guest.on("render-process-gone", (_e, details) => {
        playingMedia.delete(guest);
        if (!deps.isQuitting() && !win.isDestroyed()) {
          win.webContents.send("ramulus:browser-guest-crashed", {
            guestId: guest.id,
            reason: details.reason || "crashed",
          });
        }
      });
      // A movie can be playing through a quiet passage when another tab starts.
      // Muted autoplay also counts as playback, so only sound can trigger a pause.
      guest.on("media-started-playing", () => playingMedia.add(guest));
      guest.on("media-paused", () => playingMedia.delete(guest));
      guest.on("audio-state-changed", ({ audible }) => {
        if (deps.isQuitting() || win.isDestroyed() || guest.isDestroyed()) return;
        win.webContents.send("ramulus:browser-media-changed", { guestId: guest.id, audible });
        if (!audible || guest.audioMuted || tabVisibility.get(guest) !== true) return;
        for (const other of guests) {
          if (tabVisibility.get(other) !== false || other.isDestroyed() || other.audioMuted) continue;
          if (playingMedia.has(other) || other.isCurrentlyAudible()) pauseBackgroundMedia(other);
        }
      });
      canDetach.set(
        guest,
        attachBrowserPage(guest, win, guestOwners, () => normalizeDesktopLocale(deps.getLocale?.()), deps.isQuitting),
      );
      guest.on("found-in-page", (_e, result) => {
        if (!deps.isQuitting() && !win.isDestroyed()) {
          win.webContents.send("ramulus:browser-found-in-page", {
            guestId: guest.id,
            activeMatchOrdinal: result.activeMatchOrdinal,
            matches: result.matches,
            finalUpdate: result.finalUpdate,
          });
        }
      });
      guest.on("before-input-event", (event, input) => {
        if (deps.isQuitting() || win.isDestroyed()) return;
        if (!shouldForwardWebviewInput(input, process.platform === "darwin", deps.getShortcuts?.())) return;
        event.preventDefault();
        win.webContents.send("ramulus:webview-shortcut", {
          key: input.key,
          ...(input.code ? { code: input.code } : {}),
          metaKey: Boolean(input.meta),
          ctrlKey: Boolean(input.control),
          altKey: Boolean(input.alt),
          shiftKey: Boolean(input.shift),
        });
      });
    });
  }

  async function probeAndCacheCandidates(
    candidates: EnrichedDesktopServerCandidate[],
    wsReal: string | null,
    cacheKey: string,
  ): Promise<BrowserDiscoveredServer[]> {
    const probed = await mapLimit(candidates, 6, (item) => probeLocalHttpServer(item, wsReal));
    const data = probed
      .filter((row): row is BrowserDiscoveredServer => row !== null)
      .sort((a, b) => Number(b.workspaceMatch) - Number(a.workspaceMatch) || a.port - b.port);
    serverCache = { key: cacheKey, at: Date.now(), data };
    return data;
  }

  async function discoverLocalServersWindows(workspacePath: string | null): Promise<BrowserDiscoveredServer[]> {
    const wsReal = workspacePath ? await realpath(workspacePath).catch(() => workspacePath) : null;
    const cacheKey = wsReal ?? "";
    const excludedPids = new Set<number>([process.pid]);
    const [v4Res, v6Res] = await Promise.allSettled([
      execFileAsync("netstat", ["-ano", "-p", "tcp"], {
        timeout: 2000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }),
      execFileAsync("netstat", ["-ano", "-p", "tcpv6"], {
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }),
    ]);
    if (v4Res.status !== "fulfilled") return [];
    let netstatOut = v4Res.value.stdout;
    if (v6Res.status === "fulfilled" && v6Res.value.stdout) {
      netstatOut = `${netstatOut}\n${v6Res.value.stdout}`;
    }

    const rawListeners = parseWindowsNetstatListening(netstatOut).filter((item) => !excludedPids.has(item.pid));
    if (!rawListeners.length) {
      serverCache = { key: cacheKey, at: Date.now(), data: [] };
      return [];
    }

    const pids = [...new Set(rawListeners.map((l) => l.pid))].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
    let procInfoMap = new Map<number, ProcessMeta>();
    try {
      const filterExpr = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
      const { stdout } = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Filter '${filterExpr}' | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress`,
        ],
        { timeout: 2500, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      );
      procInfoMap = parseWindowsProcessJson(stdout);
    } catch {
      try {
        const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
          timeout: 2000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        });
        for (const [pid, name] of parseWindowsTasklistCsv(stdout)) {
          procInfoMap.set(pid, { pid, ppid: 0, name, commandLine: "" });
        }
      } catch {
        // Best-effort process name enrichment; continue with port discovery.
      }
    }

    const uniqueByPidPort = new Map<string, ListeningSocketRow>();
    for (const item of rawListeners) {
      const k = `${item.pid}:${item.port}`;
      const existing = uniqueByPidPort.get(k);
      if (!existing || (existing.host === "[::1]" && item.host === "127.0.0.1")) {
        uniqueByPidPort.set(k, item);
      }
    }

    const wsNorm = wsReal ? wsReal.replaceAll("/", "\\").toLowerCase() : null;
    const candidates: EnrichedDesktopServerCandidate[] = [];
    for (const item of uniqueByPidPort.values()) {
      const info = procInfoMap.get(item.pid);
      const procName = info?.name ? info.name.replace(/\.exe$/iu, "") : item.process;
      const commandLine = info?.commandLine ?? "";
      const ppid = info?.ppid ?? 0;
      const cmdNorm = commandLine.replaceAll("/", "\\").toLowerCase();
      const workspaceMatch = Boolean(wsNorm && cmdNorm.includes(wsNorm));
      const cwd = workspaceMatch && wsReal ? wsReal : "";
      if (
        shouldIgnoreDevServerCandidate({
          pid: item.pid,
          ppid,
          process: procName,
          commandLine,
          cwd,
          host: item.host,
          port: item.port,
          workspaceMatch,
          excludedPids,
        })
      ) {
        continue;
      }
      const { framework, isKnownDevServer } = detectDevServerFramework(procName, commandLine);
      candidates.push({
        ...item,
        process: procName,
        ppid,
        commandLine,
        cwd,
        workspaceMatch,
        framework,
        isKnownDevServer,
      });
    }

    candidates.sort(
      (a, b) =>
        Number(b.workspaceMatch) - Number(a.workspaceMatch) ||
        Number(b.isKnownDevServer) - Number(a.isKnownDevServer) ||
        a.port - b.port,
    );
    return probeAndCacheCandidates(candidates.slice(0, MAX_PROBE_CANDIDATES), wsReal, cacheKey);
  }

  const serverDiscoverFlights = new Map<string, Promise<BrowserDiscoveredServer[]>>();

  async function discoverLocalServers(workspacePath: unknown): Promise<BrowserDiscoveredServer[]> {
    const wsRaw = typeof workspacePath === "string" && isAbsolute(workspacePath) ? workspacePath : null;
    const wsReal = wsRaw ? await realpath(wsRaw).catch(() => wsRaw) : null;
    const cacheKey = wsReal ?? "";
    if (serverCache && serverCache.key === cacheKey && Date.now() - serverCache.at < SERVER_CACHE_MS) {
      return serverCache.data;
    }
    const inflight = serverDiscoverFlights.get(cacheKey);
    if (inflight) return inflight;
    const run = (async (): Promise<BrowserDiscoveredServer[]> => {
      if (process.platform === "win32") {
        return discoverLocalServersWindows(wsRaw);
      }
      if (process.platform !== "darwin" && process.platform !== "linux") return [];
      const excludedPids = new Set<number>([process.pid]);
      let listenOut = "";
      try {
        const { stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"], {
          timeout: 2000,
          maxBuffer: 2 * 1024 * 1024,
        });
        listenOut = stdout;
      } catch {
        return [];
      }
      const listeners = parseLsofListening(listenOut).filter(
        (item) => !excludedPids.has(item.pid) && !IGNORED_DEV_SERVER_PROCESSES.has(normalizeProcessKey(item.process)),
      );
      if (!listeners.length) {
        serverCache = { key: cacheKey, at: Date.now(), data: [] };
        return [];
      }

      const uniqueByPidPort = new Map<string, ListeningSocketRow>();
      for (const item of listeners) {
        const k = `${item.pid}:${item.port}`;
        const existing = uniqueByPidPort.get(k);
        if (!existing || (existing.host === "[::1]" && item.host === "127.0.0.1")) {
          uniqueByPidPort.set(k, item);
        }
      }

      const pids = [...new Set([...uniqueByPidPort.values()].map((l) => l.pid))];
      const pidArg = pids.join(",");
      const [cwdRes, psRes] = await Promise.allSettled([
        execFileAsync("lsof", ["-a", "-d", "cwd", "-p", pidArg, "-F", "pn"], {
          timeout: 2000,
          maxBuffer: 1024 * 1024,
        }),
        execFileAsync("ps", ["-ww", "-o", "pid=,ppid=,args=", "-p", pidArg], {
          timeout: 2000,
          maxBuffer: 2 * 1024 * 1024,
        }),
      ]);
      const cwdMap = cwdRes.status === "fulfilled" ? parseLsofCwd(cwdRes.value.stdout) : new Map<number, string>();
      const psMap =
        psRes.status === "fulfilled" ? parsePsProcessTable(psRes.value.stdout) : new Map<number, ProcessMeta>();

      const candidates: EnrichedDesktopServerCandidate[] = [];
      for (const item of uniqueByPidPort.values()) {
        const cwd = cwdMap.get(item.pid) ?? "";
        const meta = psMap.get(item.pid);
        const commandLine = meta?.commandLine ?? "";
        const ppid = meta?.ppid ?? 0;
        const workspaceMatch =
          !!wsReal &&
          (cwd === wsReal || cwd.startsWith(`${wsReal}${sep}`) || (!cwd && commandLine.includes(`${wsReal}${sep}`)));
        if (
          shouldIgnoreDevServerCandidate({
            pid: item.pid,
            ppid,
            process: item.process,
            commandLine,
            cwd,
            host: item.host,
            port: item.port,
            workspaceMatch,
            excludedPids,
          })
        ) {
          continue;
        }
        const { framework, isKnownDevServer } = detectDevServerFramework(item.process, commandLine);
        candidates.push({
          ...item,
          ppid,
          commandLine,
          cwd,
          workspaceMatch,
          framework,
          isKnownDevServer,
        });
      }

      candidates.sort(
        (a, b) =>
          Number(b.workspaceMatch) - Number(a.workspaceMatch) ||
          Number(b.isKnownDevServer) - Number(a.isKnownDevServer) ||
          a.port - b.port,
      );
      return probeAndCacheCandidates(candidates.slice(0, MAX_PROBE_CANDIDATES), wsReal, cacheKey);
    })().finally(() => {
      if (serverDiscoverFlights.get(cacheKey) === run) serverDiscoverFlights.delete(cacheKey);
    });
    serverDiscoverFlights.set(cacheKey, run);
    return run;
  }

  function registerHandlers() {
    const { handle } = deps;

    handle("ramulus:browser-discover-servers", (_win, workspacePath: unknown) => discoverLocalServers(workspacePath));

    handle("ramulus:browser-capture", async (win, guestId: unknown, rect: unknown): Promise<BrowserCaptureResult> => {
      const guest = getOwnedGuest(win, guestId);
      let clip: Electron.Rectangle | undefined;
      if (rect && typeof rect === "object") {
        const r = rect as Partial<BrowserElementRect>;
        if (
          typeof r.x === "number" &&
          typeof r.y === "number" &&
          typeof r.width === "number" &&
          typeof r.height === "number" &&
          Number.isFinite(r.x) &&
          Number.isFinite(r.y) &&
          Number.isFinite(r.width) &&
          Number.isFinite(r.height)
        ) {
          const zoom = guest.getZoomFactor();
          const x = Math.max(0, Math.floor(r.x * zoom));
          const y = Math.max(0, Math.floor(r.y * zoom));
          clip = {
            x,
            y,
            width: Math.max(1, Math.ceil((r.x + r.width) * zoom) - x),
            height: Math.max(1, Math.ceil((r.y + r.height) * zoom) - y),
          };
        }
      }
      const image = await guest.capturePage(clip);
      const size = image.getSize();
      return { dataUrl: image.toDataURL(), width: size.width, height: size.height };
    });

    handle("ramulus:browser-copy-image", async (_win, dataUrl: unknown) => {
      if (
        typeof dataUrl !== "string" ||
        !dataUrl.startsWith("data:image/png;base64,") ||
        dataUrl.length > MAX_IMAGE_DATA_URL_BYTES
      ) {
        throw new Error("Invalid PNG screenshot payload");
      }
      const base64 = dataUrl.slice("data:image/png;base64,".length);
      const png = Buffer.from(base64, "base64");
      await clipboard.write([new ElectronClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) })]);
    });

    handle("ramulus:browser-copy-text", (_win, text: unknown) => {
      if (typeof text !== "string" || text.length > 64 * 1024) throw new Error("Invalid browser clipboard text");
      clipboard.writeText(text);
    });

    handle("ramulus:browser-save-image", async (win, dataUrl: unknown, defaultName: unknown) => {
      if (
        typeof dataUrl !== "string" ||
        !dataUrl.startsWith("data:image/png;base64,") ||
        dataUrl.length > MAX_IMAGE_DATA_URL_BYTES
      ) {
        throw new Error("Invalid PNG screenshot payload");
      }
      const safeName =
        typeof defaultName === "string" && defaultName.trim()
          ? defaultName.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80)
          : "screenshot.png";
      const fileName = safeName.endsWith(".png") ? safeName : `${safeName}.png`;
      const copy = DESKTOP_MISC_COPY[normalizeDesktopLocale(deps.getLocale?.())];
      const result = await dialog.showSaveDialog(win, {
        defaultPath: fileName,
        filters: [{ name: copy.browserPngFilter, extensions: ["png"] }],
      });
      if (result.canceled || !result.filePath) return null;
      const base64 = dataUrl.slice("data:image/png;base64,".length);
      await writeFile(result.filePath, Buffer.from(base64, "base64"));
      return result.filePath;
    });

    handle(
      "ramulus:browser-inspect-at",
      async (win, guestId: unknown, input: unknown): Promise<BrowserInspectedElement | null> => {
        const guest = getOwnedGuest(win, guestId);
        if (!input || typeof input !== "object") return null;
        const { x, y, lock, depth, cachedHover } = input as {
          x?: unknown;
          y?: unknown;
          lock?: unknown;
          depth?: unknown;
          cachedHover?: unknown;
        };
        let target: BrowserInspectionTarget;
        if (cachedHover === true) {
          target = { cachedHover: true };
        } else if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
          target = { x, y, lock: lock === true, detail: "full" };
        } else if (typeof depth === "number") {
          target = { depth: inspectionDepth(depth), detail: "full" };
        } else {
          return null;
        }
        let result = (await guest.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
          { code: buildFastInspectScript(target) },
        ])) as BrowserInspectedElement | typeof INSPECTOR_UNINIT | null;
        if (result === INSPECTOR_UNINIT) {
          result = (await guest.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
            { code: buildInspectScript(target) },
          ])) as BrowserInspectedElement | null;
        }
        return result ?? null;
      },
    );

    handle(
      "ramulus:browser-inspect-hover",
      async (win, guestId: unknown, x: unknown, y: unknown): Promise<BrowserHoverHit | null> => {
        const guest = getOwnedGuest(win, guestId);
        if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
          return null;
        }
        const target: BrowserInspectionTarget = { x, y, detail: "hover" };
        let result = (await guest.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
          { code: buildFastInspectScript(target) },
        ])) as BrowserHoverHit | typeof INSPECTOR_UNINIT | null;
        if (result === INSPECTOR_UNINIT) {
          result = (await guest.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
            { code: buildInspectScript(target) },
          ])) as BrowserHoverHit | null;
        }
        return result ?? null;
      },
    );

    handle("ramulus:browser-warm-inspector", async (win, guestId: unknown): Promise<void> => {
      const guest = getOwnedGuest(win, guestId);
      await guest
        .executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: buildWarmInspectorScript() }])
        .catch(() => {});
    });

    handle(
      "ramulus:browser-measure-locked",
      async (win, guestId: unknown, depth: unknown): Promise<BrowserElementRect | null> => {
        const guest = getOwnedGuest(win, guestId);
        return (await guest.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
          { code: `globalThis.ramulusInspect?.({ depth: ${inspectionDepth(depth)} }, true) ?? null` },
        ])) as BrowserElementRect | null;
      },
    );

    handle(
      "ramulus:browser-wheel",
      (win, guestId: unknown, x: unknown, y: unknown, deltaX: unknown, deltaY: unknown) => {
        const guest = getOwnedGuest(win, guestId);
        if (
          typeof x !== "number" ||
          typeof y !== "number" ||
          typeof deltaX !== "number" ||
          typeof deltaY !== "number" ||
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          !Number.isFinite(deltaX) ||
          !Number.isFinite(deltaY)
        ) {
          return;
        }
        const zoom = guest.getZoomFactor();
        guest.sendInputEvent({
          type: "mouseWheel",
          x: Math.round(x * zoom),
          y: Math.round(y * zoom),
          deltaX: Math.round(-deltaX),
          deltaY: Math.round(-deltaY),
          canScroll: true,
        });
      },
    );

    handle("ramulus:browser-set-appearance", async (win, guestId: unknown, mode: unknown) => {
      const guest = getOwnedGuest(win, guestId);
      const appearance: BrowserAppearanceOverride = mode === "light" || mode === "dark" ? mode : "system";
      try {
        if (appearance === "system") {
          if (guest.debugger.isAttached()) {
            await guest.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] }).catch(() => {});
            try {
              guest.debugger.detach();
            } catch {
              // Ignore detach errors if guest already navigated/closed.
            }
            attachedDebuggers.delete(guest);
          }
          return;
        }
        if (!guest.debugger.isAttached()) {
          guest.debugger.attach("1.3");
          attachedDebuggers.add(guest);
          guest.debugger.once("detach", () => attachedDebuggers.delete(guest));
        }
        await guest.debugger.sendCommand("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: appearance }],
        });
      } catch {
        // Fallback: if debugger cannot attach, inject color-scheme hint into the isolated world.
        const scheme = appearance === "system" ? "" : appearance;
        await guest
          .executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
            { code: `document.documentElement.style.colorScheme = ${JSON.stringify(scheme)};` },
          ])
          .catch(() => {});
      }
    });

    handle("ramulus:browser-devtools", (win, guestId: unknown, action: unknown, options?: unknown) => {
      const guest = getOwnedGuest(win, guestId);
      const isOpen = guest.isDevToolsOpened();
      const opts =
        options && typeof options === "object" ? (options as BrowserDevToolsOptions) : ({} as BrowserDevToolsOptions);
      if (action === "close" || (action === "toggle" && isOpen)) {
        guest.closeDevTools();
        dockedDevToolsByGuest.delete(guest);
        return false;
      }
      if (typeof opts.devToolsGuestId === "number" && Number.isInteger(opts.devToolsGuestId)) {
        const dtGuest = getOwnedGuest(win, opts.devToolsGuestId);
        const existingTarget = dockedDevToolsByGuest.get(guest);
        if (isOpen && existingTarget === dtGuest) {
          return true;
        }
        if (isOpen) {
          guest.closeDevTools();
        }
        try {
          guest.setDevToolsWebContents(dtGuest);
          dockedDevToolsByGuest.set(guest, dtGuest);
          guest.openDevTools({ mode: "detach", activate: false });
          return true;
        } catch {
          dockedDevToolsByGuest.delete(guest);
          guest.openDevTools({ mode: "detach" });
          return true;
        }
      }
      if (isOpen && dockedDevToolsByGuest.has(guest)) {
        guest.closeDevTools();
        dockedDevToolsByGuest.delete(guest);
      }
      guest.openDevTools({ mode: "detach" });
      return true;
    });

    handle("ramulus:browser-find", (win, guestId: unknown, text: unknown, options: unknown) => {
      const guest = getOwnedGuest(win, guestId);
      if (typeof text !== "string" || !text) {
        guest.stopFindInPage("clearSelection");
        return;
      }
      const opts = options && typeof options === "object" ? (options as Record<string, unknown>) : {};
      guest.findInPage(text, {
        forward: opts.forward !== false,
        findNext: opts.findNext === true,
        matchCase: opts.matchCase === true,
      });
    });

    handle("ramulus:browser-stop-find", (win, guestId: unknown) => {
      const guest = getOwnedGuest(win, guestId);
      guest.stopFindInPage("clearSelection");
    });

    handle(
      "ramulus:browser-import-cookies",
      async (_win, profileId: unknown, rawText: unknown, defaultUrl?: unknown): Promise<BrowserCookieImportResult> => {
        const { ses } = getSessionForProfile(profileId);
        const copy = DESKTOP_MISC_COPY[normalizeDesktopLocale(deps.getLocale?.())];
        if (typeof rawText !== "string" || rawText.length > MAX_IMPORT_BYTES) {
          return {
            imported: 0,
            skipped: 0,
            errors: [copy.browserCookiePayloadLimit],
          };
        }
        const parsed = parseCookiesInput(rawText, typeof defaultUrl === "string" ? defaultUrl : undefined);
        let imported = 0;
        let skipped = parsed.skipped;
        const errors = [...parsed.errors];
        for (const cookie of parsed.cookies) {
          try {
            await ses.cookies.set(cookie);
            imported += 1;
          } catch (error) {
            skipped += 1;
            if (errors.length < 5) {
              errors.push(`${cookie.name}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        return { imported, skipped, errors };
      },
    );

    handle("ramulus:browser-detect-local", async (): Promise<DetectedLocalBrowser[]> => {
      return detectLocalBrowsers();
    });

    handle("ramulus:browser-import-local", async (_win, request: unknown): Promise<BrowserLocalImportResult> => {
      const locale = normalizeDesktopLocale(deps.getLocale?.());
      const copy = DESKTOP_MISC_COPY[locale];
      if (!request || typeof request !== "object") {
        return {
          cookiesImported: 0,
          cookiesSkipped: 0,
          bookmarks: [],
          warnings: [],
          error: copy.browserInvalidRequest,
        };
      }
      const req = request as Partial<BrowserLocalImportRequest>;
      const { ses } = getSessionForProfile(req.targetProfileId);
      const domains = Array.isArray(req.domains)
        ? req.domains.filter((d): d is string => typeof d === "string" && d.trim().length > 0).slice(0, 32)
        : undefined;
      return importFromLocalBrowser(
        {
          browserId: req.browserId as BrowserLocalImportRequest["browserId"],
          sourceProfileId: typeof req.sourceProfileId === "string" ? req.sourceProfileId : "",
          targetProfileId: typeof req.targetProfileId === "string" ? req.targetProfileId : "default",
          importCookies: req.importCookies !== false,
          importBookmarks: req.importBookmarks === true,
          ...(domains?.length ? { domains } : {}),
        },
        (cookie) => ses.cookies.set(cookie),
        locale ? { locale } : undefined,
      );
    });

    handle("ramulus:browser-pick-import-file", async (win, kind: unknown) => {
      if (kind !== "cookies" && kind !== "bookmarks") throw new Error("Invalid import file kind");
      const copy = DESKTOP_MISC_COPY[normalizeDesktopLocale(deps.getLocale?.())];
      const filters =
        kind === "cookies"
          ? [
              {
                name: copy.browserCookiesFilter,
                extensions: ["json", "txt"],
              },
            ]
          : [{ name: copy.browserBookmarksFilter, extensions: ["html", "htm"] }];
      const result = await dialog.showOpenDialog(win, { properties: ["openFile"], filters });
      if (result.canceled || !result.filePaths[0]) return null;
      const filePath = result.filePaths[0];
      const info = await stat(filePath);
      if (info.size > MAX_IMPORT_BYTES) {
        throw new Error(copy.browserImportTooLarge);
      }
      const content = await readFile(filePath, "utf8");
      return { name: basename(filePath), content };
    });

    handle("ramulus:browser-set-visibility", (win, guestId: unknown, visible: unknown) => {
      const guest = getOwnedGuest(win, guestId);
      // Never set `backgroundThrottling = false` on a guest inside the main BrowserWindow:
      // Chromium would keep swapping frames for the entire window even while minimized/occluded.
      // Always keep background throttling enabled so hidden keep-alive tabs and occluded windows throttle cleanly.
      guest.setBackgroundThrottling?.(true);
      if (typeof visible === "boolean") tabVisibility.set(guest, visible);
    });

    handle("ramulus:browser-bind-session", (win, guestId: unknown, sessionId: unknown) => {
      // Profile switches can destroy the guest before React sends its cleanup.
      const guest = sessionId === null ? findOwnedGuest(win, guestId) : getOwnedGuest(win, guestId);
      if (!guest) return;
      const prev = sessionIdByGuest.get(guest);
      if (typeof sessionId === "string" && sessionId.trim()) {
        const id = sessionId.trim();
        const lease = transfers.get(id);
        const previous = getBoundGuest(id);
        if (lease && lease.target !== win && lease.owner !== guest) throw Error("Browser transfer pending");
        if (
          previous &&
          previous !== guest &&
          guestOwners.get(previous) !== win &&
          !(lease?.owner === previous && lease.target === win)
        )
          throw Error("Browser session in use");
        if (lease?.target === win) {
          if (prev && prev !== id) throw Error("Browser guest already bound");
          lease.guest = guest;
          sessionIdByGuest.set(guest, id);
          return;
        }
      }
      if (prev && boundGuestsBySession.get(prev) === guest) {
        boundGuestsBySession.delete(prev);
      }
      if (typeof sessionId === "string" && sessionId.trim()) {
        const sid = sessionId.trim();
        boundGuestsBySession.set(sid, guest);
        sessionIdByGuest.set(guest, sid);
        onSessionAttach?.(sid, guest);
      } else {
        sessionIdByGuest.delete(guest);
      }
    });

    handle("ramulus:browser-activity", (_win, profileId: unknown, action?: BrowserActivityAction) => {
      const { ses } = getSessionForProfile(profileId);
      return activities.get(ses)?.activity(action);
    });
    handle("ramulus:browser-delete-profile", async (_win, profileId: unknown) => {
      const { ses, id } = getSessionForProfile(profileId);
      if (id === "default") throw new Error("Cannot delete the default profile");
      activities.get(ses)?.clear(true);
      await ses.clearCache();
      await ses.clearStorageData();
      await ses.clearAuthCache();
      for (const ext of ses.extensions.getAllExtensions()) {
        try {
          ses.extensions.removeExtension(ext.id);
        } catch {
          // Ignore already removed extension.
        }
      }
      const doc = await readStoredExtensions();
      if (id in doc.profiles) {
        delete doc.profiles[id];
        await writeStoredExtensions(doc);
      }
    });

    handle("ramulus:browser-clear-profile", async (_win, profileId: unknown, kinds: unknown) => {
      const { ses } = getSessionForProfile(profileId);
      const list = Array.isArray(kinds) ? kinds : ["cookies", "cache", "storage"];
      if (list.includes("cache")) await ses.clearCache();
      if (list.includes("storage")) {
        activities.get(ses)?.clear(false);
        await ses.clearAuthCache();
      }
      const storages: ("cookies" | "localstorage" | "indexdb" | "serviceworkers" | "cachestorage")[] = [];
      if (list.includes("cookies")) storages.push("cookies");
      if (list.includes("storage")) storages.push("localstorage", "indexdb", "serviceworkers", "cachestorage");
      if (storages.length) await ses.clearStorageData({ storages });
    });

    handle("ramulus:browser-extensions-list", (_win, profileId: unknown): BrowserExtensionInfo[] => {
      const { ses } = getSessionForProfile(profileId);
      return ses.extensions.getAllExtensions().map((ext) => ({
        id: ext.id,
        name: ext.name,
        version: ext.version,
        path: ext.path,
      }));
    });

    handle("ramulus:browser-extensions-load", async (win, profileId: unknown): Promise<BrowserExtensionInfo | null> => {
      const { ses, id } = getSessionForProfile(profileId);
      const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
      if (result.canceled || !result.filePaths[0]) return null;
      const dir = result.filePaths[0];
      if (!existsSync(join(dir, "manifest.json"))) {
        throw new Error(DESKTOP_MISC_COPY[normalizeDesktopLocale(deps.getLocale?.())].browserExtensionMissingManifest);
      }
      const ext = await ses.extensions.loadExtension(dir, { allowFileAccess: false });
      const doc = await readStoredExtensions();
      const existing = doc.profiles[id] ?? [];
      if (!existing.includes(dir)) {
        doc.profiles[id] = [...existing, dir];
        await writeStoredExtensions(doc);
      }
      return { id: ext.id, name: ext.name, version: ext.version, path: ext.path };
    });

    handle("ramulus:browser-extensions-remove", async (_win, profileId: unknown, extensionId: unknown) => {
      const { ses, id } = getSessionForProfile(profileId);
      if (typeof extensionId !== "string" || !extensionId.trim()) throw new Error("Invalid extension id");
      const target = ses.extensions.getAllExtensions().find((ext) => ext.id === extensionId);
      ses.extensions.removeExtension(extensionId);
      if (target) {
        const doc = await readStoredExtensions();
        if (doc.profiles[id]) {
          doc.profiles[id] = doc.profiles[id].filter((dir) => dir !== target.path);
          await writeStoredExtensions(doc);
        }
      }
    });
  }

  function getBoundGuest(sessionId: string): WebContents | null {
    const wc = boundGuestsBySession.get(sessionId);
    if (!wc || wc.isDestroyed()) {
      if (wc) boundGuestsBySession.delete(sessionId);
      return null;
    }
    return wc;
  }

  function setSessionAttachListener(listener: ((sessionId: string, wc: WebContents) => void) | null) {
    onSessionAttach = listener;
  }

  return { attachWindow, registerHandlers, getBoundGuest, setSessionAttachListener, reserveSessions };
}
