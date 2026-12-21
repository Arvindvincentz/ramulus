import { formatNumber, type Locale } from "@ramulus/i18n/runtime";
import type { ISearchOptions, SearchAddon } from "@xterm/addon-search";
import type { T } from "../../i18n.tsx";

export const TERMINAL_HIGHLIGHT_LIMIT = 1000;

export function findTerminalMatch(
  addon: Pick<SearchAddon, "clearDecorations" | "findNext" | "findPrevious">,
  query: string,
  options: ISearchOptions,
  direction: "next" | "prev",
) {
  // SearchAddon caches highlights by query. Invalidate the cache when editing
  // search options as well, but keep the current match for Next / Previous.
  if (options.incremental || !query) addon.clearDecorations();
  if (!query) return "empty";
  if (options.regex) {
    try {
      // Match the flags used by xterm, which throws on incomplete input.
      RegExp(query, options.caseSensitive ? "g" : "gi");
    } catch {
      if (!options.incremental) addon.clearDecorations();
      return "invalid";
    }
  }
  if (direction === "prev") addon.findPrevious(query, options);
  else addon.findNext(query, options);
  return "searched";
}

export function terminalMatchLabel(t: T, locale: Locale, index: number, count: number) {
  if (count === 0) return t("term.searchNoMatch");
  const total = formatNumber(count, locale) + (count >= TERMINAL_HIGHLIGHT_LIMIT ? "+" : "");
  // xterm keeps navigating outside the highlight limit but reports index -1.
  if (index < 0) return total;
  return t("term.searchCount", { current: formatNumber(index + 1, locale), total });
}
