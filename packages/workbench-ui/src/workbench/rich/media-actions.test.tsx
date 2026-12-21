// @vitest-environment happy-dom
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, type T } from "../../i18n.tsx";
import type { CopyClientImageInput, WorkbenchPlatform } from "../../platform.ts";
import { saveClientDownload } from "../../platform-io.ts";
import { OverlayProvider } from "../../ui/overlays.tsx";
import {
  ImageLightboxProvider,
  type LightboxImageItem,
  preloadImageLightboxModal,
  useImageLightbox,
} from "./ImageLightbox.tsx";
import { copyMediaFile, copyMediaImage, resolveDownloadFilename, saveMediaFile } from "./media-actions.ts";

afterEach(cleanup);

function makeDesktopPlatform(overrides?: {
  saveFile?: WorkbenchPlatform["device"] extends infer D ? (D extends { saveFile?: infer S } ? S : never) : never;
  copyFile?: NonNullable<WorkbenchPlatform["device"]>["copyFile"];
  copyImage?: NonNullable<WorkbenchPlatform["device"]>["copyImage"];
  revealPath?: WorkbenchPlatform["revealPath"];
}): Pick<WorkbenchPlatform, "kind" | "window" | "device" | "revealPath"> {
  return {
    kind: "desktop",
    window: {},
    revealPath: overrides?.revealPath ?? vi.fn(),
    device: {
      saveFile:
        overrides?.saveFile ??
        vi.fn(async (input) => ({
          saved: true,
          path: `/Users/tester/Downloads/${input.filename}`,
          filename: input.filename,
        })),
      copyFile: overrides?.copyFile ?? vi.fn(async () => true),
      copyImage: overrides?.copyImage ?? vi.fn(async () => true),
    },
  };
}

