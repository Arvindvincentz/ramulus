// Inbound OS Share Intake for @ramulus/mobile (iOS `ramulus://share#...`, Nightly Android `ramulus-nightly://share#...`, and Android `ACTION_SEND`).
// Parses shared text, URLs, titles, and file/image references and routes Host invitations straight to pairing
// or ordinary shares into the Workbench draft/composer.
import { encodeHostInvitation, parseHostInviteInput } from "@ramulus/client";
import { type Locale, resolveLocalePreference } from "@ramulus/i18n/runtime";
import { isMobileDeepLinkForDistribution } from "./build-metadata.ts";

export const MOBILE_SHARE_INTAKE_EVENT = "ramulus:share-intake";

const MAX_SHARE_TEXT_LENGTH = 64_000;
const MAX_SHARE_TITLE_LENGTH = 500;
const MAX_SHARE_URL_LENGTH = 4_096;
const MAX_SHARE_FILES = 16;

export interface IncomingShareFileRef {
  uri: string;
  name?: string;
  mimeType?: string;
  dataUrl?: string;
}

export interface IncomingSharePayload {
  source: "url" | "send-intent";
  title?: string;
  text?: string;
  url?: string;
  files?: IncomingShareFileRef[];
  rawUrl?: string;
}

interface SharePluginListenerHandle {
  remove(): Promise<void> | void;
}

type ShareListenerResult = SharePluginListenerHandle | Promise<SharePluginListenerHandle>;

export interface CapacitorSendIntentPlugin {
  checkSendIntentReceived?(): Promise<unknown>;
  finish?(): Promise<void> | void;
  addListener?(eventName: "appSendActionIntent", listenerFunc: (data: unknown) => void): ShareListenerResult;
}

