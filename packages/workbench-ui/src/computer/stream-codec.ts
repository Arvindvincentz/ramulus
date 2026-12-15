import type { ComputerFrameCodec } from "@ramulus/core";

const hexByte = (value: number) => value.toString(16).padStart(2, "0");

// A keyframe carries the Annex B parameter sets. Use the encoded profile and
// level when probing WebCodecs, including signals above Level 4.2.
export function streamCodecString(codec: ComputerFrameCodec, bytes: Uint8Array): string | undefined {
  for (let i = 2; i + 1 < bytes.length; i++) {
    if (bytes[i - 2] !== 0 || bytes[i - 1] !== 0 || bytes[i] !== 1) continue;
    const header = bytes[i + 1] ?? 0;
    if (codec === "h264_annexb" && (header & 31) === 7) {
      const parameters = bytes.subarray(i + 2, i + 5);
      if (parameters.length === 3) {
        return `avc1.${Array.from(parameters, hexByte).join("")}`;
      }
    }
    if (codec === "hevc_annexb" && ((header >> 1) & 63) === 33) {
      // Skip the two-byte NAL header and the first SPS byte before profile_tier_level.
      const profile: number[] = [];
      for (let j = i + 4; j < bytes.length && profile.length < 12; j++) {
        const value = bytes[j] ?? 0;
        if (bytes[j - 2] === 0 && bytes[j - 1] === 0) {
          if (value === 1) break;
          if (value === 3) continue;
        }
        profile.push(value);
      }
      const profileByte = profile[0] ?? 0;
      const level = profile[11];
      if (level === undefined) return undefined;
      const spaces = ["", "A", "B", "C"];
      const space = spaces[profileByte >> 6];
      const tier = (profileByte & 32) !== 0 ? "H" : "L";
      let compatibility = 0;
      for (const byte of profile.slice(1, 5)) {
        for (let bit = 7; bit >= 0; bit--) {
          compatibility = (compatibility >>> 1) | (((byte >> bit) & 1) << 31);
        }
      }
      const constraints = profile.slice(5, 11);
      // ISO/IEC 14496-15 E.3 allows trimming trailing zero constraint bytes only when
      // at least one constraint byte remains; omitting all 6 causes WebKit/Chromium to
      // reject valid HEVC profiles.
      while (constraints.length > 1 && constraints.at(-1) === 0) constraints.pop();
      const suffix = constraints
        .map((byte) => `.${hexByte(byte)}`)
        .join("")
        .toUpperCase();
      return `hev1.${space}${profileByte & 31}.${(compatibility >>> 0).toString(16)}.${tier}${level}${suffix}`;
    }
  }
  return undefined;
}

let cachedHevcHighChromaSupport: Promise<boolean> | null = null;

/**
 * Probe whether the local browser's hardware WebCodecs VideoDecoder can decode
 * HEVC Range Extensions (profile_idc = 4: Main 4:4:4 / Main 4:2:2 10-bit).
 * Cached once per runtime so callers can opt into Apple Silicon high-chroma HEVC
 * without risking undecodable streams on 4:2:0-only browsers.
 */
export function probeHevcHighChromaDecodeSupport(): Promise<boolean> {
  if (cachedHevcHighChromaSupport) return cachedHevcHighChromaSupport;
  cachedHevcHighChromaSupport = (async () => {
    if (typeof VideoDecoder === "undefined" || typeof VideoDecoder.isConfigSupported !== "function") {
      return false;
    }
    const candidates = ["hvc1.4.10.L120.90", "hev1.4.10.L120.90"];
    for (const codec of candidates) {
      try {
        const res = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration: "prefer-hardware",
        });
        if (res.supported) return true;
      } catch {
        // Unsupported profile syntax on this UA; try next candidate.
      }
    }
    return false;
  })();
  return cachedHevcHighChromaSupport;
}

/** Reset cached HEVC Range Extensions probe (for deterministic unit tests). */
export function resetHevcHighChromaProbeForTest(): void {
  cachedHevcHighChromaSupport = null;
}
