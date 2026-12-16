import { strFromU8, unzipSync } from "fflate";
import mammoth from "mammoth";
import readSheets from "read-excel-file/web-worker";
import type { OfficeKind, OfficeResult, OfficeWorkerRequest, OfficeWorkerResponse, PptxMediaAsset } from "./office.ts";
import { previewSheet } from "./table.ts";

const MAX_ARCHIVE_BYTES = 96 * 1024 * 1024;
const MAX_SLIDE_BYTES = 6 * 1024 * 1024;
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const MAX_SINGLE_MEDIA_BYTES = 4 * 1024 * 1024;
const MAX_MEDIA_FILES = 128;
const MAX_PARTS = 4096;
class ArchiveLimitError extends Error {}

const PPTX_PART_RE =
  /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels|notesSlides\/notesSlide\d+\.xml)$/;
const PPTX_MEDIA_RE = /^ppt\/media\/[^/]+\.(png|jpe?g|gif|webp|svg)$/i;

function mediaMimeForPath(name: string): string | null {
  const ext = PPTX_MEDIA_RE.exec(name)?.[1]?.toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    default:
      return null;
  }
}

async function readOffice(kind: OfficeKind, file: Blob): Promise<OfficeResult> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let entries = 0;
  let archiveSize = 0;
  let slidesSize = 0;
  let mediaSize = 0;
  let mediaCount = 0;
  let limited = false;
  const selected = unzipSync(bytes, {
    filter(part) {
      archiveSize += part.originalSize;
      if (++entries > MAX_PARTS || archiveSize > MAX_ARCHIVE_BYTES) throw new ArchiveLimitError();
      if (kind !== "pptx") return false;
      if (PPTX_PART_RE.test(part.name)) {
        if (slidesSize + part.originalSize > MAX_SLIDE_BYTES) {
          limited = true;
          return false;
        }
        slidesSize += part.originalSize;
        return true;
      }
      if (PPTX_MEDIA_RE.test(part.name)) {
        if (
          part.originalSize === 0 ||
          part.originalSize > MAX_SINGLE_MEDIA_BYTES ||
          mediaCount >= MAX_MEDIA_FILES ||
          mediaSize + part.originalSize > MAX_MEDIA_BYTES
        ) {
          return false;
        }
        mediaSize += part.originalSize;
        mediaCount++;
        return true;
      }
      return false;
    },
  });
  if (kind === "pptx") {
    const parts: Record<string, string> = {};
    const media: Record<string, PptxMediaAsset> = {};
    let actualMediaBytes = 0;
    for (const [name, part] of Object.entries(selected)) {
      const mime = mediaMimeForPath(name);
      if (mime) {
        if (
          part.byteLength === 0 ||
          part.byteLength > MAX_SINGLE_MEDIA_BYTES ||
          actualMediaBytes + part.byteLength > MAX_MEDIA_BYTES
        ) {
          continue;
        }
        actualMediaBytes += part.byteLength;
        const copy = new Uint8Array(part.byteLength);
        copy.set(part);
        media[name] = { mime, blob: new Blob([copy], { type: mime }) };
      } else {
        parts[name] = strFromU8(part);
      }
    }
    return { kind, parts, media, limited };
  }
  if (kind === "docx") {
    const result = await mammoth.convertToHtml(
      { arrayBuffer: bytes.buffer },
      {
        externalFileAccess: false,
        includeEmbeddedStyleMap: false,
      },
    );
    if (result.value.length > MAX_ARCHIVE_BYTES / 4) throw new ArchiveLimitError();
    return { kind, html: result.value };
  }
  const sheets = await readSheets(file, { trim: false });
  return { kind, sheets: sheets.map((sheet) => previewSheet(sheet.sheet, sheet.data)) };
}

self.onmessage = async (event: MessageEvent<OfficeWorkerRequest>) => {
  if (event.origin && event.origin !== self.location?.origin) return;
  const { id, kind, file } = event.data;
  const result = await readOffice(kind, file).catch(
    (error: unknown): OfficeResult => ({
      kind: "error",
      tooLarge: error instanceof ArchiveLimitError,
    }),
  );
  const response: OfficeWorkerResponse = { id, result };
  self.postMessage(response);
};