interface ShareCapacitorBridgeGlobal {
  Capacitor?: {
    Plugins?: {
      SendIntent?: CapacitorSendIntentPlugin;
    };
  };
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function clampString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function sanitizeWebUrl(value: unknown): string | undefined {
  const trimmed = clampString(value, MAX_SHARE_URL_LENGTH);
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return trimmed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function sanitizeFileUri(value: unknown): string | undefined {
  const trimmed = clampString(value, MAX_SHARE_URL_LENGTH);
  if (!trimmed) return undefined;
  if (trimmed.startsWith("data:image/")) return trimmed;
  if (/^(file|content|capacitor|https?):\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/")) return trimmed;
  return undefined;
}

function decodeBase64UrlJson(encoded: string): Record<string, unknown> | null {
  try {
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const text = new TextDecoder().decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeFileList(rawFiles: unknown): IncomingShareFileRef[] {
  if (!Array.isArray(rawFiles)) return [];
  const files: IncomingShareFileRef[] = [];
  for (const item of rawFiles) {
    if (files.length >= MAX_SHARE_FILES) break;
    if (typeof item === "string") {
      const uri = sanitizeFileUri(item);
      if (uri) {
        files.push(uri.startsWith("data:image/") ? { uri, dataUrl: uri } : { uri });
      }
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const uri = sanitizeFileUri(rec.uri ?? rec.url ?? rec.path ?? rec.dataUrl);
    if (!uri) continue;
    const name = clampString(rec.name ?? rec.title, 256);
    const mimeType = clampString(rec.mimeType ?? rec.type, 128);
    const dataUrl =
      typeof rec.dataUrl === "string" && rec.dataUrl.startsWith("data:image/")
        ? rec.dataUrl
        : uri.startsWith("data:image/")
          ? uri
          : undefined;
    files.push({
      uri,
      ...(name ? { name } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(dataUrl ? { dataUrl } : {}),
    });
  }
  return files;
}

function payloadFromObject(
  obj: Record<string, unknown>,
  source: "url" | "send-intent",
  rawUrl?: string,
): IncomingSharePayload | null {
  const title = clampString(obj.title ?? obj.subject, MAX_SHARE_TITLE_LENGTH);
  const text = clampString(obj.text ?? obj.description ?? obj.body, MAX_SHARE_TEXT_LENGTH);
  const url = sanitizeWebUrl(obj.url ?? obj.link);
  const files = normalizeFileList(obj.files ?? obj.items);

  if (!title && !text && !url && files.length === 0) return null;
  return {
    source,
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(url ? { url } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(rawUrl ? { rawUrl } : {}),
  };
}

function parseParamsIntoRecord(params: URLSearchParams): {
  title?: string;
  text?: string;
  url?: string;
  files: IncomingShareFileRef[];
  embeddedPayload?: Record<string, unknown> | null;
} {
  const payloadParam = params.get("payload");
  const embeddedPayload = payloadParam ? decodeBase64UrlJson(payloadParam) : null;

  const title = clampString(params.get("title") ?? params.get("subject"), MAX_SHARE_TITLE_LENGTH);
  const text = clampString(params.get("text") ?? params.get("body"), MAX_SHARE_TEXT_LENGTH);
  const url = sanitizeWebUrl(params.get("url") ?? params.get("link"));

  const fileParams = [...params.getAll("file"), ...params.getAll("files")];
  const mimes = [...params.getAll("mime"), ...params.getAll("mimeType")];
  const names = params.getAll("name");
  const files: IncomingShareFileRef[] = [];

  for (let i = 0; i < fileParams.length && files.length < MAX_SHARE_FILES; i++) {
    const uri = sanitizeFileUri(fileParams[i]);
    if (!uri) continue;
    const name = clampString(names[i], 256);
    const mimeType = clampString(mimes[i], 128);
    files.push({
      uri,
      ...(name ? { name } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(uri.startsWith("data:image/") ? { dataUrl: uri } : {}),
    });
  }

  return {
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(url ? { url } : {}),
    files,
    embeddedPayload,
  };
}

/**
 * Pure parser for inbound channel-specific `ramulus://share#...` or `ramulus-nightly://share#...`
 * (from iOS Share Extension or Android custom share URLs).
 * Supports URL-encoded hash/query params (`title`, `text`, `url`, `file`, `mime`, `name`),
 * base64url or JSON payloads, and plain text/URL hash payloads.
 * Returns `null` for non-share URLs or empty payloads.
 */
export function parseIncomingShareUrl(
  rawUrl: string,
  distribution: string | undefined = undefined,
): IncomingSharePayload | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (!isMobileDeepLinkForDistribution(trimmed, distribution)) return null;
  const hostAction = parsed.hostname.toLowerCase();
  const pathParts = parsed.pathname.replace(/^\/+/, "").split("/").filter(Boolean).map(decodePart);
  const action = hostAction || (pathParts[0]?.toLowerCase() ?? "");
  if (action !== "share") return null;

  const rawHash = parsed.hash.replace(/^#/, "").trim();
  const combinedFiles: IncomingShareFileRef[] = [];
  let title: string | undefined;
  let text: string | undefined;
  let url: string | undefined;

  // 1. Parse search query params if present.
  if (parsed.search) {
    const queryParsed = parseParamsIntoRecord(parsed.searchParams);
    if (queryParsed.embeddedPayload) {
      const fromObj = payloadFromObject(queryParsed.embeddedPayload, "url", trimmed);
      if (fromObj) {
        title = fromObj.title;
        text = fromObj.text;
        url = fromObj.url;
        if (fromObj.files) combinedFiles.push(...fromObj.files);
      }
    }
    if (queryParsed.title) title = queryParsed.title;
    if (queryParsed.text) text = queryParsed.text;
    if (queryParsed.url) url = queryParsed.url;
    combinedFiles.push(...queryParsed.files);
  }

  // 2. Parse hash fragment (`#text=...&url=...`, `#payload=<base64url>`, `#{"text":...}`, or plain text/URL).
  if (rawHash) {
    const decodedHash = decodePart(rawHash).trim();
    let handledHash = false;

    if (decodedHash.startsWith("{") && decodedHash.endsWith("}")) {
      try {
        const jsonObj = JSON.parse(decodedHash) as unknown;
        if (jsonObj && typeof jsonObj === "object" && !Array.isArray(jsonObj)) {
          const fromObj = payloadFromObject(jsonObj as Record<string, unknown>, "url", trimmed);
          if (fromObj) {
            title = fromObj.title ?? title;
            text = fromObj.text ?? text;
            url = fromObj.url ?? url;
            if (fromObj.files) combinedFiles.push(...fromObj.files);
          }
          handledHash = true;
        }
      } catch {
        // Fall through to query/plain parsing
      }
    }

    if (!handledHash) {
      const looksLikeParams = /(?:^|&)(?:title|subject|text|body|url|link|file|files|mime|mimeType|name|payload)=/.test(
        rawHash,
      );
      if (looksLikeParams) {
        const hashParsed = parseParamsIntoRecord(new URLSearchParams(rawHash));
        if (hashParsed.embeddedPayload) {
          const fromObj = payloadFromObject(hashParsed.embeddedPayload, "url", trimmed);
          if (fromObj) {
            title = fromObj.title ?? title;
            text = fromObj.text ?? text;
            url = fromObj.url ?? url;
            if (fromObj.files) combinedFiles.push(...fromObj.files);
          }
        }
        if (hashParsed.title) title = hashParsed.title;
        if (hashParsed.text) text = hashParsed.text;
        if (hashParsed.url) url = hashParsed.url;
        combinedFiles.push(...hashParsed.files);
        handledHash = true;
      }
    }

    if (!handledHash) {
      const maybeUrl = sanitizeWebUrl(decodedHash);
      if (maybeUrl) {
        url = url ?? maybeUrl;
      } else {
        text = text ?? clampString(decodedHash, MAX_SHARE_TEXT_LENGTH);
      }
    }
  }

  const dedupedFiles = combinedFiles.slice(0, MAX_SHARE_FILES);
  if (!title && !text && !url && dedupedFiles.length === 0) return null;

  return {
    source: "url",
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(url ? { url } : {}),
    ...(dedupedFiles.length > 0 ? { files: dedupedFiles } : {}),
    rawUrl: trimmed,
  };
}

/**
 * Pure parser normalizing Android/Capacitor `SendIntent` payloads (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`)
 * into `IncomingSharePayload`.
 */
export function parseSendIntentResult(raw: unknown): IncomingSharePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  const title = clampString(rec.title ?? rec.subject, MAX_SHARE_TITLE_LENGTH);
  const mimeType = clampString(rec.type ?? rec.mimeType, 128);
  const rawDescription = clampString(rec.description ?? rec.text, MAX_SHARE_TEXT_LENGTH);
  const rawUrlOrUri = clampString(rec.url ?? rec.uri, MAX_SHARE_URL_LENGTH);

  let text = rawDescription;
  let url: string | undefined;
  const files: IncomingShareFileRef[] = [];

  if (rawUrlOrUri) {
    const webUrl = sanitizeWebUrl(rawUrlOrUri);
    const isTextShare = !mimeType || mimeType.startsWith("text/");
    if (webUrl && isTextShare) {
      url = webUrl;
    } else {
      const fileUri = sanitizeFileUri(rawUrlOrUri);
      if (fileUri) {
        files.push({
          uri: fileUri,
          ...(title ? { name: title } : {}),
          ...(mimeType ? { mimeType } : {}),
          ...(fileUri.startsWith("data:image/") ? { dataUrl: fileUri } : {}),
        });
      }
    }
  } else if (text && !url) {
    const asUrl = sanitizeWebUrl(text);
    if (asUrl) {
      url = asUrl;
      text = undefined;
    }
  }

  // Handle `ACTION_SEND_MULTIPLE` (`additionalItems`, `items`, or `files`).
  const extraItems = rec.additionalItems ?? rec.items ?? rec.files;
  if (Array.isArray(extraItems)) {
    for (const item of normalizeFileList(extraItems)) {
      if (files.length >= MAX_SHARE_FILES) break;
      if (!files.some((existing) => existing.uri === item.uri)) {
        files.push(item);
      }
    }
  }

  // Some Android share intents put text in `title` when `description` & `url` are empty.
  if (!text && !url && files.length === 0 && title) {
    const titleAsUrl = sanitizeWebUrl(title);
    if (titleAsUrl) {
      url = titleAsUrl;
    } else {
      text = title;
    }
  }

  if (!title && !text && !url && files.length === 0) return null;

  return {
    source: "send-intent",
    ...(title && title !== text ? { title } : {}),
    ...(text ? { text } : {}),
    ...(url ? { url } : {}),
    ...(files.length > 0 ? { files } : {}),
  };
}

const SHARED_FILE_PREFIX: Record<Locale, string> = {
  en: "Shared file:",
  "zh-CN": "已分享文件：",
  "zh-TW": "已分享檔案：",
  ja: "共有ファイル：",
  ko: "공유된 파일:",
  es: "Archivo compartido:",
  fr: "Fichier partagé :",
  de: "Geteilte Datei:",
  "pt-BR": "Arquivo compartilhado:",
  ru: "Общий файл:",
};

/** Formats an `IncomingSharePayload` into clean draft text ready for the Workbench Composer. */
export function formatIncomingShareText(payload: IncomingSharePayload): string {
  const parts: string[] = [];
  if (payload.title && payload.title !== payload.text) {
    parts.push(payload.title);
  }
  if (payload.text) {
    parts.push(payload.text);
  }
  if (payload.url && !payload.text?.includes(payload.url)) {
    parts.push(payload.url);
  }
  const nonDataFiles = (payload.files ?? []).filter((f) => !f.dataUrl);
  if (nonDataFiles.length > 0) {
    const rawLang =
      (typeof document !== "undefined" ? document.documentElement.lang : "") ||
      (typeof navigator !== "undefined" ? navigator.language : "") ||
      "en";
    const prefix = SHARED_FILE_PREFIX[resolveLocalePreference(rawLang)] ?? SHARED_FILE_PREFIX.en;
    const refs = nonDataFiles.map((file) => {
      const label = file.name || file.uri;
      return file.mimeType ? `[${prefix} ${label} (${file.mimeType})] ${file.uri}` : `[${prefix} ${label}] ${file.uri}`;
    });
    parts.push(refs.join("\n"));
  }
  return parts.join("\n\n").trim();
}

/** Extracts the first inline `data:image/...` payload from a shared payload, if any. */
export function extractIncomingShareImageDataUrl(payload: IncomingSharePayload): string | undefined {
  return payload.files?.find((file) => file.dataUrl?.startsWith("data:image/"))?.dataUrl;
}

/** Dispatches a parsed inbound share payload on `window` (`ramulus:share-intake`) and notifies optional callback. */
export function emitIncomingShare(
  payload: IncomingSharePayload,
  onShare?: (payload: IncomingSharePayload) => void,
): void {
  onShare?.(payload);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<IncomingSharePayload>(MOBILE_SHARE_INTAKE_EVENT, { detail: payload }));
  }
}

export interface MobileShareIntakeController {
  /** Polls Capacitor `SendIntent` for any pending Android/iOS shared payload. */
  checkPendingIntent(): Promise<IncomingSharePayload | null>;
  /** Removes listeners and stops monitoring share intents. */
  dispose(): void;
}

function getBridgedSendIntentPlugin(): CapacitorSendIntentPlugin | null {
  const plugin = (globalThis as ShareCapacitorBridgeGlobal).Capacitor?.Plugins?.SendIntent;
  return plugin && typeof plugin === "object" ? plugin : null;
}

/**
 * Installs Capacitor `SendIntent` intake listeners for Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE`
 * and iOS share plugins, forwarding parsed payloads into `emitIncomingShare`.
 */
export function installMobileShareIntake(
  options: { onShare?: (payload: IncomingSharePayload) => void } = {},
): MobileShareIntakeController {
  let disposed = false;
  const handles: SharePluginListenerHandle[] = [];

  const track = (result: ShareListenerResult | undefined) => {
    if (!result) return;
    void Promise.resolve(result)
      .then((handle) => {
        if (disposed) {
          void Promise.resolve(handle.remove()).catch(() => {});
        } else {
          handles.push(handle);
        }
      })
      .catch(() => {});
  };

  async function checkPendingIntent(): Promise<IncomingSharePayload | null> {
    if (disposed) return null;
    const plugin = getBridgedSendIntentPlugin();
    if (!plugin?.checkSendIntentReceived) return null;
    try {
      const raw = await plugin.checkSendIntentReceived();
      if (disposed) return null;
      const parsed = parseSendIntentResult(raw);
      if (parsed) {
        emitIncomingShare(parsed, options.onShare);
        await Promise.resolve(plugin.finish?.()).catch(() => {});
      }
      return parsed;
    } catch {
      // No pending intent or plugin unavailable
      return null;
    }
  }

  const plugin = getBridgedSendIntentPlugin();
  if (plugin?.addListener) {
    try {
      track(
        plugin.addListener("appSendActionIntent", (data) => {
          if (disposed) return;
          const parsed = parseSendIntentResult(data);
          if (parsed) {
            emitIncomingShare(parsed, options.onShare);
          }
        }),
      );
    } catch {
      // Ignore if native listener registration is unsupported
    }
  }

  void checkPendingIntent();

  return {
    checkPendingIntent,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const handle of handles.splice(0)) {
        void Promise.resolve(handle.remove()).catch(() => {});
      }
    },
  };
}

export function extractSharedHostInvite(share: IncomingSharePayload): string | null {
  for (const candidate of [share.url, share.text, share.title]) {
    if (!candidate?.trim()) continue;
    const parsed = parseHostInviteInput(candidate);
    if (parsed.kind === "invitation") {
      return encodeHostInvitation(parsed.invitation);
    }
  }
  return null;
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match?.[1] || !match[2]) return null;
  try {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: match[1] });
  } catch {
    return null;
  }
}

export async function decodeSharedQrHostInvite(
  share: IncomingSharePayload,
  decodeFile: (file: Blob) => Promise<{ ok: true; value: string } | { ok: false; reason: string }>,
): Promise<string | null> {
  const direct = extractSharedHostInvite(share);
  if (direct) return direct;
  const imageFiles = (share.files ?? []).filter((f) => Boolean(f.dataUrl?.startsWith("data:image/")));
  for (const img of imageFiles) {
    if (!img.dataUrl) continue;
    const blob = dataUrlToBlob(img.dataUrl);
    if (!blob) continue;
    try {
      const result = await decodeFile(blob);
      if (!result.ok) continue;
      const parsed = parseHostInviteInput(result.value);
      if (parsed.kind === "invitation") {
        return encodeHostInvitation(parsed.invitation);
      }
    } catch {
      // Non-QR or unreadable shared image falls through cleanly to normal draft intake.
    }
  }
  return null;
}
