import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRamulusHome, resolveRamulusPaths } from "./paths.ts";

describe("resolveRamulusPaths", () => {
  const userHome = resolve("/Users/tester");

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
