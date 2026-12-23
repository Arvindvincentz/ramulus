import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileCatalog } from "@ramulus/profile";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_SHIM_MARKER,
  inspectCliInstallStatus,
  installCliToPath,
  reconcileManagedCliShims,
  uninstallCliFromPath,
} from "./cli-install.ts";

describe("CLI PATH installation service", () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("installs clean managed ramulus and ramulus-computer shims, reports installed, and cleanly uninstalls", () => {
    const root = makeTmp("ramulus-cli-install-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    const fakeComputerBin = join(root, "bin", "ramulus-computer");
    mkdirSync(join(root, "cli"), { recursive: true });
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");
    writeFileSync(fakeComputerBin, "#!/bin/sh\necho 'ramulus-computer 0.1.0'\n");
    chmodSync(fakeComputerBin, 0o755);

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${installDir}:/usr/bin:/bin` };
    const catalog = new ProfileCatalog();
    const opts = {
      dataDir,
      home,
      env,
      platform: "darwin" as const,
      nodeBin: "/usr/local/bin/node",
      cliEntry: fakeCliEntry,
      profileCatalog: catalog,
      computerCandidates: [fakeComputerBin],
    };

    const initial = inspectCliInstallStatus(opts);
    expect(initial.installDir).toBe(installDir);
    expect(initial.installDirOnPath).toBe(true);
    expect(initial.pathHint).toBeNull();
    expect(initial.ramulus.status).toBe("missing");
    expect(initial.computer.status).toBe("missing");
    expect(initial.builtins.skills).toBeGreaterThanOrEqual(12);

    const installed = installCliToPath(opts);
    expect(installed.ok).toBe(true);
    expect(installed.status.ramulus.status).toBe("installed");
    expect(installed.status.ramulus.managedByRamulus).toBe(true);
    expect(installed.status.computer.status).toBe("installed");
    expect(installed.status.computer.managedByRamulus).toBe(true);

    const shimText = readFileSync(installed.status.ramulus.targetPath, "utf8");
    expect(shimText).toContain(CLI_SHIM_MARKER);
    expect(shimText).toContain(fakeCliEntry);
    expect(shimText).not.toContain("pnpm --dir");
    expect(lstatSync(installed.status.computer.targetPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(installed.status.computer.targetPath)).toBe(fakeComputerBin);

    const removed = uninstallCliFromPath(opts);
    expect(removed.ok).toBe(true);
    expect(existsSync(installed.status.ramulus.targetPath)).toBe(false);
    expect(existsSync(installed.status.computer.targetPath)).toBe(false);
    expect(removed.status.ramulus.status).toBe("missing");
  });

  it("installs the Nightly command without replacing the Stable shim", () => {
    const root = makeTmp("ramulus-nightly-cli-install-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(join(root, "cli"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('nightly');\n");
    writeFileSync(join(installDir, "ramulus"), "stable shim\n");

    const options = {
      dataDir,
      home,
      env: { HOME: home, PATH: `${installDir}:/usr/bin:/bin` },
      platform: "darwin" as const,
      cliEntry: fakeCliEntry,
      distribution: "nightly" as const,
      computerCandidates: [],
    };
    const result = installCliToPath(options);

    expect(result.ok).toBe(true);
    expect(result.status.ramulus.command).toBe("ramulus-nightly");
    expect(result.status.ramulus.targetPath).toBe(join(installDir, "ramulus-nightly"));
    expect(readFileSync(result.status.ramulus.targetPath, "utf8")).toContain("RAMULUS_DISTRIBUTION='nightly'");
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).toBe("stable shim\n");

    const removed = uninstallCliFromPath(options);
    expect(removed.message).toContain("Removed ramulus-nightly");
    expect(existsSync(result.status.ramulus.targetPath)).toBe(false);
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).toBe("stable shim\n");
  });

  it("detects legacy pnpm wrappers as outdated and refuses to overwrite foreign binaries without force", () => {
    const root = makeTmp("ramulus-cli-conflict-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(join(root, "cli"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: "/usr/bin:/bin" };
    const opts = {
      dataDir,
      home,
      env,
      platform: "linux" as const,
      nodeBin: "/usr/bin/node",
      cliEntry: fakeCliEntry,
      computerCandidates: [],
    };

    // 1. Legacy pnpm wrapper -> outdated + managedByRamulus
    writeFileSync(join(installDir, "ramulus"), '#!/bin/sh\nexec pnpm --dir "$HOME/dev/ramulus" ramulus "$@"\n');
    chmodSync(join(installDir, "ramulus"), 0o755);
    const legacy = inspectCliInstallStatus(opts);
    expect(legacy.ramulus.status).toBe("outdated");
    expect(legacy.ramulus.managedByRamulus).toBe(true);
    expect(legacy.installDirOnPath).toBe(false);
    expect(legacy.pathHint).toContain('export PATH="$HOME/.local/bin:$PATH"');

    // 2. Foreign non-Ramulus script -> conflict, refuses without force, preserves file on uninstall
    writeFileSync(join(installDir, "ramulus"), "#!/bin/sh\necho 'unrelated tool'\n");
    const conflict = inspectCliInstallStatus(opts);
    expect(conflict.ramulus.status).toBe("conflict");
    expect(conflict.ramulus.managedByRamulus).toBe(false);

    const refused = installCliToPath(opts);
    expect(refused.ok).toBe(false);
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).toContain("unrelated tool");

    uninstallCliFromPath(opts);
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).toContain("unrelated tool");

    // 3. Explicit force replaces conflict cleanly
    const forced = installCliToPath(opts, { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.status.ramulus.status).toBe("installed");
    expect(forced.status.ramulus.onPath).toBe(false);
  });

  it("detects PATH shadowing when an earlier directory contains another ramulus executable", () => {
    const root = makeTmp("ramulus-cli-shadow-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const earlierBin = join(root, "earlier-bin");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    mkdirSync(earlierBin, { recursive: true });
    mkdirSync(join(root, "cli"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");
    writeFileSync(join(earlierBin, "ramulus"), "#!/bin/sh\necho old\n");
    chmodSync(join(earlierBin, "ramulus"), 0o755);

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${earlierBin}:${installDir}:/usr/bin` };
    const opts = {
      dataDir,
      home,
      env,
      platform: "darwin" as const,
      nodeBin: "/usr/bin/node",
      cliEntry: fakeCliEntry,
      computerCandidates: [],
    };

    const res = installCliToPath(opts);
    expect(res.ok).toBe(true);
    expect(res.status.ramulus.status).toBe("shadowed");
    expect(res.status.ramulus.resolvedPath).toBe(join(earlierBin, "ramulus"));
    expect(res.status.pathHint).toContain('export PATH="$HOME/.local/bin:$PATH"');
  });

  it("ignores the Host's own <dataDir>/bin shim directory when checking for PATH shadowing", () => {
    const root = makeTmp("ramulus-cli-self-shadow-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const hostBinDir = join(dataDir, "bin");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    mkdirSync(hostBinDir, { recursive: true });
    mkdirSync(join(root, "cli"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");
    writeFileSync(join(hostBinDir, "ramulus"), "#!/bin/sh\necho host-shim\n");
    chmodSync(join(hostBinDir, "ramulus"), 0o755);

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${hostBinDir}:${installDir}:/usr/bin` };
    const opts = {
      dataDir,
      home,
      env,
      platform: "darwin" as const,
      nodeBin: "/usr/bin/node",
      cliEntry: fakeCliEntry,
      computerCandidates: [],
    };

    const res = installCliToPath(opts);
    expect(res.ok).toBe(true);
    expect(res.status.ramulus.status).toBe("installed");
    expect(res.status.ramulus.resolvedPath).toBe(join(installDir, "ramulus"));
    expect(res.status.pathHint).toBeNull();

    // Also ignores another Ramulus Host's injected `<home>/.ramulus/host/bin` internal shim on PATH
    const defaultHostBinDir = join(home, ".ramulus", "host", "bin");
    mkdirSync(defaultHostBinDir, { recursive: true });
    writeFileSync(join(defaultHostBinDir, "ramulus"), "#!/bin/sh\n_ramulus_cli='/app/cli/main.mjs'\n");
    chmodSync(join(defaultHostBinDir, "ramulus"), 0o755);
    const withOuterHostBin = inspectCliInstallStatus({
      ...opts,
      env: { HOME: home, PATH: `${defaultHostBinDir}:${installDir}:/usr/bin` },
    });
    expect(withOuterHostBin.ramulus.status).toBe("installed");
    expect(withOuterHostBin.ramulus.resolvedPath).toBe(join(installDir, "ramulus"));
    expect(withOuterHostBin.pathHint).toBeNull();
  });

  it("treats a healthy packaged-app shim as installed when inspected from a source-tree dev checkout", () => {
    const root = makeTmp("ramulus-cli-dev-vs-pkg-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const pkgCliEntry = join(root, "Ramulus.app", "Contents", "Resources", "cli", "main.mjs");
    const pkgComputerBin = join(root, "Ramulus.app", "Contents", "Resources", "bin", "ramulus-computer");
    const devCliEntry = join(root, "repo", "apps", "cli", "src", "main.ts");
    const devComputerBin = join(root, "repo", "native", "computer", "target", "debug", "ramulus-computer");
    mkdirSync(join(root, "Ramulus.app", "Contents", "Resources", "cli"), { recursive: true });
    mkdirSync(join(root, "Ramulus.app", "Contents", "Resources", "bin"), { recursive: true });
    mkdirSync(join(root, "repo", "apps", "cli", "src"), { recursive: true });
    mkdirSync(join(root, "repo", "native", "computer", "target", "debug"), { recursive: true });
    writeFileSync(pkgCliEntry, "console.log('pkg');\n");
    writeFileSync(pkgComputerBin, "#!/bin/sh\necho pkg\n");
    chmodSync(pkgComputerBin, 0o755);
    writeFileSync(devCliEntry, "console.log('dev');\n");
    writeFileSync(devComputerBin, "#!/bin/sh\necho dev\n");
    chmodSync(devComputerBin, 0o755);

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${installDir}:/usr/bin` };
    const installed = installCliToPath({
      dataDir,
      home,
      env,
      platform: "darwin",
      nodeBin: "/usr/local/bin/node",
      cliEntry: pkgCliEntry,
      computerCandidates: [pkgComputerBin],
    });
    expect(installed.ok).toBe(true);
    expect(installed.status.ramulus.status).toBe("installed");
    expect(installed.status.computer.status).toBe("installed");

    // Source-tree dev Host inspecting the healthy packaged shims should NOT demand Repair CLI
    const devStatus = inspectCliInstallStatus({
      dataDir,
      home,
      env,
      platform: "darwin",
      nodeBin: "/usr/local/bin/node",
      cliEntry: devCliEntry,
      computerCandidates: [devComputerBin],
    });
    expect(devStatus.ramulus.status).toBe("installed");
    expect(devStatus.computer.status).toBe("installed");

    // If the packaged CLI entrypoint is removed, dev inspection still catches the broken shim as outdated
    rmSync(pkgCliEntry);
    const brokenStatus = inspectCliInstallStatus({
      dataDir,
      home,
      env,
      platform: "darwin",
      nodeBin: "/usr/local/bin/node",
      cliEntry: devCliEntry,
      computerCandidates: [devComputerBin],
    });
    expect(brokenStatus.ramulus.status).toBe("outdated");
  });

  it("reconcileManagedCliShims silently refreshes outdated managed shims without touching missing or foreign files", () => {
    const root = makeTmp("ramulus-cli-reconcile-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const newCliEntry = join(root, "v2", "Ramulus.app", "Contents", "Resources", "cli", "main.mjs");
    const oldComputerBin = join(root, "v1", "Ramulus.app", "Contents", "Resources", "bin", "ramulus-computer");
    const newComputerBin = join(root, "v2", "Ramulus.app", "Contents", "Resources", "bin", "ramulus-computer");
    mkdirSync(join(root, "v1", "Ramulus.app", "Contents", "Resources", "bin"), { recursive: true });
    mkdirSync(join(root, "v2", "Ramulus.app", "Contents", "Resources", "cli"), { recursive: true });
    mkdirSync(join(root, "v2", "Ramulus.app", "Contents", "Resources", "bin"), { recursive: true });
    writeFileSync(newCliEntry, "console.log('v2');\n");
    writeFileSync(oldComputerBin, "#!/bin/sh\necho v1\n");
    chmodSync(oldComputerBin, 0o755);
    writeFileSync(newComputerBin, "#!/bin/sh\necho v2\n");
    chmodSync(newComputerBin, 0o755);

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${installDir}:/usr/bin` };
    const opts = {
      dataDir,
      home,
      env,
      platform: "darwin" as const,
      nodeBin: "/usr/local/bin/node",
      cliEntry: newCliEntry,
      computerCandidates: [newComputerBin],
    };

    // 1. Missing shims: strictly opt-in, reconcile does nothing
    const onMissing = reconcileManagedCliShims(opts);
    expect(onMissing.reconciled).toEqual([]);
    expect(onMissing.status.ramulus.status).toBe("missing");
    expect(existsSync(join(installDir, "ramulus"))).toBe(false);

    // 2. Foreign file: conflict, reconcile never overwrites
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, "ramulus"), "#!/bin/sh\necho foreign\n");
    chmodSync(join(installDir, "ramulus"), 0o755);
    const onConflict = reconcileManagedCliShims(opts);
    expect(onConflict.reconciled).toEqual([]);
    expect(onConflict.status.ramulus.status).toBe("conflict");
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).toContain("foreign");

    // 3. Outdated Ramulus-managed shim + outdated ramulus-computer symlink -> silently refreshed!
    writeFileSync(
      join(installDir, "ramulus"),
      `#!/bin/sh\n# ${CLI_SHIM_MARKER}\nexec '/opt/homebrew/Cellar/node/24.1.0/bin/node' '/old/cli/main.mjs' "$@"\n`,
    );
    chmodSync(join(installDir, "ramulus"), 0o755);
    installCliToPath({ ...opts, computerCandidates: [oldComputerBin] });
    // Overwrite ramulus back to legacy hardcoded shim so both ramulus and ramulus-computer are outdated vs v2
    writeFileSync(
      join(installDir, "ramulus"),
      `#!/bin/sh\n# ${CLI_SHIM_MARKER}\nexec '/opt/homebrew/Cellar/node/24.1.0/bin/node' '/old/cli/main.mjs' "$@"\n`,
    );
    chmodSync(join(installDir, "ramulus"), 0o755);

    const before = inspectCliInstallStatus(opts);
    expect(before.ramulus.status).toBe("outdated");
    expect(before.computer.status).toBe("outdated");

    const healed = reconcileManagedCliShims(opts);
    expect(healed.reconciled).toEqual(["ramulus", "ramulus-computer"]);
    expect(healed.status.ramulus.status).toBe("installed");
    expect(healed.status.computer.status).toBe("installed");
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).toContain(newCliEntry);
    expect(readlinkSync(join(installDir, "ramulus-computer"))).toBe(newComputerBin);

    // 4. Already up-to-date -> no-op
    const secondPass = reconcileManagedCliShims(opts);
    expect(secondPass.reconciled).toEqual([]);
  });

  it("flags legacy hardcoded-Node shims as outdated with clear guidance and remains installed across Node upgrades", () => {
    const root = makeTmp("ramulus-cli-node-upgrade-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(join(root, "cli"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${installDir}:/usr/bin:/bin` };
    const baseOpts = {
      dataDir,
      home,
      env,
      platform: "darwin" as const,
      cliEntry: fakeCliEntry,
      computerCandidates: [],
    };

    // 1. Existing managed shim hardcoding an old Homebrew Cellar Node path -> flagged outdated with clear guidance
    writeFileSync(
      join(installDir, "ramulus"),
      `#!/bin/sh\n# ${CLI_SHIM_MARKER}\nexec '/opt/homebrew/Cellar/node/24.1.0/bin/node' '${fakeCliEntry}' "$@"\n`,
    );
    chmodSync(join(installDir, "ramulus"), 0o755);

    const beforeRepair = inspectCliInstallStatus({
      ...baseOpts,
      nodeBin: "/opt/homebrew/Cellar/node/24.2.0/bin/node",
    });
    expect(beforeRepair.ramulus.status).toBe("outdated");
    expect(beforeRepair.ramulus.managedByRamulus).toBe(true);
    expect(beforeRepair.ramulus.detail).toContain("dynamic Node resolution");

    // 2. Repair upgrades to dynamic shim with zero versioned path
    const repaired = installCliToPath({
      ...baseOpts,
      nodeBin: "/opt/homebrew/Cellar/node/24.2.0/bin/node",
    });
    expect(repaired.ok).toBe(true);
    expect(repaired.status.ramulus.status).toBe("installed");
    const shimText = readFileSync(repaired.status.ramulus.targetPath, "utf8");
    expect(shimText).not.toContain("/Cellar/node/24.2.0");
    expect(shimText).toContain("command -v node");

    // 3. Subsequent Node version upgrade does NOT cause the shim to go outdated or break
    const afterUpgrade = inspectCliInstallStatus({
      ...baseOpts,
      nodeBin: "/opt/homebrew/Cellar/node/25.0.0/bin/node",
    });
    expect(afterUpgrade.ramulus.status).toBe("installed");
  });

  it.skipIf(process.platform === "win32")(
    "keeps Stable and Nightly Computer links isolated through install, repair, and removal",
    () => {
      type Channel = "stable" | "nightly";
      const commandFor = (channel: Channel) =>
        channel === "nightly" ? "ramulus-computer-nightly" : "ramulus-computer";
      const appNameFor = (channel: Channel) => (channel === "nightly" ? "Ramulus Nightly.app" : "Ramulus.app");

      for (const order of [
        ["stable", "nightly"],
        ["nightly", "stable"],
      ] as const) {
        const root = makeTmp(`ramulus-computer-isolation-${order.join("-")}-`);
        const home = join(root, "home");
        const installDir = join(root, "shared-bin");
        mkdirSync(installDir, { recursive: true });

        const optionsFor = (channel: Channel) => {
          const resources = join(root, appNameFor(channel), "Contents", "Resources");
          const cliEntry = join(resources, "cli", "main.mjs");
          const computerBin = join(resources, "bin", "ramulus-computer");
          mkdirSync(join(resources, "cli"), { recursive: true });
          mkdirSync(join(resources, "bin"), { recursive: true });
          writeFileSync(cliEntry, `console.log('${channel}');\n`);
          writeFileSync(computerBin, `#!/bin/sh\nprintf '%s\\n' '${channel}'\n`, { mode: 0o755 });
          chmodSync(computerBin, 0o755);
          return {
            dataDir: join(root, channel, "data"),
            home,
            env: { HOME: home, PATH: `${installDir}:/usr/bin:/bin` },
            platform: process.platform,
            cliEntry,
            installDir,
            distribution: channel === "nightly" ? ("nightly" as const) : ("stable" as const),
            computerCandidates: [computerBin],
          };
        };
        const options = { stable: optionsFor("stable"), nightly: optionsFor("nightly") };
        const targets = {
          stable: join(installDir, commandFor("stable")),
          nightly: join(installDir, commandFor("nightly")),
        };
        const sources = {
          stable: options.stable.computerCandidates[0]!,
          nightly: options.nightly.computerCandidates[0]!,
        };

        for (const channel of order) {
          const installed = installCliToPath(options[channel]);
          expect(installed.ok).toBe(true);
          expect(installed.status.computer.command).toBe(commandFor(channel));
          expect(installed.status.computer.targetPath).toBe(targets[channel]);
          expect(readlinkSync(targets[channel])).toBe(sources[channel]);
          const viaShim = inspectCliInstallStatus({
            ...options[channel],
            env: { ...options[channel].env, RAMULUS_COMPUTER_BIN: targets[channel] },
          });
          expect(viaShim.computer.sourcePath).toBe(realpathSync(sources[channel]));
        }

        for (const channel of ["stable", "nightly"] as const) {
          const oldResources = join(root, "previous", appNameFor(channel), "Contents", "Resources");
          const oldComputerBin = join(oldResources, "bin", "ramulus-computer");
          mkdirSync(join(oldResources, "bin"), { recursive: true });
          writeFileSync(oldComputerBin, `#!/bin/sh\nprintf '%s\\n' 'old-${channel}'\n`, { mode: 0o755 });
          chmodSync(oldComputerBin, 0o755);
          rmSync(targets[channel]);
          symlinkSync(oldComputerBin, targets[channel]);
        }

        for (const channel of [...order].reverse()) {
          const other: Channel = channel === "stable" ? "nightly" : "stable";
          const otherLinkBefore = readlinkSync(targets[other]);
          const repaired = reconcileManagedCliShims(options[channel]);
          expect(repaired.reconciled).toContain(commandFor(channel));
          expect(readlinkSync(targets[channel])).toBe(sources[channel]);
          expect(readlinkSync(targets[other])).toBe(otherLinkBefore);
        }

        expect(execFileSync(targets.stable, [], { encoding: "utf8" }).trim()).toBe("stable");
        expect(execFileSync(targets.nightly, [], { encoding: "utf8" }).trim()).toBe("nightly");

        const removedChannel = order[1];
        const keptChannel = order[0];
        const removed = uninstallCliFromPath(options[removedChannel]);
        expect(removed.message).toContain(commandFor(removedChannel));
        expect(existsSync(targets[removedChannel])).toBe(false);
        expect(readlinkSync(targets[keptChannel])).toBe(sources[keptChannel]);
        expect(inspectCliInstallStatus(options[keptChannel]).computer.status).toBe("installed");
        uninstallCliFromPath(options[keptChannel]);
      }
    },
  );

  it("resolves Windows install directories and command precedence with mixed-case environment keys", () => {
    const root = makeTmp("Windows install ");
    const local = join(root, "Local Apps");
    const dir = join(local, "Ramulus", "bin");
    const earlier = join(root, "before");
    mkdirSync(join(earlier, "ramulus.exe"), { recursive: true });
    writeFileSync(join(earlier, "ramulus"), "#!/bin/sh\n");
    const options = {
      platform: "win32" as const,
      distribution: "stable" as const,
      dataDir: join(root, "data"),
      cliEntry: join(root, "cli", "main.mjs"),
      env: {
        LocalAppData: local,
        UserProfile: root,
        HOME: join(root, "other"),
        path: [earlier, dir].join(";"),
        PathExt: ".COM;.EXE;.BAT;.CMD",
      },
    };
    const result = installCliToPath(options, { includeComputer: false });
    expect(result.status.installDir).toBe(dir);
    expect(result.status.installDirOnPath).toBe(true);
    expect(result.status.ramulus.status).toBe("installed");
    const disabled = inspectCliInstallStatus({ ...options, env: { ...options.env, PathExt: ".COM;.EXE" } });
    expect(disabled.installDirOnPath).toBe(true);
    expect(disabled.ramulus).toMatchObject({ onPath: false, resolvedPath: null });
    expect(disabled.pathHint).toContain("PATHEXT");
    const native = join(dir, "ramulus.exe");
    writeFileSync(native, "other executable");
    expect(inspectCliInstallStatus(options).ramulus).toMatchObject({ status: "shadowed", resolvedPath: native });
    expect(inspectCliInstallStatus({ ...options, env: { ...options.env, PathExt: ".CMD;.EXE" } }).ramulus.status).toBe(
      "installed",
    );
    uninstallCliFromPath(options);
    expect(readFileSync(native, "utf8")).toBe("other executable");
  });

  it("uses channel-specific Windows wrappers in a shared install-directory override", () => {
    type Channel = "stable" | "nightly";
    const root = makeTmp("ramulus-computer-windows-isolation-");
    const home = join(root, "home");
    const installDir = join(root, "shared-bin");
    mkdirSync(installDir, { recursive: true });
    const optionsFor = (channel: Channel) => {
      const resources = join(
        root,
        channel === "nightly" ? "Ramulus Nightly.app" : "Ramulus.app",
        "Contents",
        "Resources",
      );
      const cliEntry = join(resources, "cli", "main.mjs");
      const computerBin = join(resources, "bin", "ramulus-computer.exe");
      mkdirSync(join(resources, "cli"), { recursive: true });
      mkdirSync(join(resources, "bin"), { recursive: true });
      writeFileSync(cliEntry, `console.log('${channel}');\n`);
      writeFileSync(computerBin, `${channel} binary\n`);
      return {
        dataDir: join(root, channel, "data"),
        home,
        env: { HOME: home, PATH: `${installDir};C:\\Windows\\System32` },
        platform: "win32" as const,
        cliEntry,
        installDir,
        distribution: channel === "nightly" ? ("nightly" as const) : ("stable" as const),
        computerCandidates: [computerBin],
      };
    };
    const options = { stable: optionsFor("stable"), nightly: optionsFor("nightly") };
    const targets = {
      stable: join(installDir, "ramulus-computer.cmd"),
      nightly: join(installDir, "ramulus-computer-nightly.cmd"),
    };

    for (const channel of ["nightly", "stable"] as const) {
      const installed = installCliToPath(options[channel]);
      expect(installed.ok).toBe(true);
      expect(installed.status.computer.command).toBe(
        channel === "nightly" ? "ramulus-computer-nightly" : "ramulus-computer",
      );
      expect(installed.status.computer.targetPath).toBe(targets[channel]);
      expect(readFileSync(targets[channel], "utf8")).toContain(
        `ramulus-managed-computer-shim:${channel === "nightly" ? "nightly" : "official"}`,
      );
    }

    const stableWrapper = readFileSync(targets.stable, "utf8");
    const nightlyWrapper = readFileSync(targets.nightly, "utf8");
    expect(stableWrapper).toContain(options.stable.computerCandidates[0]!);
    expect(nightlyWrapper).toContain(options.nightly.computerCandidates[0]!);

    const oldNightlyBin = join(
      root,
      "previous",
      "Ramulus Nightly.app",
      "Contents",
      "Resources",
      "bin",
      "ramulus-computer.exe",
    );
    mkdirSync(join(root, "previous", "Ramulus Nightly.app", "Contents", "Resources", "bin"), { recursive: true });
    writeFileSync(oldNightlyBin, "old nightly binary\n");
    writeFileSync(targets.nightly, `@echo off\r\nREM ${CLI_SHIM_MARKER}\r\n"${oldNightlyBin}" %*\r\n`);
    const repaired = reconcileManagedCliShims(options.nightly);
    expect(repaired.reconciled).toContain("ramulus-computer-nightly");
    expect(readFileSync(targets.nightly, "utf8")).toContain(options.nightly.computerCandidates[0]!);
    expect(readFileSync(targets.stable, "utf8")).toBe(stableWrapper);

    uninstallCliFromPath(options.nightly);
    expect(existsSync(targets.nightly)).toBe(false);
    expect(readFileSync(targets.stable, "utf8")).toBe(stableWrapper);
  });

  it.skipIf(process.platform === "win32")("preserves unknown and legacy other-channel Computer links", () => {
    const root = makeTmp("ramulus-computer-legacy-conflict-");
    const home = join(root, "home");
    const installDir = join(root, "shared-bin");
    const stableResources = join(root, "Ramulus.app", "Contents", "Resources");
    const nightlyResources = join(root, "Ramulus Nightly.app", "Contents", "Resources");
    const stableCliEntry = join(stableResources, "cli", "main.mjs");
    const stableComputer = join(stableResources, "bin", "ramulus-computer");
    const nightlyComputer = join(nightlyResources, "bin", "ramulus-computer");
    mkdirSync(join(stableResources, "cli"), { recursive: true });
    mkdirSync(join(stableResources, "bin"), { recursive: true });
    mkdirSync(join(nightlyResources, "bin"), { recursive: true });
    mkdirSync(installDir, { recursive: true });
    writeFileSync(stableCliEntry, "console.log('stable');\n");
    writeFileSync(stableComputer, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(nightlyComputer, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(stableComputer, 0o755);
    chmodSync(nightlyComputer, 0o755);
    const stableOptions = {
      dataDir: join(root, "stable-data"),
      home,
      env: { HOME: home, PATH: `${installDir}:/usr/bin:/bin` },
      platform: process.platform,
      cliEntry: stableCliEntry,
      installDir,
      distribution: "stable" as const,
      computerCandidates: [stableComputer],
    };

    const computerTarget = join(installDir, "ramulus-computer");
    symlinkSync(nightlyComputer, computerTarget);
    const foreignSource = inspectCliInstallStatus({
      ...stableOptions,
      env: { ...stableOptions.env, RAMULUS_COMPUTER_BIN: computerTarget },
    });
    expect(foreignSource.computer.sourcePath).toBe(stableComputer);
    expect(foreignSource.computer.status).toBe("conflict");
    const legacyStatus = inspectCliInstallStatus(stableOptions);
    expect(legacyStatus.computer.status).toBe("conflict");
    expect(legacyStatus.computer.managedByRamulus).toBe(false);
    expect(legacyStatus.computer.detail).toContain("nightly");
    expect(reconcileManagedCliShims(stableOptions).reconciled).not.toContain("ramulus-computer");

    const forced = installCliToPath(stableOptions, { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.message).toContain("kept existing");
    expect(readlinkSync(computerTarget)).toBe(nightlyComputer);
    uninstallCliFromPath(stableOptions);
    expect(readlinkSync(computerTarget)).toBe(nightlyComputer);

    const unknownComputer = join(root, "custom", "ramulus-computer");
    mkdirSync(join(root, "custom"), { recursive: true });
    writeFileSync(unknownComputer, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(unknownComputer, 0o755);
    rmSync(computerTarget);
    symlinkSync(unknownComputer, computerTarget);
    const unknownStatus = inspectCliInstallStatus(stableOptions);
    expect(unknownStatus.computer.status).toBe("conflict");
    expect(unknownStatus.computer.managedByRamulus).toBe(false);
    expect(reconcileManagedCliShims(stableOptions).reconciled).toEqual([]);
    const preserved = installCliToPath(stableOptions);
    expect(preserved.ok).toBe(true);
    expect(preserved.message).toContain("kept existing");
    expect(readlinkSync(computerTarget)).toBe(unknownComputer);
    uninstallCliFromPath(stableOptions);
    expect(readlinkSync(computerTarget)).toBe(unknownComputer);
  });
});
