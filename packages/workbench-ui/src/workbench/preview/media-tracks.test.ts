import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectBlobMp4AudioTrack,
  detectMp4AudioTrack,
  detectStreamMp4AudioTrack,
  detectVideoElementAudio,
  diagnoseMediaFailure,
} from "./media-tracks.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function makeBox(type: string, payload: Uint8Array, extended64 = false): Uint8Array {
  if (extended64) {
    const size = 16 + payload.byteLength;
    const header = new Uint8Array(16);
    const dv = new DataView(header.buffer);
    dv.setUint32(0, 1);
    header.set(ascii(type), 4);
    dv.setUint32(8, Math.floor(size / 0x100000000));
    dv.setUint32(12, size >>> 0);
    return concatBytes(header, payload);
  }
  const size = 8 + payload.byteLength;
  const header = new Uint8Array(8);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, size);
  header.set(ascii(type), 4);
  return concatBytes(header, payload);
}

function makeTrack(handlerType: "vide" | "soun" | "meta"): Uint8Array {
  // FullBox hdlr: version(1)+flags(3)+pre_defined(4)+handler_type(4)+reserved(12)
  const hdlrPayload = new Uint8Array(24);
  hdlrPayload.set(ascii(handlerType), 8);
  const hdlr = makeBox("hdlr", hdlrPayload);
  const mdia = makeBox("mdia", hdlr);
  return makeBox("trak", mdia);
}

function makeSyntheticMp4(
  handlers: Array<"vide" | "soun" | "meta">,
  opts?: { moovAfterMdat?: boolean; extendedMdat?: boolean },
): Uint8Array {
  const ftyp = makeBox("ftyp", ascii("isom\0\0\x02\0isomiso2"));
  const mdat = makeBox("mdat", new Uint8Array(64), Boolean(opts?.extendedMdat));
  const moov = makeBox("moov", concatBytes(...handlers.map(makeTrack)));
  return opts?.moovAfterMdat ? concatBytes(ftyp, mdat, moov) : concatBytes(ftyp, moov, mdat);
}

