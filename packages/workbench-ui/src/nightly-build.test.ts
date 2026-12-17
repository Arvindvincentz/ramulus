import { describe, expect, it } from "vitest";
import { oauthRedirectUriForPlatform } from "./model/use-cloud-account.ts";
import { formatBuildDate, readNightlyHostBuildInfo } from "./nightly-build.ts";

describe("Nightly Host build metadata", () => {
  it("returns OAuth callbacks to the native app that started sign-in", () => {
    for (const kind of ["desktop", "mobile"] as const) {
      expect(oauthRedirectUriForPlatform(kind, "nightly")).toBe("ramulus-nightly://auth/callback");
      expect(oauthRedirectUriForPlatform(kind)).toBe("ramulus://auth/callback");
    }
  });
  it("treats missing compatibility fields as legacy and unknown", () => {
    expect(readNightlyHostBuildInfo({ name: "Legacy Host", version: "0.1.2" })).toEqual({
      name: "Legacy Host",
      version: "0.1.2",
      buildSha: null,
      compatibility: "unknown",
      supportsPreferencesV1: null,
    });
  });

  it("identifies the side that needs a protocol update", () => {
    expect(
      readNightlyHostBuildInfo({
        compatibility: { protocol: 0, minClientProtocol: 1, features: [] },
      })?.compatibility,
    ).toBe("host-outdated");
    expect(
      readNightlyHostBuildInfo({
        compatibility: { protocol: 1, minClientProtocol: 2, features: ["preferences-v1"] },
      })?.compatibility,
    ).toBe("client-outdated");
  });

  it("reports preference support only when the Host advertises it", () => {
    const info = readNightlyHostBuildInfo({
      name: "Nightly Host",
      version: "0.1.3-nightly.8",
      buildSha: "a".repeat(40),
      compatibility: { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] },
    });
    expect(info).toEqual({
      name: "Nightly Host",
      version: "0.1.3-nightly.8",
      buildSha: "a".repeat(40),
      compatibility: "compatible",
      supportsPreferencesV1: true,
    });
  });

  it("keeps malformed optional compatibility metadata unknown", () => {
    expect(readNightlyHostBuildInfo({ compatibility: { protocol: 1, minClientProtocol: 1, features: [1] } })).toEqual({
      name: null,
      version: null,
      buildSha: null,
      compatibility: "unknown",
      supportsPreferencesV1: null,
    });
  });
});

describe("Nightly build dates", () => {
  it("formats ISO UTC dates without combining dateStyle or timeStyle with the time zone name", () => {
    const value = "2026-12-13T03:23:00.000Z";
    expect(() => formatBuildDate(value, "en")).not.toThrow();
    expect(formatBuildDate(value, "en")).toContain("UTC");
    expect(formatBuildDate("not-a-date", "en")).toBe("not-a-date");
  });
});
