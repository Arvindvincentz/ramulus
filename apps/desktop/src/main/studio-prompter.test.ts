// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { attachPrompter } from "../preload/studio-prompter.ts";
import { studioCss, symbol } from "./studio-picker.ts";
import { prompterDocument } from "./studio-prompter.ts";

const ipc = vi.hoisted(() => ({ send: vi.fn(), on: vi.fn() }));
vi.mock("electron", () => ({ ipcRenderer: ipc, BrowserWindow: class {}, screen: {}, Menu: {}, ipcMain: {} }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  document.documentElement.removeAttribute("lang");
  document.body.replaceChildren();
});

function mount(reduce = false) {
  const markup = prompterDocument("en", studioCss, symbol);
  const page = new DOMParser().parseFromString(markup, "text/html");
  const main = page.querySelector("main")!;
  document.documentElement.lang = page.documentElement.lang || "en";
  document.body.append(main);
  const text = main.querySelector("textarea")!;
  Object.defineProperties(text, { clientHeight: { value: 145 }, scrollHeight: { value: 740 } });
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: reduce } as MediaQueryList);
  let next: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    next = cb;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    next = undefined;
  });
  attachPrompter(main);
  const notify = (channel: string, v: unknown) => ipc.on.mock.calls.find(([key]) => key === channel)![1]({}, v);
  const btn = (action: string) => main.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!;
  return { main, text, btn, notify, advance: (ms: number) => next?.(ms) };
}

it("renders localized script-free controls and a bounded editor", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    const html = prompterDocument(locale, studioCss, symbol);
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script|https?:|getUserMedia/);
    expect(html).toContain('maxlength="4000"');
    expect(html).toContain(locale === "en" ? "Teleprompter" : "提词器");
  }
});

it("keeps pasted text inert, scrolls, rewinds, mirrors and hides without clearing the draft", () => {
  const { main, text, btn, advance } = mount();
  expect(btn("play").disabled).toBe(true);
  text.value = "<img src=x>\nRead this line";
  text.dispatchEvent(new Event("input"));
  expect(ipc.send).toHaveBeenLastCalledWith("studio:script-edit", { text: text.value, speed: 0 });
  expect(main.querySelector("img")).toBeNull();
  btn("faster").click();
  btn("larger").click();
  btn("mirror").click();
  expect(main.dataset.mirror).toBe("true");
  expect(main.style.getPropertyValue("--script-size")).toBe("26px");
  btn("play").click();
  expect(ipc.send).toHaveBeenLastCalledWith("studio:script-edit", { text: text.value, speed: 36 });
  advance(100);
  advance(200);
  expect(text.scrollTop).toBeGreaterThan(0);
  btn("restart").click();
  expect(text.scrollTop).toBe(0);
  btn("dismiss").click();
  expect(main.dataset.playing).toBe("false");
  expect(ipc.send).toHaveBeenLastCalledWith("studio:popup-action", "dismiss");
  expect(text.value).toContain("Read this line");
});

it("follows recording transitions, respects manual pause and rejects invalid script updates", () => {
  const { main, text, notify, btn } = mount();
  notify("studio:script", { text: "Demo", speed: 0 });
  notify("studio:script", { text: "invalid", speed: 97 });
  notify("studio:script", { text: "X".repeat(4001), speed: 12 });
  expect(text.value).toBe("Demo");
  expect(main.dataset.playing).toBe("false");
  notify("studio:rolling", true);
  expect(main.dataset.playing).toBe("true");
  notify("studio:rolling", false);
  expect(main.dataset.playing).toBe("false");
  notify("studio:rolling", true);
  btn("play").click();
  notify("studio:rolling", false);
  notify("studio:rolling", true);
  expect(main.dataset.playing).toBe("false");
});
it("waits for manual play when reduced motion is enabled", () => {
  const { main, notify, btn } = mount(true);
  notify("studio:script", { text: "Demo", speed: 0 });
  notify("studio:rolling", true);
  expect(main.dataset.playing).toBe("false");
  btn("play").click();
  expect(main.dataset.playing).toBe("true");
});
