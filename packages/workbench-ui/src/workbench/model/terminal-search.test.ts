import { translateLoaded } from "@ramulus/i18n/runtime";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";
import { expect, it, onTestFinished, vi } from "vitest";
import type { T } from "../../i18n.tsx";
import { searchDecorations } from "./terminal.ts";
import { findTerminalMatch, terminalMatchLabel } from "./terminal-search.ts";

async function setupSearch() {
  const term = new Terminal({ allowProposedApi: true });
  onTestFinished(() => term.dispose());
  // Only the selection renderer needs a mounted DOM. Exercise the actual
  // search engine, highlight cache and result tracker over a real buffer.
  vi.spyOn(term, "select").mockImplementation(() => {});
  const addon = new SearchAddon();
  term.loadAddon(addon);
  const results = vi.fn();
  addon.onDidChangeResults(results);
  await new Promise<void>((resolve) => term.write("passed\r\nPASSED\r\n[121]\r\n", resolve));
  return { addon, results, term };
}

const options = { incremental: true, decorations: searchDecorations("light") };

it("keeps incomplete patterns out of xterm on edit and navigation, then recovers", async () => {
  const { addon, results, term } = await setupSearch();
  const regex = { ...options, regex: true };
  expect(findTerminalMatch(addon, "[", options, "next")).toBe("searched");
  expect(term.markers.length).toBeGreaterThan(0);
  expect(findTerminalMatch(addon, "[", regex, "next")).toBe("invalid");
  expect(findTerminalMatch(addon, "(", { ...regex, incremental: false }, "prev")).toBe("invalid");
  expect(term.markers).toHaveLength(0);
  expect(findTerminalMatch(addon, "\\[121\\]", regex, "next")).toBe("searched");
  expect(results).toHaveBeenLastCalledWith({ resultIndex: 0, resultCount: 1 });
  expect(findTerminalMatch(addon, "", regex, "next")).toBe("empty");
  expect(term.markers).toHaveLength(0);
});

it("refreshes decorations for the same text with different case and regex options", async () => {
  const { addon, results } = await setupSearch();
  findTerminalMatch(addon, "passed", options, "next");
  expect(results).toHaveBeenLastCalledWith({ resultIndex: 0, resultCount: 2 });
  findTerminalMatch(addon, "passed", { ...options, caseSensitive: true }, "next");
  expect(results).toHaveBeenLastCalledWith({ resultIndex: 0, resultCount: 1 });
  findTerminalMatch(addon, "p.ssed", options, "next");
  expect(results).toHaveBeenLastCalledWith({ resultIndex: -1, resultCount: 0 });
  findTerminalMatch(addon, "p.ssed", { ...options, regex: true }, "next");
  expect(results).toHaveBeenLastCalledWith({ resultIndex: 0, resultCount: 2 });
});

it("shows a lower bound instead of a zero ordinal beyond the highlight limit", () => {
  const t: T = (key, values) => translateLoaded("en", key, values);
  expect(terminalMatchLabel(t, "en", -1, 0)).toBe("No matches");
  expect(terminalMatchLabel(t, "en", 2, 6)).toBe("3 / 6");
  expect(terminalMatchLabel(t, "en", -1, 1000)).toBe("1,000+");
});
