import { expect, it, vi } from "vitest";
import { loadLanguageByHint, prewarmCommonLanguages } from "./source-highlight.ts";

it("stops prewarming when the window goes away between idle turns", async () => {
  // Cached grammars make each completion a single, deterministic microtask.
  await Promise.all([loadLanguageByHint("typescript"), loadLanguageByHint("tsx")]);
  const idle = vi.fn<(callback: () => void) => void>();
  const replacement = vi.fn();
  try {
    vi.stubGlobal("window", { requestIdleCallback: idle });
    prewarmCommonLanguages();
    prewarmCommonLanguages();
    expect(idle).toHaveBeenCalledTimes(1);
    idle.mock.calls[0]?.[0]();
    await Promise.resolve();
    expect(idle).toHaveBeenCalledTimes(2);

    idle.mock.calls[1]?.[0]();
    vi.stubGlobal("window", { requestIdleCallback: replacement });
    await Promise.resolve();
    expect(idle).toHaveBeenCalledTimes(2);
    expect(replacement).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