describe("ISO-BMFF & HTMLVideoElement audio track detection", () => {
  it("recognizes an unfinished movie or empty WAV header without assuming a codec failure", async () => {
    const signal = new AbortController().signal;
    const movie = concatBytes(
      makeBox("ftyp", ascii("mp42")),
      makeBox("wide", ascii("")),
      makeBox("mdat", new Uint8Array(5000)),
    );
    const diagnose = (bytes: Uint8Array, name = "recording.mp4") =>
      diagnoseMediaFailure(new Blob([bytes.slice()]), name, undefined, signal);
    expect(await diagnose(movie)).toBe("preview.mediaIncomplete");
    new DataView(movie.buffer).setUint32(20, 0);
    expect(await diagnose(movie)).toBe("preview.mediaIncomplete");
    expect(await diagnose(new Uint8Array(128), "mic.wav")).toBe("preview.mediaIncomplete");
    expect(await diagnose(ascii("RIFF"), "system.wav")).toBe("preview.mediaErrorDetail");
    expect(await diagnose(makeSyntheticMp4(["vide"]))).toBe("preview.mediaErrorDetail");
    expect(await diagnose(makeSyntheticMp4(["vide"], { moovAfterMdat: true }))).toBe("preview.mediaErrorDetail");
    expect(await diagnose(new Uint8Array(128))).toBe("preview.mediaErrorDetail");
  });

  it("distinguishes an expired ticket from an unindexed Range stream and cancels ignored ranges", async () => {
    const diagnose = () =>
      diagnoseMediaFailure("/media-stream/take", "take.mp4", "video/mp4", new AbortController().signal);
    const head = concatBytes(makeBox("ftyp", ascii("mp42")), new Uint8Array(4), ascii("mdat"));
    const ignored = new Response(head.slice());
    const cancel = vi.spyOn(ignored.body!, "cancel");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        new Response(head.slice(), { status: 206, headers: { "content-range": "bytes 0-19/90000" } }),
      )
      .mockResolvedValueOnce(ignored);
    vi.stubGlobal("fetch", fetcher);
    expect(await diagnose()).toBe("preview.mediaReadFailed");
    expect(await diagnose()).toBe("preview.mediaIncomplete");
    expect(await diagnose()).toBe("preview.mediaErrorDetail");
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[1]?.[1].headers.Range).toBe("bytes=0-4095");
  });

  it("distinguishes silent screen-recording MP4s from MP4s with audio tracks (both faststart and moov-at-end)", () => {
    const silentMp4 = makeSyntheticMp4(["vide"]);
    const audioMp4 = makeSyntheticMp4(["vide", "soun"]);
    const tailSilentMp4 = makeSyntheticMp4(["vide"], { moovAfterMdat: true, extendedMdat: true });
    const tailAudioMp4 = makeSyntheticMp4(["vide", "soun"], { moovAfterMdat: true });

    expect(detectMp4AudioTrack(silentMp4)).toBe(false);
    expect(detectMp4AudioTrack(audioMp4)).toBe(true);
    expect(detectMp4AudioTrack(tailSilentMp4)).toBe(false);
    expect(detectMp4AudioTrack(tailAudioMp4)).toBe(true);
  });

  it("returns null for non-ISO-BMFF containers (e.g. WebM) or truncated buffers", () => {
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]);
    expect(detectMp4AudioTrack(webm)).toBeNull();
    expect(detectMp4AudioTrack(new Uint8Array(4))).toBeNull();
  });

  it("inspects local Blob MP4 headers via slice() without copying mdat payloads", async () => {
    const silentBlob = new Blob([makeSyntheticMp4(["vide"], { moovAfterMdat: true }) as unknown as BlobPart], {
      type: "video/mp4",
    });
    const audioBlob = new Blob([makeSyntheticMp4(["vide", "soun"]) as unknown as BlobPart], { type: "video/mp4" });
    const webmBlob = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0])], {
      type: "video/webm",
    });

    await expect(detectBlobMp4AudioTrack(silentBlob)).resolves.toBe(false);
    await expect(detectBlobMp4AudioTrack(audioBlob)).resolves.toBe(true);
    await expect(detectBlobMp4AudioTrack(webmBlob)).resolves.toBeNull();
  });

  it("reads audio track availability across WebKit, Firefox, and Chromium video element properties", () => {
    const safariSilent = { audioTracks: { length: 0 } } as unknown as HTMLVideoElement;
    const safariAudio = { audioTracks: { length: 1 } } as unknown as HTMLVideoElement;
    const firefoxSilent = { mozHasAudio: false } as unknown as HTMLVideoElement;
    const chromeBeforePlay = {
      webkitAudioDecodedByteCount: 0,
      webkitVideoDecodedByteCount: 0,
      currentTime: 0,
    } as unknown as HTMLVideoElement;
    const chromeSilentPlaying = {
      webkitAudioDecodedByteCount: 0,
      webkitVideoDecodedByteCount: 12000,
      currentTime: 0.5,
    } as unknown as HTMLVideoElement;
    const chromeAudioPlaying = {
      webkitAudioDecodedByteCount: 4096,
      webkitVideoDecodedByteCount: 12000,
      currentTime: 0.5,
    } as unknown as HTMLVideoElement;

    expect(detectVideoElementAudio(safariSilent)).toBe(false);
    expect(detectVideoElementAudio(safariAudio)).toBe(true);
    expect(detectVideoElementAudio(firefoxSilent)).toBe(false);
    expect(detectVideoElementAudio(chromeBeforePlay)).toBeNull();
    expect(detectVideoElementAudio(chromeSilentPlaying)).toBe(false);
    expect(detectVideoElementAudio(chromeAudioPlaying)).toBe(true);
  });

  it("probes HTTP Range streams for faststart and trailing-moov MP4 audio tracks", async () => {
    const faststartSilent = makeSyntheticMp4(["vide"]);
    const tailAudio = makeSyntheticMp4(["vide", "soun"], { moovAfterMdat: true });
    // Pad mdat in tailAudio beyond 64 KiB so the second range fetch for trailing moov is exercised.
    const ftyp = makeBox("ftyp", ascii("isom\0\0\x02\0isomiso2"));
    const bigMdat = makeBox("mdat", new Uint8Array(70_000));
    const moov = makeBox("moov", concatBytes(makeTrack("vide"), makeTrack("soun")));
    const bigTailAudio = concatBytes(ftyp, bigMdat, moov);

    const serveBytes = (bytes: Uint8Array) =>
      vi.fn(async (_url: string, init?: RequestInit) => {
        const range = new Headers(init?.headers).get("range") || "";
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = m ? Number(m[1]) : 0;
        const end = m ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1;
        const slice = bytes.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: { "content-range": `bytes ${start}-${end}/${bytes.byteLength}` },
        });
      });

    vi.stubGlobal("fetch", serveBytes(faststartSilent));
    await expect(
      detectStreamMp4AudioTrack("/media-stream/silent", { mime: "video/mp4", name: "silent.mp4" }),
    ).resolves.toBe(false);

    const tailFetch = serveBytes(bigTailAudio);
    vi.stubGlobal("fetch", tailFetch);
    await expect(
      detectStreamMp4AudioTrack("/media-stream/tail", { mime: "video/mp4", name: "tail.mp4" }),
    ).resolves.toBe(true);
    expect(tailFetch).toHaveBeenCalledTimes(2);

    const bigIndex = makeBox("moov", concatBytes(makeBox("free", new Uint8Array(70_000)), makeTrack("vide")));
    const fastFetch = serveBytes(concatBytes(ftyp, bigIndex, bigMdat));
    vi.stubGlobal("fetch", fastFetch);
    expect(await detectStreamMp4AudioTrack("/media-stream/fast", { mime: "video/mp4" })).toBe(false);
    expect(fastFetch).toHaveBeenCalledTimes(2);
    expect(new Headers(fastFetch.mock.calls[1]?.[1]?.headers).get("range")).toBe(
      `bytes=${ftyp.length}-${ftyp.length + bigIndex.length - 1}`,
    );

    vi.stubGlobal("fetch", serveBytes(tailAudio));
    await expect(
      detectStreamMp4AudioTrack("/media-stream/webm", { mime: "video/webm", name: "clip.webm" }),
    ).resolves.toBeNull();
  });
});
