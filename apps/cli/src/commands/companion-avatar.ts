// Local pack creation and appearance edits share validation. Only the caller
// reaches the owning Host, using the Companion client and command receipt.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  avatarFrame,
  avatarStyle,
  COMPANION_ACCESSORIES,
  COMPANION_SPECIES,
  isAllowedAvatarSlot,
  LEGACY_8X11_SPRITESHEET_SPEC,
  MAX_AVATAR_FILE_BYTES,
  MAX_AVATAR_FILES,
  MAX_AVATAR_PACK_BYTES,
  resolveCompanionAccessories,
  sanitizeAvatarSvg,
} from "@ramulus/companion";
import {
  type CompanionAppearance,
  CompanionAvatarCrop,
  CompanionAvatarPackManifest,
  CompanionAvatarStyle,
  type CompanionCustomAvatar,
  CompanionLayeredSvgPivots,
  DEFAULT_COMPANION_AVATAR_STYLE,
} from "@ramulus/core";
import { unzipSync, zipSync } from "fflate";
import { flagStr, type ParsedArgs } from "../framework/args.ts";
import { CliError, EXIT_CONFLICT, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { FlagDoc } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";

type Pack = CompanionAvatarPackManifest;
export const AVATAR_OPTIONS: FlagDoc[] = [
  {
    name: "frame",
    type: "string",
    description: "circle | square | blend | subject (default) | original. Also accepts medallion, squircle, cutout.",
  },
  {
    name: "eyes",
    type: "string",
    description: "Pupil centers x1,y1,x2,y2 as fractions of the uncropped still image, or none",
  },
  { name: "focus", type: "string", description: "Subject seed x,y in 0..1, or auto. Clears manual outline." },
  {
    name: "outline",
    type: "string",
    description: "Subject contour as a JSON array of 3–128 normalized [x,y] points, or auto",
  },
  { name: "crop", type: "string", description: "Scale and offsets as scale,x%,y% (example 1.1,-5,4)" },
  { name: "motion", type: "string", description: "poised | floaty | bouncy | still" },
  { name: "glow", type: "string", description: "Custom avatar glow, #rrggbb" },
  { name: "label", type: "string", description: "Avatar label" },
  { name: "effects", type: "string", description: "Custom avatar effects, on or off" },
  { name: "coat", type: "string", description: "Preset coat color, #rrggbb" },
  { name: "accent", type: "string", description: "Preset accent color, #rrggbb" },
  { name: "eye-color", type: "string", description: "Preset eye color, #rrggbb" },
  { name: "eye-style", type: "string", description: "Preset eyes, default | gentle | starry | calm" },
  { name: "accessories", type: "string", description: "Comma-separated preset accessories or none" },
  { name: "colorway", type: "string", description: "Colorway ID for the selected species" },
];

function invalid(message: string): never {
  throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_argument", message });
}

function numbers(raw: string, length: number, label: string) {
  const parts = raw.split(",");
  if (parts.length !== length || parts.some((p) => !p.trim() || !Number.isFinite(Number(p))))
    invalid(`Invalid --${label}: expected ${length} numbers`);
  return parts.map(Number);
}

function styleOption(args: ParsedArgs) {
  const frame = flagStr(args, "frame");
  if (frame === undefined) return undefined;
  const alias =
    frame === "squircle" ? "square" : frame === "medallion" ? "circle" : frame === "cutout" ? "original" : frame;
  return (
    CompanionAvatarStyle.safeParse(alias).data ??
    invalid("Invalid --frame. Use circle, square, blend, subject or original.")
  );
}

function parseManifest(input: unknown): Pack {
  const result = CompanionAvatarPackManifest.safeParse(input);
  if (!result.success) invalid(result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join(", "));
  return result.data;
}

export function adjustManifest(input: Pack, args: ParsedArgs): Pack {
  for (const { name } of AVATAR_OPTIONS) {
    if (args.flags.has(name) && !flagStr(args, name)?.trim()) invalid(`Missing --${name} value`);
  }
  const opt = (key: string) => flagStr(args, key);
  const style = styleOption(args);
  const motion = opt("motion") ?? input.motionStyle;
  const label = opt("label") ?? input.label;
  const check = (names: string[]) => {
    const key = names.find((k) => args.flags.has(k));
    if (key) invalid(`--${key} does not apply to ${input.kind} avatars`);
  };
  if (input.kind === "parametric") {
    check(["crop", "eyes", "focus", "outline", "effects", "glow"]);
    const p = input.parametric;
    if (!p) invalid("Missing preset configuration");
    const species = COMPANION_SPECIES.find((s) => s.id === p.speciesId);
    const colorwayId = opt("colorway") ?? p.colorwayId;
    if (!species?.colorways.some((c) => c.id === colorwayId))
      invalid("Unknown species or colorway. Run companion avatar catalog.");
    const ids = opt("accessories")
      ?.split(",")
      .map((s) => s.trim()) ??
      p.accessoryIds ?? [p.accessoryId];
    const accessoryIds = resolveCompanionAccessories({ accessoryId: "none", accessoryIds: ids });
    if (ids.join(",") !== "none" && ids.length !== accessoryIds.length)
      invalid("Unknown or conflicting accessories. Use one per slot.");
    return parseManifest({
      ...input,
      label,
      motionStyle: motion,
      parametric: {
        ...p,
        accessoryIds,
        accessoryId: accessoryIds[0] ?? "none",
        frameStyle: style ?? p.frameStyle ?? DEFAULT_COMPANION_AVATAR_STYLE,
        colorwayId,
        customCoatColor: opt("coat") ?? p.customCoatColor,
        customAccentColor: opt("accent") ?? p.customAccentColor,
        customEyeColor: opt("eye-color") ?? p.customEyeColor,
        eyeStyle: opt("eye-style") ?? p.eyeStyle,
        motionStyle: opt("motion") ?? p.motionStyle ?? motion,
      },
    });
  }
  check(["colorway", "coat", "accent", "eye-color", "eye-style", "accessories"]);
  if (input.kind !== "still") check(["eyes", "focus", "outline"]);
  const crop = { ...input.crop };
  const rawCrop = opt("crop");
  if (rawCrop) {
    const [scale, offsetX, offsetY] = numbers(rawCrop, 3, "crop");
    Object.assign(crop, { scale, offsetX, offsetY });
  }
  const focus = opt("focus"),
    outline = opt("outline");
  if (focus && outline) invalid("Choose either --focus or --outline");
  if (focus || outline) {
    delete crop.focus;
    delete crop.outline;
    if (focus && focus !== "auto") Object.assign(crop, { focus: numbers(focus, 2, "focus") });
    if (outline && outline !== "auto") {
      try {
        Object.assign(crop, { outline: JSON.parse(outline) });
      } catch {
        invalid("Invalid JSON in --outline");
      }
    }
  }
  const parsedCrop = CompanionAvatarCrop.safeParse(crop);
  if (!parsedCrop.success) invalid("Invalid crop or subject selection. Use normalized points and a non-empty contour.");
  const frame = avatarFrame(style ?? (focus || outline ? "subject" : avatarStyle(input)), parsedCrop.data);
  if (rawCrop) Object.assign(frame.crop, { scale: crop.scale, offsetX: crop.offsetX, offsetY: crop.offsetY });
  const eyes = opt("eyes");
  const pivots = { ...input.pivots };
  if (eyes === "none") delete pivots.portraitEyes;
  else if (eyes) {
    const v = numbers(eyes, 4, "eyes");
    const pair = CompanionLayeredSvgPivots.shape.portraitEyes.safeParse([v.slice(0, 2), v.slice(2)]);
    if (
      !pair.success ||
      !pair.data ||
      Math.hypot(pair.data[0][0] - pair.data[1][0], pair.data[0][1] - pair.data[1][1]) < 0.04
    )
      invalid("Mark two distinct pupil centers in 0..1");
    pivots.portraitEyes = pair.data;
  }
  const effects = opt("effects");
  if (effects && effects !== "on" && effects !== "off") invalid("Use --effects on or off");
  return parseManifest({
    ...input,
    ...frame,
    label,
    motionStyle: motion,
    pivots,
    dominantGlow: opt("glow") ?? input.dominantGlow,
    showEffects: effects ? effects === "on" : input.showEffects,
  });
}

export function optimizeAppearance(current: CompanionAppearance, args: ParsedArgs): Partial<CompanionAppearance> {
  if (!AVATAR_OPTIONS.some((f) => args.flags.has(f.name))) invalid("Choose at least one avatar adjustment.");
  if (current.customAvatar) {
    const original = current.customAvatar;
    const next = adjustManifest(parseManifest(original), args);
    const customAvatar: CompanionCustomAvatar = {
      ...original,
      frameMode: next.frameMode,
      crop: next.crop,
      pivots: next.pivots,
      motionStyle: next.motionStyle,
      label: next.label,
      dominantGlow: next.dominantGlow,
      showEffects: next.showEffects,
    };
    return { customAvatar, motionStyle: next.motionStyle };
  }
  if (current.customImage) invalid("Import this legacy portrait first.");
  if (args.flags.has("label")) invalid("A preset label is stored in a pack only.");
  return adjustManifest(parseManifest({ kind: "parametric", parametric: current }), args).parametric ?? {};
}

const imageExtensions = new Set([".png", ".webp", ".jpg", ".jpeg", ".gif", ".svg"]);
function readFile(path: string, limit = MAX_AVATAR_FILE_BYTES) {
  if (!existsSync(path))
    throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Avatar source not found: ${path}` });
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > limit) invalid("Expected a regular file within the avatar size limit");
  return new Uint8Array(readFileSync(path));
}

function relativeName(path: string) {
  if (
    !path ||
    path.includes("\\") ||
    path.includes(":") ||
    path.split("/").some((part) => !part || part === ".." || part === ".")
  )
    invalid("Use safe relative asset paths");
  return path;
}

function unpack(path: string) {
  let entries = 0,
    total = 0;
  try {
    return unzipSync(readFile(path, MAX_AVATAR_PACK_BYTES), {
      filter(file) {
        if (file.name.endsWith("/")) return false;
        relativeName(file.name);
        total += file.originalSize;
        if (
          ++entries > MAX_AVATAR_FILES + 1 ||
          file.originalSize > MAX_AVATAR_FILE_BYTES ||
          total > MAX_AVATAR_PACK_BYTES * 1.25
        )
          invalid("Avatar pack exceeds file or size limits");
        return true;
      },
    });
  } catch (err) {
    if (err instanceof CliError) throw err;
    invalid("Invalid avatar archive");
  }
}
function parseSource(path: string, kind: string | undefined) {
  if (!existsSync(path))
    throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Avatar source not found: ${path}` });
  const directory = statSync(path).isDirectory();
  const root = realpathSync(path);
  const ext = extname(path).toLowerCase();
  const zip = !directory && [".zip", ".rmcompanion"].includes(ext) ? unpack(path) : null;
  const source = (name: string) => {
    relativeName(name);
    if (zip) return zip[name] ?? invalid(`Missing ${name}`);
    if (!directory) return readFile(path);
    const target = resolve(root, name);
    if (!existsSync(target)) invalid(`Missing ${name}`);
    const sub = relative(root, realpathSync(target));
    if (isAbsolute(sub) || sub.startsWith(`..${sep}`) || sub === "..")
      invalid("Asset must stay inside its pack directory");
    return readFile(target);
  };
  let raw: Record<string, unknown>;
  if (zip || (directory && existsSync(resolve(root, "manifest.json")))) {
    const bytes = source("manifest.json");
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      invalid("Invalid manifest.json");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("Invalid manifest.json");
  } else {
    const files: Record<string, string> = {};
    if (directory) {
      for (const name of readdirSync(path)) {
        const ext = extname(name).toLowerCase();
        if (imageExtensions.has(ext)) files[name.slice(0, -ext.length).toLowerCase()] = name;
      }
    } else {
      files[kind === "spritesheet" ? "sheet" : "idle"] = basename(path);
    }
    const keys = Object.keys(files).filter((k) => k !== "thumb");
    raw = {
      files,
      label: basename(path, ext).slice(0, 64),
      kind:
        keys.includes("head") || keys.includes("body")
          ? "layered_svg"
          : keys.includes("sheet")
            ? "spritesheet"
            : keys.length > 1
              ? "stickers"
              : "still",
    };
  }
  if (kind) raw.kind = kind;
  const manifest = parseManifest(raw);
  if (raw.frameMode === undefined && !manifest.crop.mask) manifest.crop.mask = DEFAULT_COMPANION_AVATAR_STYLE;
  return { manifest, source };
}