describe("media-actions & ImageLightbox native save/copy pipeline", () => {
  it("preserves real filenames and extensions instead of letting Markdown alt or captions drop suffixes", () => {
    expect(
      resolveDownloadFilename({
        name: "桌面浅色模式截图 1440×900",
        sourcePath: "artifacts/desktop-light.png",
        mime: "image/png",
      }),
    ).toBe("desktop-light.png");

    expect(
      resolveDownloadFilename({
        name: "图表导出",
        mime: "image/svg+xml",
      }),
    ).toBe("图表导出.svg");

    expect(
      resolveDownloadFilename({
        fileName: "release.tar.gz",
        mime: "application/gzip",
      }),
    ).toBe("release.tar.gz");

    expect(
      resolveDownloadFilename({
        name: "photo",
        url: "https://cdn.example.com/uploads/vacation.webp?sig=abc",
      }),
    ).toBe("vacation.webp");
  });

  it("uses Desktop localPath fast-path on saveMediaFile and emits an actionable Reveal toast", async () => {
    const i18n = createI18n("zh-CN");
    const t: T = (k, values) => translate(i18n, k, values);
    const revealPath = vi.fn();
    const saveFile = vi.fn(async () => ({
      saved: true,
      path: "/Users/tester/Downloads/hero (1).png",
      filename: "hero (1).png",
    }));
    const loadBlob = vi.fn(async () => new Blob(["should-not-run"], { type: "image/png" }));
    const toast = vi.fn();
    const platform = makeDesktopPlatform({ saveFile, revealPath });

    const res = await saveMediaFile({
      filename: "hero.png",
      mimeType: "image/png",
      localPath: "/Users/tester/workspace/hero.png",
      loadBlob,
      platform,
      overlays: { toast },
      t,
    });

    expect(res.saved).toBe(true);
    expect(loadBlob).not.toHaveBeenCalled();
    expect(saveFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: "hero.png",
        mode: "downloads",
        localPath: "/Users/tester/workspace/hero.png",
      }),
    );
    expect(toast).toHaveBeenCalledTimes(1);
    const [msg, opts] = toast.mock.calls[0]!;
    expect(msg).toContain("hero (1).png");
    expect(opts.action?.label).toBe(i18n.t("media.revealInFolder"));
    opts.action?.run();
    expect(revealPath).toHaveBeenCalledWith("/Users/tester/Downloads/hero (1).png");
  });

  it("pipes a large ticketless download to disk and aborts the destination on read failure", async () => {
    const part = new Uint8Array(4 * 1024 * 1024);
    const size = 132 * part.length;
    let written = 0;
    const close = vi.fn();
    const abort = vi.fn();
    const createWritable = async () =>
      new WritableStream<Uint8Array>({
        write(chunk) {
          written += chunk.length;
        },
        close,
        abort,
      });
    const picker = vi.fn(async () => ({ name: "release.zip", createWritable }));
    vi.stubGlobal("showSaveFilePicker", picker);
    try {
      let read = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (read === size) return controller.close();
          controller.enqueue(part);
          read += part.length;
        },
      });
      await expect(saveClientDownload("release.zip", { size, body }, undefined)).resolves.toEqual({
        saved: true,
        filename: "release.zip",
      });
      expect(picker).toHaveBeenCalledWith({ suggestedName: "release.zip" });
      expect(written).toBe(size);
      expect(close).toHaveBeenCalledOnce();
      const failure = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("file changed"));
        },
      });
      await expect(saveClientDownload("release.zip", { size, body: failure }, undefined)).rejects.toThrow(
        "file changed",
      );
      expect(close).toHaveBeenCalledOnce();
      expect(abort).toHaveBeenCalledOnce();
      const cancel = vi.fn();
      const pending = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
      picker.mockRejectedValueOnce(new DOMException("dismissed", "AbortError"));
      await expect(saveClientDownload("release.zip", { size, body: pending }, undefined)).resolves.toEqual({
        saved: false,
        canceled: true,
      });
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays silent when Save As dialog is canceled on Desktop", async () => {
    const i18n = createI18n("en");
    const t: T = (k, values) => translate(i18n, k, values);
    const saveFile = vi.fn(async () => ({ saved: false, canceled: true }));
    const toast = vi.fn();
    const platform = makeDesktopPlatform({ saveFile });

    const res = await saveMediaFile({
      filename: "report.pdf",
      mode: "save-as",
      blob: new Blob(["%PDF-1.7"], { type: "application/pdf" }),
      platform,
      overlays: { toast },
      t,
    });

    expect(res).toEqual({ saved: false, canceled: true });
    expect(toast).not.toHaveBeenCalled();
  });

  it("uses composite image+file clipboard mode by default on Desktop and supports pure original file copy", async () => {
    const i18n = createI18n("zh-CN");
    const t: T = (k, values) => translate(i18n, k, values);
    const copyImage = vi.fn(async (_input: CopyClientImageInput) => true);
    const copyFile = vi.fn(async () => true);
    const toast = vi.fn();
    const platform = makeDesktopPlatform({ copyImage, copyFile });

    const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
      type: "image/png",
    });
    expect(
      await copyMediaImage({
        mode: "auto",
        filename: "screen.png",
        mimeType: "image/png",
        localPath: "/Users/tester/workspace/screen.png",
        blob: pngBlob,
        platform,
        overlays: { toast },
        t,
      }),
    ).toBe(true);
    expect(copyImage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "image+file",
        filename: "screen.png",
        localPath: "/Users/tester/workspace/screen.png",
      }),
    );

    expect(
      await copyMediaFile({
        filename: "archive.zip",
        mimeType: "application/zip",
        blob: new Blob(["PK\x03\x04"], { type: "application/zip" }),
        platform,
        overlays: { toast },
        t,
      }),
    ).toBe(true);
    expect(copyFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: "archive.zip",
        mimeType: "application/zip",
      }),
    );
  });

  it("ImageLightbox awaits loadRawFull instead of saving a thumbnail and preserves raw SVG bytes + Cmd+S/Cmd+C", async () => {
    await preloadImageLightboxModal();
    const i18n = createI18n("en");
    const rawSvg = '<svg viewBox="0 0 24 24"><rect width="24" height="24"/></svg>';
    let resolveRaw!: (b: Blob) => void;
    const rawPromise = new Promise<Blob>((r) => {
      resolveRaw = r;
    });

    const saveFile = vi.fn(async (input) => ({
      saved: true,
      path: `/Users/tester/Downloads/${input.filename}`,
      filename: input.filename,
    }));
    const copyImage = vi.fn(async (_input: CopyClientImageInput) => true);
    const platform = makeDesktopPlatform({ saveFile, copyImage });

    function Harness() {
      const lb = useImageLightbox();
      const item: LightboxImageItem = {
        id: "svg-1",
        name: "My vector caption",
        fileName: "icon.svg",
        mime: "image/svg+xml",
        previewUrl: "data:image/png;base64,iVBORw0KGgo=",
        loadRawFull: () => rawPromise,
        loadFull: () => rawPromise,
      };
      return (
        <button type="button" onClick={() => lb?.open([item], 0)}>
          open-lb
        </button>
      );
    }

    render(
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <ImageLightboxProvider platform={platform}>
            <Harness />
          </ImageLightboxProvider>
        </OverlayProvider>
      </I18nProvider>,
    );

    fireEvent.click(screen.getByText("open-lb"));
    const dlBtn = await screen.findByRole("button", { name: i18n.t("media.lightbox.download") });

    // Click Download BEFORE loadRawFull settles — must NOT eagerly download previewUrl!
    fireEvent.click(dlBtn);
    expect(saveFile).not.toHaveBeenCalled();

    // Now resolve raw SVG bytes -> download commits the unmodified raw SVG with real filename `icon.svg`.
    resolveRaw(new Blob([rawSvg], { type: "image/svg+xml" }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    const savedCall = saveFile.mock.calls[0]?.[0];
    expect(savedCall?.filename).toBe("icon.svg");
    expect(await savedCall?.blob?.text()).toBe(rawSvg);

    // Cmd+Shift+S triggers Save As mode; Cmd+C triggers composite image+file copy.
    fireEvent.keyDown(window, { key: "s", metaKey: true, shiftKey: true });
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));
    expect(saveFile.mock.calls[1]?.[0]?.mode).toBe("save-as");

    fireEvent.keyDown(window, { key: "c", metaKey: true });
    await waitFor(() => expect(copyImage).toHaveBeenCalledTimes(1));
    expect(copyImage.mock.calls[0]?.[0]?.mode).toBe("image+file");
  });
});
