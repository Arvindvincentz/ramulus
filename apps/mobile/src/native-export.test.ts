import { afterEach, describe, expect, it, vi } from "vitest";
import { maintainNativeExportCache, saveFileNatively } from "./native-export.ts";

const hour = 3_600_000;
const mib = 1024 * 1024;
const now = 1_800_000_000_000;
const prefix = "33bf12e5-cbe6-4812-a418-001fe86c7602-";
function file(name: string, hours: number, size: number, type: "file" | "directory" = "file") {
  return { name, size, type, mtime: now - hours * hour, uri: `file:///cache/${name}` };
}

afterEach(() => vi.restoreAllMocks());

describe("native export cache", () => {
  it("writes streamed workspace downloads in bounded blocks and removes partial exports on failure", async () => {
    const fs = {
      writeFile: vi.fn(async () => ({ uri: "file:///cache/out.zip" })),
      appendFile: vi.fn(async () => {}),
      deleteFile: vi.fn(async () => {}),
    };
    const share = { share: vi.fn(async () => ({})) };
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(192 * 1024 + 3));
        c.close();
      },
    });
    await expect(saveFileNatively({ filename: "out.zip", stream }, fs, share)).resolves.toBe(true);
    expect(fs.appendFile).toHaveBeenCalledWith(expect.objectContaining({ data: "AAAA" }));
    expect(share.share).toHaveBeenCalledOnce();
    const interrupted = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(192 * 1024));
      },
      pull(c) {
        c.error(new Error("changed"));
      },
    });
    await expect(saveFileNatively({ filename: "out.zip", stream: interrupted }, fs, share)).rejects.toThrow("changed");
    expect(fs.deleteFile).toHaveBeenCalledOnce();
    expect(share.share).toHaveBeenCalledOnce();
  });

  it("reclaims old owned files first, respects recent recipients, and leaves unrelated entries alone", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const files = [
      file(`${prefix}recent`, 0.1, 90 * mib),
      file(`${prefix}older`, 4, 50 * mib),
      file(`${prefix}keep`, 2, 32 * mib),
      file(`${prefix}expired`, 26, 2 * mib),
      file("unknown", 30, 200 * mib),
      file(`${prefix}folder`, 30, 1, "directory"),
      file(`${prefix}invalid`, NaN, 3),
    ];
    const fs = { readdir: vi.fn(async () => ({ files })), deleteFile: vi.fn(async () => {}) };
    await Promise.all([maintainNativeExportCache(fs), maintainNativeExportCache(fs)]);
    expect(fs.deleteFile.mock.calls).toEqual([
      [{ directory: "CACHE", path: `ramulus-exports/${prefix}expired` }],
      [{ directory: "CACHE", path: `ramulus-exports/${prefix}older` }],
    ]);
    clock.mockReturnValue(now + hour - 1);
    await maintainNativeExportCache(fs);
    expect(fs.readdir).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + hour);
    await maintainNativeExportCache(fs);
    expect(fs.readdir).toHaveBeenCalledTimes(2);
  });

  it("keeps an active share and grants one hour after a delayed recipient returns", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let finishShare!: () => void;
    let signalShown!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishShare = resolve;
    });
    const shown = new Promise<void>((resolve) => {
      signalShown = resolve;
    });
    let folder = "";
    let filename = "";
    const fs = {
      writeFile: vi.fn(async ({ path }: { path: string }) => {
        folder = path.split("/").at(-2)!;
        filename = path.split("/").at(-1)!;
        return { uri: `file:///cache/${filename}` };
      }),
      readdir: vi.fn(async ({ path }: { path: string }) => ({
        files:
          path === "ramulus-exports" ? [{ ...file(folder, 0, 0), type: "directory" as const }] : [file(filename, 0, 1)],
      })),
      rmdir: vi.fn(async () => {}),
      deleteFile: vi.fn(async () => {}),
    };
    const save = saveFileNatively({ filename: "pending", text: "hello" }, fs, {
      share: async () => {
        signalShown();
        await pending;
        return {};
      },
    });
    await shown;
    expect(filename).toBe("pending");
    expect(folder).toMatch(/^export-/);
    clock.mockReturnValue(now + 25 * hour);
    await maintainNativeExportCache(fs);
    expect(fs.deleteFile).not.toHaveBeenCalled();
    clock.mockReturnValue(now + 25.75 * hour);
    finishShare();
    await expect(save).resolves.toBe(true);
    clock.mockReturnValue(now + 26 * hour);
    await maintainNativeExportCache(fs);
    expect(fs.deleteFile).not.toHaveBeenCalled();
    clock.mockReturnValue(now + 27 * hour);
    await maintainNativeExportCache(fs);
    expect(fs.deleteFile).toHaveBeenCalledTimes(1);
    expect(fs.rmdir).toHaveBeenCalledWith({ path: `ramulus-exports/${folder}`, directory: "CACHE", recursive: false });
  });
});
