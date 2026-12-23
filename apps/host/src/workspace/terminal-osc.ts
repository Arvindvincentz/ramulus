import { fileURLToPath } from "node:url";

export function cleanOscTitle(raw: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control bytes from OSC title
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned) return null;
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
}

/** OSC 7 reports file URLs, including file://machine/C:/... from Windows shells. */
export function parseOsc7Cwd(raw: string, platform: NodeJS.Platform = process.platform): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "file:") return null;
    const windows = platform === "win32";
    // A drive letter identifies a local path even with a hostname. Keep the host for UNC shares.
    if (windows && /^\/[a-z](?::|%3a)\//i.test(url.pathname)) url.hostname = "";
    const cwd = windows ? fileURLToPath(url, { windows: true }) : decodeURIComponent(url.pathname);
    return cwd && !cwd.includes("\0") ? cwd : null;
  } catch {
    return null;
  }
}
