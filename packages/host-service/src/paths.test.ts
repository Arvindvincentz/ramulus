import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claimRamulusProfile,
  NIGHTLY_HOST_PORT,
  ramulusCliName,
  ramulusHostPort,
  resolveRamulusDistribution,
  resolveRamulusHome,
  resolveRamulusPaths,
} from "./paths.ts";

describe("resolveRamulusPaths", () => {
  const userHome = resolve("/Users/tester");
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("isolates Nightly home and spaces and uses its own service port and CLI name", () => {
    const paths = resolveRamulusPaths({ RAMULUS_DISTRIBUTION: "nightly" }, userHome);

    expect(paths.distribution).toBe("nightly");
    expect(paths.home).toBe(join(userHome, ".ramulus-nightly"));
    expect(paths.isDefaultHome).toBe(true);
    expect(paths.dataDir).toBe(join(userHome, ".ramulus-nightly", "host"));
    expect(paths.serviceDir).toBe(join(userHome, ".ramulus-nightly", "host-service"));
    expect(paths.spacesDir).toBe(join(userHome, ".ramulus-nightly", "spaces"));
    expect(paths.personalDir).toBe(join(userHome, ".ramulus-nightly", "spaces", "Personal"));
    expect(paths.worktreesDir).toBe(join(userHome, ".ramulus-nightly", "spaces", "Worktrees"));
    expect(ramulusHostPort(paths.distribution)).toBe(NIGHTLY_HOST_PORT);
    expect(ramulusCliName(paths.distribution)).toBe("ramulus-nightly");
  });

  it("derives immutable distribution identity from a stamped build version", () => {
    expect(resolveRamulusDistribution({ RAMULUS_RELEASE_VERSION: "1.2.3-nightly.4" })).toBe("nightly");
    expect(resolveRamulusDistribution({ RAMULUS_RELEASE_VERSION: "1.2.3-beta.4" })).toBe("beta");
    expect(resolveRamulusDistribution({ RAMULUS_RELEASE_VERSION: "1.2.3" })).toBe("stable");
    expect(() =>
      resolveRamulusDistribution({ RAMULUS_DISTRIBUTION: "nightly", RAMULUS_RELEASE_VERSION: "1.2.3" }),
    ).toThrow(/does not match the stamped stable build/);
  });

  it("rejects custom paths that collide with the other installation", () => {
    expect(() =>
      resolveRamulusPaths({ RAMULUS_DISTRIBUTION: "nightly", RAMULUS_SPACES_DIR: join(userHome, "Ramulus") }, userHome),
    ).toThrow(/overlap the Stable \/ Beta installation/);
    expect(() => resolveRamulusPaths({ RAMULUS_HOME: join(userHome, ".ramulus-nightly", "spaces") }, userHome)).toThrow(
      /overlap the Nightly installation/,
    );
  });

  it("keeps missing path segments ordered when checking private and workspace roots", () => {
    const testHome = mkdtempSync(join(tmpdir(), "ramulus-path-order-"));
    tempDirs.push(testHome);
    const customHome = join(testHome, "nested", "home");

    expect(() =>
      resolveRamulusPaths(
        {
          RAMULUS_HOME: customHome,
          RAMULUS_PERSONAL_DIR: join(customHome, "host", "deeper", "Personal"),
        },
        testHome,
      ),
    ).toThrow(/RAMULUS_PERSONAL_DIR overlaps private Host data/);
  });

  it("rejects a symlinked Nightly home that resolves into Stable data", () => {
    const testHome = mkdtempSync(join(tmpdir(), "ramulus-paths-"));
    tempDirs.push(testHome);
    mkdirSync(join(testHome, ".ramulus"));
    symlinkSync(join(testHome, ".ramulus"), join(testHome, ".ramulus-nightly"), "dir");

    expect(() => resolveRamulusPaths({ RAMULUS_DISTRIBUTION: "nightly" }, testHome)).toThrow(
      /overlap the Stable \/ Beta installation/,
    );
  });

  it("rejects symlinked child directories and workspace overrides inside the Host", () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-private-"));
    tempDirs.push(root);
    const nightly = join(root, ".ramulus-nightly");
    const officialHost = join(root, ".ramulus", "host");
    mkdirSync(nightly);
    mkdirSync(officialHost, { recursive: true });
    const env = { RAMULUS_DISTRIBUTION: "nightly" };
    expect(() => resolveRamulusPaths({ ...env, RAMULUS_SPACES_DIR: join(nightly, "host", "work") }, root)).toThrow(
      /private Host data/,
    );
    symlinkSync(officialHost, join(nightly, "host"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveRamulusPaths(env, root)).toThrow(/overlap the Stable/);
  });

  it("allows a portable HOME to own separate private directories", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "ramulus-portable-"));
    tempDirs.push(sandbox);
    const env = { RAMULUS_HOME: sandbox };
    expect(resolveRamulusPaths(env, sandbox).dataDir).toBe(join(sandbox, "host"));
    const other = join(sandbox, ".ramulus-nightly");
    mkdirSync(other);
    symlinkSync(other, join(sandbox, "cli"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveRamulusPaths(env, sandbox)).toThrow(/overlap the Nightly/);
  });

  it("binds a custom home to one application even after shutdown without writing during path resolution", () => {
    const user = mkdtempSync(join(tmpdir(), "ramulus-profiles-"));
    tempDirs.push(user);
    const env = { RAMULUS_HOME: join(user, "custom") };
    const { home } = resolveRamulusPaths(env, user);
    expect(existsSync(home)).toBe(false);
    claimRamulusProfile(home, "nightly");
    expect(() => claimRamulusProfile(home, "nightly")).not.toThrow();
    expect(() => claimRamulusProfile(home, "stable")).toThrow(/owns this profile/);
    expect(() => resolveRamulusPaths(env, user)).toThrow(/owns this profile/);
    const old = join(user, "original");
    mkdirSync(join(old, "host"), { recursive: true });
    writeFileSync(join(old, "host", "host.db"), "legacy");
    expect(() => claimRamulusProfile(old, "nightly")).toThrow(/already contains/);
    claimRamulusProfile(old, "stable");
    expect(() => claimRamulusProfile(old, "beta")).not.toThrow();
    expect(() => resolveRamulusPaths({ RAMULUS_HOME: old, RAMULUS_DISTRIBUTION: "nightly" }, user)).toThrow(
      /owns this profile/,
    );
  });

  it("keeps existing Stable defaults unchanged", () => {
    expect(ramulusHostPort("stable")).toBe(4317);
    expect(ramulusHostPort("beta")).toBe(4317);
  });

  it("converges default layout to ~/.ramulus (hidden) and ~/Ramulus (visible spaces)", () => {
    const paths = resolveRamulusPaths({}, userHome);

    expect(paths.home).toBe(join(userHome, ".ramulus"));
    expect(paths.isDefaultHome).toBe(true);
    expect(paths.dataDir).toBe(join(userHome, ".ramulus", "host"));
    expect(paths.runtimesDir).toBe(join(userHome, ".ramulus", "runtimes"));
    expect(paths.modelsDir).toBe(join(userHome, ".ramulus", "models"));
    expect(paths.cacheDir).toBe(join(userHome, ".ramulus", "cache"));
    expect(paths.serviceDir).toBe(join(userHome, ".ramulus", "host-service"));
    expect(paths.desktopDir).toBe(join(userHome, ".ramulus", "desktop"));
    expect(paths.cliDir).toBe(join(userHome, ".ramulus", "cli"));

    expect(paths.spacesDir).toBe(join(userHome, "Ramulus"));
    expect(paths.personalDir).toBe(join(userHome, "Ramulus", "Personal"));
    expect(paths.companionsDir).toBe(join(userHome, ".ramulus", "companions"));
    expect(paths.worktreesDir).toBe(join(userHome, "Ramulus", "Worktrees"));
  });

  it("keeps ~/Ramulus visible spaces when supervisor forwards explicit default RAMULUS_HOME=~/.ramulus", () => {
    const paths = resolveRamulusPaths({ RAMULUS_HOME: join(userHome, ".ramulus") }, userHome);

    expect(paths.isDefaultHome).toBe(true);
    expect(paths.spacesDir).toBe(join(userHome, "Ramulus"));
    expect(paths.personalDir).toBe(join(userHome, "Ramulus", "Personal"));
    expect(paths.companionsDir).toBe(join(userHome, ".ramulus", "companions"));
    expect(paths.worktreesDir).toBe(join(userHome, "Ramulus", "Worktrees"));
  });

  it("auto-isolates spaces under <RAMULUS_HOME>/spaces when RAMULUS_HOME is customized", () => {
    const customHome = resolve("/tmp/ramulus-trial-home");
    const paths = resolveRamulusPaths({ RAMULUS_HOME: customHome }, userHome);

    expect(paths.home).toBe(customHome);
    expect(paths.isDefaultHome).toBe(false);
    expect(paths.spacesDir).toBe(join(customHome, "spaces"));
    expect(paths.personalDir).toBe(join(customHome, "spaces", "Personal"));
    expect(paths.companionsDir).toBe(join(customHome, "companions"));
    expect(paths.worktreesDir).toBe(join(customHome, "spaces", "Worktrees"));
    expect(paths.runtimesDir).toBe(join(customHome, "runtimes"));
    expect(paths.modelsDir).toBe(join(customHome, "models"));
  });

  it("honors explicit RAMULUS_SPACES_DIR and RAMULUS_PERSONAL_DIR overrides", () => {
    const customHome = resolve("/tmp/ramulus-trial-home");
    const customSpaces = resolve("/tmp/ramulus-visible-spaces");
    const customPersonal = resolve("/tmp/ramulus-my-personal");

    const withSpaces = resolveRamulusPaths(
      { RAMULUS_HOME: customHome, RAMULUS_SPACES_DIR: `  ${customSpaces}  ` },
      userHome,
    );
    expect(withSpaces.spacesDir).toBe(customSpaces);
    expect(withSpaces.personalDir).toBe(join(customSpaces, "Personal"));
    expect(withSpaces.companionsDir).toBe(join(customHome, "companions"));
    expect(withSpaces.worktreesDir).toBe(join(customSpaces, "Worktrees"));

    const withPersonal = resolveRamulusPaths(
      { RAMULUS_HOME: customHome, RAMULUS_SPACES_DIR: customSpaces, RAMULUS_PERSONAL_DIR: customPersonal },
      userHome,
    );
    expect(withPersonal.personalDir).toBe(customPersonal);
    expect(withPersonal.companionsDir).toBe(join(customHome, "companions"));
    expect(withPersonal.worktreesDir).toBe(join(customSpaces, "Worktrees"));
  });

  it("trims whitespace in RAMULUS_HOME and falls back to default when blank", () => {
    expect(resolveRamulusHome({ RAMULUS_HOME: "   " }, userHome)).toBe(join(userHome, ".ramulus"));
    expect(resolveRamulusHome({ RAMULUS_HOME: "  /tmp/custom-ramulus  " }, userHome)).toBe(
      resolve("/tmp/custom-ramulus"),
    );
  });
});