export function buildAvatarPack(path: string | undefined, args: ParsedArgs) {
  for (const field of ["source", "species", "kind"])
    if (args.flags.has(field) && !flagStr(args, field)?.trim()) invalid(`Missing --${field} value`);
  const preset = flagStr(args, "species");
  if (preset && path) invalid("Choose --source or --species, not both.");
  if (!path && args.flags.has("kind")) invalid("--kind requires a source image or directory");
  const species = COMPANION_SPECIES.find((s) => s.id === (preset ?? "ramulus"));
  if (!species) invalid("Unknown species. Run companion avatar catalog.");
  const { manifest, source } = path
    ? parseSource(resolve(path), flagStr(args, "kind"))
    : {
        manifest: parseManifest({
          kind: "parametric",
          parametric: {
            speciesId: species.id,
            colorwayId: species.defaultColorwayId,
            accessoryId: species.defaultAccessoryId,
          },
        }),
        source: (_: string) => invalid("Presets do not have asset files"),
      };
  const next = adjustManifest(manifest, args);
  const files: Record<string, Uint8Array> = {};
  const names: Record<string, string> = {};
  let size = 0;
  if (next.kind !== "parametric") {
    if (Object.keys(next.files).length > MAX_AVATAR_FILES) invalid("Too many avatar files");
    for (const [slot, name] of Object.entries(next.files)) {
      if (!isAllowedAvatarSlot(slot)) invalid(`Unsupported avatar slot: ${slot}`);
      const ext = extname(name).toLowerCase();
      if (!imageExtensions.has(ext)) invalid("Unsupported avatar file type");
      let bytes = source(name);
      if (!bytes.length || bytes.length > MAX_AVATAR_FILE_BYTES) invalid("Invalid or oversized image");
      const header = Buffer.from(bytes.subarray(0, 12)).toString("hex");
      const valid =
        ext === ".svg" ||
        ((ext === ".jpg" || ext === ".jpeg") && header.startsWith("ffd8ff")) ||
        (ext === ".png" && header.startsWith("89504e470d0a1a0a")) ||
        (ext === ".webp" && header.startsWith("52494646") && header.endsWith("57454250")) ||
        (ext === ".gif" && /^47494638(37|39)61/.test(header));
      if (!valid) invalid(`Invalid image header for ${slot}`);
      if (next.kind === "layered_svg" && slot !== "thumb" && ext !== ".svg") invalid("Layered parts must be SVG");
      if (ext === ".svg") {
        const clean = sanitizeAvatarSvg(new TextDecoder().decode(bytes));
        if (!clean.ok) invalid(clean.error);
        bytes = new TextEncoder().encode(clean.svg);
      }
      size += bytes.length;
      if (size > MAX_AVATAR_PACK_BYTES) invalid("Avatar pack exceeds 8 MiB");
      names[slot] = `assets/${slot}${ext}`;
      files[names[slot]] = bytes;
    }
    if (next.kind === "layered_svg" && !names.body && !names.head) invalid("Include a head or body layer.");
    if (next.kind === "spritesheet") {
      if (!names.sheet) invalid("Include a sheet image.");
      next.spriteSheet ??= LEGACY_8X11_SPRITESHEET_SPEC;
    }
    if ((next.kind === "still" || next.kind === "stickers") && !names.idle) {
      const first = Object.keys(names).find((slot) => slot !== "thumb");
      if (!first) invalid("Include at least one avatar image.");
      names.idle = String(names[first]);
    }
  }
  next.files = names;
  files["manifest.json"] = new TextEncoder().encode(JSON.stringify(next, null, 2));
  const bytes = zipSync(files, { level: 6 });
  if (bytes.length > MAX_AVATAR_PACK_BYTES) invalid("Compressed avatar pack exceeds 8 MiB");
  return { bytes, manifest: next };
}

