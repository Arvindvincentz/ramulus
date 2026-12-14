import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBundledBuiltinsDir, resolveBundledRuntimesDir, resolveLocalHostEntry } from "./host-entry.ts";

describe("resolveLocalHostEntry", () => {
  it("prefers bundled Resources/host/main.mjs when packaged", () => {
    const packagedHost = resolve("/Applications/Ramulus.app/Contents/Resources/host/main.mjs");
    const entry = resolveLocalHostEntry({
      isPackaged: true,
      appPath: resolve("/Applications/Ramulus.app/Contents/Resources/app"),
      resourcesPath: resolve("/Applications/Ramulus.app/Contents/Resources"),
      env: {},
      exists: (p) => p === packagedHost,
    });
    expect(entry).toBe(packagedHost);
  });

  it("uses monorepo apps/host/src/main.ts when unpackaged", () => {
    const devHost = resolve("/Users/dev/ramulus/apps/host/src/main.ts");
    const entry = resolveLocalHostEntry({
      isPackaged: false,
      appPath: resolve("/Users/dev/ramulus/apps/desktop"),
      resourcesPath: resolve("/Users/dev/ramulus/node_modules/electron/dist/Electron.app/Contents/Resources"),
      env: {},
      exists: (p) => p === devHost,
    });
    expect(entry).toBe(devHost);
  });

  it("honors explicit RAMULUS_HOST_ENTRY override", () => {
    const override = resolve("/custom/host/main.mjs");
    const entry = resolveLocalHostEntry({
      isPackaged: true,
      appPath: resolve("/Applications/Ramulus.app/Contents/Resources/app"),
      resourcesPath: resolve("/Applications/Ramulus.app/Contents/Resources"),
      env: { RAMULUS_HOST_ENTRY: override },
      exists: () => false,
    });
    expect(entry).toBe(override);
  });
});

describe("resolveBundledRuntimesDir", () => {
  it("resolves Resources/runtimes/bin when packaged", () => {
    expect(
      resolveBundledRuntimesDir({
        isPackaged: true,
        resourcesPath: resolve("/Applications/Ramulus.app/Contents/Resources"),
        env: {},
      }),
    ).toBe(resolve("/Applications/Ramulus.app/Contents/Resources/runtimes/bin"));
  });

  it("honors RAMULUS_BUNDLED_RUNTIMES_DIR override and returns null unpackaged unless staged", () => {
    const customRuntimes = resolve("/custom/runtimes/bin");
    const stagedRuntimes = resolve("/dev/resources/runtimes/bin");
    expect(
      resolveBundledRuntimesDir({
        isPackaged: false,
        resourcesPath: resolve("/dev/resources"),
        env: { RAMULUS_BUNDLED_RUNTIMES_DIR: customRuntimes },
        exists: () => false,
      }),
    ).toBe(customRuntimes);

    expect(
      resolveBundledRuntimesDir({
        isPackaged: false,
        resourcesPath: resolve("/dev/resources"),
        env: {},
        exists: () => false,
      }),
    ).toBeNull();

    expect(
      resolveBundledRuntimesDir({
        isPackaged: false,
        resourcesPath: resolve("/dev/resources"),
        env: {},
        exists: (p) => p === stagedRuntimes,
      }),
    ).toBe(stagedRuntimes);
  });
});

describe("resolveBundledBuiltinsDir", () => {
  it("resolves Resources/builtins when packaged and honors RAMULUS_BUILTINS_DIR override", () => {
    const customBuiltins = resolve("/custom/builtins");
    const stagedSkills = resolve("/dev/resources/builtins/skills");
    expect(
      resolveBundledBuiltinsDir({
        isPackaged: true,
        resourcesPath: resolve("/Applications/Ramulus.app/Contents/Resources"),
        env: {},
      }),
    ).toBe(resolve("/Applications/Ramulus.app/Contents/Resources/builtins"));

    expect(
      resolveBundledBuiltinsDir({
        isPackaged: true,
        resourcesPath: resolve("/Applications/Ramulus.app/Contents/Resources"),
        env: { RAMULUS_BUILTINS_DIR: customBuiltins },
      }),
    ).toBe(customBuiltins);

    expect(
      resolveBundledBuiltinsDir({
        isPackaged: false,
        resourcesPath: resolve("/dev/resources"),
        env: {},
        exists: () => false,
      }),
    ).toBeNull();

    expect(
      resolveBundledBuiltinsDir({
        isPackaged: false,
        resourcesPath: resolve("/dev/resources"),
        env: {},
        exists: (p) => p === stagedSkills,
      }),
    ).toBe(resolve("/dev/resources/builtins"));
  });
});
