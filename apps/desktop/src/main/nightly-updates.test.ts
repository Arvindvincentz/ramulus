import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  expectedNightlyFeedMetadataUrl,
  type NightlyManifest,
  parseNightlyManifest,
  validateNightlyUpdateInfo,
} from "./nightly-updates.ts";
import {
  resolveDesktopUpdateTarget,
  selectDesktopAsset,
  validateWindowsUpdateSignatureTransition,
  verifyDesktopUpdateFile,
} from "./update-package.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function makeManifest(): NightlyManifest {
  const sha512 = Buffer.alloc(64, 7).toString("base64");
  return {
    schema: 1,
    channel: "nightly",
    appId: "dev.ramulus.desktop.nightly",
    version: "1.2.3-nightly.4",
    sha: "a".repeat(40),
    builtAt: "2026-01-01T00:00:00.000Z",
    summary: "Desktop fixes and updates",
    regressionRunId: 4012,
    packagingRunId: 9081,
    desktopHostProtocol: 1,
    assets: [
      {
        name: "Ramulus-Nightly-1.2.3-nightly.4-mac-arm64.zip",
        url: "https://releases.ramulus.dev/nightly/builds/1.2.3-nightly.4/Ramulus-Nightly-1.2.3-nightly.4-mac-arm64.zip",
        size: 1234,
        sha256: "b".repeat(64),
        sha512,
        signing: "signed",
        kind: "desktop",
        target: "darwin-arm64",
      },
      {
        name: "ramulus-ai-host-darwin-arm64-1.2.3-nightly.4.tgz",
        url: "https://releases.ramulus.dev/nightly/builds/1.2.3-nightly.4/ramulus-ai-host-darwin-arm64-1.2.3-nightly.4.tgz",
        size: 456,
        sha256: "c".repeat(64),
        sha512,
        signing: "not-applicable",
        kind: "host",
        target: "darwin-arm64",
      },
    ],
  };
}

