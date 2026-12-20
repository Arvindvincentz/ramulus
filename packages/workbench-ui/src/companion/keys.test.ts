import { describe, expect, it } from "vitest";
import { companionIdOfTabKey, companionViewOfTabKey, isCompanionViewTabKey } from "./keys.ts";

describe("Companion capability view tab keys", () => {
  it("recognizes and resolves the per-Companion capabilities tab", () => {
    const key = "companion-capabilities:companion-cloud";

    expect(isCompanionViewTabKey(key)).toBe(true);
    expect(companionIdOfTabKey(key)).toBe("companion-cloud");
    expect(companionViewOfTabKey(key)).toBe("capabilities");
  });

  it("keeps existing settings and workspace tabs distinct", () => {
    expect(companionViewOfTabKey("companion-settings:companion-cloud")).toBe("settings");
    expect(companionViewOfTabKey("companion-memory:companion-cloud")).toBe("workspace");
    expect(isCompanionViewTabKey("companion-capabilities:companion-cloud")).toBe(true);
  });
});
