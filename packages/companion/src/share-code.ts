// Compact share codec (`ramulus-companion:v1:...`) for parametric Companion appearances.
// Pure TypeScript with zero DOM or external dependencies (works in Web, Mobile, Desktop, CLI, and Host).
import {
  type CompanionAppearance,
  CompanionAvatarMotionStyle,
  CompanionAvatarStyle,
  CompanionBackdropPreset,
  CompanionEyeStyle,
  DEFAULT_COMPANION_AVATAR_STYLE,
} from "@ramulus/core";
import { getCompanionColorway, getCompanionSpecies, resolveCompanionAccessories } from "./catalog.ts";

export const COMPANION_SHARE_CODE_PREFIX = "ramulus-companion:v1:";

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

interface CompactSharePayload {
  s: string;
  c: string;
  a?: string[];
  cc?: string;
  ca?: string;
  ce?: string;
  es?: CompanionEyeStyle;
  ms?: CompanionAvatarMotionStyle;
  fs?: CompanionAvatarStyle;
  bp?: CompanionBackdropPreset;
}

function utf8ToBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  const b64 = typeof btoa === "function" ? btoa(binary) : Buffer.from(bytes).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToUtf8(input: string): string {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  if (typeof atob === "function") {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(padded, "base64").toString("utf8");
}

/** Encodes a parametric Companion appearance into a compact `ramulus-companion:v1:...` share code. */
export function encodeCompanionShareCode(appearance: CompanionAppearance): string {
  const species = getCompanionSpecies(appearance.speciesId);
  const colorway = getCompanionColorway(species.id, appearance.colorwayId);
  const accessories = resolveCompanionAccessories(appearance);
  const payload: CompactSharePayload = {
    s: species.id,
    c: colorway.id,
    ...(accessories.length > 0 ? { a: accessories } : {}),
    ...(appearance.customCoatColor && HEX_RE.test(appearance.customCoatColor)
      ? { cc: appearance.customCoatColor.toLowerCase() }
      : {}),
    ...(appearance.customAccentColor && HEX_RE.test(appearance.customAccentColor)
      ? { ca: appearance.customAccentColor.toLowerCase() }
      : {}),
    ...(appearance.customEyeColor && HEX_RE.test(appearance.customEyeColor)
      ? { ce: appearance.customEyeColor.toLowerCase() }
      : {}),
    ...(appearance.eyeStyle && appearance.eyeStyle !== "default" ? { es: appearance.eyeStyle } : {}),
    ...(appearance.frameStyle ? { fs: appearance.frameStyle } : {}),
    ...(appearance.motionStyle && appearance.motionStyle !== "poised" ? { ms: appearance.motionStyle } : {}),
    ...(appearance.backdropPreset && appearance.backdropPreset !== "none" && appearance.backdropPreset !== "custom"
      ? { bp: appearance.backdropPreset }
      : {}),
  };
  return `${COMPANION_SHARE_CODE_PREFIX}${utf8ToBase64Url(JSON.stringify(payload))}`;
}

export type DecodeCompanionShareCodeResult =
  | { ok: true; patch: Partial<CompanionAppearance> }
  | { ok: false; error: string };

/** Decodes and validates a `ramulus-companion:v1:...` share code into a clean `CompanionAppearance` patch. */
export function decodeCompanionShareCode(raw: string): DecodeCompanionShareCodeResult {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(COMPANION_SHARE_CODE_PREFIX)) {
    return { ok: false, error: "Share code must start with ramulus-companion:v1:" };
  }
  const encoded = trimmed.slice(COMPANION_SHARE_CODE_PREFIX.length).trim();
  if (!encoded || encoded.length > 4096) {
    return { ok: false, error: "Share code payload is empty or too large" };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(base64UrlToUtf8(encoded));
  } catch {
    return { ok: false, error: "Malformed share code encoding" };
  }
  if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    return { ok: false, error: "Invalid Companion appearance share code payload" };
  }
  const obj = parsedJson as Record<string, unknown>;
  if (typeof obj.s !== "string" || !obj.s || obj.s.length > 64) {
    return { ok: false, error: "Invalid species field in share code" };
  }
  if (typeof obj.c !== "string" || !obj.c || obj.c.length > 64) {
    return { ok: false, error: "Invalid colorway field in share code" };
  }
  const rawAcc = Array.isArray(obj.a) ? obj.a.filter((v): v is string => typeof v === "string").slice(0, 4) : [];
  const cc = typeof obj.cc === "string" && HEX_RE.test(obj.cc) ? obj.cc.toLowerCase() : null;
  const ca = typeof obj.ca === "string" && HEX_RE.test(obj.ca) ? obj.ca.toLowerCase() : null;
  const ce = typeof obj.ce === "string" && HEX_RE.test(obj.ce) ? obj.ce.toLowerCase() : null;
  const esRes = obj.es !== undefined ? CompanionEyeStyle.safeParse(obj.es) : null;
  const msRes = obj.ms !== undefined ? CompanionAvatarMotionStyle.safeParse(obj.ms) : null;
  const bpRes = obj.bp !== undefined ? CompanionBackdropPreset.safeParse(obj.bp) : null;

  const species = getCompanionSpecies(obj.s);
  const colorway = getCompanionColorway(species.id, obj.c);
  const accessories = resolveCompanionAccessories({
    accessoryId: "none",
    accessoryIds: rawAcc,
  });
  return {
    ok: true,
    patch: {
      speciesId: species.id,
      colorwayId: colorway.id,
      accessoryId: accessories[0] ?? "none",
      accessoryIds: accessories,
      customCoatColor: cc,
      customAccentColor: ca,
      customEyeColor: ce,
      frameStyle: CompanionAvatarStyle.safeParse(obj.fs).data ?? DEFAULT_COMPANION_AVATAR_STYLE,
      eyeStyle: esRes?.success ? esRes.data : "default",
      motionStyle: msRes?.success ? msRes.data : "poised",
      customAvatar: null,
      customImage: null,
      customImageKind: null,
      ...(bpRes?.success && bpRes.data !== "custom" ? { backdropPreset: bpRes.data } : {}),
    },
  };
}
