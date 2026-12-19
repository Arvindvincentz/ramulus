import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const mobileRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(mobileRoot, "../..");
const mobileAssets = resolve(mobileRoot, "assets");
const mobilePublic = resolve(mobileRoot, "public");
const webPublic = resolve(repoRoot, "apps/web/public");
const brandDir = resolve(repoRoot, "design/assets/brand");

interface ParsedPng {
  width: number;
  height: number;
  colorType: number;
  bpp: number;
  pixels: Buffer;
}

function parsePng(filePath: string): ParsedPng {
  const buf = readFileSync(filePath);
  expect(buf.subarray(0, 8).toString("hex"), `${filePath} invalid PNG signature`).toBe("89504e470d0a1a0a");
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idats: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9] ?? 0;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idats));
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const pixels = Buffer.alloc(height * stride);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x] ?? 0;
      const a = x >= bpp ? (pixels[rowOff + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[prevOff + x] ?? 0) : 0;
      const c = x >= bpp && y > 0 ? (pixels[prevOff + x - bpp] ?? 0) : 0;
      let recon = v;
      if (filter === 1) recon = (v + a) & 0xff;
      else if (filter === 2) recon = (v + b) & 0xff;
      else if (filter === 3) recon = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (v + paeth(a, b, c)) & 0xff;
      pixels[rowOff + x] = recon;
    }
  }
  return { width, height, colorType, bpp, pixels };
}

function pixelAt(png: ParsedPng, x: number, y: number): [number, number, number, number] {
  const i = (y * png.width + x) * png.bpp;
  return [
    png.pixels[i] ?? 0,
    png.pixels[i + 1] ?? 0,
    png.pixels[i + 2] ?? 0,
    png.bpp === 4 ? (png.pixels[i + 3] ?? 0) : 255,
  ];
}

function luminance(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function measureGlyph(png: ParsedPng, predicate: (r: number, g: number, b: number, a: number) => boolean) {
  let minX = png.width;
  let minY = png.height;
  let maxX = -1;
  let maxY = -1;
  let sumX = 0;
  let sumY = 0;
  let count = 0;
  let maxRadius = 0;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const [r, g, b, a] = pixelAt(png, x, y);
      if (!predicate(r, g, b, a)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      sumX += x + 0.5;
      sumY += y + 0.5;
      count++;
      const d = Math.hypot((x + 0.5) / png.width - 0.5, (y + 0.5) / png.height - 0.5);
      if (d > maxRadius) maxRadius = d;
    }
  }
  return {
    count,
    widthFrac: count > 0 ? (maxX - minX + 1) / png.width : 0,
    heightFrac: count > 0 ? (maxY - minY + 1) / png.height : 0,
    bboxCx: count > 0 ? (minX + maxX + 1) / 2 / png.width : 0,
    bboxCy: count > 0 ? (minY + maxY + 1) / 2 / png.height : 0,
    comX: count > 0 ? sumX / count / png.width : 0,
    comY: count > 0 ? sumY / count / png.height : 0,
    maxDiamFrac: maxRadius * 2,
  };
}

