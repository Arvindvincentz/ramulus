import { normalize } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareNightlyVersions,
  desktopRuntimeIdentity,
  isNightlyReleaseVersion,
  resolveDesktopDistribution,
  resolveDesktopRuntimeEnvironment,
  resolveDesktopUpdateTarget,
} from "./distribution.ts";

describe("Desktop distribution identity", () => {
  it("derives packaged identity from the installed version and ignores environment overrides", () => {
    expect(
      resolveDesktopDistribution({ isPackaged: true, version: "1.2.3-nightly.18", environmentDistribution: "stable" }),
    ).toBe("nightly");
    expect(
      resolveDesktopDistribution({ isPackaged: true, version: "1.2.3-beta.2", environmentDistribution: "nightly" }),
    ).toBe("beta");
    expect(resolveDesktopDistribution({ isPackaged: true, version: "1.2.3", environmentDistribution: "nightly" })).toBe(
      "stable",
    );
    expect(
      resolveDesktopDistribution({ isPackaged: false, version: "0.0.0", environmentDistribution: "nightly" }),
    ).toBe("nightly");
    expect(isNightlyReleaseVersion("1.2.3-nightly.18")).toBe(true);
    expect(isNightlyReleaseVersion("1.2.3-nightly.018")).toBe(false);
    expect(isNightlyReleaseVersion("1.2.3-nightly.0")).toBe(false);
    expect(isNightlyReleaseVersion("1.2.3-nightly.4+build")).toBe(false);
  });

  it("resolves distinct Nightly app, protocol, command, and default home identity", () => {
    const nightly = desktopRuntimeIdentity("nightly");
    expect(nightly).toEqual({
      distribution: "nightly",
      appId: "dev.ramulus.desktop.nightly",
      appName: "Ramulus Nightly",
      bonjourService: "_ramulus-nightly._tcp",
      protocolScheme: "ramulus-nightly",
      cliCommand: "ramulus-nightly",
      homeName: ".ramulus-nightly",
    });
    expect(resolveDesktopRuntimeEnvironment({ PATH: "/usr/bin" }, nightly, "/users/tester")).toEqual({
      PATH: "/usr/bin",
      RAMULUS_DISTRIBUTION: "nightly",
      RAMULUS_HOME: normalize("/users/tester/.ramulus-nightly"),
    });
    expect(
      resolveDesktopRuntimeEnvironment(
        { RAMULUS_HOME: "/tmp/isolated", RAMULUS_DISTRIBUTION: "stable" },
        nightly,
        "/home/tester",
      ),
    ).toEqual({ RAMULUS_HOME: "/tmp/isolated", RAMULUS_DISTRIBUTION: "nightly" });
    expect(desktopRuntimeIdentity("beta").appId).toBe("dev.ramulus.desktop");
  });

  it("compares Nightly versions in release order and rejects unsupported targets", () => {
    expect(compareNightlyVersions("1.2.3-nightly.7", "1.2.3-nightly.8")).toBe(-1);
    expect(compareNightlyVersions("1.3.0-nightly.100", "1.2.9-nightly.99")).toBe(1);
    expect(compareNightlyVersions("1.2.9-nightly.99", "1.3.0-nightly.8")).toBeNull();
    expect(compareNightlyVersions("1.2.9-nightly.99", "1.3.0-nightly.99")).toBeNull();
    expect(compareNightlyVersions("1.2.3-beta.1", "1.2.3-nightly.8")).toBeNull();
    expect(resolveDesktopUpdateTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(resolveDesktopUpdateTarget("win32", "arm64")).toBeNull();
    expect(resolveDesktopUpdateTarget("win32", "x64")).toBe("win32-x64");
    expect(resolveDesktopUpdateTarget("linux", "x64")).toBe("linux-x64-gnu");
    expect(resolveDesktopUpdateTarget("linux", "arm64")).toBeNull();
    expect(resolveDesktopUpdateTarget("linux", "x64", false)).toBeNull();
  });
});
