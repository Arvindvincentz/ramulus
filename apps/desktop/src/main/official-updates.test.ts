import { expect, it, vi } from "vitest";
import { officialFixture } from "./official-update-fixture.ts";
import {
  chooseDesktop,
  compareOfficialVersions,
  fetchOfficialManifest,
  validateOfficialUpdateInfo,
} from "./official-updates.ts";
import { resolveDesktopUpdateTarget } from "./update-package.ts";

const target = resolveDesktopUpdateTarget("darwin", "x64", true, true)!;
const { manifest, asset, info } = officialFixture("0.2.0");
function release(version: string) {
  return { version, tag: `v${version}`, signing: { mac: true, win: false } };
}
const desktop = { ...release(manifest.version), buildSha: manifest.sha, updates: { [asset.target]: asset } };
const index = {
  schema: 1,
  channels: { stable: { version: "0.2.1", desktop }, beta: { desktop: release("0.2.2-beta.1") } },
};
it("selects the Desktop component independently of Host patches and only opts into Beta explicitly", () => {
  expect(chooseDesktop(index, "stable")?.desktop.version).toBe("0.2.0");
  expect(chooseDesktop(index, "beta")?.desktop.version).toBe("0.2.2-beta.1");
  expect(
    chooseDesktop({ schema: 1, channels: { ...index.channels, beta: { desktop: release("0.2.0-beta.9") } } }, "beta")
      ?.channel,
  ).toBe("stable");
  expect(compareOfficialVersions("0.2.0-beta.9", "0.2.0-beta.10")).toBe(-1);
  for (const version of ["0.2.1-nightly.1", "0.2.1-beta.1", "0.2.01", "0.2.1/other"])
    expect(() => chooseDesktop({ schema: 1, channels: { stable: { desktop: release(version) } } }, "stable")).toThrow();
});
it("uses a single index request on Rosetta, never consults Atom and never downgrades", async () => {
  const request = vi.fn(async () => Response.json(index));
  expect(await fetchOfficialManifest(target, "stable", "0.1.9", request)).toEqual(manifest);
  expect(request).toHaveBeenCalledOnce();
  expect(await fetchOfficialManifest(target, "stable", "0.2.0", request)).toBeNull();
  expect(await fetchOfficialManifest(target, "stable", "0.2.1-beta.1", request)).toBeNull();
});
it.each([{ url: `${asset.url}?wrong` }, { name: "other.zip" }, { sha256: "a" }, { sha512: "b" }, { size: 0 }])(
  "rejects malformed package identity %#",
  async (change) => {
    const bad = structuredClone(index);
    Object.assign(bad.channels.stable.desktop.updates[asset.target]!, change);
    await expect(fetchOfficialManifest(target, "stable", "0.1.0", async () => Response.json(bad))).rejects.toThrow(
      /identity/,
    );
  },
);
it("accepts legacy metadata only from an immutable matching GitHub release", async () => {
  const legacy = { schema: 1, channels: { stable: { desktop: release(manifest.version) } } };
  const github = {
    immutable: true,
    tag_name: desktop.tag,
    draft: false,
    prerelease: false,
    target_commitish: manifest.sha,
    assets: [{ ...asset, digest: `sha256:${asset.sha256}`, browser_download_url: asset.url }],
  };
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(legacy))
    .mockResolvedValueOnce(Response.json(github))
    .mockResolvedValueOnce(Response.json(info));
  expect(await fetchOfficialManifest(target, "stable", "0.1.0", request)).toEqual(manifest);
  expect(request.mock.calls[2]?.[0]).toMatch(/v0\.2\.0\/latest-mac.yml$/);
  request
    .mockResolvedValueOnce(Response.json(legacy))
    .mockResolvedValueOnce(Response.json({ ...github, immutable: false }));
  await expect(fetchOfficialManifest(target, "stable", "0.1.0", request)).rejects.toThrow(/legacy/);
});
it("requires the exact platform, version, size and digest in the provider response", () => {
  expect(validateOfficialUpdateInfo(info, manifest, target)).toEqual(asset);
  for (const bad of [
    { version: "0.2.1" },
    { files: [] },
    { files: [...info.files, ...info.files] },
    { files: [{ ...info.files[0], size: 1 }] },
    { files: [{ ...info.files[0], sha512: "wrong" }] },
    { files: [{ ...info.files[0], url: asset.url }] },
  ])
    expect(() => validateOfficialUpdateInfo({ ...info, ...bad }, manifest, target)).toThrow();
});