export function saveAvatarFile(out: string | undefined, bytes: Uint8Array) {
  if (!out) invalid("An output path is required.");
  const path = resolve(out);
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, bytes, { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST")
      throw new CliError({
        code: "already_exists",
        exitCode: EXIT_CONFLICT,
        message: cliText("Choose a new output path.", "请选择新的输出路径。"),
      });
    throw err;
  }
  return path;
}
/** Build a matched set of four local candidates with a single source read. */
export function generateVariants(dir: string | undefined, args: ParsedArgs) {
  if (!dir || args.flags.has("frame"))
    invalid("Choose a new output directory. For a single style use avatar create --frame.");
  const root = resolve(dir);
  if (existsSync(root))
    throw new CliError({ exitCode: EXIT_CONFLICT, code: "already_exists", message: "Choose a new output directory." });
  const { manifest, bytes } = buildAvatarPack(flagStr(args, "source"), args);
  const entries = unzipSync(bytes);
  const styles = ["blend", "circle", "square", "subject"] as const;
  const files = styles.map((style) => {
    const variant =
      manifest.kind === "parametric"
        ? { ...manifest, parametric: { ...manifest.parametric, frameStyle: style } }
        : { ...manifest, ...avatarFrame(style, manifest.crop) };
    const data = zipSync(
      { ...entries, "manifest.json": new TextEncoder().encode(JSON.stringify(variant, null, 2)) },
      { level: 6 },
    );
    if (data.length > MAX_AVATAR_PACK_BYTES) invalid("Avatar pack exceeds the size limit");
    return { style, data };
  });
  mkdirSync(dirname(root), { recursive: true });
  mkdirSync(root);
  return files.map(({ style, data }) => ({
    style,
    path: saveAvatarFile(resolve(root, `${style}.rmcompanion`), data),
    sizeBytes: data.length,
  }));
}

export function avatarCatalog() {
  return {
    frames: CompanionAvatarStyle.options,
    defaultFrame: DEFAULT_COMPANION_AVATAR_STYLE,
    species: COMPANION_SPECIES.map((s) => ({
      id: s.id,
      defaultColorway: s.defaultColorwayId,
      colorways: s.colorways.map((c) => c.id),
    })),
    accessories: COMPANION_ACCESSORIES.map((a) => ({ id: a.id, slot: a.slot })),
  };
}
