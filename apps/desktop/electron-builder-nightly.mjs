import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { nativeBuildVersion } from "../../scripts/release-version.mjs";

const read = (file) => parse(readFileSync(new URL(file, import.meta.url), "utf8"));

// electron-builder's extends concatenates protocols and MIME handlers and keeps
// GitHub-only provider fields. Replace each identity-bearing value as a unit.
export function nightlyBuilderConfig(version) {
  if (!version?.includes("-nightly.")) throw new Error("Expected a Nightly package version");
  const base = read("./electron-builder.yml");
  const overrides = read("./electron-builder-nightly.yml");
  return {
    ...base,
    ...overrides,
    buildVersion: nativeBuildVersion(version),
    mac: { ...base.mac, ...overrides.mac, extendInfo: { ...base.mac.extendInfo, ...overrides.mac.extendInfo } },
    win: { ...base.win, ...overrides.win },
    nsis: { ...base.nsis, ...overrides.nsis },
    linux: { ...base.linux, ...overrides.linux },
  };
}

export default () => nightlyBuilderConfig(process.env.RAMULUS_RELEASE_VERSION);
