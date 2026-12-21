// Shared validation and pixel-budget normalization for device-local backdrop images.

export interface BackdropImageBudget {
  maxBytes: number;
  maxEdge: number;
  maxPixels: number;
}

const ANIMATED_OR_VECTOR_TYPES = new Set(["image/gif", "image/svg+xml", "image/apng"]);

function shouldPreserveOriginal(type: string): boolean {
  const normalized = type.toLowerCase().split(";", 1)[0] ?? type.toLowerCase();
  // WebP can be animated even when the MIME type does not expose that detail.
  return ANIMATED_OR_VECTOR_TYPES.has(normalized) || normalized === "image/webp";
}

function outputType(inputType: string): string {
  const normalized = inputType.toLowerCase().split(";", 1)[0] ?? inputType.toLowerCase();
  return normalized === "image/png" ? "image/png" : "image/webp";
}

async function decodeImage(
  blob: Blob,
  sourceUrl?: string,
): Promise<{ image: HTMLImageElement; url: string; ownsUrl: boolean } | null> {
  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }
  const ownsUrl = !sourceUrl;
  const url = sourceUrl ?? URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { image, url, ownsUrl };
  } catch (error) {
    if (ownsUrl) URL.revokeObjectURL(url);
    throw error instanceof Error ? error : new Error("Failed to decode backdrop image");
  }
}

/**
 * Validates an image and downsizes large static raster images before they enter
 * IndexedDB or a long-lived Blob cache. The returned Blob remains device-local.
 */
export async function normalizeBackdropImage(
  blob: Blob,
  budget: BackdropImageBudget,
  sourceUrl?: string,
): Promise<Blob> {
  if (!blob.type.toLowerCase().startsWith("image/")) throw new Error("Invalid backdrop image type");
  if (blob.size > budget.maxBytes) throw new RangeError("Backdrop image exceeds the file size limit");

  const decoded = await decodeImage(blob, sourceUrl);
  if (!decoded) return blob;
  const { image, url } = decoded;
  try {
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height || shouldPreserveOriginal(blob.type)) return blob;

    const scale = Math.min(1, budget.maxEdge / Math.max(width, height), Math.sqrt(budget.maxPixels / (width * height)));
    if (!(scale < 1)) return blob;

    if (typeof document === "undefined") return blob;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context || typeof canvas.toBlob !== "function") return blob;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    const resized = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, outputType(blob.type), 0.88);
    });
    if (!resized || resized.size > budget.maxBytes) return blob;
    return resized;
  } finally {
    if (decoded.ownsUrl) URL.revokeObjectURL(url);
  }
}
