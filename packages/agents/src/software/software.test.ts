import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { opencodeConfig } from "../acp.ts";
import { additionalAcpAgents } from "../acp-agents.ts";
import { redact, registerSecretRedactor } from "../internal/json.ts";
import { formatPromptText } from "../internal/mentions.ts";
import { readClaudeSettingsEnv, readCodexConfigGateway } from "../internal/native-gateways.ts";
import { probeCli } from "../internal/probe.ts";
import { findAgentBinary } from "../internal/process.ts";
import { getNativeSyncSpec, NATIVE_SYNC_PATH_ENV_VARS, NATIVE_SYNC_SPECS } from "../native-sync-spec.ts";
import { AGENT_MANIFESTS, getAgentManifest } from "../registry.ts";
import {
  createNpmCacheByteMonitor,
  parseCliProgressLine,
  resolveNpmPackageDownloadBytes,
  type SoftwareProgressUpdate,
} from "./progress.ts";
import { detectInstalledVersionFromPath, detectInstallProvenance, inspectNativeEnvironment } from "./provenance.ts";
import {
  checkLatestAgentVersion,
  describeUpdateStrategy,
  detectToolchains,
  preferredGlobalNodeManager,
  resolveSoftwareCapabilities,
  strategyLabel,
} from "./recipes.ts";
import { resolveInstallerShell, resolveStreamingSpawn, runNativeInstall, runNativeUpdate } from "./runner.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-software-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("agent manifest, provenance, redaction and mentions", () => {
  it("declares complete manifests for all built-in external agents without exposing disconnected built-in ramulus", () => {
    expect(AGENT_MANIFESTS).toHaveLength(21);
    expect(getAgentManifest("codex")?.profile.envVar).toBe("CODEX_HOME");
    expect(getAgentManifest("claude")?.profile.envVar).toBe("CLAUDE_CONFIG_DIR");
    expect(getAgentManifest("gemini")?.profile.envVar).toBe("GEMINI_CLI_HOME");
    expect(getAgentManifest("grok")?.profile.envVar).toBe("GROK_HOME");
    expect(getAgentManifest("cursor")).toBeUndefined();
    expect(getAgentManifest("pi")?.profile.envVar).toBe("PI_CODING_AGENT_DIR");
    expect(getAgentManifest("ramulus")).toBeUndefined();
    // Ensure auth files are always excluded from isolated profile base config clones
    for (const entry of AGENT_MANIFESTS) {
      if (entry.profile.supported) {
        expect(entry.profile.cloneExclude.length).toBeGreaterThan(0);
      }
    }
  });

  it("detects wrapper-script npm provenance, native self-managed provenance, and custom overrides", async () => {
    const dir = await makeTempDir();
    // 1. Shell wrapper pointing to node_modules/@google/gemini-cli
    const npmPkg = join(dir, "lib", "node_modules", "@google", "gemini-cli", "bundle");
    await mkdir(npmPkg, { recursive: true });
    const bundle = join(npmPkg, "gemini.js");
    await writeFile(bundle, "// bundle\n", { mode: 0o700 });
    const wrapper = join(dir, "gemini");
    await writeFile(wrapper, `#!/bin/sh\nexec node "${bundle}" "$@"\n`, { mode: 0o700 });

    const prov = await detectInstallProvenance("gemini", wrapper);
    expect(prov).toMatchObject({
      kind: "package_manager",
      manager: "npm",
      packageName: "@google/gemini-cli",
    });

    // 2. Native standalone directory (~/.codex/packages/standalone)
    const standalone = join(dir, ".codex", "packages", "standalone");
    await mkdir(standalone, { recursive: true });
    const codexBin = join(standalone, "codex");
    await writeFile(codexBin, "#!/bin/sh\n", { mode: 0o700 });
    const link = join(dir, "codex-link");
    await symlink(codexBin, link);
    const codexProv = await detectInstallProvenance("codex", link);
    expect(codexProv.kind).toBe("native_self_managed");

    // 3. Explicit custom override
    const overrideProv = await detectInstallProvenance("codex", codexBin, {
      source: "override",
      env: { RAMULUS_AGENT_CODEX_BIN: codexBin },
    });
    expect(overrideProv).toMatchObject({ kind: "custom_override", envVar: "RAMULUS_AGENT_CODEX_BIN" });
  });

  it("inspects native environment without exposing secret values", async () => {
    const home = await makeTempDir();
    await mkdir(join(home, ".claude", "skills", "demo-skill"), { recursive: true });
    await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }));
    await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { fs: {}, git: {} } }));

    const envInfo = await inspectNativeEnvironment("claude", {
      HOME: home,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3425/v1",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    expect(envInfo.detectedGateway).toContain("Magpie");
    expect(envInfo.detectedCloudAuth).toBe("Amazon Bedrock");
    expect(envInfo.nativeMcpCount).toBe(2);
    expect(envInfo.nativeSkillCount).toBe(1);
    expect(envInfo.configFiles.every((f) => f.exists)).toBe(true);
  });

  it("computes provenance-aware software capabilities and update strategy labels", () => {
    const toolchains = {
      brew: "/opt/homebrew/bin/brew",
      pnpm: null,
      npm: "/usr/bin/npm",
      bun: null,
      yarn: null,
      bash: "/bin/bash",
    };
    const hb = resolveSoftwareCapabilities(
      "codex",
      { kind: "homebrew", formula: "codex", isCask: true, label: "Homebrew Cask (codex)" },
      toolchains,
      false,
    );
    expect(hb.canUpdate).toBe(true);
    expect(hb.canUninstall).toBe(true);
    expect(hb.updateStrategyLabel).toBe("brew upgrade --cask codex");

    const nativeClaude = describeUpdateStrategy(getAgentManifest("claude")!, {
      kind: "native_self_managed",
      root: "/home/u/.local/share/claude/versions",
      label: "Official native install",
    });
    expect(nativeClaude).toBe("claude update");
  });

  it("redacts standard API tokens and dynamically registered Vault secrets", () => {
    const fakeSecret = "my-ultra-secret-vault-value-987654321";
    const unregister = registerSecretRedactor(() => [fakeSecret]);
    try {
      const text = `Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig sk-ant-api03-abcdef1234567890 ${fakeSecret}`;
      const cleaned = redact(text);
      expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(cleaned).not.toContain("sk-ant-api03-abcdef1234567890");
      expect(cleaned).not.toContain(fakeSecret);
    } finally {
      unregister();
    }
  });

  it("formats missing @mentions without duplicating paths already present in text", () => {
    expect(
      formatPromptText({
        text: "Review src/app.ts please",
        mentions: [
          { kind: "file", ref: "src/app.ts", label: "app.ts" },
          { kind: "file", ref: "src/my file.ts", label: "my file.ts" },
        ],
      }),
    ).toBe('@"src/my file.ts"\n\nReview src/app.ts please');
  });

  it("detects local npm project wrappers distinctly from global npm prefixes", async () => {
    const dir = await makeTempDir();
    // Local project wrapper like ~/.local/share/gemini-cli/node_modules/@google/gemini-cli/bundle/gemini.js
    const localProject = join(dir, ".local", "share", "gemini-cli");
    const localBundle = join(localProject, "node_modules", "@google", "gemini-cli", "bundle", "gemini.js");
    await mkdir(join(localProject, "node_modules", "@google", "gemini-cli", "bundle"), { recursive: true });
    await writeFile(
      join(localProject, "package.json"),
      JSON.stringify({ dependencies: { "@google/gemini-cli": "^0.65.0" } }),
    );
    await writeFile(localBundle, "// gemini\n", { mode: 0o700 });
    const wrapper = join(dir, "gemini");
    await writeFile(wrapper, `#!/bin/sh\nexec node "${localBundle}" "$@"\n`, { mode: 0o700 });

    const localProv = await detectInstallProvenance("gemini", wrapper);
    expect(localProv).toMatchObject({
      kind: "package_manager",
      manager: "npm",
      packageName: "@google/gemini-cli",
      scope: "local",
    });
    expect(localProv.kind === "package_manager" ? localProv.prefix : null).toContain("gemini-cli");

    // Global custom prefix like /opt/toolchains/lib/node_modules/cline/bin/cline
    const globalPrefix = join(dir, "toolchains");
    const clineBin = join(globalPrefix, "lib", "node_modules", "cline", "bin", "cline");
    await mkdir(join(globalPrefix, "lib", "node_modules", "cline", "bin"), { recursive: true });
    await writeFile(clineBin, "#!/bin/sh\n", { mode: 0o700 });
    const globalProv = await detectInstallProvenance("cline", clineBin);
    expect(globalProv).toMatchObject({
      kind: "package_manager",
      manager: "npm",
      packageName: "cline",
      scope: "global",
    });
    expect(globalProv.kind === "package_manager" ? globalProv.prefix : null).toContain("toolchains");
  });

  it("parses curl meters, byte pairs, speeds, percentages, and pnpm progress lines", () => {
    const pair = parseCliProgressLine("\u001b[2KDownloading 18.4 MB / 45.2 MB (41%) 3.2 MB/s");
    expect(pair).toMatchObject({
      phase: "downloading",
      progress: 41,
      downloadedBytes: Math.round(18.4 * 1024 * 1024),
      totalBytes: Math.round(45.2 * 1024 * 1024),
      bytesPerSecond: Math.round(3.2 * 1024 * 1024),
    });

    const hash = parseCliProgressLine("############################## 64.8%");
    expect(hash).toEqual({ phase: "downloading", progress: 65 });

    const curlRow = parseCliProgressLine(
      " 45 48.0M   45 21.6M    0     0  4.2M      0  0:00:11  0:00:05  0:00:06 5.1M",
    );
    expect(curlRow).toMatchObject({
      phase: "downloading",
      progress: 45,
      downloadedBytes: Math.round(21.6 * 1024 * 1024),
      totalBytes: Math.round(48.0 * 1024 * 1024),
      bytesPerSecond: Math.round(5.1 * 1024 * 1024),
    });

    const pnpm = parseCliProgressLine("Progress: resolved 40, reused 10, downloaded 20, added 10");
    expect(pnpm).toMatchObject({ phase: "downloading" });
    expect(pnpm?.progress).toBeGreaterThan(0);
  });

  it.each([
    ["darwin", "/Users/Example User/.kimi-code/bin/kimi"],
    ["linux", "/home/example/.kimi-code/bin/kimi"],
    ["win32", "C:\\Users\\Example User\\.kimi-code\\bin\\kimi.exe"],
  ] as const)("requests a noninteractive Kimi upgrade on %s", (platform, binary) => {
    const args = getAgentManifest("kimi")!.installer!.selfUpdateArgs!;
    expect(resolveStreamingSpawn(binary, args, {}, platform)).toEqual({
      binary,
      args: ["upgrade", "--yes"],
      windowsVerbatimArguments: false,
    });
  });

  it("checks the release channel that will perform the upgrade", async () => {
    const request = vi.spyOn(globalThis, "fetch");
    try {
      const native = { kind: "native_self_managed", root: "/bin", label: "Native" } as const;
      const npm = {
        kind: "package_manager",
        manager: "npm",
        packageName: "@moonshot-ai/kimi-code",
        prefix: null,
        scope: "global",
        label: "npm",
      } as const;
      const brew = { kind: "homebrew", formula: "codex", isCask: true, label: "Homebrew" } as const;
      request.mockResolvedValueOnce(Response.json({ version: "2.10.2" }));
      expect(await checkLatestAgentVersion("kimi", { env: {}, provenance: native })).toBe("2.10.2");
      expect(request.mock.calls[0]?.[0]).toBe("https://code.kimi.com/kimi-code/latest.json");
      request.mockResolvedValueOnce(Response.json({ version: "2.10.3" }));
      expect(await checkLatestAgentVersion("kimi", { env: {}, provenance: npm })).toBe("2.10.3");
      expect(request.mock.calls[1]?.[0]).toBe("https://registry.npmjs.org/%40moonshot-ai%2Fkimi-code/latest");
      request.mockResolvedValueOnce(Response.json({ version: "0.179.0" }));
      expect(await checkLatestAgentVersion("codex", { env: {}, provenance: brew })).toBe("0.179.0");
      expect(request.mock.calls[2]?.[0]).toBe("https://formulae.brew.sh/api/cask/codex.json");

      // An unavailable channel cannot be verified by borrowing another channel's target.
      request.mockImplementation(async () => Response.json({ version: "invalid" }));
      expect(await checkLatestAgentVersion("kimi", { env: {}, provenance: native })).toBeNull();
      expect(await checkLatestAgentVersion("kimi", { env: {}, provenance: npm })).toBeNull();
      expect(await checkLatestAgentVersion("codex", { env: {}, provenance: brew })).toBeNull();
      expect(request).toHaveBeenCalledTimes(6);
    } finally {
      request.mockRestore();
    }
  });

  it("runs native self-update even when latestVersion is supplied and streams CR progress updates", async () => {
    const dir = await makeTempDir();
    const argsLog = join(dir, "args.txt");
    const fakeCodex = join(dir, "codex");
    await writeFile(
      fakeCodex,
      `#!/bin/sh
echo "$@" > "${argsLog}"
printf 'Downloading 10.0 MB / 20.0 MB 2.5 MB/s\\r' >&2
sleep 0.15
printf 'Downloading 20.0 MB / 20.0 MB 5.0 MB/s\\n' >&2
`,
      { mode: 0o700 },
    );
    const updates: SoftwareProgressUpdate[] = [];
    await runNativeUpdate(
      "codex",
      fakeCodex,
      { kind: "native_self_managed", root: dir, label: "Native standalone install (~/.codex)" },
      {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
        version: "0.173.0",
        signal: AbortSignal.timeout(10_000),
        callbacks: { onProgress: (u) => updates.push(u) },
      },
    );
    expect((await readFile(argsLog, "utf8")).trim()).toBe("update");
    expect(updates.some((u) => u.progress === 50 && u.totalBytes === 20 * 1024 * 1024)).toBe(true);
    expect(updates.some((u) => u.progress === 100 && u.downloadedBytes === 20 * 1024 * 1024)).toBe(true);
  });

  it("passes --prefix without -g for local npm wrapper updates and -g --prefix for global prefix updates", async () => {
    const dir = await makeTempDir();
    const binDir = join(dir, "bin");
    const localProj = join(dir, "local-gemini");
    const globalPrefix = join(dir, "global-tools");
    await mkdir(binDir, { recursive: true });
    await mkdir(localProj, { recursive: true });
    await mkdir(globalPrefix, { recursive: true });
    const argsLog = join(dir, "npm-args.log");
    const fakeNpm = join(binDir, "npm");
    await writeFile(
      fakeNpm,
      `#!/bin/sh
echo "$*" >> "${argsLog}"
exit 0
`,
      { mode: 0o700 },
    );

    const env = {
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: dir,
      TMPDIR: dir,
      npm_config_registry: "https://127.0.0.1:1",
    };
    await runNativeUpdate(
      "gemini",
      join(dir, "gemini"),
      {
        kind: "package_manager",
        manager: "npm",
        packageName: "@google/gemini-cli",
        prefix: localProj,
        scope: "local",
        label: "npm isolated directory (@google/gemini-cli)",
      },
      { env, version: "0.72.0", signal: AbortSignal.timeout(10_000) },
    );

    await runNativeUpdate(
      "cline",
      join(dir, "cline"),
      {
        kind: "package_manager",
        manager: "npm",
        packageName: "cline",
        prefix: globalPrefix,
        scope: "global",
        label: "npm global (cline)",
      },
      { env, version: "3.0.77", signal: AbortSignal.timeout(10_000) },
    );

    const lines = (await readFile(argsLog, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toContain(" -g ");
    expect(lines[0]).toContain(`--prefix ${localProj}`);
    expect(lines[0]).toContain("@google/gemini-cli@0.72.0");
    expect(lines[1]).toContain("-g");
    expect(lines[1]).toContain(`--prefix ${globalPrefix}`);
    expect(lines[1]).toContain("cline@3.0.77");
  });

  it("accurately probes grok, copilot, omp, deepseek-harness, agy, and hanging qoder status", async () => {
    const home = await makeTempDir();
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" };

    const probeFor = (id: string) => {
      const cfg = additionalAcpAgents.find((a) => a.id === id);
      if (!cfg?.probeLogin) throw new Error(`Missing probeLogin for ${id}`);
      return cfg.probeLogin;
    };

    // 1. Grok Build: empty `~/.grok` is needs-login; auth.json OAuth and config.toml Magpie gateway report ready
    const probeGrok = probeFor("grok");
    expect((await probeGrok("grok", env)).state).toBe("needs-login");
    await mkdir(join(home, ".grok"), { recursive: true });
    await writeFile(
      join(home, ".grok", "auth.json"),
      JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "tok_test", email: "dev@grok.test" } }),
    );
    const grokRep = await probeGrok("grok", env);
    expect(grokRep.state).toBe("ready");
    expect(grokRep.auth?.accounts[0]?.email).toBe("dev@grok.test");

    // Grok Build with isolated GROK_HOME + Magpie custom models in config.toml
    const magpieGrokHome = join(home, "grok-magpie");
    await mkdir(magpieGrokHome, { recursive: true });
    await writeFile(
      join(magpieGrokHome, "config.toml"),
      '[model."magpie/codex/gpt-6-luna"]\nbase_url = "http://127.0.0.1:3425/v1"\n',
    );
    const grokMagpieRep = await probeGrok("grok", { ...env, GROK_HOME: magpieGrokHome });
    expect(grokMagpieRep.state).toBe("ready");
    expect(grokMagpieRep.auth?.accounts[0]?.provider).toBe("magpie");

    // 2. Copilot: custom BYOK provider in `~/.copilot/providers.json`
    const probeCopilot = probeFor("copilot");
    expect((await probeCopilot("copilot", env)).state).toBe("needs-login");
    await mkdir(join(home, ".copilot"), { recursive: true });
    await writeFile(
      join(home, ".copilot", "providers.json"),
      JSON.stringify({ providers: [{ id: "magpie", type: "openai", baseUrl: "http://127.0.0.1:3425/v1" }] }),
    );
    const copilotRep = await probeCopilot("copilot", env);
    expect(copilotRep.state).toBe("ready");
    expect(copilotRep.auth?.accounts[0]?.provider).toBe("magpie");

    // 3. Oh My Pi: non-secret `~/.omp/agent/models.yml` alone stays needs-login; `auth.json` reports ready
    const probeOmp = probeFor("omp");
    expect((await probeOmp("omp", env)).state).toBe("needs-login");
    await mkdir(join(home, ".omp", "agent"), { recursive: true });
    await writeFile(
      join(home, ".omp", "agent", "models.yml"),
      "providers:\n  magpie:\n    baseUrl: http://127.0.0.1:3425/v1\n",
    );
    expect((await probeOmp("omp", env)).state).toBe("needs-login");
    await writeFile(join(home, ".omp", "agent", "auth.json"), JSON.stringify({ magpie: { apiKey: "mp_test_key" } }));
    const ompRep = await probeOmp("omp", env);
    expect(ompRep.state).toBe("ready");
    expect(ompRep.auth?.accounts[0]?.provider).toBe("magpie");

    // 4. DeepSeek Harness: `~/.dsh/.credentials.yaml` + `~/.dsh/settings.yaml`
    const probeDsh = probeFor("deepseek-harness");
    expect((await probeDsh("dsh", env)).state).toBe("needs-login");
    await mkdir(join(home, ".dsh"), { recursive: true });
    await writeFile(join(home, ".dsh", ".credentials.yaml"), "version: 1\nrefs:\n  MAGPIE_GATEWAY_KEY: test\n");
    await writeFile(
      join(home, ".dsh", "settings.yaml"),
      "providers:\n  magpie:\n    baseURL: http://127.0.0.1:3425/v1\n",
    );
    const dshRep = await probeDsh("dsh", env);
    expect(dshRep.state).toBe("ready");
    expect(dshRep.auth?.accounts[0]?.provider).toBe("magpie");

    // 5. Antigravity: `~/.gemini/antigravity-cli/antigravity-oauth-token`
    const probeAgy = probeFor("agy");
    expect((await probeAgy("agy", env)).state).toBe("needs-login");
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "opaque-token-payload");
    const agyRep = await probeAgy("agy", env);
    expect(agyRep.state).toBe("ready");

    // 6. Qoder: snake_case `logged_in: true` even if CLI hangs after printing JSON
    const fakeQoder = join(home, "qodercli");
    await writeFile(
      fakeQoder,
      `#!/bin/sh
printf '{"logged_in":true,"email":"q@qoder.test","username":"Q","user_type":"personal_standard"}\n'
exec sleep 30
`,
      { mode: 0o700 },
    );
    const probeQoder = probeFor("qoder");
    const t0 = Date.now();
    const qoderRep = await probeQoder(fakeQoder, env);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(qoderRep.state).toBe("ready");
    expect(qoderRep.auth?.accounts[0]?.email).toBe("q@qoder.test");

    // 7. Grok Build: expired auth.json token reports needs-login with expired status
    const expiredGrokHome = join(home, "grok-expired");
    await mkdir(expiredGrokHome, { recursive: true });
    await writeFile(
      join(expiredGrokHome, "auth.json"),
      JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "tok_old", expires_at: 1_000_000 } }),
    );
    const grokExpired = await probeGrok("grok", { ...env, GROK_HOME: expiredGrokHome });
    expect(grokExpired.state).toBe("needs-login");
    expect(grokExpired.auth?.state).toBe("unauthenticated");
    expect(grokExpired.auth?.accounts[0]?.status).toBe("expired");
  }, 15_000);

  it("reads installed versions directly from canonical package and native version layouts without spawning slow CLIs", async () => {
    const dir = await makeTempDir();

    // 1. npm wrapper script (`gemini` -> `node_modules/@google/gemini-cli/bundle/gemini.js`)
    const geminiPkg = join(dir, ".local", "share", "gemini-cli", "node_modules", "@google", "gemini-cli");
    await mkdir(join(geminiPkg, "bundle"), { recursive: true });
    await writeFile(join(geminiPkg, "package.json"), JSON.stringify({ name: "@google/gemini-cli", version: "0.72.0" }));
    const geminiBundle = join(geminiPkg, "bundle", "gemini.js");
    await writeFile(geminiBundle, "// bundle\n", { mode: 0o700 });
    const geminiBin = join(dir, "bin", "gemini");
    await mkdir(join(dir, "bin"), { recursive: true });
    // Even if running `--version` would sleep forever, zero-spawn metadata resolves version instantly!
    await writeFile(geminiBin, `#!/bin/sh\n# exec node "${geminiBundle}" "$@"\nexec sleep 30\n`, { mode: 0o700 });
    expect(await detectInstalledVersionFromPath(geminiBin)).toBe("0.72.0");
    expect(await detectInstalledVersionFromPath(geminiBin, { source: "override" })).toBeNull();
    expect(await detectInstalledVersionFromPath(geminiBin, { source: "managed" })).toBeNull();

    const t0 = Date.now();
    const probed = await probeCli({
      executor: "gemini",
      name: "Gemini CLI",
      command: "gemini",
      loginCommand: "gemini",
      env: { PATH: join(dir, "bin"), HOME: dir },
    });
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(probed.status).toBe("ready");
    expect(probed.version).toBe("0.72.0");

    // 2. Pi managed launcher (`~/.pi/agent/bin/pi` + `../install/current-version` + release bin)
    const piRoot = join(dir, ".pi", "agent");
    await mkdir(join(piRoot, "bin"), { recursive: true });
    await mkdir(join(piRoot, "install", "releases", "1.6.0", "node_modules", ".bin"), { recursive: true });
    await writeFile(join(piRoot, "install", "current-version"), "1.6.0\n");
    await writeFile(join(piRoot, "install", "releases", "1.6.0", "node_modules", ".bin", "pi"), "#!/bin/sh\n", {
      mode: 0o700,
    });
    const piBin = join(piRoot, "bin", "pi");
    await writeFile(piBin, "#!/bin/sh\n", { mode: 0o700 });
    expect(await detectInstalledVersionFromPath(piBin)).toBe("1.6.0");

    // 3. Grok Build native install (`~/.grok/bin/grok` + `../version.json`)
    const grokRoot = join(dir, ".grok");
    await mkdir(join(grokRoot, "bin"), { recursive: true });
    await writeFile(join(grokRoot, "version.json"), JSON.stringify({ version: "1.0.97" }));
    const grokBin = join(grokRoot, "bin", "grok");
    await writeFile(grokBin, "#!/bin/sh\n", { mode: 0o700 });
    expect(await detectInstalledVersionFromPath(grokBin)).toBe("1.0.97");

    // 4. Codex standalone release dir with platform triple suffix
    const codexDir = join(dir, ".codex", "packages", "standalone", "releases", "0.174.0-aarch64-apple-darwin", "bin");
    await mkdir(codexDir, { recursive: true });
    const codexBin = join(codexDir, "codex");
    await writeFile(codexBin, "#!/bin/sh\n", { mode: 0o700 });
    expect(await detectInstalledVersionFromPath(codexBin)).toBe("0.174.0");

    // 5. Standalone versioned toolchain (`~/.local/toolchains-standalone/opencode-2.3.2/opencode`)
    const opencodeDir = join(dir, ".local", "toolchains-standalone", "opencode-2.3.2");
    await mkdir(opencodeDir, { recursive: true });
    const opencodeBin = join(opencodeDir, "opencode");
    await writeFile(opencodeBin, "#!/bin/sh\n", { mode: 0o700 });
    expect(await detectInstalledVersionFromPath(opencodeBin)).toBe("2.3.2");

    // 6. Claude native version binary (`~/.local/share/claude/versions/2.1.334`)
    const claudeDir = join(dir, ".local", "share", "claude", "versions");
    await mkdir(claudeDir, { recursive: true });
    const claudeBin = join(claudeDir, "2.1.334");
    await writeFile(claudeBin, "#!/bin/sh\n", { mode: 0o700 });
    expect(await detectInstalledVersionFromPath(claudeBin)).toBe("2.1.334");

    // 7. Homebrew Cellar with revision suffix (`.../Cellar/goose/1.61.1_1/bin/goose`)
    const brewDir = join(dir, "opt", "homebrew", "Cellar", "goose", "1.61.1_1", "bin");
    await mkdir(brewDir, { recursive: true });
    const brewBin = join(brewDir, "goose");
    await writeFile(brewBin, "#!/bin/sh\n", { mode: 0o700 });
    expect(await detectInstalledVersionFromPath(brewBin)).toBe("1.61.1");

    // 8. Custom override still runs `--version` and reports failure if binary exits non-zero
    const failingOverride = join(dir, "bin", "failing-agent");
    await writeFile(failingOverride, "#!/bin/sh\necho broken >&2\nexit 1\n", { mode: 0o700 });
    const failedProbe = await probeCli({
      executor: "gemini",
      name: "Gemini CLI",
      command: "gemini",
      loginCommand: "gemini",
      env: { PATH: join(dir, "bin"), HOME: dir, RAMULUS_AGENT_GEMINI_BIN: failingOverride },
    });
    expect(failedProbe.status).toBe("error");
    expect(failedProbe.message).toContain("broken");
  });

  it("aligns registry manifests and native-sync-spec across hermes, kiro, kimi, codebuddy, agy, copilot, qoder, devin, omp, and dsh", () => {
    expect(NATIVE_SYNC_SPECS.map((spec) => spec.executor).sort()).toEqual(AGENT_MANIFESTS.map(({ id }) => id).sort());
    expect(NATIVE_SYNC_PATH_ENV_VARS).toContain("GEMINI_CLI_HOME");
    expect(NATIVE_SYNC_PATH_ENV_VARS).toContain("ANTIGRAVITY_APP_DATA_DIR");

    // Hermes MCP YAML spec
    const hermesSpec = getNativeSyncSpec("hermes")!;
    expect(hermesSpec.supportedKinds).toContain("mcp");
    expect(hermesSpec.mcp).toMatchObject({ format: "hermes-yaml", key: "mcp_servers" });
    expect(hermesSpec.mcp!.path("/home/u", {})).toBe(join("/home/u", ".hermes", "config.yaml"));

    // Kiro, Kimi, CodeBuddy subagents specs (global + project)
    const kiroSpec = getNativeSyncSpec("kiro")!;
    expect(kiroSpec.supportedKinds).toContain("profile");
    expect(kiroSpec.subagents?.dir("/home/u", {})).toBe(join("/home/u", ".kiro", "agents"));
    expect(kiroSpec.project?.subagents?.dir).toBe(".kiro/agents");

    const kimiSpec = getNativeSyncSpec("kimi")!;
    expect(kimiSpec.supportedKinds).toContain("profile");
    expect(kimiSpec.subagents?.dir("/home/u", {})).toBe(join("/home/u", ".kimi-code", "agents"));
    expect(kimiSpec.project?.subagents?.dir).toBe(".kimi-code/agents");

    const codebuddySpec = getNativeSyncSpec("codebuddy")!;
    expect(codebuddySpec.supportedKinds).toContain("profile");
    expect(codebuddySpec.subagents?.dir("/home/u", {})).toBe(join("/home/u", ".codebuddy", "agents"));
    expect(codebuddySpec.project?.subagents?.dir).toBe(".codebuddy/agents");

    // Antigravity respects GEMINI_CLI_HOME and ANTIGRAVITY_APP_DATA_DIR
    const agySpec = getNativeSyncSpec("agy")!;
    expect(agySpec.configRoot("/home/u", {})).toBe(join("/home/u", ".gemini", "config"));
    expect(agySpec.configRoot("/home/u", { GEMINI_CLI_HOME: "/alt" })).toBe(join("/alt", ".gemini", "config"));
    expect(agySpec.configRoot("/home/u", { ANTIGRAVITY_APP_DATA_DIR: "/iso/.gemini/antigravity-cli" })).toBe(
      join("/iso", ".gemini", "config"),
    );
    expect(agySpec.configRoot("/home/u", { ANTIGRAVITY_APP_DATA_DIR: "/custom/agy-root" })).toBe("/custom/agy-root");
    expect(agySpec.extraSkillsDirs?.("/home/u", { GEMINI_CLI_HOME: "/alt" })).toEqual([
      join("/alt", ".gemini", "antigravity-cli", "skills"),
    ]);

    // Copilot XDG + COPILOT_HOME alignment
    const copilotSpec = getNativeSyncSpec("copilot")!;
    expect(copilotSpec.configRoot("/home/u", { COPILOT_HOME: "/cp-home", XDG_CONFIG_HOME: "/xdg" })).toBe("/cp-home");
    expect(copilotSpec.configRoot("/home/u", { XDG_CONFIG_HOME: "/xdg" })).toBe(join("/xdg", "copilot"));
    expect(copilotSpec.configRoot("/home/u", {})).toBe(join("/home/u", ".copilot"));

    const copilotManifest = getAgentManifest("copilot")!;
    expect(copilotManifest.profile.configSubpath).toBe("config/copilot");
    expect(copilotManifest.profile.cloneInclude).toEqual(
      expect.arrayContaining(["skills", "agents", "copilot-instructions.md"]),
    );

    // Registry cloneInclude alignment (without auth/secrets)
    expect(getAgentManifest("qoder")!.profile.cloneInclude).toEqual(
      expect.arrayContaining(["settings.json", "AGENTS.md", "skills"]),
    );
    expect(getAgentManifest("devin")!.profile.cloneInclude).toEqual(
      expect.arrayContaining(["config.json", "AGENTS.md", "mcp.json", "skills"]),
    );
    expect(getAgentManifest("omp")!.profile.cloneInclude).toEqual(
      expect.arrayContaining(["AGENTS.md", "mcp.json", "skills", "agents"]),
    );
    expect(getAgentManifest("deepseek-harness")!.profile.cloneInclude).toEqual(
      expect.arrayContaining(["AGENTS.md", "mcp.json", "skills"]),
    );
    expect(getAgentManifest("hermes")!.profile.cloneInclude).toEqual(
      expect.arrayContaining(["config.yaml", "AGENTS.md", "skills"]),
    );
  });

  it("hardens Windows spawning, shell resolution, package-manager priority, yarn uninstall, TOML MCP count, and native provenance dirs", async () => {
    // 1. Windows .cmd/.bat wrapping via the system interpreter
    const winCmd = resolveStreamingSpawn(
      "C:\\Program Files\\nodejs\\npm.cmd",
      ["install", "-g", "--prefix", "C:\\My Tools", "@openai/codex@latest"],
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      "win32",
    );
    expect(winCmd.binary).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(winCmd.args.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
    expect(winCmd.args[4]).toContain('"C:\\Program Files\\nodejs\\npm.cmd"');
    expect(winCmd.args[4]).toContain('"C:\\My Tools"');
    expect(winCmd.windowsVerbatimArguments).toBe(true);

    // Reject cmd.exe metacharacters that cannot be safely quoted inside `cmd.exe /d /s /c`.
    expect(() =>
      resolveStreamingSpawn("C:\\Program Files\\nodejs\\npm.cmd", ['install", "& calc.exe'], {}, "win32"),
    ).toThrow(/Unsafe character/);
    expect(() =>
      resolveStreamingSpawn("C:\\Program Files\\nodejs\\npm.cmd", ["install", "%COMSPEC%"], {}, "win32"),
    ).toThrow(/Unsafe character/);
    expect(() => resolveStreamingSpawn("C:\\Program Files\\nodejs\\npm.cmd", ["install\ncalc"], {}, "win32")).toThrow(
      /Unsafe character/,
    );
    await expect(
      runNativeInstall("codex", "npm_global", {
        version: "1.0.0 & calc.exe",
        env: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/Invalid npm version specifier/);

    const winExe = resolveStreamingSpawn("C:\\bin\\codex.exe", ["update"], {}, "win32");
    expect(winExe).toEqual({ binary: "C:\\bin\\codex.exe", args: ["update"], windowsVerbatimArguments: false });

    const posixCmd = resolveStreamingSpawn("/usr/bin/npm", ["install", "-g", "cline"], {}, "darwin");
    expect(posixCmd).toEqual({
      binary: "/usr/bin/npm",
      args: ["install", "-g", "cline"],
      windowsVerbatimArguments: false,
    });

    // 2. Shell resolution prefers resolved toolchains.bash and falls back to pwsh on Windows / /bin/bash on Unix
    const emptyToolchains = { brew: null, pnpm: null, npm: null, bun: null, yarn: null, bash: null };
    expect(resolveInstallerShell({ ...emptyToolchains, bash: "/opt/homebrew/bin/bash" }, "darwin")).toBe(
      "/opt/homebrew/bin/bash",
    );
    expect(resolveInstallerShell(emptyToolchains, "linux")).toBe("/bin/bash");
    expect(
      resolveInstallerShell({ ...emptyToolchains, bash: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" }, "win32"),
    ).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
    expect(resolveInstallerShell(emptyToolchains, "win32")).toBe("pwsh");

    // 3. Unified npm > pnpm > bun priority and yarn canUninstall
    const allNodeMgrs = {
      brew: null,
      pnpm: "/usr/bin/pnpm",
      npm: "/usr/bin/npm",
      bun: "/usr/bin/bun",
      yarn: "/usr/bin/yarn",
      bash: "/bin/bash",
    };
    expect(preferredGlobalNodeManager(allNodeMgrs)).toBe("npm");
    expect(strategyLabel(getAgentManifest("cline")!, "npm_global", allNodeMgrs)).toBe("npm global (cline)");
    expect(preferredGlobalNodeManager({ ...allNodeMgrs, npm: null })).toBe("pnpm");
    expect(preferredGlobalNodeManager({ ...allNodeMgrs, npm: null, pnpm: null })).toBe("bun");

    const yarnCap = resolveSoftwareCapabilities(
      "cline",
      {
        kind: "package_manager",
        manager: "yarn",
        packageName: "cline",
        prefix: null,
        scope: "global",
        label: "yarn global (cline)",
      },
      allNodeMgrs,
      false,
    );
    expect(yarnCap.canUpdate).toBe(true);
    expect(yarnCap.canUninstall).toBe(true);

    // 4. detectToolchains reads Windows-style `Path` fallback
    const dir = await makeTempDir();
    const fakeBinDir = join(dir, "tools");
    await mkdir(fakeBinDir, { recursive: true });
    await writeFile(join(fakeBinDir, "yarn"), "#!/bin/sh\necho 1.22.0\n", { mode: 0o755 });
    const detected = await detectToolchains({ Path: fakeBinDir });
    expect(detected.yarn).toBe(join(fakeBinDir, "yarn"));

    // 5. Native self-managed provenance detection for kimi, hermes, goose, kiro, codebuddy, agy, omp
    const nativeCases: Array<[Parameters<typeof detectInstallProvenance>[0], string[]]> = [
      ["kimi", [".kimi-code", "bin", "kimi"]],
      ["hermes", [".hermes", "bin", "hermes"]],
      ["goose", [".goose", "bin", "goose"]],
      ["kiro", [".kiro", "bin", "kiro-cli"]],
      ["codebuddy", [".codebuddy", "bin", "codebuddy"]],
      ["agy", [".gemini", "antigravity-cli", "bin", "agy"]],
      ["omp", [".omp", "bin", "omp"]],
    ];
    for (const [execId, segments] of nativeCases) {
      const binPath = join(dir, ...segments);
      await mkdir(join(dir, ...segments.slice(0, -1)), { recursive: true });
      await writeFile(binPath, "#!/bin/sh\n", { mode: 0o755 });
      const prov = await detectInstallProvenance(execId, binPath);
      expect(prov.kind, execId).toBe("native_self_managed");
    }

    // 6. Windows %APPDATA%\npm\node_modules\<pkg> global provenance (including .cmd shim & present package.json)
    const winAppData = join(dir, "AppData", "Roaming");
    const winNpmPrefix = join(winAppData, "npm");
    const winCodexJs = join(winNpmPrefix, "node_modules", "@openai", "codex", "bin", "codex.js");
    await mkdir(join(winNpmPrefix, "node_modules", "@openai", "codex", "bin"), { recursive: true });
    await writeFile(join(winNpmPrefix, "package.json"), JSON.stringify({ name: "global-prefix" }));
    await writeFile(winCodexJs, "// codex\n", { mode: 0o700 });
    const winCodexCmd = join(winNpmPrefix, "codex.cmd");
    await writeFile(winCodexCmd, '@ECHO off\r\nnode "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');

    const winProvDirect = await detectInstallProvenance("codex", winCodexJs);
    expect(winProvDirect).toMatchObject({
      kind: "package_manager",
      manager: "npm",
      packageName: "@openai/codex",
      scope: "global",
    });
    const winProvCmd = await detectInstallProvenance("codex", winCodexCmd, { env: { APPDATA: winAppData } });
    expect(winProvCmd).toMatchObject({
      kind: "package_manager",
      manager: "npm",
      packageName: "@openai/codex",
      scope: "global",
    });

    // 7. TOML MCP server counting for `.grok/config.toml` (deduplicating nested subtables & ignoring comments)
    const grokHome = await makeTempDir();
    await mkdir(join(grokHome, ".grok"), { recursive: true });
    await writeFile(
      join(grokHome, ".grok", "config.toml"),
      [
        "# [mcp_servers.commented_out]",
        "[mcp_servers.github]",
        'command = "npx"',
        "[mcp_servers.github.env]",
        `GITHUB_TOKEN = "\${GITHUB_TOKEN}"`,
        '[mcp_servers."my.remote"]',
        'url = "https://mcp.example.com"',
        '[mcp_servers."my.remote".http_headers]',
        `Authorization = "Bearer \${TOKEN}"`,
        "[model.default]",
        'id = "grok-4.6"',
      ].join("\n"),
    );
    const grokEnv = await inspectNativeEnvironment("grok", { HOME: grokHome });
    expect(grokEnv.nativeMcpCount).toBe(2);
  });

  it("resolves GitHub latest versions via HEAD redirect without unauthenticated API quota and uses token auth when provided", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      // 1. Unauthenticated: follows multi-hop github.com redirects (301 repo rename -> 302 tag) without calling api.github.com
      fetchSpy.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "https://github.com/block/goose/releases/latest") {
          expect(init?.method).toBe("HEAD");
          expect(init?.redirect).toBe("manual");
          return new Response(null, {
            status: 301,
            headers: { location: "https://github.com/aaif-goose/goose/releases/latest" },
          });
        }
        if (url === "https://github.com/aaif-goose/goose/releases/latest") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://github.com/aaif-goose/goose/releases/tag/v1.62.0" },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });
      expect(await checkLatestAgentVersion("goose", { env: {} })).toBe("1.62.0");
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // 2. Authenticated: prefers api.github.com with Bearer token, falling back to redirect on 429/403
      fetchSpy.mockReset();
      fetchSpy.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest") {
          const headers = init?.headers as Record<string, string> | undefined;
          expect(headers?.Authorization).toBe("Bearer gh-test-token");
          return new Response(null, { status: 429 });
        }
        if (url === "https://github.com/NousResearch/hermes-agent/releases/latest") {
          return new Response(null, {
            status: 302,
            headers: { location: "/NousResearch/hermes-agent/releases/tag/v1.0.0" },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });
      expect(await checkLatestAgentVersion("hermes", { env: { GITHUB_TOKEN: "gh-test-token" } })).toBe("1.0.0");

      // 3. Rejects cross-host redirects and falls back cleanly to api.github.com
      fetchSpy.mockReset();
      fetchSpy.mockImplementation(async (input) => {
        const url = String(input);
        if (url === "https://github.com/NousResearch/hermes-agent/releases/latest") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/releases/tag/v9.9.9" },
          });
        }
        if (url === "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest") {
          return new Response(JSON.stringify({ tag_name: "v1.2.3" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });
      expect(await checkLatestAgentVersion("hermes", { env: {} })).toBe("1.2.3");
    } finally {
      fetchSpy.mockRestore();
    }
  }, 15_000);

  it("validates corrected agent recipes, expanded user-bin discovery, and Homebrew version-check fallback", async () => {
    expect(getAgentManifest("kiro")?.installer).toMatchObject({
      homebrewCask: "kiro-cli",
      unixScriptUrl: "https://cli.kiro.dev/install",
    });
    expect(getAgentManifest("kiro")?.installer?.homebrewFormula).toBeUndefined();
    expect(getAgentManifest("kiro")?.installer?.npmPackage).toBeUndefined();

    expect(getAgentManifest("codebuddy")?.installer).toMatchObject({
      npmPackage: "@tencent-ai/codebuddy-code",
      selfUpdateArgs: ["update"],
      preferredStrategies: ["npm_global"],
    });
    expect(getAgentManifest("codebuddy")?.installer?.unixScriptUrl).toBeUndefined();

    expect(getAgentManifest("goose")?.installer?.windowsPsUrl).toBe(
      "https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1",
    );
    expect(getAgentManifest("omp")?.installer).toMatchObject({
      npmPackage: "@oh-my-pi/pi-coding-agent",
      unixScriptUrl: "https://omp.sh/install",
      windowsPsUrl: "https://omp.sh/install.ps1",
    });
    expect(getAgentManifest("hermes")?.installer?.uninstallArgs).toEqual(["uninstall"]);
    expect(getAgentManifest("qoder")?.installer?.unixScriptUrl).toBe("https://qoder.com/install");

    // Expanded user-bin discovery catches ~/.npm-global/bin, ~/.kiro/bin, ~/.kimi/bin, and PNPM_HOME
    const home = await makeTempDir();
    const kiroBin = join(home, ".kiro", "bin", "kiro-cli");
    const npmGlobalBin = join(home, ".npm-global", "bin", "codebuddy");
    const pnpmHome = join(home, "custom-pnpm");
    const ompBin = join(pnpmHome, "omp");
    await mkdir(join(home, ".kiro", "bin"), { recursive: true });
    await mkdir(join(home, ".npm-global", "bin"), { recursive: true });
    await mkdir(pnpmHome, { recursive: true });
    await writeFile(kiroBin, "#!/bin/sh\necho 3.10.2\n", { mode: 0o755 });
    await writeFile(npmGlobalBin, "#!/bin/sh\necho 2.191.1\n", { mode: 0o755 });
    await writeFile(ompBin, "#!/bin/sh\necho 19.6.1\n", { mode: 0o755 });
    findAgentBinary.invalidateCache();

    expect((await findAgentBinary("kiro", "kiro-cli", { HOME: home, PATH: "" }))?.path).toBe(kiroBin);
    expect((await findAgentBinary("codebuddy", "codebuddy", { HOME: home, PATH: "" }))?.path).toBe(npmGlobalBin);
    expect((await findAgentBinary("omp", "omp", { HOME: home, PATH: "", PNPM_HOME: pnpmHome }))?.path).toBe(ompBin);

    // Homebrew API version-check fallback works for cask-only agents like Kiro
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "https://formulae.brew.sh/api/cask/kiro-cli.json") {
        return new Response(JSON.stringify({ version: "3.10.2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });
    try {
      expect(await checkLatestAgentVersion("kiro", { env: {} })).toBe("3.10.2");
    } finally {
      fetchSpy.mockRestore();
    }
  }, 15_000);

  it("never inflates totalBytes during npm/bun cache monitoring and omits bogus totals for packages with dependencies", async () => {
    // 1. Package with transitive dependencies returns null total estimate instead of tiny top-level tarball size
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("pi-coding-agent")) {
        return new Response(
          JSON.stringify({
            dist: { tarball: "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-1.0.0.tgz" },
            dependencies: { chalk: "^5.0.0" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    });
    try {
      const bytes = await resolveNpmPackageDownloadBytes(
        "@earendil-works/pi-coding-agent",
        "1.0.0",
        {},
        AbortSignal.timeout(5_000),
      );
      expect(bytes).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }

    // 2. npm cache monitor drops totalBytes/progress to null (instead of growing totalBytes!) when actual bytes > 1.08x estimate
    const cacheDir = await makeTempDir();
    const contentDir = join(cacheDir, "_cacache", "content-v2");
    await mkdir(contentDir, { recursive: true });
    const updates: SoftwareProgressUpdate[] = [];
    const monitor = createNpmCacheByteMonitor(cacheDir, 1_000, (u) => updates.push(u), "npm");
    try {
      await writeFile(join(contentDir, "part1"), Buffer.alloc(600));
      await vi.waitFor(() => expect(updates.length).toBeGreaterThanOrEqual(1), { timeout: 2_000 });
      expect(updates[updates.length - 1]).toMatchObject({ downloadedBytes: 600, totalBytes: 1_000, progress: 60 });

      await writeFile(join(contentDir, "part2"), Buffer.alloc(2_000));
      await vi.waitFor(() => expect(updates.some((u) => (u.downloadedBytes ?? 0) >= 2_600)).toBe(true), {
        timeout: 2_000,
      });
      const latest = updates[updates.length - 1]!;
      expect(latest.downloadedBytes).toBe(2_600);
      expect(latest.totalBytes).toBeNull();
      expect(latest.progress).toBeNull();
    } finally {
      monitor.stop();
    }

    // 3. Bun cache monitor scans cacheDir directly
    const bunCache = await makeTempDir();
    const bunUpdates: SoftwareProgressUpdate[] = [];
    const bunMonitor = createNpmCacheByteMonitor(bunCache, null, (u) => bunUpdates.push(u), "bun");
    try {
      await writeFile(join(bunCache, "pkg.tgz"), Buffer.alloc(4_096));
      await vi.waitFor(() => expect(bunUpdates.some((u) => (u.downloadedBytes ?? 0) >= 4_096)).toBe(true), {
        timeout: 2_000,
      });
      expect(bunUpdates[bunUpdates.length - 1]?.totalBytes).toBeNull();
    } finally {
      bunMonitor.stop();
    }
  });

  it("falls back to user-local npm prefix on EACCES and to pnpm when npm fails", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
    try {
      const dir = await makeTempDir();
      const binDir = join(dir, "bin");
      const logFile = join(dir, "calls.log");
      await mkdir(binDir, { recursive: true });

      // Fake npm that rejects global install without --prefix with EACCES, and succeeds when --prefix is supplied
      await writeFile(
        join(binDir, "npm"),
        `#!/bin/sh\necho "npm:$*" >> "${logFile}"\ncase "$*" in\n  *"--prefix"*) exit 0 ;;\n  *) echo "npm ERR! Error: EACCES: permission denied" >&2; exit 1 ;;\nesac\n`,
        { mode: 0o755 },
      );
      findAgentBinary.invalidateCache();
      await runNativeInstall("cline", "npm_global", {
        env: { PATH: binDir, HOME: dir },
        signal: AbortSignal.timeout(10_000),
      });
      const calls = (await readFile(logFile, "utf8")).trim().split("\n");
      expect(calls.length).toBe(2);
      expect(calls[1]).toContain(`--prefix ${join(dir, ".local")}`);

      // Fake npm that always fails + fake pnpm that succeeds -> automatic fallback to pnpm
      const dir2 = await makeTempDir();
      const binDir2 = join(dir2, "bin");
      const logFile2 = join(dir2, "calls.log");
      await mkdir(binDir2, { recursive: true });
      await writeFile(join(binDir2, "npm"), `#!/bin/sh\necho "npm:$*" >> "${logFile2}"\nexit 1\n`, { mode: 0o755 });
      await writeFile(join(binDir2, "pnpm"), `#!/bin/sh\necho "pnpm:$*" >> "${logFile2}"\nexit 0\n`, { mode: 0o755 });
      findAgentBinary.invalidateCache();
      await runNativeInstall("cline", "npm_global", {
        env: { PATH: binDir2, HOME: dir2 },
        signal: AbortSignal.timeout(10_000),
      });
      const calls2 = (await readFile(logFile2, "utf8")).trim().split("\n");
      expect(calls2.some((c) => c.startsWith("npm:"))).toBe(true);
      expect(calls2.some((c) => c.startsWith("pnpm:add -g cline"))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  }, 15_000);

  it("eliminates false needs-login across refreshable OAuth, JSONC configs, gh CLI, apiKeyHelper, and gateway headers", async () => {
    const home = await makeTempDir();
    const env = { HOME: home };

    // 1. Grok Build: expired access_token WITH refresh_token stays ready (not false needs-login)
    const probeGrok = additionalAcpAgents.find((a) => a.id === "grok")!.probeLogin!;
    await mkdir(join(home, ".grok"), { recursive: true });
    await writeFile(
      join(home, ".grok", "auth.json"),
      JSON.stringify({
        "https://accounts.x.ai": {
          access_token: "tok-old",
          refresh_token: "ref-valid",
          expires_at: Math.floor(Date.now() / 1000) - 3600,
          email: "dev@example.com",
        },
      }),
    );
    expect((await probeGrok("grok", env)).state).toBe("ready");

    // 2. Copilot: ~/.config/gh/hosts.yml authenticates without plaintext ~/.copilot/hosts.json
    const probeCopilot = additionalAcpAgents.find((a) => a.id === "copilot")!.probeLogin!;
    await mkdir(join(home, ".config", "gh"), { recursive: true });
    await writeFile(
      join(home, ".config", "gh", "hosts.yml"),
      "github.com:\n    user: octocat\n    git_protocol: https\n",
    );
    expect((await probeCopilot("copilot", env)).state).toBe("ready");

    // 3. Kimi: config.toml referencing `api_key_env` reports ready when env var is present
    const probeKimi = additionalAcpAgents.find((a) => a.id === "kimi")!.probeLogin!;
    await mkdir(join(home, ".kimi-code"), { recursive: true });
    await writeFile(
      join(home, ".kimi-code", "config.toml"),
      '[providers.custom]\nbase_url = "https://api.example.com/v1"\napi_key_env = "CUSTOM_KIMI_KEY"\n',
    );
    expect((await probeKimi("kimi", { HOME: home, CUSTOM_KIMI_KEY: "sk-kimi-live" })).state).toBe("ready");

    // 4. OpenCode: `opencode.jsonc` with comments reports ready
    await mkdir(join(home, ".config", "opencode"), { recursive: true });
    await writeFile(
      join(home, ".config", "opencode", "opencode.jsonc"),
      '// Custom gateway\n{\n  "model": "magpie/claude",\n  "provider": { "magpie": { "options": { "baseURL": "http://127.0.0.1:3425/v1" } } },\n}\n',
    );
    expect((await opencodeConfig.probeLogin!("opencode", env)).state).toBe("ready");

    // 5. Claude settings.json apiKeyHelper & Codex bearer_token_env_var / http_headers
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/get-key" }));
    const claudeGw = await readClaudeSettingsEnv(env);
    expect(claudeGw.hasApiKeyHelper).toBe(true);

    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(home, ".codex", "config.toml"),
      'model_provider = "local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:11434/v1"\nbearer_token_env_var = "LOCAL_TOK"\n',
    );
    const codexGw = await readCodexConfigGateway({ HOME: home, LOCAL_TOK: "tok-123" });
    expect(codexGw.hasEnvKey).toBe(true);
    expect(codexGw.isLoopback).toBe(true);

    // 6. DeepSeek Harness profiles/acp/settings.yaml + OMP models.json + Hermes ~/.config/hermes
    const probeDsh = additionalAcpAgents.find((a) => a.id === "deepseek-harness")!.probeLogin!;
    await mkdir(join(home, ".dsh", "profiles", "acp"), { recursive: true });
    await writeFile(
      join(home, ".dsh", "profiles", "acp", "settings.yaml"),
      "providers:\n  deepseek:\n    apiKey: dsh-test-0000\n",
    );
    expect((await probeDsh("dsh", env)).state).toBe("ready");

    const probeOmp = additionalAcpAgents.find((a) => a.id === "omp")!.probeLogin!;
    expect((await probeOmp("omp", { HOME: home, DEEPSEEK_API_KEY: "sk-ds-live" })).state).toBe("ready");

    const probeHermes = additionalAcpAgents.find((a) => a.id === "hermes")!.probeLogin!;
    expect((await probeHermes("hermes", { HOME: home, XAI_API_KEY: "xai-live-key" })).state).toBe("ready");
  });
});
