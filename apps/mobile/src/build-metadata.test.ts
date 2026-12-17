import { describe, expect, it } from "vitest";
import {
  createMobileDeepLink,
  getMobileUrlScheme,
  isMobileDeepLinkForDistribution,
  parseNightlyVersionCode,
  readMobileNightlyBuildMetadata,
} from "./build-metadata.ts";

describe("mobile Nightly build metadata", () => {
  it("keeps Stable metadata and its custom URL scheme unchanged", () => {
    expect(readMobileNightlyBuildMetadata({ VITE_RAMULUS_DISTRIBUTION: "stable" })).toEqual({});
    expect(getMobileUrlScheme(undefined)).toBe("ramulus");
    expect(createMobileDeepLink("/pair#code", undefined)).toBe("ramulus://pair#code");
  });

  it("exposes Nightly build details and creates isolated custom links", () => {
    const env = {
      VITE_RAMULUS_DISTRIBUTION: "nightly",
      VITE_RAMULUS_BUILD_SHA: "a".repeat(40),
      VITE_RAMULUS_BUILD_DATE: "2026-12-18T02:30:00Z",
      VITE_RAMULUS_RELEASE_SUMMARY: "Android Nightly",
    };

    expect(readMobileNightlyBuildMetadata(env)).toEqual({
      distribution: "nightly",
      buildSha: "a".repeat(40),
      buildDate: "2026-12-18T02:30:00Z",
      buildSummary: "Android Nightly",
    });
    expect(getMobileUrlScheme("nightly")).toBe("ramulus-nightly");
    expect(createMobileDeepLink("agent/agent_1", "nightly")).toBe("ramulus-nightly://agent/agent_1");
    expect(isMobileDeepLinkForDistribution("ramulus://pair#code", undefined)).toBe(true);
    expect(isMobileDeepLinkForDistribution("ramulus-nightly://pair#code", "nightly")).toBe(true);
    expect(isMobileDeepLinkForDistribution("ramulus://pair#code", "nightly")).toBe(false);
    expect(isMobileDeepLinkForDistribution("ramulus-nightly://pair#code", undefined)).toBe(false);
  });

  it("uses the global Nightly sequence as an increasing Android versionCode", () => {
    expect(parseNightlyVersionCode("0.2.1-nightly.139")).toBe(139);
    expect(parseNightlyVersionCode("1.0.0-nightly.140")).toBeGreaterThan(parseNightlyVersionCode("0.2.1-nightly.139"));
    expect(() => parseNightlyVersionCode("0.2.1-beta.1")).toThrow("Invalid Nightly Android version");
    expect(() => parseNightlyVersionCode("00.2.1-nightly.140")).toThrow("Invalid Nightly Android version");
    expect(() => parseNightlyVersionCode("0.2.1-nightly.2100000001")).toThrow("versionCode is out of range");
  });
});