describe("Nightly Desktop update metadata", () => {
  it("requires the dedicated channel, app identity, immutable URLs, and complete digests", () => {
    expect(parseNightlyManifest(makeManifest())).toMatchObject({
      channel: "nightly",
      appId: "dev.ramulus.desktop.nightly",
      version: "1.2.3-nightly.4",
    });
    expect(() => parseNightlyManifest({ ...makeManifest(), channel: "stable" })).toThrow(
      /channel, identity, or version/,
    );
    expect(() => parseNightlyManifest({ ...makeManifest(), appId: "dev.ramulus.desktop" })).toThrow(
      /channel, identity, or version/,
    );
    expect(() => parseNightlyManifest({ ...makeManifest(), version: "1.2.3" })).toThrow(
      /channel, identity, or version/,
    );
    const badUrl = makeManifest();
    badUrl.assets[0]!.url = "https://example.test/latest.zip";
    expect(() => parseNightlyManifest(badUrl)).toThrow(/untrusted asset URL/);
    const badDigest = makeManifest();
    badDigest.assets[0]!.sha256 = "B".repeat(64);
    expect(() => parseNightlyManifest(badDigest)).toThrow(/SHA-256/);

    const zeroDigits = makeManifest();
    zeroDigits.version = "1.20.30-nightly.40";
    zeroDigits.assets = zeroDigits.assets.map((asset) => ({
      ...asset,
      name: asset.name.replace("1.2.3-nightly.4", zeroDigits.version),
      url: asset.url.replaceAll("1.2.3-nightly.4", zeroDigits.version),
    }));
    expect(parseNightlyManifest(zeroDigits).assets[0]?.name).toContain("1.20.30-nightly.40");

    const badName = makeManifest();
    badName.assets[0]!.name = "../unexpected.zip";
    expect(() => parseNightlyManifest(badName)).toThrow(/project asset name/);
    const alteredPath = makeManifest();
    alteredPath.assets[0]!.url = alteredPath.assets[0]!.url.replace("Ramulus-Nightly-", "%52amulus-Nightly-");
    expect(() => parseNightlyManifest(alteredPath)).toThrow(/untrusted asset URL/);
  });

  it("selects the exact platform package and validates every updater file against the manifest", () => {
    const manifest = parseNightlyManifest(makeManifest());
    const target = resolveDesktopUpdateTarget("darwin", "arm64")!;
    expect(expectedNightlyFeedMetadataUrl(target).href).toBe("https://releases.ramulus.dev/nightly/nightly-mac.yml");
    const asset = selectDesktopAsset(manifest, target);
    expect(asset.name).toContain("mac-arm64.zip");
    expect(() =>
      selectDesktopAsset(
        { ...manifest, assets: manifest.assets.map((candidate) => ({ ...candidate, signing: "unsigned" as const })) },
        target,
      ),
    ).toThrow(/unexpected signing status/);
    expect(
      validateNightlyUpdateInfo(
        {
          version: manifest.version,
          channel: "nightly",
          appId: manifest.appId,
          buildSha: manifest.sha,
          builtAt: manifest.builtAt,
          releaseName: "Nightly test",
          ramulusSummary: manifest.summary,
          target: target.target,
          files: [{ url: asset.url, size: asset.size, sha512: asset.sha512 }],
        },
        manifest,
        target,
      ),
    ).toEqual(asset);
    expect(() =>
      validateNightlyUpdateInfo(
        {
          version: manifest.version,
          channel: "stable",
          appId: manifest.appId,
          buildSha: manifest.sha,
          builtAt: manifest.builtAt,
          releaseName: "Nightly test",
          ramulusSummary: manifest.summary,
          files: [{ url: asset.url, size: asset.size, sha512: asset.sha512 }],
        },
        manifest,
        target,
      ),
    ).toThrow(/channel, app identity/);
    expect(() =>
      validateNightlyUpdateInfo(
        {
          version: manifest.version,
          channel: "nightly",
          appId: "dev.ramulus.desktop",
          buildSha: manifest.sha,
          builtAt: manifest.builtAt,
          releaseName: "Nightly test",
          ramulusSummary: manifest.summary,
          files: [{ url: asset.url, size: asset.size, sha512: asset.sha512 }],
        },
        manifest,
        target,
      ),
    ).toThrow(/channel, app identity/);
    expect(() =>
      validateNightlyUpdateInfo(
        {
          version: manifest.version,
          channel: "nightly",
          appId: manifest.appId,
          buildSha: manifest.sha,
          builtAt: manifest.builtAt,
          releaseName: "Nightly test",
          ramulusSummary: manifest.summary,
          target: "darwin-x64",
          files: [{ url: asset.url, size: asset.size, sha512: asset.sha512 }],
        },
        manifest,
        target,
      ),
    ).toThrow(/architecture/);
  });

  it("accepts unsigned Windows packages and rejects signed-to-unsigned downgrades", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-nightly-windows-update-test-"));
    tempDirs.push(dir);
    const contents = Buffer.from("verified nightly Windows update");
    const file = join(dir, "Ramulus-Nightly-1.2.3-nightly.4-win-x64.exe");
    const installed = join(dir, "installed.exe");
    await writeFile(file, contents);
    const target = resolveDesktopUpdateTarget("win32", "x64")!;
    const unsignedAsset = {
      name: file.split(/[\\/]/).at(-1)!,
      url: "https://releases.ramulus.dev/nightly/builds/1.2.3-nightly.4/Ramulus-Nightly-1.2.3-nightly.4-win-x64.exe",
      size: contents.length,
      sha256: createHash("sha256").update(contents).digest("hex"),
      sha512: createHash("sha512").update(contents).digest("base64"),
      signing: "unsigned" as const,
      kind: "desktop" as const,
      target: target.target,
    };
    const manifest = parseNightlyManifest({
      ...makeManifest(),
      assets: [...makeManifest().assets, unsignedAsset],
    });
    expect(selectDesktopAsset(manifest, target)).toEqual(unsignedAsset);

    await verifyDesktopUpdateFile(file, unsignedAsset, "win32", {
      currentExecutable: installed,
      inspectWindowsSignature: (_path) => ({ status: "unsigned" }),
    });
    await expect(
      verifyDesktopUpdateFile(file, unsignedAsset, "win32", {
        currentExecutable: installed,
        inspectWindowsSignature: (path) =>
          path === installed ? { status: "unsigned" } : { status: "signed", thumbprint: "A1" },
      }),
    ).rejects.toThrow(/does not match its verified manifest/);
    await expect(
      verifyDesktopUpdateFile(file, unsignedAsset, "win32", {
        currentExecutable: installed,
        inspectWindowsSignature: (path) =>
          path === installed ? { status: "signed", thumbprint: "A1" } : { status: "unsigned" },
      }),
    ).rejects.toThrow(/cannot downgrade a signed installation/);

    const signedAsset = { ...unsignedAsset, signing: "signed" as const };
    await verifyDesktopUpdateFile(file, signedAsset, "win32", {
      currentExecutable: installed,
      inspectWindowsSignature: (_path) => ({ status: "signed", thumbprint: "A1" }),
    });
    expect(() =>
      validateWindowsUpdateSignatureTransition(
        { status: "signed", thumbprint: "A1" },
        { status: "signed", thumbprint: "B2" },
      ),
    ).not.toThrow();
  });

  it("verifies downloaded size and both manifest digests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-nightly-update-test-"));
    tempDirs.push(dir);
    const contents = Buffer.from("verified nightly update");
    const file = join(dir, "update.AppImage");
    await writeFile(file, contents);
    const target = resolveDesktopUpdateTarget("linux", "x64")!;
    const asset = {
      name: "update.AppImage",
      url: "https://releases.ramulus.dev/nightly/builds/1.2.3-nightly.4/update.AppImage",
      size: contents.length,
      sha256: createHash("sha256").update(contents).digest("hex"),
      sha512: createHash("sha512").update(contents).digest("base64"),
      signing: "not-applicable" as const,
      kind: "desktop" as const,
      target: target.target,
    };
    await verifyDesktopUpdateFile(file, asset, "linux");
    await expect(verifyDesktopUpdateFile(file, { ...asset, sha256: "0".repeat(64) }, "linux")).rejects.toThrow(
      /SHA-256 or SHA-512/,
    );
  });
});
