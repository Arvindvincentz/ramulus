// Content-addressed immutable Companion custom avatar asset store (`<dataDir>/state/companion-avatars/<assetId>/`).
// Validates magic bytes, sanitizes SVGs, enforces strict size/count/zip-bomb bounds, and exports `.rmcompanion` packs.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import {
  isAllowedAvatarSlot,
  LEGACY_8X11_SPRITESHEET_SPEC,
  MAX_AVATAR_FILE_BYTES,
  MAX_AVATAR_FILES,
  MAX_AVATAR_PACK_BYTES,
  resolveCompanionAccessories,
  sanitizeAvatarSvg,
} from "@ramulus/companion";
import {
  CompanionAvatarCrop,
  CompanionAvatarFrameMode,
  CompanionAvatarMotionStyle,
  CompanionAvatarPackManifest,
  CompanionCustomAvatar,
  type CompanionCustomAvatarKind,
  type CompanionInstanceConfig,
  CompanionLayeredSvgPivots,
  CompanionSpriteSheetSpec,
  DEFAULT_COMPANION_AVATAR_STYLE,
} from "@ramulus/core";
import { unzipSync, zipSync } from "fflate";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";

const SAFE_ASSET_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

interface StoredSlotMeta {
  filename: string;
  mime: string;
  sha256: string;
  sizeBytes: number;
}

interface StoredAvatarManifest {
  version: 1;
  customAvatar: CompanionCustomAvatar;
  files: Record<string, StoredSlotMeta>;
}

export interface AvatarUploadFile {
  bytes: Buffer;
  mime?: string | undefined;
  name?: string | undefined;
}

export interface AvatarUploadInput {
  kind: CompanionCustomAvatarKind;
  label?: string | undefined;
  frameMode?: CompanionCustomAvatar["frameMode"] | undefined;
  crop?: { [K in keyof CompanionAvatarCrop]?: CompanionAvatarCrop[K] | undefined } | undefined;
  motionStyle?: CompanionCustomAvatar["motionStyle"] | undefined;
  dominantGlow?: string | null | undefined;
  showEffects?: boolean | undefined;
  allowAccessories?: boolean | undefined;
  spriteSheet?: CompanionSpriteSheetSpec | undefined;
  pivots?: CompanionLayeredSvgPivots | undefined;
  patLines?: string[] | undefined;
  files: Record<string, AvatarUploadFile>;
}

export type AvatarImportResult =
  | { kind: "custom"; customAvatar: CompanionCustomAvatar }
  | {
      kind: "parametric";
      parametric: NonNullable<CompanionAvatarPackManifest["parametric"]>;
      label?: string | undefined;
    };

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function sniffImageFormat(bytes: Buffer, declaredMime?: string, name?: string): { mime: string; ext: string } | null {
  if (bytes.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return { mime: "image/png", ext: "png" };
    }
    // GIF87a / GIF89a
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    ) {
      return { mime: "image/gif", ext: "gif" };
    }
    // WebP: RIFF....WEBP
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return { mime: "image/webp", ext: "webp" };
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return { mime: "image/jpeg", ext: "jpg" };
    }
  }
  const lowerMime = declaredMime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const lowerName = name?.toLowerCase() ?? "";
  const looksSvg =
    lowerMime === "image/svg+xml" ||
    lowerName.endsWith(".svg") ||
    /^\s*(?:<\?xml[^>]*>\s*)?<svg\b/i.test(bytes.subarray(0, 512).toString("utf8"));
  if (looksSvg) {
    return { mime: "image/svg+xml", ext: "svg" };
  }
  return null;
}

function normalizeZipPath(raw: string): string | null {
  const normalized = posix.normalize(raw.replace(/\\/g, "/")).replace(/^\/+/, "");
  if (!normalized || normalized.startsWith("..") || normalized.includes("/../")) return null;
  return normalized;
}

