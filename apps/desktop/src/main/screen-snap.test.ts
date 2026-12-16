import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSources: vi.fn(),
  clipboardWrite: vi.fn(async () => {}),
}));

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  clipboard: { write: mocks.clipboardWrite },
  ClipboardItem: class {
    readonly items: Record<string, unknown>;
    constructor(items: Record<string, unknown>) {
      this.items = items;
    }
  },
  desktopCapturer: { getSources: mocks.getSources },
  screen: {
    getAllDisplays: () => [{ id: 1, scaleFactor: 2, size: { width: 1440, height: 900 } }],
  },
  systemPreferences: {
    getMediaAccessStatus: () => "granted",
  },
}));

import { captureDesktopScreen } from "./screen-snap.ts";

describe("captureDesktopScreen clipboard copy", () => {
  beforeEach(() => {
    mocks.getSources.mockReset();
    mocks.clipboardWrite.mockReset();
    mocks.clipboardWrite.mockResolvedValue(undefined);
  });

  it("writes the captured screen PNG to the OS clipboard via ClipboardItem by default", async () => {
    const pngBytes = Buffer.from("png-screen-data");
    mocks.getSources.mockResolvedValueOnce([
      {
        id: "screen:1:0",
        name: "Display 1",
        thumbnail: {
          isEmpty: () => false,
          getSize: () => ({ width: 1920, height: 1080 }),
          toPNG: () => pngBytes,
        },
      },
    ]);

    const result = await captureDesktopScreen("screen");
    expect(result).toEqual({
      dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
      width: 1920,
      height: 1080,
      name: "Display 1",
    });
    expect(mocks.clipboardWrite).toHaveBeenCalledOnce();
    const writtenItems = (mocks.clipboardWrite.mock.calls[0] as unknown[])?.[0] as Array<{
      items: Record<string, Blob>;
    }>;
    expect(writtenItems).toHaveLength(1);
    const blob = writtenItems[0]?.items["image/png"];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob?.type).toBe("image/png");
    expect(Buffer.from(await blob!.arrayBuffer())).toEqual(pngBytes);
  });

  it("supports dataUrl fallback, honors copyToClipboard: false, and tolerates clipboard errors", async () => {
    const pngBuf = Buffer.from("png-window-data");
    const dataUrlOnlyThumb = {
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      toDataURL: () => `data:image/png;base64,${pngBuf.toString("base64")}`,
    };

    // Window capture decodes PNG bytes from dataUrl when toPNG is absent
    mocks.getSources.mockResolvedValueOnce([{ id: "window:7:0", name: "Editor", thumbnail: dataUrlOnlyThumb }]);
    const first = await captureDesktopScreen("window");
    expect(first?.name).toBe("Editor");
    expect(mocks.clipboardWrite).toHaveBeenCalledOnce();

    // Explicit opt-out skips clipboard write
    mocks.clipboardWrite.mockReset();
    mocks.getSources.mockResolvedValueOnce([{ id: "screen:1:0", name: "Display 1", thumbnail: dataUrlOnlyThumb }]);
    const second = await captureDesktopScreen("screen", { copyToClipboard: false });
    expect(second?.name).toBe("Display 1");
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();

    // Clipboard failure never breaks the capture result
    mocks.clipboardWrite.mockRejectedValueOnce(new Error("clipboard busy"));
    mocks.getSources.mockResolvedValueOnce([{ id: "screen:1:0", name: "Display 1", thumbnail: dataUrlOnlyThumb }]);
    const third = await captureDesktopScreen("screen");
    expect(third?.name).toBe("Display 1");
  });
});
