import { HostRequestError } from "@ramulus/client";
import { describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { createUiStore } from "../../state/ui-store.ts";
import {
  buildTerminalTheme,
  clearTerminalRuntime,
  displayTerminalTitle,
  ensureTerminal,
  formatOscTitle,
  getTerminalRuntime,
  resolveXtermColor,
  TERMINAL_FONT_FAMILY,
  terminalDisconnectStatus,
  updateTerminalRuntime,
} from "./terminal.ts";

it("recovers a dropped output stream quietly but preserves creation, permission and closed-session outcomes", () => {
  const t = (key: string) => key;
  const network = new TypeError("Failed to fetch");
  for (const error of [
    undefined,
    network,
    new DOMException("Terminal stream timed out", "TimeoutError"),
    new HostRequestError(503, "gateway_unavailable", "Gateway is restarting"),
  ]) {
    expect(terminalDisconnectStatus("term", error, t)).toEqual({ kind: "disconnected", message: null });
  }
  expect(terminalDisconnectStatus(null, network, t)).toEqual({ kind: "error", message: expect.any(String) });
  for (const error of [
    new HostRequestError(403, "forbidden", "Forbidden"),
    new HostRequestError(503, "terminal_unavailable", "Terminal unavailable"),
    new HostRequestError(503, "workspace_unavailable", "Workspace unavailable"),
    new HostRequestError(503, "http_error", "Host needs attention", undefined, undefined, "check_settings"),
  ]) {
    expect(terminalDisconnectStatus("term", error, t)).toEqual({ kind: "disconnected", message: expect.any(String) });
  }
  expect(terminalDisconnectStatus("term", new HostRequestError(404, "not_found", "Gone"), t)).toEqual({ kind: "gone" });
});

it("shares an in-flight terminal between panes and reuses the saved session after remount", async () => {
  const ui = createUiStore(null);
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const createTerminal = vi.fn(fixture.createTerminal);
  const client = { ...fixture, createTerminal };
  ui.getState().set(() => ({ terms: { tab: { workspaceId: "w-main", title: null, terminalId: null } } }));
  try {
    const size = { cols: 80, rows: 24 };
    const [first, second] = await Promise.all([
      ensureTerminal(ui, client, "tab", size),
      ensureTerminal(ui, client, "tab", { cols: 40, rows: 24 }),
    ]);
    expect(first?.id).toBeTruthy();
    expect(first?.initialSize).toEqual(size);
    expect(second).toBe(first);
    expect(await ensureTerminal(ui, client, "tab", size)).toEqual({ id: first?.id });
    expect(ui.getState().terms.tab?.title).toBe("zsh");
    expect(createTerminal).toHaveBeenCalledExactlyOnceWith("w-main", size);
  } finally {
    fixture.dispose();
  }
});

describe("terminal title formatting", () => {
  it("strips control characters and user@host prefixes from OSC titles", () => {
    expect(formatOscTitle("dev@MacBook: ~/Ramulus/Personal")).toBe("~/Ramulus/Personal");
    expect(formatOscTitle("\x00  pnpm dev  \x07")).toBe("pnpm dev");
    expect(formatOscTitle("   ")).toBeNull();
  });

  it("abbreviates deep filesystem paths while keeping commands intact", () => {
    expect(formatOscTitle("/Users/dev/dev/ramulus/packages/workbench-ui")).toBe("packages/workbench-ui");
    expect(formatOscTitle("vitest --run packages/workbench-ui")).toBe("vitest --run packages/workbench-ui");
  });

  it("prefers customTitle > oscTitle > shell title > fallback", () => {
    expect(
      displayTerminalTitle(
        { workspaceId: "w", title: "zsh", oscTitle: "~/dev", customTitle: "Dev Server", terminalId: "t1" },
        "Terminal",
      ),
    ).toBe("Dev Server");
    expect(
      displayTerminalTitle({ workspaceId: "w", title: "zsh", oscTitle: "~/dev", terminalId: "t1" }, "Terminal"),
    ).toBe("~/dev");
    expect(displayTerminalTitle({ workspaceId: "w", title: "zsh", terminalId: "t1" }, "Terminal")).toBe("zsh");
    expect(displayTerminalTitle(undefined, "Terminal")).toBe("Terminal");
  });
});

describe("terminal theme, fonts and runtime registry", () => {
  it("includes Nerd Font symbol and CJK fallbacks in the font stack", () => {
    expect(TERMINAL_FONT_FAMILY).toContain("Symbols Nerd Font Mono");
    expect(TERMINAL_FONT_FAMILY).toContain("Maple Mono NF CN");
    expect(TERMINAL_FONT_FAMILY).toContain("PingFang SC");
  });

  it("builds distinct ANSI 16 palettes for light and dark appearances", () => {
    const readVar = (_name: string, fallback: string) => fallback;
    const light = buildTerminalTheme("light", readVar);
    const dark = buildTerminalTheme("dark", readVar);
    expect(light.yellow).toBeTruthy();
    expect(dark.yellow).toBeTruthy();
    expect(light.yellow).not.toBe(dark.yellow);
    expect(light.cursorAccent).toBe(light.background);
    expect(dark.cursorAccent).toBe(dark.background);
    expect(light.scrollbarSliderBackground).toBeTruthy();
    expect(dark.scrollbarSliderBackground).toBeTruthy();
    expect(light.overviewRulerBorder).toBe("transparent");
    expect(resolveXtermColor("color(srgb 0.5 0.25 1)", "#000000")).toBe("rgb(128, 64, 255)");
    expect(resolveXtermColor("color-mix(in oklab, #276952 66%, #ffffff)", "#84cfa8")).toMatch(/^(?:#|rgba?\()/);
  });

  it("keeps the terminal background transparent when the stage owns the glass surface", () => {
    const theme = buildTerminalTheme("dark", (name, fallback) =>
      name === "--terminal-fill" ? "transparent" : fallback,
    );
    expect(theme.background).toBe("rgba(0, 0, 0, 0)");
  });

  it("tracks and clears runtime status per local terminal id", () => {
    updateTerminalRuntime("t-test", { status: { kind: "running" }, hasOutput: true });
    expect(getTerminalRuntime("t-test").status).toEqual({ kind: "running" });
    expect(getTerminalRuntime("t-test").hasOutput).toBe(true);
    clearTerminalRuntime("t-test");
    expect(getTerminalRuntime("t-test").status).toEqual({ kind: "starting" });
  });
});