export class CompanionAvatarAssetStore {
  private readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = join(dataDir, "state", "companion-avatars");
  }

  private assetDir(assetId: string): string {
    if (!SAFE_ASSET_ID_RE.test(assetId)) {
      throw new CommandError("invalid_input", `Invalid avatar assetId: ${assetId}`);
    }
    return join(this.rootDir, assetId);
  }

  /** Keep the existing source immutable. Only the active single-portrait
   * asset may supply bytes for a new, client-produced foreground. */
  ingestSubjectThumb(
    current: CompanionCustomAvatar | null | undefined,
    sourceAssetId: string,
    input: AvatarUploadInput,
  ) {
    if (!current || current.assetId !== sourceAssetId)
      throw new CommandError("conflict", "Companion portrait changed while preparing its cutout");
    if (
      current.kind !== "still" ||
      current.slots.length !== 1 ||
      current.slots[0] !== "idle" ||
      input.kind !== "still" ||
      input.crop?.mask !== "subject" ||
      !input.crop.subjectThumb ||
      input.crop.sourceThumb ||
      Object.keys(input.files).length !== 1 ||
      !input.files.thumb
    )
      throw new CommandError("invalid_input", "Expected a single portrait and a prepared cutout");
    const idle = this.readSlot(current.assetId, "idle");
    return this.ingestUpload({
      ...input,
      files: {
        idle: { bytes: readFileSync(idle.filePath), mime: idle.mime, name: basename(idle.filePath) },
        thumb: input.files.thumb,
      },
    });
  }

  ingestUpload(input: AvatarUploadInput): { customAvatar: CompanionCustomAvatar } {
    const entries = Object.entries(input.files);
    if (entries.length === 0) {
      throw new CommandError("invalid_input", "At least one avatar asset file is required");
    }
    if (entries.length > MAX_AVATAR_FILES) {
      throw new CommandError("invalid_input", `Too many avatar files (max ${MAX_AVATAR_FILES})`);
    }

    const prepared = new Map<string, { bytes: Buffer; mime: string; ext: string; sha256: string }>();
    let totalBytes = 0;

    for (const [rawSlot, file] of entries) {
      const slot = rawSlot.trim().toLowerCase();
      if (!isAllowedAvatarSlot(slot)) {
        throw new CommandError("invalid_input", `Unsupported avatar slot key: ${rawSlot}`);
      }
      if (!Buffer.isBuffer(file.bytes) || file.bytes.length === 0) {
        throw new CommandError("invalid_input", `Avatar slot "${slot}" is empty`);
      }
      if (file.bytes.length > MAX_AVATAR_FILE_BYTES) {
        throw new CommandError(
          "invalid_input",
          `Avatar slot "${slot}" exceeds the ${Math.round(MAX_AVATAR_FILE_BYTES / (1024 * 1024))} MiB file limit`,
        );
      }

      const detected = sniffImageFormat(file.bytes, file.mime, file.name);
      if (!detected) {
        throw new CommandError(
          "invalid_input",
          `Avatar slot "${slot}" has an unsupported image format (expected PNG, WebP, GIF, JPEG, or SVG)`,
        );
      }

      if (input.kind === "layered_svg" && slot !== "thumb" && detected.mime !== "image/svg+xml") {
        throw new CommandError("invalid_input", `Layered SVG avatar slot "${slot}" must be an SVG image`);
      }

      let finalBytes = file.bytes;
      if (detected.mime === "image/svg+xml") {
        const sanitized = sanitizeAvatarSvg(file.bytes.toString("utf8"));
        if (!sanitized.ok) {
          throw new CommandError("invalid_input", `Invalid SVG in slot "${slot}": ${sanitized.error}`);
        }
        finalBytes = Buffer.from(sanitized.svg, "utf8");
      }

      totalBytes += finalBytes.length;
      if (totalBytes > MAX_AVATAR_PACK_BYTES) {
        throw new CommandError(
          "invalid_input",
          `Custom avatar pack exceeds the ${Math.round(MAX_AVATAR_PACK_BYTES / (1024 * 1024))} MiB total limit`,
        );
      }

      prepared.set(slot, {
        bytes: finalBytes,
        mime: detected.mime,
        ext: detected.ext,
        sha256: sha256Hex(finalBytes),
      });
    }

    // Validate required slots per avatar kind
    if (input.kind === "still") {
      if (!prepared.has("idle")) {
        const first = [...prepared.entries()].find(([k]) => k !== "thumb");
        if (!first) throw new CommandError("invalid_input", 'Still avatar requires an "idle" image');
        prepared.set("idle", first[1]);
      }
    } else if (input.kind === "stickers") {
      if (!prepared.has("idle")) {
        const first = [...prepared.entries()].find(([k]) => k !== "thumb");
        if (!first) throw new CommandError("invalid_input", 'Sticker pack requires at least an "idle" image');
        prepared.set("idle", first[1]);
      }
    } else if (input.kind === "spritesheet") {
      if (!prepared.has("sheet")) {
        const first = [...prepared.entries()].find(([k]) => k !== "thumb");
        if (!first) throw new CommandError("invalid_input", 'Sprite sheet avatar requires a "sheet" image');
        prepared.set("sheet", first[1]);
      }
    } else if (input.kind === "layered_svg") {
      if (!prepared.has("body") && !prepared.has("head")) {
        throw new CommandError("invalid_input", 'Layered SVG avatar requires at least a "body" or "head" SVG layer');
      }
    }

    const frameMode = CompanionAvatarFrameMode.catch("cutout").parse(input.frameMode ?? "cutout");
    const crop = CompanionAvatarCrop.parse({
      ...(!input.frameMode ? { mask: DEFAULT_COMPANION_AVATAR_STYLE } : {}),
      ...input.crop,
    });
    const motionStyle = CompanionAvatarMotionStyle.catch("poised").parse(input.motionStyle ?? "poised");
    const dominantGlow =
      input.dominantGlow && HEX_COLOR_RE.test(input.dominantGlow) ? input.dominantGlow.toLowerCase() : null;
    const spriteSheet =
      input.kind === "spritesheet"
        ? CompanionSpriteSheetSpec.parse(input.spriteSheet ?? LEGACY_8X11_SPRITESHEET_SPEC)
        : undefined;
    const pivots = input.pivots ? CompanionLayeredSvgPivots.parse(input.pivots) : undefined;
    const patLines = input.patLines
      ?.map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 12);

    const slotList = [...prepared.keys()].filter((k) => k !== "thumb").sort();
    const hasThumb = prepared.has("thumb");
    const revHash = createHash("sha256");
    revHash.update(
      JSON.stringify({ kind: input.kind, frameMode, crop, motionStyle, dominantGlow, spriteSheet, pivots }),
    );
    for (const key of [...prepared.keys()].sort()) {
      revHash.update(`${key}:${prepared.get(key)?.sha256 ?? ""}`);
    }
    const rev = revHash.digest("hex").slice(0, 16);
    const assetId = newId("cav");

    const customAvatar = CompanionCustomAvatar.parse({
      assetId,
      rev,
      kind: input.kind,
      ...(input.label?.trim() ? { label: input.label.trim().slice(0, 64) } : {}),
      slots: slotList,
      hasThumb,
      dominantGlow,
      frameMode,
      crop,
      motionStyle,
      showEffects: input.showEffects ?? true,
      allowAccessories: input.allowAccessories ?? false,
      ...(spriteSheet ? { spriteSheet } : {}),
      ...(pivots ? { pivots } : {}),
      ...(patLines && patLines.length > 0 ? { patLines } : {}),
    });

    const filesMeta: Record<string, StoredSlotMeta> = {};
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    const tmpDir = join(this.rootDir, `.tmp-${assetId}-${Date.now()}`);
    const finalDir = this.assetDir(assetId);
    mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

    try {
      for (const [slot, entry] of prepared.entries()) {
        const filename = `${slot}.${entry.ext}`;
        writeFileSync(join(tmpDir, filename), entry.bytes);
        filesMeta[slot] = {
          filename,
          mime: entry.mime,
          sha256: entry.sha256,
          sizeBytes: entry.bytes.length,
        };
      }
      const manifest: StoredAvatarManifest = {
        version: 1,
        customAvatar,
        files: filesMeta,
      };
      writeFileSync(join(tmpDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
      renameSync(tmpDir, finalDir);
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }

    return { customAvatar };
  }

  ingestZip(zipBytes: Buffer): AvatarImportResult {
    if (zipBytes.length === 0) {
      throw new CommandError("invalid_input", "Empty .rmcompanion archive");
    }
    if (zipBytes.length > MAX_AVATAR_PACK_BYTES) {
      throw new CommandError(
        "invalid_input",
        `.rmcompanion archive exceeds the ${Math.round(MAX_AVATAR_PACK_BYTES / (1024 * 1024))} MiB limit`,
      );
    }

    let entryCount = 0;
    let totalExpanded = 0;
    const maxExpanded = Math.round(MAX_AVATAR_PACK_BYTES * 1.25);

    let unpacked: Record<string, Uint8Array>;
    try {
      unpacked = unzipSync(new Uint8Array(zipBytes), {
        filter(file) {
          if (file.name.endsWith("/")) return false;
          entryCount += 1;
          if (entryCount > MAX_AVATAR_FILES + 4) {
            throw new Error("too_many_entries");
          }
          totalExpanded += file.originalSize;
          if (totalExpanded > maxExpanded) {
            throw new Error("zip_bomb_limit");
          }
          return true;
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg === "too_many_entries") {
        throw new CommandError("invalid_input", `Archive contains too many files (max ${MAX_AVATAR_FILES})`);
      }
      if (msg === "zip_bomb_limit") {
        throw new CommandError("invalid_input", "Expanded .rmcompanion archive exceeds size limit");
      }
      throw new CommandError("invalid_input", "Unable to read .rmcompanion archive (invalid zip format)");
    }

    const byPath = new Map<string, Uint8Array>();
    for (const [rawName, data] of Object.entries(unpacked)) {
      const safePath = normalizeZipPath(rawName);
      if (!safePath) {
        throw new CommandError("invalid_input", `Unsafe file path inside .rmcompanion archive: ${rawName}`);
      }
      byPath.set(safePath, data);
    }

    const manifestBytes = byPath.get("manifest.json");
    if (!manifestBytes) {
      throw new CommandError("invalid_input", "Missing manifest.json inside .rmcompanion archive");
    }

    let manifestJson: unknown;
    try {
      manifestJson = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
    } catch {
      throw new CommandError("invalid_input", "Invalid JSON in manifest.json");
    }

    const parsed = CompanionAvatarPackManifest.safeParse(manifestJson);
    if (!parsed.success) {
      throw new CommandError(
        "invalid_input",
        `Invalid manifest.json: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    const manifest = parsed.data;
    if (manifest.kind === "parametric") {
      if (!manifest.parametric) {
        throw new CommandError("invalid_input", 'Parametric .rmcompanion manifest is missing the "parametric" object');
      }
      return {
        kind: "parametric",
        parametric: manifest.parametric,
        ...(manifest.label ? { label: manifest.label } : {}),
      };
    }

    const files: Record<string, AvatarUploadFile> = {};
    for (const [slot, relFile] of Object.entries(manifest.files)) {
      const safeRel = normalizeZipPath(relFile);
      if (!safeRel) {
        throw new CommandError("invalid_input", `Unsafe file reference "${relFile}" in manifest.json`);
      }
      const data = byPath.get(safeRel) ?? byPath.get(basename(safeRel));
      if (!data) {
        throw new CommandError(
          "invalid_input",
          `Referenced asset "${relFile}" for slot "${slot}" not found in archive`,
        );
      }
      files[slot] = { bytes: Buffer.from(data), name: basename(safeRel) };
    }

    const { customAvatar } = this.ingestUpload({
      kind: manifest.kind,
      label: manifest.label,
      frameMode: Object.hasOwn(manifestJson as object, "frameMode") ? manifest.frameMode : undefined,
      crop: manifest.crop,
      motionStyle: manifest.motionStyle,
      dominantGlow: manifest.dominantGlow,
      showEffects: manifest.showEffects,
      allowAccessories: manifest.allowAccessories,
      spriteSheet: manifest.spriteSheet,
      pivots: manifest.pivots,
      patLines: manifest.patLines,
      files,
    });
    return { kind: "custom", customAvatar };
  }

  readSlot(
    assetId: string,
    rawSlot: string,
  ): { filePath: string; mime: string; sha256: string; etag: string; sizeBytes: number } {
    const slot = rawSlot.trim().toLowerCase();
    if (!isAllowedAvatarSlot(slot)) {
      throw new CommandError("invalid_input", `Invalid avatar slot: ${rawSlot}`);
    }
    const dir = this.assetDir(assetId);
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new CommandError("not_found", `Companion avatar asset not found: ${assetId}`);
    }
    let stored: StoredAvatarManifest;
    try {
      stored = JSON.parse(readFileSync(manifestPath, "utf8")) as StoredAvatarManifest;
    } catch {
      throw new CommandError("not_found", `Corrupt avatar manifest for ${assetId}`);
    }
    const meta = stored.files?.[slot];
    if (!meta) {
      throw new CommandError("not_found", `Avatar slot "${slot}" not found in asset ${assetId}`);
    }
    const safeFilename = basename(meta.filename);
    const filePath = join(dir, safeFilename);
    if (!existsSync(filePath)) {
      throw new CommandError("not_found", `Avatar file missing on disk for ${assetId}/${slot}`);
    }
    return {
      filePath,
      mime: meta.mime,
      sha256: meta.sha256,
      etag: `"${meta.sha256.slice(0, 24)}"`,
      sizeBytes: meta.sizeBytes,
    };
  }

  exportPack(companion: CompanionInstanceConfig): { bytes: Uint8Array; filename: string } {
    const slug = companion.slug || "companion";
    const ca = companion.appearance.customAvatar;
    if (ca && SAFE_ASSET_ID_RE.test(ca.assetId)) {
      const dir = this.assetDir(ca.assetId);
      const manifestPath = join(dir, "manifest.json");
      if (existsSync(manifestPath)) {
        const stored = JSON.parse(readFileSync(manifestPath, "utf8")) as StoredAvatarManifest;
        const zipEntries: Record<string, Uint8Array> = {};
        const filesMap: Record<string, string> = {};
        for (const [slot, meta] of Object.entries(stored.files)) {
          const safeName = basename(meta.filename);
          const full = join(dir, safeName);
          if (!existsSync(full)) continue;
          const rel = `assets/${safeName}`;
          filesMap[slot] = rel;
          zipEntries[rel] = new Uint8Array(readFileSync(full));
        }
        const exportManifest: CompanionAvatarPackManifest = {
          version: 1,
          kind: ca.kind,
          ...(ca.label ? { label: ca.label } : { label: companion.persona.name }),
          frameMode: ca.frameMode,
          crop: ca.crop,
          motionStyle: ca.motionStyle,
          dominantGlow: ca.dominantGlow,
          showEffects: ca.showEffects,
          allowAccessories: ca.allowAccessories,
          ...(ca.spriteSheet ? { spriteSheet: ca.spriteSheet } : {}),
          ...(ca.pivots ? { pivots: ca.pivots } : {}),
          ...(ca.patLines ? { patLines: ca.patLines } : {}),
          files: filesMap,
        };
        zipEntries["manifest.json"] = new TextEncoder().encode(JSON.stringify(exportManifest, null, 2));
        return {
          bytes: zipSync(zipEntries, { level: 6 }),
          filename: `${slug}-avatar.rmcompanion`,
        };
      }
    }

    // Export parametric appearance as a clean `.rmcompanion` pack.
    const accessories = resolveCompanionAccessories(companion.appearance);
    const parametricManifest: CompanionAvatarPackManifest = {
      version: 1,
      kind: "parametric",
      label: companion.persona.name,
      frameMode: "cutout",
      crop: { scale: 1, offsetX: 0, offsetY: 0 },
      motionStyle: companion.appearance.motionStyle ?? "poised",
      dominantGlow: null,
      showEffects: true,
      allowAccessories: false,
      files: {},
      parametric: {
        frameStyle: companion.appearance.frameStyle ?? DEFAULT_COMPANION_AVATAR_STYLE,
        speciesId: companion.appearance.speciesId,
        colorwayId: companion.appearance.colorwayId,
        accessoryId: accessories[0] ?? "none",
        accessoryIds: accessories,
        customCoatColor: companion.appearance.customCoatColor,
        customAccentColor: companion.appearance.customAccentColor ?? null,
        customEyeColor: companion.appearance.customEyeColor ?? null,
        eyeStyle: companion.appearance.eyeStyle ?? "default",
        motionStyle: companion.appearance.motionStyle ?? "poised",
      },
    };
    const zipEntries: Record<string, Uint8Array> = {
      "manifest.json": new TextEncoder().encode(JSON.stringify(parametricManifest, null, 2)),
    };
    return {
      bytes: zipSync(zipEntries, { level: 6 }),
      filename: `${slug}-look.rmcompanion`,
    };
  }
}
