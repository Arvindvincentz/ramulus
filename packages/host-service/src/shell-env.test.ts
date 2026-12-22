import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fallbackToolchainPaths,
  mergePathLists,
  parseMarkedNullEnv,
  resolveSafeTempDir,
  resolveUserShellEnv,
  sanitizeTempDirEnv,
} from "./shell-env.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveUserShellEnv", () => {
  it("parses NUL-delimited environment ignoring shell banners outside markers", () => {
    const raw =
      "Welcome to zsh!\n__RAMULUS_ENV_START__\0PATH=/opt/homebrew/bin:/usr/bin\0HTTPS_PROXY=http://127.0.0.1:7890\0__RAMULUS_ENV_END__\0bye";
    expect(parseMarkedNullEnv(raw)).toEqual({
      PATH: "/opt/homebrew/bin:/usr/bin",
      HTTPS_PROXY: "http://127.0.0.1:7890",
    });
  });

  it("merges login-shell PATH and proxies without overwriting RAMULUS_* overrides", async () => {
    const base: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/test",
      SHELL: "/bin/zsh",
      RAMULUS_HOME: "/custom/home",
      RAMULUS_AGENT_CODEX_BIN: "/custom/codex",
    };
    const resolved = await resolveUserShellEnv(base, {
      platform: "darwin",
      probe: async () => ({
        PATH: "/opt/homebrew/bin:/Users/test/.local/bin:/usr/bin",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
        RAMULUS_HOME: "/should-not-overwrite",
        UNRELATED_SECRET: "ignore-me",
      }),
    });
    expect(resolved.PATH?.split(":").slice(0, 3)).toEqual(["/opt/homebrew/bin", "/Users/test/.local/bin", "/usr/bin"]);
    expect(resolved.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(resolved.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:3425");
    expect(resolved.RAMULUS_HOME).toBe("/custom/home");
    expect(resolved.RAMULUS_AGENT_CODEX_BIN).toBe("/custom/codex");
    expect(resolved.UNRELATED_SECRET).toBeUndefined();
  });

  it("falls back cleanly when shell probe fails or times out", async () => {
    let attempts = 0;
    const resolved = await resolveUserShellEnv(
      { PATH: "/usr/bin", HOME: "/Users/test", SHELL: "/bin/zsh" },
      {
        platform: "darwin",
        probe: async () => {
          attempts++;
          return null;
        },
      },
    );
    expect(attempts).toBe(2);
    expect(resolved.PATH?.includes("/usr/bin")).toBe(true);
  });

  it("deduplicates merged PATH segments preserving order", () => {
    expect(mergePathLists(["/a:/b", "/b:/c", "/a:/d"], ":")).toBe("/a:/b:/c:/d");
    expect(mergePathLists(["C:\\Windows\\System32;C:\\Tools\\", "c:\\tools;C:\\Bun\\bin"], ";", true)).toBe(
      "C:\\Windows\\System32;C:\\Tools\\;C:\\Bun\\bin",
    );
  });

  it("returns standard Windows toolchain directories plus RAMULUS_BUNDLED_RUNTIMES_DIR", () => {
    const paths = fallbackToolchainPaths("C:\\Users\\Alice", "win32", {
      USERPROFILE: "C:\\Users\\Alice",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
      RAMULUS_BUNDLED_RUNTIMES_DIR: "C:\\Program Files\\Ramulus\\resources\\runtimes\\bin",
    });
    expect(paths).toContain("C:\\Users\\Alice\\AppData\\Local\\Programs\\Git\\cmd");
    expect(paths).toContain("C:\\Program Files\\Git\\cmd");
    expect(paths).toContain("C:\\Users\\Alice\\.bun\\bin");
    expect(paths).toContain("C:\\Users\\Alice\\.local\\bin");
    expect(paths).toContain("C:\\Users\\Alice\\.cargo\\bin");
    expect(paths).toContain("C:\\Users\\Alice\\AppData\\Roaming\\npm");
    expect(paths).toContain("C:\\Users\\Alice\\AppData\\Local\\pnpm");
    expect(paths).toContain("C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WinGet\\Links");
    expect(paths).toContain("C:\\Program Files\\Ramulus\\resources\\runtimes\\bin");
  });

  it("enriches win32 PATH with existing fallback dirs and normalizes case-insensitive Path/PATH", async () => {
    const home = mkdtempSync(join(tmpdir(), "ramulus-win-env-"));
    tempDirs.push(home);
    const bunBin = join(home, ".bun", "bin");
    const npmBin = join(home, "AppData", "Roaming", "npm");
    const gitCmd = join(home, "AppData", "Local", "Programs", "Git", "cmd");
    const bundledBin = join(home, "bundled-runtimes", "bin");
    const existingWinDir = join(home, "Windows", "System32");
    for (const dir of [bunBin, npmBin, gitCmd, bundledBin, existingWinDir]) {
      mkdirSync(dir, { recursive: true });
    }

    const resolved = await resolveUserShellEnv(
      {
        Path: `${existingWinDir};${bunBin.toUpperCase()}`,
        USERPROFILE: home,
        LOCALAPPDATA: join(home, "AppData", "Local"),
        APPDATA: join(home, "AppData", "Roaming"),
        RAMULUS_BUNDLED_RUNTIMES_DIR: bundledBin,
      },
      { platform: "win32" },
    );

    expect(resolved.Path).toBeUndefined();
    const segments = (resolved.PATH ?? "").split(";");
    expect(segments[0]).toBe(existingWinDir);
    expect(segments).toContain(gitCmd);
    expect(segments).toContain(npmBin);
    expect(segments).toContain(bundledBin);
    // bunBin was already present (uppercase variant) so case-insensitive dedupe avoids duplicating it.
    expect(segments.filter((s) => s.toLowerCase() === bunBin.toLowerCase())).toHaveLength(1);
    // Non-existent fallback directories are excluded.
    expect(segments).not.toContain(join(home, ".cargo", "bin"));
  });

  it("caches shell-env under ~/.ramulus/cache/shell-env.json by default without creating ~/.cache/ramulus", async () => {
    if (process.platform === "win32") return;
    const home = mkdtempSync(join(tmpdir(), "ramulus-shell-cache-"));
    tempDirs.push(home);
    let probes = 0;

    const first = await resolveUserShellEnv(
      { HOME: home, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      {
        platform: "darwin",
        useCache: true,
        probe: async () => {
          probes += 1;
          return { PATH: "/opt/homebrew/bin:/usr/bin:/bin" };
        },
      },
    );
    expect(probes).toBe(1);
    expect(first.PATH).toContain("/opt/homebrew/bin");
    expect(existsSync(join(home, ".ramulus", "cache", "shell-env.json"))).toBe(true);
    expect(existsSync(join(home, ".cache", "ramulus"))).toBe(false);

    const second = await resolveUserShellEnv(
      { HOME: home, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      {
        platform: "darwin",
        useCache: true,
        probe: async () => {
          probes += 1;
          return { PATH: "/should-not-run" };
        },
      },
    );
    expect(probes).toBe(1);
    expect(second.PATH).toContain("/opt/homebrew/bin");

    const nightly = await resolveUserShellEnv(
      { HOME: home, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin", RAMULUS_RELEASE_VERSION: "1.2.3-nightly.4" },
      { platform: "darwin", useCache: true, probe: async () => ({ PATH: "/nightly/bin" }) },
    );
    expect(nightly.PATH).toContain("/nightly/bin");
    expect(existsSync(join(home, ".ramulus-nightly", "cache", "shell-env.json"))).toBe(true);
  });

  it("strips or repairs deleted TMPDIR/TMP/TEMP directories in sanitizeTempDirEnv and resolveUserShellEnv", async () => {
    if (process.platform === "win32") return;
    const validDir = mkdtempSync(join(tmpdir(), "ramulus-valid-tmp-"));
    tempDirs.push(validDir);
    const missingDir = join(validDir, "deleted-subdir");

    const sanitized = sanitizeTempDirEnv(
      { TMPDIR: missingDir, TMP: missingDir, TEMP: validDir, PATH: "/usr/bin" },
      { TMPDIR: validDir },
      "darwin",
    );
    expect(sanitized.TMPDIR).toBe(validDir);
    expect(sanitized.TMP).toBeUndefined();
    expect(sanitized.TEMP).toBe(validDir);

    const stripped = sanitizeTempDirEnv({ TMPDIR: missingDir, PATH: "/usr/bin" }, null, "darwin");
    expect(stripped.TMPDIR).toBeUndefined();

    const safe = resolveSafeTempDir({ TMPDIR: missingDir, TMP: missingDir, TEMP: missingDir }, "darwin");
    expect(existsSync(safe)).toBe(true);

    const skipped = await resolveUserShellEnv(
      { RAMULUS_SKIP_SHELL_ENV: "1", TMPDIR: missingDir, PATH: "/usr/bin" },
      { platform: "darwin" },
    );
    expect(skipped.TMPDIR).toBeUndefined();
  });
});
