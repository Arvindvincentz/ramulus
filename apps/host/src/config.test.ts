import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, resolveHostConfig } from "./config.ts";

describe("Host configuration path layout", () => {
  it("converges default Host paths to ~/.ramulus (including companions/) and ~/Ramulus/{Personal,Worktrees}", () => {
    const userHome = homedir();
    const cfg = loadConfig({}, []);

    expect(cfg.home).toBe(resolve(join(userHome, ".ramulus")));
    expect(cfg.dataDir).toBe(resolve(join(userHome, ".ramulus", "host")));
    expect(cfg.companionsDir).toBe(resolve(join(userHome, ".ramulus", "companions")));
    expect(cfg.runtimesDir).toBe(resolve(join(userHome, ".ramulus", "runtimes")));
    expect(cfg.modelsDir).toBe(resolve(join(userHome, ".ramulus", "models")));

    expect(cfg.spacesDir).toBe(resolve(join(userHome, "Ramulus")));
    expect(cfg.personalDir).toBe(resolve(join(userHome, "Ramulus", "Personal")));
    expect(cfg.worktreesDir).toBe(resolve(join(userHome, "Ramulus", "Worktrees")));
  });

  it("uses isolated Nightly Host identity, port and build metadata", () => {
    const buildSha = "a".repeat(40);
    const cfg = loadConfig(
      {
        RAMULUS_DISTRIBUTION: "nightly",
        RAMULUS_RELEASE_VERSION: "1.2.3-nightly.4",
        RAMULUS_BUILD_SHA: buildSha,
      },
      [],
    );

    expect(cfg.home).toBe(join(homedir(), ".ramulus-nightly"));
    expect(cfg.spacesDir).toBe(join(homedir(), ".ramulus-nightly", "spaces"));
    expect(cfg.port).toBe(24784);
    expect(cfg.hostName).toMatch(/^Ramulus Nightly · /);
    expect(cfg.distribution).toBe("nightly");
    expect(cfg.buildSha).toBe(buildSha);
  });

  it("keeps the Stable Host port unchanged", () => {
    expect(loadConfig({}, []).port).toBe(4317);
  });

  it("isolates Personal, companions and Worktrees under <RAMULUS_HOME> when RAMULUS_HOME is custom", () => {
    const customHome = resolve("/tmp/ramulus-custom-host-home");
    const cfg = loadConfig({ RAMULUS_HOME: customHome }, []);

    expect(cfg.home).toBe(customHome);
    expect(cfg.dataDir).toBe(join(customHome, "host"));
    expect(cfg.companionsDir).toBe(join(customHome, "companions"));
    expect(cfg.runtimesDir).toBe(join(customHome, "runtimes"));
    expect(cfg.modelsDir).toBe(join(customHome, "models"));
    expect(cfg.spacesDir).toBe(join(customHome, "spaces"));
    expect(cfg.personalDir).toBe(join(customHome, "spaces", "Personal"));
    expect(cfg.worktreesDir).toBe(join(customHome, "spaces", "Worktrees"));
  });

  it("supports explicit RAMULUS_SPACES_DIR and RAMULUS_PERSONAL_DIR overrides", () => {
    const customHome = resolve("/tmp/ramulus-custom-host-home");
    const customSpaces = resolve("/tmp/ramulus-custom-spaces");
    const customPersonal = resolve("/tmp/ramulus-custom-personal");

    const withSpaces = loadConfig({ RAMULUS_HOME: customHome, RAMULUS_SPACES_DIR: customSpaces }, []);
    expect(withSpaces.spacesDir).toBe(customSpaces);
    expect(withSpaces.personalDir).toBe(join(customSpaces, "Personal"));
    expect(withSpaces.companionsDir).toBe(join(customHome, "companions"));
    expect(withSpaces.worktreesDir).toBe(join(customSpaces, "Worktrees"));

    const withPersonal = loadConfig(
      { RAMULUS_HOME: customHome, RAMULUS_SPACES_DIR: customSpaces, RAMULUS_PERSONAL_DIR: customPersonal },
      [],
    );
    expect(withPersonal.personalDir).toBe(customPersonal);
    expect(withPersonal.companionsDir).toBe(join(customHome, "companions"));
    expect(withPersonal.worktreesDir).toBe(join(customSpaces, "Worktrees"));
  });

  it("derives missing optional directories cleanly in resolveHostConfig", () => {
    const dir = resolve("/tmp/ramulus-unit-home");
    const resolved = resolveHostConfig({
      home: dir,
      dataDir: join(dir, "host"),
      personalDir: join(dir, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Unit Host",
    });

    expect(resolved.spacesDir).toBe(join(dir, "spaces"));
    expect(resolved.companionsDir).toBe(join(dir, "companions"));
    expect(resolved.worktreesDir).toBe(join(dir, "spaces", "Worktrees"));
    expect(resolved.runtimesDir).toBe(join(dir, "runtimes"));
    expect(resolved.modelsDir).toBe(join(dir, "models"));
  });
});
