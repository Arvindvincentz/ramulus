import { vi } from "vitest";
import { type OfficialManifest, releaseBase } from "./official-updates.ts";

export function officialFixture(version: string, windows = false) {
  const name = `Ramulus-${version}-${windows ? "win-x64.exe" : "mac-arm64.zip"}`;
  const asset = {
    name,
    url: releaseBase(version) + name,
    size: 180000000,
    sha256: "b".repeat(64),
    sha512: Buffer.alloc(64, 7).toString("base64"),
    kind: "desktop" as const,
    signing: "signed" as const,
    target: windows ? "win32-x64" : "darwin-arm64",
  };
  const manifest: OfficialManifest = {
    version,
    channel: version.includes("-beta.") ? "beta" : "stable",
    summary: "",
    sha: "c".repeat(40),
    assets: [asset],
  };
  const info = { version, files: [{ url: name, size: asset.size, sha512: asset.sha512 }] };
  const options = {
    buildSha: "d".repeat(40),
    arch: windows ? "x64" : "arm64",
    platform: windows ? ("win32" as const) : ("darwin" as const),
    fetchOfficialManifest: vi.fn(async (): Promise<OfficialManifest | null> => manifest),
    verifyFile: vi.fn(async () => {}),
    saveHistory: vi.fn(() => true),
  };
  return { asset, manifest, info, options };
}
