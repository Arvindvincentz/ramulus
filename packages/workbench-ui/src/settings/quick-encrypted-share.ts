// One-click Zero-Knowledge Encrypted Share helper for Workbench turns, specs, and messages.
// Strictly client-side AES-256-GCM encryption: key stays in `#k=` URL fragment and never reaches the server.
import {
  createCloudClient,
  encryptShareSnapshot,
  loadStoredCloudSession,
  saveStoredCloudSession,
} from "@ramulus/client";
import { type CloudShareKind, RAMULUS_URLS } from "@ramulus/core";

let shareInFlight = false;

export function isCloudShareSignedIn(): boolean {
  return Boolean(loadStoredCloudSession());
}

export async function createQuickEncryptedShare(input: {
  distribution: "nightly" | undefined;
  kind: CloudShareKind;
  title: string;
  content: string;
  subtitle?: string;
  ttlDays?: number;
}): Promise<{ ok: true; shareUrl: string } | { ok: false; error: string }> {
  if (shareInFlight) {
    return { ok: false, error: "Share upload already in progress" };
  }
  const initialSession = loadStoredCloudSession();
  if (!initialSession) {
    return { ok: false, error: "Sign in to Ramulus Account to create encrypted share links" };
  }
  const trimmedContent = input.content.trim();
  if (!trimmedContent) {
    return { ok: false, error: "Nothing to share" };
  }
  shareInFlight = true;
  try {
    const cloud = createCloudClient();
    let session = initialSession;
    if (session.expiresAt <= Date.now() + 60_000) {
      session = await cloud.refreshSession(session.refreshToken);
      saveStoredCloudSession(session);
    }
    const enc = await encryptShareSnapshot({
      kind: input.kind,
      title: input.title.trim().slice(0, 120) || "Ramulus Snapshot",
      content: trimmedContent.slice(0, 320_000),
      ...(input.subtitle ? { subtitle: input.subtitle.trim().slice(0, 160) } : {}),
    });
    const created = await cloud.createEncryptedShare(session.accessToken, {
      kind: input.kind,
      ciphertext: enc.ciphertext,
      iv: enc.iv,
      ttlDays: input.ttlDays ?? 7,
    });
    return {
      ok: true,
      shareUrl: `${input.distribution === "nightly" ? RAMULUS_URLS.webAppNightly : RAMULUS_URLS.webApp}${created.sharePath}#k=${enc.fragmentKey}`,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    shareInFlight = false;
  }
}
