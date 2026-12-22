import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allocateUniqueFilePath,
  createDesktopFileIoController,
  isAuthorizedMediaStreamUrl,
  MAX_STREAM_SAVE_BYTES,
  sanitizeDownloadFilename,
} from "./file-io.ts";

class FakeClipboardItem {
  readonly items: Record<string, unknown>;
  readonly types: string[];
  constructor(items: Record<string, unknown>) {
    this.items = items;
    this.types = Object.keys(items);
  }
  async getType(type: string) {
    return this.items[type];
  }
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("Desktop native file-io controller", () => {
  const cleanups: string[] = [];

  afterEach(async () => {
    for (const dir of cleanups.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function setupFixture() {
    const rawRoot = await mkdtemp(join(tmpdir(), "ramulus-file-io-"));
    const root = await realpath(rawRoot);
    cleanups.push(root);
    const desktopData = join(root, "desktop-data");
    const downloads = join(root, "downloads");
    const workspace = join(root, "workspace");
    const companionDir = join(root, "companion");
    const outside = join(root, "outside");
    await Promise.all([
      mkdir(desktopData, { recursive: true }),
      mkdir(downloads, { recursive: true }),
      mkdir(join(workspace, "assets"), { recursive: true }),
      mkdir(companionDir, { recursive: true }),
      mkdir(outside, { recursive: true }),
    ]);

    const wsImage = join(workspace, "assets", "hero.png");
    const wsSvg = join(workspace, "assets", "icon.svg");
    const outsideSecret = join(outside, "secret.txt");
    const escapedLink = join(workspace, "assets", "escape.txt");
    const compFile = join(companionDir, "report.pdf");
    await writeFile(wsImage, PNG_1X1);
    await writeFile(wsSvg, '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>', "utf8");
    await writeFile(outsideSecret, "TOP_SECRET", "utf8");
    await writeFile(compFile, "%PDF-1.7", "utf8");
    await symlink(outsideSecret, escapedLink);

    const clipboardWrite = vi.fn(async (_items: unknown[]) => {});
    const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: join(downloads, "chosen.png") }));
    const showItemInFolder = vi.fn();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/media-stream/")) {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const controller = createDesktopFileIoController({
      desktopData,
      getDownloadsDir: () => downloads,
      getLocalHostContext: async () => ({
        hostId: "local-host",
        baseUrl: "http://127.0.0.1:4317",
        workspacePaths: [workspace],
        companionWorkspacePaths: [companionDir],
        profileDirs: [],
        agentConfigPaths: [],
      }),
      getAllowedStreamOrigins: async () => new Set(["http://127.0.0.1:4317", "https://peer.example.ts.net:4317"]),
      isWindowValid: () => true,
      clipboard: { write: clipboardWrite } as unknown as typeof import("electron").clipboard,
      ClipboardItemCtor: FakeClipboardItem as unknown as typeof import("electron").ClipboardItem,
      nativeImage: {
        createFromPath: vi.fn((p: string) => ({
          isEmpty: () => !p.endsWith(".png"),
          toPNG: () => PNG_1X1,
        })),
        createFromBuffer: vi.fn(() => ({
          isEmpty: () => false,
          toPNG: () => PNG_1X1,
        })),
      } as unknown as typeof import("electron").nativeImage,
      dialog: { showSaveDialog },
      shell: { showItemInFolder },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    return {
      root,
      downloads,
      workspace,
      wsImage,
      wsSvg,
      outsideSecret,
      escapedLink,
      compFile,
      controller,
      clipboardWrite,
      showSaveDialog,
      showItemInFolder,
      fetchImpl,
      win: {} as BrowserWindow,
    };
  }

  it("sanitizes filenames and preserves compound extensions", () => {
    expect(sanitizeDownloadFilename("../../evil/photo:1.png")).toBe("photo_1.png");
    expect(sanitizeDownloadFilename("archive.tar.gz")).toBe("archive.tar.gz");
    expect(sanitizeDownloadFilename("   ")).toBe("download");
    expect(sanitizeDownloadFilename("..")).toBe("download");
  });

  it("allocates deduplicated paths in Downloads without overwriting existing files", async () => {
    const { downloads } = await setupFixture();
    await writeFile(join(downloads, "shot.png"), "a");
    await writeFile(join(downloads, "shot (1).png"), "b");
    expect(await allocateUniqueFilePath(downloads, "shot.png")).toBe(join(downloads, "shot (2).png"));
  });

  it("strictly allowlists /media-stream/ URLs only on local or bound Host origins", () => {
    const origins = new Set(["http://127.0.0.1:4317"]);
    const ticket = "A".repeat(43);
    expect(isAuthorizedMediaStreamUrl(`http://127.0.0.1:4317/media-stream/${ticket}`, origins)?.pathname).toBe(
      `/media-stream/${ticket}`,
    );
    expect(isAuthorizedMediaStreamUrl(`http://169.254.169.254/media-stream/${ticket}`, origins)).toBeNull();
    expect(isAuthorizedMediaStreamUrl("http://127.0.0.1:4317/api/snapshot", origins)).toBeNull();
    expect(isAuthorizedMediaStreamUrl("file:///etc/passwd", origins)).toBeNull();
  });

  // Hosted macOS runners can materialize every byte of the sparse file during copy.
  it("copies a local video above the former 512 MiB limit and rejects files above the stream limit", {
    timeout: 30_000,
  }, async () => {
    const f = await setupFixture();
    const localPath = join(f.workspace, "clip.mp4");
    await writeFile(localPath, "video");
    const size = 513 * 1024 * 1024;
    await truncate(localPath, size);
    const input = { filename: "clip.mp4", localPath };
    const saved = await f.controller.saveFile(f.win, input);
    expect((await stat(saved.path!)).size).toBe(size);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    await truncate(localPath, MAX_STREAM_SAVE_BYTES + 1);
    await expect(f.controller.saveFile(f.win, input)).rejects.toThrow("File exceeds size limit");
    expect(await readdir(f.downloads)).toEqual(["clip.mp4"]);
  });

  it("does not publish a partial, oversized or truncated download", async () => {
    const f = await setupFixture();
    const input = { filename: "clip.mp4", url: `http://127.0.0.1:4317/media-stream/${"B".repeat(43)}` };
    for (const [status, length] of [
      [206, 4],
      [200, MAX_STREAM_SAVE_BYTES + 1],
      [200, 20],
    ] as const) {
      f.fetchImpl.mockResolvedValueOnce(
        new Response("part", { status, headers: { "content-length": String(length) } }),
      );
      await expect(f.controller.saveFile(f.win, input)).rejects.toThrow();
      expect(await readdir(f.downloads)).toEqual([]);
    }
  });

  it("saves directly to Downloads with deduplication, Save As dialog, local fast-copy, and stream URL", async () => {
    const f = await setupFixture();

    // 1. Local workspace zero-copy fast-save to Downloads
    const res1 = await f.controller.saveFile(f.win, {
      filename: "hero.png",
      localPath: f.wsImage,
      mode: "downloads",
    });
    expect(res1.saved).toBe(true);
    expect(res1.filename).toBe("hero.png");
    expect(res1.path).toBe(join(f.downloads, "hero.png"));
    expect(Buffer.compare(await readFile(res1.path!), PNG_1X1)).toBe(0);

    // 2. Collision deduplicates to `hero (1).png`
    const res2 = await f.controller.saveFile(f.win, {
      filename: "hero.png",
      bytes: PNG_1X1,
      mode: "downloads",
    });
    expect(res2.saved).toBe(true);
    expect(res2.filename).toBe("hero (1).png");

    // 3. Session-saved file can be revealed in Finder immediately
    expect(await f.controller.revealPath(f.win, res2.path!)).toBe(true);
    expect(f.showItemInFolder).toHaveBeenLastCalledWith(res2.path);

    // 4. Save As mode opens dialog and honors cancellation
    f.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: "" });
    const canceled = await f.controller.saveFile(f.win, {
      filename: "hero.png",
      bytes: PNG_1X1,
      mode: "save-as",
    });
    expect(canceled).toEqual({ saved: false, canceled: true });

    // 5. Authorized /media-stream/ URL streams directly to disk with ?download=1
    const ticket = "B".repeat(43);
    const streamed = await f.controller.saveFile(f.win, {
      filename: "clip.bin",
      url: `http://127.0.0.1:4317/media-stream/${ticket}`,
    });
    expect(streamed.saved).toBe(true);
    expect(f.fetchImpl).toHaveBeenCalledWith(
      `http://127.0.0.1:4317/media-stream/${ticket}?download=1`,
      expect.objectContaining({ redirect: "error" }),
    );
    expect(Array.from(await readFile(streamed.path!))).toEqual([1, 2, 3, 4]);

    // 6. Unauthorized SSRF URL and symlink-escaping localPath are rejected
    await expect(
      f.controller.saveFile(f.win, {
        filename: "ssrf.txt",
        url: `http://169.254.169.254/media-stream/${ticket}`,
      }),
    ).rejects.toThrow("Unauthorized download stream URL");

    await expect(
      f.controller.saveFile(f.win, {
        filename: "escape.txt",
        localPath: f.escapedLink,
      }),
    ).rejects.toThrow("unauthorized");
  });

