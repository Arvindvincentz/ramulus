// Lightweight image clipboard helper shared by InlineImage, ImageLightboxModal, ImageStage, MediaPreview, and CompanionStream.
// Transcodes non-PNG images to PNG via Canvas and preserves user-gesture activation when copying async blobs,
// with Desktop native Electron clipboard fallback when Web Async Clipboard API is unavailable.
import type { WorkbenchPlatform } from "../../platform.ts";

export type ImageClipboardPlatform = Partial<Pick<WorkbenchPlatform, "browser">> | null | undefined;

async function transcodeImageBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, img.naturalWidth || 800);
    canvas.height = Math.max(1, img.naturalHeight || 600);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(img, 0, 0);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("PNG conversion failed");
    return png;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Data URL conversion failed"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Data URL conversion failed"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Copy any raster/SVG image Blob (or async Blob loader) to the system clipboard as PNG.
 * Passing a `Promise<Blob>` preserves transient browser user activation across async fetches.
 */
export async function copyImageBlobToClipboard(
  blobOrPromise: Blob | Promise<Blob>,
  platform?: ImageClipboardPlatform,
): Promise<void> {
  const hasWebClipboard = typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";
  const nativeCopyImage = platform?.browser?.copyImage;

  if (blobOrPromise instanceof Blob && blobOrPromise.type === "image/png") {
    if (hasWebClipboard) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blobOrPromise })]);
        return;
      } catch (err) {
        if (!nativeCopyImage) throw err;
      }
    }
    if (nativeCopyImage) {
      await nativeCopyImage(await blobToDataUrl(blobOrPromise));
      return;
    }
    throw new Error("Clipboard image write unavailable");
  }

  const pngPromise = Promise.resolve(blobOrPromise).then(transcodeImageBlobToPng);

  if (hasWebClipboard) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
      return;
    } catch {
      const png = await pngPromise;
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
        return;
      } catch (err) {
        if (!nativeCopyImage) throw err;
        await nativeCopyImage(await blobToDataUrl(png));
        return;
      }
    }
  }

  if (nativeCopyImage) {
    const png = await pngPromise;
    await nativeCopyImage(await blobToDataUrl(png));
    return;
  }

  throw new Error("Clipboard image write unavailable");
}
