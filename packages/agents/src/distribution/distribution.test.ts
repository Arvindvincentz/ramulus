import { afterEach, describe, expect, it, vi } from "vitest";
import { compareAgentVersions, resolveAgentRelease, stageAgentRelease, supportedPlatform } from "../distribution.ts";

const registry = "https://registry.npmjs.org";
const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
const platformPackage = `${process.platform}-${process.arch}`;
const signal = new AbortController().signal;

function manifest(name: string, version: string) {
  return {
    name,
    version,
    dist: { integrity, tarball: `${registry}/${name}/-/${name.split("/").at(-1)}-${version}.tgz` },
  };
}

function mockRegistry(...manifests: object[]) {
  const fetch = vi.fn();
  for (const metadata of manifests) fetch.mockResolvedValueOnce(Response.json(metadata));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("Agent version precedence", () => {
  it("reads version output and compares releases", () => {
    expect(compareAgentVersions("codex-cli 0.172.0", "v0.172.0+build.3")).toBe(0);
    expect(compareAgentVersions("2.1.332 (Claude Code)", "2.1.90")).toBeGreaterThan(0);
    expect(compareAgentVersions("9007199254740992.0.0", "9007199254740993.0.0")).toBeLessThan(0);
    expect(compareAgentVersions("unknown", "1.0.0")).toBeNull();
    expect(compareAgentVersions("1.0.0-01", "1.0.0")).toBeNull();
    expect(compareAgentVersions("1.0.0-alpha..1", "1.0.0")).toBeNull();
  });

  it("orders numeric and lexical prerelease identifiers", () => {
    const versions = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (const [i, version] of versions.entries()) {
      for (const [j, other] of versions.entries()) {
        expect(Math.sign(compareAgentVersions(version, other) ?? Number.NaN)).toBe(Math.sign(i - j));
      }
    }
  });
});

describe.runIf(/^(darwin|linux|win32)-(x64|arm64)$/.test(platformPackage))("Agent release resolution", () => {
  it.each([
    ["kilo", "@kilocode/cli", "@kilocode/cli-windows-x64-baseline", "win32", "x64"],
    ["factory-droid", "droid", "@factory/cli-win32-arm64", "win32", "arm64"],
    ["kilo", "@kilocode/cli", "@kilocode/cli-darwin-arm64", "darwin", "arm64"],
    ["factory-droid", "droid", "@factory/cli-darwin-x64-baseline", "darwin", "x64"],
  ] as const)("pins %s via the matching native package %s -> %s", async (id, pkg, native, platform, arch) => {
    const version = "1.34.0";
    const fetch = mockRegistry(
      { ...manifest(pkg, version), optionalDependencies: { [native]: version } },
      manifest(native, version),
    );
    expect((await resolveAgentRelease(id, signal, { platform, arch })).version).toBe(version);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${registry}/${encodeURIComponent(pkg)}/latest`,
      `${registry}/${encodeURIComponent(native)}/${version}`,
    ]);
    mockRegistry({ ...manifest(pkg, version), optionalDependencies: { [native]: "^1.34.0" } });
    await expect(resolveAgentRelease(id, signal, { platform, arch })).rejects.toThrow("No matching native npm release");
  });

  it("pins the Codex wrapper and exact native alias from the official registry", async () => {
    const version = "0.172.0";
    const name = "@openai/codex";
    const vendorVersion = `${version}-${platformPackage}`;
    const metadata = {
      ...manifest(name, version),
      bin: { codex: "bin/codex.js" },
      optionalDependencies: { [`${name}-${platformPackage}`]: `npm:${name}@${vendorVersion}` },
    };
    const fetch = mockRegistry(metadata, manifest(name, vendorVersion));
    const release = await resolveAgentRelease("codex", signal);
    expect(release.version).toBe(version);
    const url = `${registry}/${encodeURIComponent(name)}`;
    expect(fetch).toHaveBeenNthCalledWith(1, `${url}/latest`, expect.objectContaining({ redirect: "error" }));
    expect(fetch).toHaveBeenNthCalledWith(2, `${url}/${vendorVersion}`, expect.objectContaining({ redirect: "error" }));
    await expect(stageAgentRelease("codex", { ...release }, ".", signal, vi.fn())).rejects.toThrow(
      "Resolve this Agent",
    );
    await expect(stageAgentRelease("pi", release, ".", signal, vi.fn())).rejects.toThrow("Resolve this Agent");
  });

  it("resolves the exact OpenCode 2 native package for the host", async () => {
    const version = "2.4.3";
    const name = "@opencode/cli";
    const baseline = process.arch === "x64" ? "-baseline" : "";
    const header = (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header;
    const libc = process.platform === "linux" && !header.glibcVersionRuntime ? "-musl" : "";
    const native = `${name}-${platformPackage}${baseline}${libc}`;
    const fetch = mockRegistry(
      { ...manifest(name, version), optionalDependencies: { [native]: version } },
      manifest(native, version),
    );
    expect((await resolveAgentRelease("opencode", signal)).version).toBe(version);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${registry}/${encodeURIComponent(name)}/latest`,
      `${registry}/${encodeURIComponent(native)}/${version}`,
    ]);
  });

  it("rejects unexpected native aliases and package sources", async () => {
    const name = "@openai/codex";
    const version = "0.172.0";
    const fetch = mockRegistry({
      ...manifest(name, version),
      bin: { codex: "bin/codex.js" },
      optionalDependencies: { [`${name}-${platformPackage}`]: "npm:@other/codex@0.172.0" },
    });
    await expect(resolveAgentRelease("codex", signal)).rejects.toThrow("No matching Codex vendor bundle");
    expect(fetch).toHaveBeenCalledTimes(1);
    const pi = manifest("@earendil-works/pi-coding-agent", "1.7.0");
    mockRegistry({ ...pi, dist: { ...pi.dist, tarball: pi.dist.tarball.replace(registry, "https://example.org") } });
    await expect(resolveAgentRelease("pi", signal)).rejects.toThrow("Unexpected npm artifact");
  });

  it("rejects an aborted resolution before contacting the registry", async () => {
    const fetch = mockRegistry();
    const reason = new Error("resolution cancelled");
    await expect(resolveAgentRelease("pi", AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("supports win32 x64/arm64 platform resolution for codex, claude, and opencode", async () => {
    expect(supportedPlatform("win32", "x64")).toEqual({ platform: "win32", arch: "x64" });
    expect(supportedPlatform("win32", "arm64")).toEqual({ platform: "win32", arch: "arm64" });
    expect(supportedPlatform("win32", "ia32")).toBeUndefined();

    // Codex on win32-x64
    const codexName = "@openai/codex";
    const codexVersion = "0.172.0";
    const codexVendorVersion = `${codexVersion}-win32-x64`;
    const codexFetch = mockRegistry(
      {
        ...manifest(codexName, codexVersion),
        bin: { codex: "bin/codex.js" },
        optionalDependencies: { [`${codexName}-win32-x64`]: `npm:${codexName}@${codexVendorVersion}` },
      },
      manifest(codexName, codexVendorVersion),
    );
    const codexRelease = await resolveAgentRelease("codex", signal, { platform: "win32", arch: "x64" });
    expect(codexRelease.version).toBe(codexVersion);
    expect(codexFetch).toHaveBeenCalledTimes(2);

    // Claude on win32-arm64
    const claudeName = "@anthropic-ai/claude-code";
    const claudeVersion = "2.1.332";
    const claudeNative = `${claudeName}-win32-arm64`;
    const claudeFetch = mockRegistry(
      { ...manifest(claudeName, claudeVersion), optionalDependencies: { [claudeNative]: claudeVersion } },
      manifest(claudeNative, claudeVersion),
    );
    const claudeRelease = await resolveAgentRelease("claude", signal, { platform: "win32", arch: "arm64" });
    expect(claudeRelease.version).toBe(claudeVersion);
    expect(claudeFetch.mock.calls.map(([url]) => url)).toEqual([
      `${registry}/${encodeURIComponent(claudeName)}/latest`,
      `${registry}/${encodeURIComponent(claudeNative)}/${claudeVersion}`,
    ]);

    // OpenCode on win32-x64 (supports both win32 and windows naming variants)
    const ocName = "@opencode/cli";
    const ocVersion = "2.4.3";
    const ocNative = `${ocName}-windows-x64-baseline`;
    const ocFetch = mockRegistry(
      { ...manifest(ocName, ocVersion), optionalDependencies: { [ocNative]: ocVersion } },
      manifest(ocNative, ocVersion),
    );
    const ocRelease = await resolveAgentRelease("opencode", signal, { platform: "win32", arch: "x64" });
    expect(ocRelease.version).toBe(ocVersion);
    expect(ocFetch.mock.calls.map(([url]) => url)).toEqual([
      `${registry}/${encodeURIComponent(ocName)}/latest`,
      `${registry}/${encodeURIComponent(ocNative)}/${ocVersion}`,
    ]);
  });
});