  it("writes composite image+file, pure original file, and staged attachment file to OS clipboard", async () => {
    const f = await setupFixture();

    // 1. Local workspace PNG in composite image+file mode uses original disk path directly (zero copy!)
    await f.controller.copyImageToClipboard({
      mode: "image+file",
      filename: "hero.png",
      mimeType: "image/png",
      localPath: f.wsImage,
    });
    const firstCall = f.clipboardWrite.mock.calls[0]?.[0] as unknown as FakeClipboardItem[];
    if (process.platform === "darwin") {
      expect(firstCall?.[0]?.types).toEqual([
        'electron application/osclipboard;format="NSFilenamesPboardType"',
        'electron application/osclipboard;format="public.file-url"',
        "image/png",
      ]);
      const urlBlob = firstCall?.[0]?.items['electron application/osclipboard;format="public.file-url"'] as Blob;
      expect(await urlBlob.text()).toBe(pathToFileURL(f.wsImage).href);
      const plistBlob = firstCall?.[0]?.items[
        'electron application/osclipboard;format="NSFilenamesPboardType"'
      ] as Blob;
      expect(await plistBlob.text()).toContain(f.wsImage);
    } else {
      expect(firstCall?.[0]?.types.sort()).toEqual(["image/png", "text/uri-list"]);
      expect(firstCall?.[0]?.items["text/uri-list"]).toBe(pathToFileURL(f.wsImage).href);
    }

    // 2. Attachment SVG bytes get staged with exact original filename + raster PNG fallback
    const rawSvg = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
    await f.controller.copyImageToClipboard({
      mode: "image+file",
      filename: "diagram.svg",
      mimeType: "image/svg+xml",
      bytes: new TextEncoder().encode(rawSvg),
      pngBytes: PNG_1X1,
    });
    const secondCall = f.clipboardWrite.mock.calls[1]?.[0] as unknown as FakeClipboardItem[];
    let stagedSvgPath: string;
    if (process.platform === "darwin") {
      const urlBlob = secondCall?.[0]?.items['electron application/osclipboard;format="public.file-url"'] as Blob;
      stagedSvgPath = fileURLToPath(await urlBlob.text());
    } else {
      expect(secondCall?.[0]?.types.sort()).toEqual(["image/png", "text/uri-list"]);
      stagedSvgPath = fileURLToPath(secondCall?.[0]?.items["text/uri-list"] as string);
    }
    expect(stagedSvgPath.endsWith("diagram.svg")).toBe(true);
    expect(await readFile(stagedSvgPath, "utf8")).toBe(rawSvg);

    // 3. Copy non-image attachment file writes pure text/uri-list with original filename
    await f.controller.copyFileToClipboard({
      filename: "季度报告.pdf",
      mimeType: "application/pdf",
      bytes: new TextEncoder().encode("%PDF-1.7"),
    });
    const thirdCall = f.clipboardWrite.mock.calls[2]?.[0] as unknown as FakeClipboardItem[];
    expect(thirdCall?.[0]?.types).toEqual(["text/uri-list"]);
    const stagedPdfPath = fileURLToPath(thirdCall?.[0]?.items["text/uri-list"] as string);
    expect(stagedPdfPath.endsWith("季度报告.pdf")).toBe(true);
  });

  it("reveals workspace files and companion files while blocking outside paths and symlink escapes", async () => {
    const f = await setupFixture();
    expect(await f.controller.revealPath(f.win, f.workspace)).toBe(true);
    expect(await f.controller.revealPath(f.win, f.wsImage)).toBe(true);
    expect(await f.controller.revealPath(f.win, f.compFile)).toBe(true);
    expect(await f.controller.revealPath(f.win, f.outsideSecret)).toBe(false);
    expect(await f.controller.revealPath(f.win, f.escapedLink)).toBe(false);
  });
});
