import { describe, expect, it } from "vitest";
import { clampCanonicalEffort, matchModelOption, matchWireModelId, nativeFastSupport } from "./model-match.ts";

describe("model-match helpers", () => {
  it("reduces native speed metadata to one capability and respects explicit opt-outs", () => {
    expect(nativeFastSupport({})).toBeUndefined();
    expect(nativeFastSupport({ serviceTiers: [] })).toBe(false);
    expect(nativeFastSupport({ serviceTiers: [{ id: "standard" }] })).toBe(false);
    expect(nativeFastSupport({ serviceTiers: [{ id: "priority", name: "Fast" }] })).toBe(true);
    expect(nativeFastSupport({ supportedServiceTiers: [{ value: "FAST" }] })).toBe(true);
    expect(nativeFastSupport({ supportsFast: false, additionalSpeedTiers: ["fast"] })).toBe(false);
  });

  it("matches exact, case-insensitive, and unique slash-delimited suffix/prefix-stripped model IDs", () => {
    const magpieCatalog = ["magpie/codex/gpt-6.1-terra", "magpie/anthropic/claude-opus-4-6"];
    expect(matchWireModelId("magpie/codex/gpt-6.1-terra", magpieCatalog)).toBe("magpie/codex/gpt-6.1-terra");
    expect(matchWireModelId("MAGPIE/CODEX/GPT-6.1-TERRA", magpieCatalog)).toBe("magpie/codex/gpt-6.1-terra");
    expect(matchWireModelId("codex/gpt-6.1-terra", magpieCatalog)).toBe("magpie/codex/gpt-6.1-terra");
    expect(matchWireModelId("gpt-6.1-terra", magpieCatalog)).toBe("magpie/codex/gpt-6.1-terra");

    const nativeCodexCatalog = ["gpt-6.1-terra", "gpt-6-luna"];
    expect(matchWireModelId("codex/gpt-6.1-terra", nativeCodexCatalog)).toBe("gpt-6.1-terra");
    expect(matchWireModelId("magpie/codex/gpt-6.1-terra", nativeCodexCatalog)).toBe("gpt-6.1-terra");
    expect(matchWireModelId("GPT-6.1-Terra", nativeCodexCatalog)).toBe("gpt-6.1-terra");

    // Ambiguous suffix must NOT guess
    const ambiguous = ["magpie/codex/gpt-6.1-terra", "openai/gpt-6.1-terra"];
    expect(matchWireModelId("gpt-6.1-terra", ambiguous)).toBeNull();
    expect(matchWireModelId("codex/gpt-6.1-terra", ambiguous)).toBe("magpie/codex/gpt-6.1-terra");

    // Must respect slash boundary (no substring match)
    expect(matchWireModelId("terra", ["gpt-6.1-terra"])).toBeNull();

    const matchedOpt = matchModelOption("codex/gpt-6.1-terra", [
      {
        id: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        efforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
        isDefault: true,
      },
    ]);
    expect(matchedOpt?.id).toBe("gpt-6.1-terra");
  });

  it("clamps canonical efforts cleanly to nearest supported levels and binary toggles", () => {
    expect(clampCanonicalEffort("low", ["medium", "high"])).toBe("medium");
    expect(clampCanonicalEffort("low", ["minimal", "high"])).toBe("minimal");
    expect(clampCanonicalEffort("low", ["minimal", "medium"])).toBe("minimal");
    expect(clampCanonicalEffort("low", ["off", "on"])).toBe("on");
    expect(clampCanonicalEffort("low", ["off", "high"])).toBe("high");
    expect(clampCanonicalEffort("minimal", ["low", "medium", "high"])).toBe("low");
    expect(clampCanonicalEffort("xhigh", ["low", "medium", "high"])).toBe("high");
    expect(clampCanonicalEffort("xhigh", ["low", "medium", "high", "max"], { preferHigherOnTie: true })).toBe("max");
    expect(clampCanonicalEffort("max", ["low", "medium", "high", "xhigh"])).toBe("xhigh");
    expect(clampCanonicalEffort("ultra", ["low", "medium", "high", "max"])).toBe("max");
    expect(clampCanonicalEffort("off", ["low", "medium", "high"])).toBe("low");
    expect(clampCanonicalEffort("auto", ["low", "medium", "high"])).toBeNull();
    expect(clampCanonicalEffort("auto", ["auto", "low", "high"])).toBe("auto");
    expect(clampCanonicalEffort("not-an-effort", ["medium", "high"])).toBeNull();
  });
});
