import { encodeHostInvitation, parseHostInviteInput } from "@ramulus/client";

const REMOTE_PATH_RE = /^\/(?:invite|app|remote)(?:\/|$)/i;

export interface WebRemoteModeDetection {
  remote: boolean;
  initialInvite: string | null;
}

export function extractInviteFromLocation(loc: Pick<Location, "href" | "pathname" | "search" | "hash">): string | null {
  const fullParsed = parseHostInviteInput(loc.href);
  if (fullParsed.kind === "invitation") {
    return encodeHostInvitation(fullParsed.invitation);
  }
  const rawHash = loc.hash.replace(/^#/, "").trim();
  if (rawHash) {
    const hashCandidate = rawHash.startsWith("invite=")
      ? rawHash.slice("invite=".length)
      : rawHash.startsWith("token=")
        ? rawHash.slice("token=".length)
        : rawHash;
    let decoded = hashCandidate;
    try {
      decoded = decodeURIComponent(hashCandidate);
    } catch {
      // Keep raw candidate if not URI-encoded
    }
    const parsedHash = parseHostInviteInput(decoded);
    if (parsedHash.kind === "invitation") {
      return encodeHostInvitation(parsedHash.invitation);
    }
    if (!decoded.startsWith("ramulus-invite:")) {
      const prefixed = parseHostInviteInput(`ramulus-invite:${decoded}`);
      if (prefixed.kind === "invitation") {
        return encodeHostInvitation(prefixed.invitation);
      }
    }
  }
  return null;
}

export function detectWebRemoteMode(
  loc: Pick<Location, "href" | "pathname" | "search" | "hash"> = window.location,
  doc: Pick<Document, "querySelector"> = document,
  envMode = import.meta.env.VITE_RAMULUS_WEB_MODE as string | undefined,
): WebRemoteModeDetection {
  const initialInvite = extractInviteFromLocation(loc);
  const metaRemote =
    doc.querySelector('meta[name="ramulus-web-mode"]')?.getAttribute("content")?.trim().toLowerCase() === "remote";
  const envRemote = envMode?.trim().toLowerCase() === "remote";
  const pathRemote = REMOTE_PATH_RE.test(loc.pathname);
  return {
    remote: Boolean(initialInvite || metaRemote || envRemote || pathRemote),
    initialInvite,
  };
}
