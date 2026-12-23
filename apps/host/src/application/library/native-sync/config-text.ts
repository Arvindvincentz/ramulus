import { existsSync, readFileSync } from "node:fs";

/** Parse and hash managed sections with LF, without treating a UTF-8 BOM as indentation. */
export function configText(raw: string): string {
  return raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
}

/** Restore the original UTF-8 signature and newline convention once, at the document boundary. */
export function formatConfigText(original: string | null, next: string): string {
  if (!next || original === next) return next;
  const text = configText(next);
  const prefix = original?.startsWith("\uFEFF") ? "\uFEFF" : "";
  return prefix + (original?.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text);
}

export function readJsonConfig(filePath: string) {
  try {
    const original = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    const parsed: unknown = JSON.parse(original.trim() || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const root = parsed as Record<string, unknown>;
    return { root, serialize: () => formatConfigText(original, `${JSON.stringify(root, null, 2)}\n`) };
  } catch {
    return null;
  }
}

export function readJsonObject(filePath: string): Record<string, unknown> | null {
  return readJsonConfig(filePath)?.root ?? null;
}
