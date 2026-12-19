import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLaunchOpenArgs,
  confirmLocalPreview,
  DEFAULT_LOCAL_HOST_NAME,
  DEFAULT_LOCAL_HOST_PORT,
  inheritLiveCredentialsIfNeeded,
  LIVE_CREDENTIALS_FILENAME,
  launchLocalMacApp,
  PRODUCTION_HOST_PORT,
  parseLaunchLocalArgs,
  resolveLaunchLocalConfig,
  sanitizeOpenArgvForDisplay,
} from "../../scripts/launch-local.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("launch-local macOS LaunchServices dev launcher", () => {
  it("parses space-separated and equals-style CLI flags cleanly and rejects unknown flags", () => {
    expect(
      parseLaunchLocalArgs([
        "--",
        "--home",
        "/tmp/isolated-ramulus",
        "--port=15432",
        "--name",
        "Live Verification",
        "--app=/tmp/build/Ramulus.app",
        "--inherit-live-creds",
        "--dry-run",
      ]),
    ).toEqual({
      home: "/tmp/isolated-ramulus",
      port: "15432",
      name: "Live Verification",
      app: "/tmp/build/Ramulus.app",
      inheritLiveCreds: true,
      dryRun: true,
    });

    expect(() => parseLaunchLocalArgs(["--unknown-flag"])).toThrow("Unknown argument: --unknown-flag");
    expect(() => parseLaunchLocalArgs(["--port"])).toThrow("Missing value for --port");
    expect(() => parseLaunchLocalArgs(["--home", "--dry-run"])).toThrow("Missing value for --home");
  });

  it("resolves isolated defaults (never ~/.ramulus or port 4317) and honors RAMULUS_DESKTOP_BUNDLE_OUT", () => {
    const fakeUserHome = "/Users/example-dev";
    const fakeTempDir = "/tmp/ramulus-tests";
    const fakeDesktopDir = "/repo/apps/desktop";

    const defaults = resolveLaunchLocalConfig(
      {},
      {
        env: {},
        platform: "darwin",
        arch: "arm64",
        userHome: fakeUserHome,
        tempDir: fakeTempDir,
        desktopDir: fakeDesktopDir,
      },
    );

    expect(defaults).toEqual({
      home: resolve(fakeTempDir, "ramulus-local-dev"),
      port: DEFAULT_LOCAL_HOST_PORT,
      hostUrl: `http://127.0.0.1:${DEFAULT_LOCAL_HOST_PORT}`,
      hostName: DEFAULT_LOCAL_HOST_NAME,
      appPath: resolve(fakeDesktopDir, "dist/mac-arm64/Ramulus.app"),
      inheritLiveCreds: false,
      dryRun: false,
    });
    expect(defaults.home).not.toBe(resolve(fakeUserHome, ".ramulus"));
    expect(defaults.port).not.toBe(PRODUCTION_HOST_PORT);

    const withBundleOutDir = resolveLaunchLocalConfig(
      {},
      {
        env: { RAMULUS_DESKTOP_BUNDLE_OUT: "/opt/ramulus-out" },
        platform: "darwin",
        arch: "arm64",
        userHome: fakeUserHome,
        tempDir: fakeTempDir,
        desktopDir: fakeDesktopDir,
      },
    );
    expect(withBundleOutDir.appPath).toBe(resolve("/opt/ramulus-out/Ramulus.app"));

    const withBundleOutApp = resolveLaunchLocalConfig(
      {},
      {
        env: { RAMULUS_DESKTOP_BUNDLE_OUT: "/opt/ramulus-out/CustomRamulus.app" },
        platform: "darwin",
        arch: "arm64",
        userHome: fakeUserHome,
        tempDir: fakeTempDir,
        desktopDir: fakeDesktopDir,
      },
    );
    expect(withBundleOutApp.appPath).toBe(resolve("/opt/ramulus-out/CustomRamulus.app"));
  });

  it("rejects production ~/.ramulus home, production port 4317, invalid ports, and control characters", () => {
    const ctx = {
      env: {},
      platform: "darwin" as const,
      arch: "arm64",
      userHome: "/Users/example-dev",
      tempDir: "/tmp/ramulus-tests",
      desktopDir: "/repo/apps/desktop",
    };

    expect(() => resolveLaunchLocalConfig({ home: "/Users/example-dev/.ramulus" }, ctx)).toThrow(
      "Refusing to target production RAMULUS_HOME",
    );
    expect(() => resolveLaunchLocalConfig({ home: "~/.ramulus" }, ctx)).toThrow(
      "Refusing to target production RAMULUS_HOME",
    );
    expect(() => resolveLaunchLocalConfig({ home: "/Users/example-dev/.ramulus/nested" }, ctx)).toThrow(
      "Refusing to target production RAMULUS_HOME",
    );
    expect(() => resolveLaunchLocalConfig({ port: PRODUCTION_HOST_PORT }, ctx)).toThrow(
      `Refusing to use production Host port ${PRODUCTION_HOST_PORT}`,
    );
    expect(() => resolveLaunchLocalConfig({ port: "not-a-port" }, ctx)).toThrow("Invalid --port");
    expect(() => resolveLaunchLocalConfig({ port: 80 }, ctx)).toThrow("Invalid --port");
    expect(() => resolveLaunchLocalConfig({ name: "Bad\nName" }, ctx)).toThrow(
      "--name must not contain control or newline characters",
    );
  });

  it("rejects linked production homes and linked Host data before launching", () => {
    const userHome = makeTempDir("ramulus-preview-links-");
    const prod = join(userHome, ".ramulus");
    const alias = join(userHome, "alias");
    const preview = join(userHome, "preview");
    mkdirSync(prod);
    mkdirSync(preview);
    symlinkSync(prod, alias, "junction");
    symlinkSync(prod, join(preview, "host"), "junction");
    expect(() => resolveLaunchLocalConfig({ home: join(alias, "new") }, { userHome })).toThrow("production");
    expect(() => resolveLaunchLocalConfig({ home: preview }, { userHome })).toThrow("linked host");
    expect(existsSync(join(prod, "new"))).toBe(false);
  });

  it("distinguishes driver readiness from Host authentication and macOS consent", async () => {
    const permissions = { accessibility: true, screenRecording: false };
    await expect(
      confirmLocalPreview(
        async () => ({ connected: true, ready: false, status: "permissions-required", permissions }),
        0,
      ),
    ).resolves.toContain("Review Screen Recording in System Settings");
    await expect(
      confirmLocalPreview(
        async () => ({
          connected: true,
          ready: true,
          status: "ready",
          permissions: { accessibility: true, screenRecording: true },
        }),
        0,
      ),
    ).resolves.toContain("Computer ready");
    await expect(
      confirmLocalPreview(async () => ({ connected: true, ready: true, status: "ready" }), 0),
    ).resolves.toContain("could not be confirmed");
    await expect(confirmLocalPreview(async () => null, 0)).rejects.toThrow("Could not confirm");
    await expect(
      confirmLocalPreview(async () => ({ connected: false, ready: false, status: "unavailable" }), 0),
    ).rejects.toThrow("unavailable");
  });

  it("builds exact macOS LaunchServices `open -n --env ...` argv and redacts sensitive env keys for display", () => {
    const config = resolveLaunchLocalConfig(
      {
        home: "/tmp/iso-home",
        port: 15517,
        name: "QA Mac",
        app: "/tmp/dist/Ramulus.app",
      },
      {
        env: {},
        platform: "darwin",
        arch: "arm64",
        userHome: "/Users/example-dev",
        tempDir: "/tmp",
        desktopDir: "/repo/apps/desktop",
      },
    );

    const openArgs = buildLaunchOpenArgs(config);
    expect(openArgs).toEqual([
      "-n",
      "--env",
      `RAMULUS_HOME=${resolve("/tmp/iso-home")}`,
      "--env",
      "RAMULUS_HOST_PORT=15517",
      "--env",
      "RAMULUS_HOST_URL=http://127.0.0.1:15517",
      "--env",
      "RAMULUS_HOST_NAME=QA Mac",
      "--env",
      "RAMULUS_LOCAL_PREVIEW=1",
      "--env",
      "RAMULUS_HOST_LISTEN=127.0.0.1",
      "--env",
      "RAMULUS_VAULT_FILE_ONLY=1",
      "--env",
      "RAMULUS_SKIP_SHELL_ENV=1",
      "--env",
      `TMPDIR=${join(config.home, "tmp")}`,
      resolve("/tmp/dist/Ramulus.app"),
    ]);
    expect(buildLaunchOpenArgs(config, { RAMULUS_SUPERVISOR_WATCH_PARENT_PID: "0" })).toContain(
      "RAMULUS_SUPERVISOR_WATCH_PARENT_PID=0",
    );
    expect(buildLaunchOpenArgs(config, { RAMULUS_SUPERVISOR_WATCH_PARENT_PID: "12345" })).toEqual(openArgs);

    expect(
      sanitizeOpenArgvForDisplay(["-n", "--env", "RAMULUS_HOME=/tmp/iso", "--env", "OPENAI_API_KEY=sk-secret-123"]),
    ).toEqual(["-n", "--env", "RAMULUS_HOME=/tmp/iso", "--env", "OPENAI_API_KEY=<redacted>"]);
  });

  it("verifies appPath exists before launching and invokes `open` via injected runner without a shell", () => {
    const root = makeTempDir("ramulus-launch-local-");
    const fakeUserHome = join(root, "user");
    const isolatedHome = join(root, "isolated-home");
    const missingApp = join(root, "missing", "Ramulus.app");
    const fakeApp = join(root, "dist", "Ramulus.app");
    mkdirSync(fakeApp, { recursive: true });

    const execOpen = vi.fn();
    const logs: string[] = [];

    // Missing app bundle fails before invoking open.
    expect(() =>
      launchLocalMacApp({
        platform: "darwin",
        userHome: fakeUserHome,
        home: isolatedHome,
        app: missingApp,
        execOpen,
        log: (line) => logs.push(line),
      }),
    ).toThrow("Local Ramulus.app bundle not found");
    expect(execOpen).not.toHaveBeenCalled();

    // Dry-run never invokes open and never creates directories.
    const dry = launchLocalMacApp({
      platform: "darwin",
      userHome: fakeUserHome,
      home: isolatedHome,
      app: missingApp,
      dryRun: true,
      execOpen,
      log: (line) => logs.push(line),
    });
    expect(dry.launched).toBe(false);
    expect(dry.appExists).toBe(false);
    expect(existsSync(isolatedHome)).toBe(false);
    expect(execOpen).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes("dry-run open argv:"))).toBe(true);

    // Real launch path creates isolated home and passes exact argv to execOpen.
    const res = launchLocalMacApp({
      platform: "darwin",
      userHome: fakeUserHome,
      home: isolatedHome,
      port: 14999,
      name: "Isolated QA",
      app: fakeApp,
      execOpen,
      log: (line) => logs.push(line),
    });
    expect(res.launched).toBe(true);
    expect(res.appExists).toBe(true);
    expect(existsSync(isolatedHome)).toBe(true);
    expect(execOpen).toHaveBeenCalledTimes(1);
    expect(execOpen).toHaveBeenCalledWith(buildLaunchOpenArgs(res.config));
    expect(existsSync(join(isolatedHome, "tmp"))).toBe(true);
  });

  it("securely inherits live credentials with 0600 permissions without overwriting existing creds or leaking secrets", () => {
    const root = makeTempDir("ramulus-launch-creds-");
    const fakeSourceHome = join(root, "prod-ramulus");
    const isolatedHome = join(root, "iso-ramulus");
    const fakeApp = join(root, "Ramulus.app");
    mkdirSync(join(fakeSourceHome, "host"), { recursive: true });
    mkdirSync(fakeApp, { recursive: true });

    const secretPayload = JSON.stringify({ gemini: { apiKey: "AIza-SUPER-SECRET-TEST-KEY" } });
    writeFileSync(join(fakeSourceHome, "host", LIVE_CREDENTIALS_FILENAME), secretPayload, { mode: 0o600 });

    const logs: string[] = [];
    const execOpen = vi.fn();

    // Dry-run does not copy credentials and never prints secret content.
    const dry = launchLocalMacApp({
      platform: "darwin",
      userHome: join(root, "user"),
      sourceHome: fakeSourceHome,
      home: isolatedHome,
      app: fakeApp,
      inheritLiveCreds: true,
      dryRun: true,
      execOpen,
      log: (line) => logs.push(line),
    });
    expect(dry.credsResult?.status).toBe("skipped_dry_run");
    expect(existsSync(join(isolatedHome, "host", LIVE_CREDENTIALS_FILENAME))).toBe(false);
    expect(logs.join("\n")).not.toContain("AIza-SUPER-SECRET-TEST-KEY");

    // Non-dry-run copies credentials with mode 0600 and never logs secret content.
    const first = launchLocalMacApp({
      platform: "darwin",
      userHome: join(root, "user"),
      sourceHome: fakeSourceHome,
      home: isolatedHome,
      app: fakeApp,
      inheritLiveCreds: true,
      execOpen,
      log: (line) => logs.push(line),
    });
    const destCreds = join(isolatedHome, "host", LIVE_CREDENTIALS_FILENAME);
    expect(first.credsResult).toEqual({ status: "copied", destPath: destCreds });
    expect(readFileSync(destCreds, "utf8")).toBe(secretPayload);
    // The macOS launcher is simulated on Windows, where stat cannot report POSIX group and other bits.
    if (process.platform !== "win32") expect(statSync(destCreds).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).not.toContain("AIza-SUPER-SECRET-TEST-KEY");

    // Subsequent call preserves existing isolated credentials without overwriting.
    const customIsolatedPayload = JSON.stringify({ openai: { apiKey: "sk-isolated-only" } });
    writeFileSync(destCreds, customIsolatedPayload, { mode: 0o600 });
    const second = inheritLiveCredentialsIfNeeded({
      sourceHome: fakeSourceHome,
      isolatedHome,
    });
    expect(second.status).toBe("already_exists");
    expect(readFileSync(destCreds, "utf8")).toBe(customIsolatedPayload);

    // Missing source credentials file is handled cleanly without throwing.
    const missingSource = inheritLiveCredentialsIfNeeded({
      sourceHome: join(root, "empty-source"),
      isolatedHome: join(root, "fresh-iso"),
    });
    expect(missingSource.status).toBe("source_missing");
  });
});