describe("mobile and PWA app icon craft, safe zones, and contrast invariants", () => {
  it("provides full-bleed opaque iOS Light, Dark, and Tinted icons with balanced framing and non-clipped corners", () => {
    const light = parsePng(resolve(mobileAssets, "icon-only.png"));
    const dark = parsePng(resolve(mobileAssets, "icon-dark.png"));
    const tinted = parsePng(resolve(mobileAssets, "icon-tinted.png"));

    for (const [name, img] of [
      ["icon-only.png", light],
      ["icon-dark.png", dark],
      ["icon-tinted.png", tinted],
    ] as const) {
      expect(img.width, name).toBe(1024);
      expect(img.height, name).toBe(1024);
      expect(img.colorType, `${name} must be opaque RGB (no alpha for Apple App Store)`).toBe(2);
    }

    // Crisp neutral white surface matching native macOS/iOS white app icons
    // (#ffffff across upper/central field, settling softly to #fafafa at base with zero cool/grey cast).
    const tl = pixelAt(light, 0, 0);
    const br = pixelAt(light, 1023, 1023);
    expect(tl).toEqual([255, 255, 255, 255]);
    expect(Math.abs(br[0] - br[1])).toBeLessThanOrEqual(1);
    expect(Math.abs(br[1] - br[2])).toBeLessThanOrEqual(1);
    expect(luminance(br[0], br[1], br[2])).toBeGreaterThanOrEqual(249);

    // Desktop macOS/Windows/Linux light app icon stays pure neutral white to the squircle edge
    // (no grey bevel ring baked inside the tile; elevation comes from the natural outer shadow).
    const desktopLight = parsePng(resolve(brandDir, "ramulus-app-alabaster.png"));
    expect(desktopLight.width).toBe(1024);
    expect(desktopLight.height).toBe(1024);
    expect(desktopLight.colorType).toBe(6);
    expect(pixelAt(desktopLight, 512, 118)).toEqual([255, 255, 255, 255]);
    const desktopBot = pixelAt(desktopLight, 512, 902);
    expect(desktopBot[3]).toBe(255);
    expect(Math.abs(desktopBot[0] - desktopBot[1])).toBeLessThanOrEqual(1);
    expect(Math.abs(desktopBot[1] - desktopBot[2])).toBeLessThanOrEqual(1);
    expect(luminance(desktopBot[0], desktopBot[1], desktopBot[2])).toBeGreaterThanOrEqual(249);

    const lightGlyph = measureGlyph(light, (r, g, b) => luminance(r, g, b) < 120);
    expect(lightGlyph.bboxCx).toBeGreaterThan(0.49);
    expect(lightGlyph.bboxCx).toBeLessThan(0.51);
    expect(lightGlyph.comY).toBeGreaterThan(0.46);
    expect(lightGlyph.comY).toBeLessThan(0.5);
    expect(lightGlyph.maxDiamFrac).toBeLessThan(0.75);

    const darkGlyph = measureGlyph(dark, (r, g, b) => luminance(r, g, b) > 180);
    expect(darkGlyph.widthFrac).toBeCloseTo(lightGlyph.widthFrac, 2);
    expect(darkGlyph.maxDiamFrac).toBeLessThan(0.75);

    // Tinted icon stays strictly neutral grayscale per Apple iOS 18+ HIG.
    for (const [x, y] of [
      [0, 0],
      [512, 512],
      [1023, 1023],
    ] as const) {
      const [r, g, b] = pixelAt(tinted, x, y);
      expect(Math.abs(r - g)).toBeLessThanOrEqual(1);
      expect(Math.abs(g - b)).toBeLessThanOrEqual(1);
    }
  });

  it("reserves desktop margins for Nightly desktop assets and leaves the home screen mask to the OS", () => {
    const nightly = (suffix: string) => parsePng(resolve(brandDir, `ramulus-app-nightly${suffix}.png`));
    const desktop = nightly("");
    const touch = nightly("-180");
    expect(desktop.width).toBe(1024);
    expect(touch.width).toBe(180);
    expect(touch.colorType).toBe(2);
    expect(pixelAt(touch, 0, 0)[0]).toBeLessThan(60);
    // One clean transition from transparent to indigo, without a shadow or bright inset stroke.
    expect(pixelAt(desktop, 512, 94)[3]).toBe(0);
    // Shoulders must meet the straight runs of the system mask without exposing a white backing.
    for (const x of [344, 680]) expect(pixelAt(desktop, x, 98)[3]).toBe(255);
    for (let y = 98; y <= 116; y++) {
      const [r, , , a] = pixelAt(desktop, 512, y);
      expect(a).toBe(255);
      expect(r).toBeLessThan(65);
    }
    for (const size of [192, 512]) {
      const any = nightly(`-${size}`);
      const maskable = nightly(`-maskable-${size}`);
      const mono = nightly(`-monochrome-${size}`);
      for (const image of [any, maskable, mono]) {
        expect([image.width, image.height]).toEqual([size, size]);
      }
      expect(pixelAt(any, 0, 0)[3]).toBe(0);
      expect(pixelAt(any, size / 2, Math.floor(size * 0.04))[3]).toBe(255);
      expect(maskable.colorType).toBe(2);
      expect(pixelAt(maskable, 0, 0)[0]).toBeLessThan(60);
      expect(mono.colorType).toBe(6);
      const silhouette = measureGlyph(mono, (_r, _g, _b, a) => a > 0);
      expect(silhouette.maxDiamFrac).toBeLessThan(0.8);
      expect(silhouette.widthFrac).toBeGreaterThan(0.45);
      const moon = measureGlyph(maskable, (r, g, b) => r > 245 && g > 210 && b < 220);
      expect(moon.count).toBeGreaterThan(size * size * 0.005);
      expect(moon.maxDiamFrac).toBeLessThan(0.8);
    }
  });

  it("keeps Android Adaptive Icon foreground shadow-free, properly scaled inside 66dp safe circle, and high contrast over background", () => {
    const bg = parsePng(resolve(mobileAssets, "icon-background.png"));
    const fg = parsePng(resolve(mobileAssets, "icon-foreground.png"));
    const mono = parsePng(resolve(mobileAssets, "icon-monochrome.png"));

    expect(bg.colorType).toBe(2);
    expect(fg.colorType).toBe(6);
    expect(mono.colorType).toBe(6);

    // Zero transparent corner leakage on background; transparent corners on foreground & monochrome.
    expect(pixelAt(fg, 0, 0)[3]).toBe(0);
    expect(pixelAt(mono, 0, 0)[3]).toBe(0);

    // High contrast check prevents dark-on-dark adaptive mismatch (e.g. dark charcoal over #1E2120).
    const bgMid = pixelAt(bg, 512, 512);
    const fgMid = pixelAt(fg, 512, 512);
    expect(luminance(bgMid[0], bgMid[1], bgMid[2]) - luminance(fgMid[0], fgMid[1], fgMid[2])).toBeGreaterThan(180);

    // Android 66dp/108dp = 61.1% diameter safe circle; inside 72dp (66.7%) viewport, ~34.7% x 38.1% of 108dp
    // yields ~52% x 57% visible icon weight — matching iOS optical scale 1:1 with generous circular/teardrop clearance.
    const fgMetrics = measureGlyph(fg, (_r, _g, _b, a) => a > 128);
    expect(fgMetrics.widthFrac).toBeGreaterThan(0.33);
    expect(fgMetrics.widthFrac).toBeLessThan(0.38);
    expect(fgMetrics.maxDiamFrac).toBeLessThan(0.54);
    expect(fgMetrics.bboxCx).toBeGreaterThan(0.49);
    expect(fgMetrics.bboxCx).toBeLessThan(0.51);

    // Zero faint drop-shadow halo pixels baked into adaptive foreground or monochrome layer.
    let faintShadowPixels = 0;
    for (let y = 0; y < fg.height; y++) {
      for (let x = 0; x < fg.width; x++) {
        const a = pixelAt(fg, x, y)[3];
        if (a > 0 && a < 80) faintShadowPixels++;
      }
    }
    // Only 1px anti-aliased contour edge (~1000-2500 px), never tens of thousands of blur shadow pixels.
    expect(faintShadowPixels).toBeLessThan(4000);

    const monoMetrics = measureGlyph(mono, (r, g, b, a) => a > 128 && r === 0 && g === 0 && b === 0);
    expect(monoMetrics.widthFrac).toBeCloseTo(fgMetrics.widthFrac, 2);
    expect(monoMetrics.maxDiamFrac).toBeLessThan(0.6);

    // Android adaptive XML resources reference background, foreground, monochrome, and light fallback color.
    const adaptiveXml = readFileSync(resolve(mobileAssets, "android/res/mipmap-anydpi-v26/ic_launcher.xml"), "utf8");
    expect(adaptiveXml).toContain("@drawable/ic_launcher_background");
    expect(adaptiveXml).toContain("@drawable/ic_launcher_foreground");
    expect(adaptiveXml).toContain("@drawable/ic_launcher_monochrome");
    const colorsXml = readFileSync(resolve(mobileAssets, "android/res/values/ic_launcher_colors.xml"), "utf8");
    expect(colorsXml).toContain("#FFFFFF");
    expect(colorsXml).not.toContain("#1E2120");
  });

  it("provides matching light/dark splash screens and synced PWA any, maskable, and monochrome icon sets", () => {
    const splashLight = parsePng(resolve(mobileAssets, "splash.png"));
    const splashDark = parsePng(resolve(mobileAssets, "splash-dark.png"));
    expect(splashLight.width).toBe(144);
    expect(splashDark.width).toBe(144);
    expect(pixelAt(splashLight, 0, 0)[3]).toBe(0);
    expect(pixelAt(splashDark, 0, 0)[3]).toBe(0);
    expect(pixelAt(splashLight, 72, 72)).toEqual([50, 52, 58, 255]);
    expect(pixelAt(splashDark, 72, 72)).toEqual([213, 217, 226, 255]);

    // Brand masters stay in byte-for-byte sync with Capacitor icon inputs.
    expect(
      readFileSync(resolve(brandDir, "ramulus-app-mobile-alabaster.png")).equals(
        readFileSync(resolve(mobileAssets, "icon-only.png")),
      ),
    ).toBe(true);
    expect(
      readFileSync(resolve(brandDir, "ramulus-app-mobile-obsidian.png")).equals(
        readFileSync(resolve(mobileAssets, "icon-dark.png")),
      ),
    ).toBe(true);

    // PWA purpose: "any" uses transparent squircle; maskable uses opaque full-bleed inside 80% safe circle.
    const any512 = parsePng(resolve(webPublic, "icon-512.png"));
    const maskable512 = parsePng(resolve(webPublic, "icon-maskable-512.png"));
    const mono512 = parsePng(resolve(webPublic, "icon-monochrome-512.png"));
    const touch180 = parsePng(resolve(webPublic, "apple-touch-icon.png"));

    expect(any512.colorType).toBe(6);
    expect(pixelAt(any512, 0, 0)[3]).toBe(0);
    expect(maskable512.colorType).toBe(2);
    expect(touch180.colorType).toBe(2);
    expect(mono512.colorType).toBe(6);

    const maskableMetrics = measureGlyph(maskable512, (r, g, b) => luminance(r, g, b) < 120);
    expect(maskableMetrics.maxDiamFrac).toBeLessThan(0.68); // well inside 80% W3C safe circle
    expect(maskableMetrics.widthFrac).toBeGreaterThan(0.42);

    // apps/mobile/public and apps/web/public remain byte-for-byte identical.
    const sharedPublicFiles = [
      "apple-touch-icon.png",
      "icon-192.png",
      "icon-512.png",
      "icon-maskable-192.png",
      "icon-maskable-512.png",
      "icon-monochrome-192.png",
      "icon-monochrome-512.png",
      "favicon.svg",
      "favicon.ico",
    ];
    for (const file of sharedPublicFiles) {
      expect(
        readFileSync(resolve(mobilePublic, file)).equals(readFileSync(resolve(webPublic, file))),
        `${file} out of sync between mobile/public and web/public`,
      ).toBe(true);
    }

    // manifest.webmanifest declares any, maskable, and monochrome entries, all precached by sw.js.
    const manifest = JSON.parse(readFileSync(resolve(webPublic, "manifest.webmanifest"), "utf8")) as {
      icons: { src: string; sizes: string; purpose?: string }[];
      shortcuts: { icons: { src: string; purpose: string }[] }[];
    };
    const purposes = new Set(manifest.icons.map((i) => i.purpose));
    expect(purposes).toEqual(new Set(["any", "maskable", "monochrome"]));
    for (const shortcut of manifest.shortcuts) {
      expect(shortcut.icons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ src: "/icon-192.png", purpose: "any" }),
          expect.objectContaining({ src: "/icon-maskable-192.png", purpose: "maskable" }),
        ]),
      );
    }
    const sw = readFileSync(resolve(webPublic, "sw.js"), "utf8");
    for (const icon of manifest.icons) {
      expect(sw, `sw.js missing precache entry for ${icon.src}`).toContain(`"${icon.src}"`);
    }

    // Desktop tray icons: macOS Template icons must have transparent corners & crisp non-blob alpha silhouette
    // and macOS running state shares the clean default sprout (no hollow ring template file).
    const tray1x = parsePng(resolve(brandDir, "ramulus-tray-template.png"));
    const tray2x = parsePng(resolve(brandDir, "ramulus-tray-template@2x.png"));
    const trayAtt2x = parsePng(resolve(brandDir, "ramulus-tray-attention-template@2x.png"));
    const trayDark = parsePng(resolve(brandDir, "ramulus-tray-dark.png"));
    const trayLight = parsePng(resolve(brandDir, "ramulus-tray-light.png"));
    expect(existsSync(resolve(brandDir, "ramulus-tray-running-template.png"))).toBe(false);
    expect(existsSync(resolve(brandDir, "ramulus-tray-running-template@2x.png"))).toBe(false);
    expect(tray1x.width).toBe(18);
    expect(tray1x.height).toBe(18);
    expect(tray2x.width).toBe(36);
    expect(tray2x.height).toBe(36);
    expect(trayAtt2x.width).toBe(36);
    expect(trayDark.width).toBe(32);
    expect(trayLight.width).toBe(32);
    // Transparent corners prove it is a silhouette (never a solid opaque squircle blob)
    expect(pixelAt(tray2x, 0, 0)[3]).toBe(0);
    expect(pixelAt(tray2x, 35, 35)[3]).toBe(0);
    let opaqueCount = 0;
    for (let y = 0; y < tray2x.height; y++) {
      for (let x = 0; x < tray2x.width; x++) {
        if (pixelAt(tray2x, x, y)[3] > 128) opaqueCount += 1;
      }
    }
    const coverage = opaqueCount / (tray2x.width * tray2x.height);
    expect(coverage).toBeGreaterThan(0.1);
    expect(coverage).toBeLessThan(0.45);

    // Android monochrome status-bar notification small icon lives once in assets/android/res
    // (mounted into res.srcDirs by android/app/build.gradle) with no duplicate in src/main/res.
    const statIcon = readFileSync(
      resolve(repoRoot, "apps/mobile/assets/android/res/drawable/ic_stat_ramulus.xml"),
      "utf8",
    );
    expect(statIcon).toContain('android:fillColor="#FFFFFFFF"');
    expect(existsSync(resolve(repoRoot, "apps/mobile/android/app/src/main/res/drawable/ic_stat_ramulus.xml"))).toBe(
      false,
    );
  });
});
