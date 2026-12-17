import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMPUTER_BINARY_IDENTIFIER,
  DEFAULT_LOCAL_MAC_SIGNING_IDENTITY,
  ensureLocalMacSigningCert,
  extractDeveloperIdTeamFromRequirement,
  findMachOBinaries,
  isDeveloperIdIdentityLabel,
  isMachOBinary,
  parseDesignatedRequirement,
  parseDeveloperIdTeamId,
  parseSecurityIdentities,
  resolveMacSigningIdentity,
  signMacAppBundle,
} from "../../scripts/mac-signing.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeMachO64(filePath: string): void {
  const buf = Buffer.alloc(16);
  buf.writeUInt32BE(0xcffaedfe, 0); // MH_CIGAM_64 (arm64/x86_64 LE Mach-O)
  writeFileSync(filePath, buf);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseSecurityIdentities", () => {
  it("parses valid identities and ignores revoked or untrusted entries", () => {
    const sample = [
      '  1) 1111111111111111111111111111111111111111 "Ramulus Local"',
      '  2) 2222222222222222222222222222222222222222 "Ramulbot Local"',
      '  3) 3333333333333333333333333333333333333333 "Expired Cert" (CSSMERR_TP_CERT_EXPIRED)',
      '  4) 1111111111111111111111111111111111111111 "Ramulus Local"',
      "     2 valid identities found",
    ].join("\n");

    expect(parseSecurityIdentities(sample)).toEqual([
      { sha1: "1111111111111111111111111111111111111111", name: "Ramulus Local" },
      { sha1: "2222222222222222222222222222222222222222", name: "Ramulbot Local" },
    ]);
  });
});

describe("resolveMacSigningIdentity", () => {
  const identities = [
    { sha1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", name: "Ramulbot Local" },
    { sha1: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", name: DEFAULT_LOCAL_MAC_SIGNING_IDENTITY },
  ];

  it("auto-selects Ramulus Local by SHA-1 when present in keychain", () => {
    expect(resolveMacSigningIdentity({ platform: "darwin", env: {}, identities })).toEqual({
      identity: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      label: "Ramulus Local",
      mode: "signed",
      source: "keychain",
    });
  });

  it("does not silently pick unrelated certificates when Ramulus Local is absent", () => {
    expect(
      resolveMacSigningIdentity({
        platform: "darwin",
        env: {},
        identities: [{ sha1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", name: "Ramulbot Local" }],
      }),
    ).toEqual({
      identity: "-",
      label: "ad-hoc",
      mode: "ad-hoc",
      source: "ad-hoc",
    });
  });

  it("honors explicit APPLE_SIGNING_IDENTITY='-' to force ad-hoc even when Ramulus Local exists", () => {
    expect(
      resolveMacSigningIdentity({
        platform: "darwin",
        env: { APPLE_SIGNING_IDENTITY: "-" },
        identities,
      }),
    ).toEqual({
      identity: "-",
      label: "ad-hoc",
      mode: "ad-hoc",
      source: "env",
    });
  });

  it("resolves explicit APPLE_SIGNING_IDENTITY name or SHA-1 and passes through custom identities", () => {
    expect(
      resolveMacSigningIdentity({
        platform: "darwin",
        env: { APPLE_SIGNING_IDENTITY: "Ramulbot Local" },
        identities,
      }),
    ).toEqual({
      identity: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      label: "Ramulbot Local",
      mode: "signed",
      source: "env",
    });

    expect(
      resolveMacSigningIdentity({
        platform: "darwin",
        env: { APPLE_SIGNING_IDENTITY: "Developer ID Application: Example (TEAM123)" },
        identities,
      }),
    ).toEqual({
      identity: "Developer ID Application: Example (TEAM123)",
      label: "Developer ID Application: Example (TEAM123)",
      mode: "signed",
      source: "env",
    });
  });

  it("prefers a Developer ID Application cert matching matchingTeamId or APPLE_TEAM_ID over Ramulus Local", () => {
    const withDevId = [
      ...identities,
      {
        sha1: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        name: "Developer ID Application: Example Corp (ABCDE12345)",
      },
    ];
    expect(parseDeveloperIdTeamId("Developer ID Application: Example Corp (ABCDE12345)")).toBe("ABCDE12345");
    expect(parseDeveloperIdTeamId("Ramulus Local")).toBeNull();
    expect(isDeveloperIdIdentityLabel("Developer ID Application: Example Corp (ABCDE12345)")).toBe(true);
    expect(
      extractDeveloperIdTeamFromRequirement(
        'identifier "dev.ramulus.desktop" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"',
      ),
    ).toBe("ABCDE12345");

    // Matches installed official app Team ID -> keeps identical macOS TCC csreq!
    expect(
      resolveMacSigningIdentity({
        platform: "darwin",
        env: {},
        matchingTeamId: "ABCDE12345",
        identities: withDevId,
      }),
    ).toEqual({
      identity: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
      label: "Developer ID Application: Example Corp (ABCDE12345)",
      mode: "signed",
      source: "keychain",
    });

    // Explicit APPLE_TEAM_ID also selects matching Developer ID cert.
    expect(
      resolveMacSigningIdentity({
        platform: "darwin",
        env: { APPLE_TEAM_ID: "ABCDE12345" },
        identities: withDevId,
      }),
    ).toEqual({
      identity: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
      label: "Developer ID Application: Example Corp (ABCDE12345)",
      mode: "signed",
      source: "env",
    });

    // Without matchingTeamId or APPLE_TEAM_ID, still chooses Ramulus Local (never silently grabs an unrelated cert).
    expect(
      resolveMacSigningIdentity({
        platform: "darwin",
        env: {},
        identities: withDevId,
      }),
    ).toEqual({
      identity: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      label: "Ramulus Local",
      mode: "signed",
      source: "keychain",
    });

    // Explicit APPLE_SIGNING_IDENTITY always overrides matchingTeamId.
    expect(
      resolveMacSigningIdentity({
        platform: "darwin",
        env: { APPLE_SIGNING_IDENTITY: "Ramulus Local" },
        matchingTeamId: "ABCDE12345",
        identities: withDevId,
      }),
    ).toEqual({
      identity: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      label: "Ramulus Local",
      mode: "signed",
      source: "env",
    });
  });

  it("keeps the exact previous local certificate across rebuilds unless a team or identity is explicit", () => {
    const team = "ABCDE12345";
    const local = "B".repeat(40);
    const developer = "C".repeat(40);
    const options = {
      platform: "darwin" as const,
      env: {},
      matchingTeamId: team,
      previousRequirement: `identifier "dev.ramulus.desktop" and certificate leaf = H"${local.toLowerCase()}"`,
      identities: [...identities, { sha1: developer, name: `Developer ID Application: Example (${team})` }],
    };
    expect(resolveMacSigningIdentity(options).identity).toBe(local);
    expect(resolveMacSigningIdentity({ ...options, env: { APPLE_TEAM_ID: team } }).identity).toBe(developer);
    expect(resolveMacSigningIdentity({ ...options, env: { APPLE_SIGNING_IDENTITY: "-" } }).identity).toBe("-");
    for (const previousRequirement of [
      options.previousRequirement.replace("dev.ramulus.desktop", "dev.other.app"),
      options.previousRequirement.replace(local.toLowerCase(), "a".repeat(40)),
    ]) {
      expect(resolveMacSigningIdentity({ ...options, previousRequirement }).identity).toBe(developer);
    }
  });

  it("returns ad-hoc on non-darwin platforms", () => {
    expect(resolveMacSigningIdentity({ platform: "linux", env: {}, identities })).toEqual({
      identity: "-",
      label: "ad-hoc",
      mode: "ad-hoc",
      source: "ad-hoc",
    });
  });
});

describe("isMachOBinary & findMachOBinaries", () => {
  it("detects Mach-O and universal binaries while ignoring scripts, symlinks, and Java class files", () => {
    const root = makeTempDir("ramulus-macho-");
    const macho64 = join(root, "bin-arm64");
    const fatMachO = join(root, "bin-universal");
    const javaClass = join(root, "Test.class");
    const shim = join(root, "npx");
    const link = join(root, "bin-link");

    writeFakeMachO64(macho64);

    const fatBuf = Buffer.alloc(16);
    fatBuf.writeUInt32BE(0xcafebabe, 0);
    fatBuf.writeUInt32BE(2, 4); // 2 architectures
    writeFileSync(fatMachO, fatBuf);

    const javaBuf = Buffer.alloc(16);
    javaBuf.writeUInt32BE(0xcafebabe, 0);
    javaBuf.writeUInt16BE(0, 4); // minor version 0
    javaBuf.writeUInt16BE(61, 6); // Java 17 major version
    writeFileSync(javaClass, javaBuf);

    writeFileSync(shim, '#!/bin/sh\nexec bun x "$@"\n');
    symlinkSync(macho64, link);

    expect(isMachOBinary(macho64)).toBe(true);
    expect(isMachOBinary(fatMachO)).toBe(true);
    expect(isMachOBinary(javaClass)).toBe(false);
    expect(isMachOBinary(shim)).toBe(false);
    expect(isMachOBinary(link)).toBe(false);

    expect(findMachOBinaries(root)).toEqual([macho64, fatMachO].sort());
  });
});

describe("parseDesignatedRequirement", () => {
  it("extracts designated requirement from both signed and ad-hoc codesign output", () => {
    expect(
      parseDesignatedRequirement(
        'designated => identifier "dev.ramulus.desktop" and certificate leaf = H"ece9ff9a62ab6175ddf4c203e11eb2c7b5963231"\n',
      ),
    ).toBe('identifier "dev.ramulus.desktop" and certificate leaf = H"ece9ff9a62ab6175ddf4c203e11eb2c7b5963231"');

    expect(parseDesignatedRequirement('# designated => cdhash H"97dae0b1d71902271f17e281841b13282776a8f9"\n')).toBe(
      'cdhash H"97dae0b1d71902271f17e281841b13282776a8f9"',
    );
  });
});

describe("signMacAppBundle", () => {
  it("signs resources, native node addons, frameworks, helpers, and outer app inside-out without --deep", () => {
    const root = makeTempDir("ramulus-sign-app-");
    const appPath = join(root, "Ramulus.app");
    const entitlementsPath = join(root, "entitlements.mac.plist");
    writeFileSync(entitlementsPath, "<plist/>");

    const computerBin = join(appPath, "Contents/Resources/bin/ramulus-computer");
    const bunBin = join(appPath, "Contents/Resources/runtimes/bin/bun");
    const npxShim = join(appPath, "Contents/Resources/runtimes/bin/npx");
    const ptyNode = join(appPath, "Contents/Resources/host/node_modules/node-pty/prebuilds/darwin-arm64/pty.node");
    const spawnHelper = join(
      appPath,
      "Contents/Resources/host/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
    );
    const frameworkDir = join(appPath, "Contents/Frameworks/Electron Framework.framework");
    const frameworkMain = join(frameworkDir, "Versions/A/Electron Framework");
    const libffmpeg = join(frameworkDir, "Versions/A/Libraries/libffmpeg.dylib");
    const crashpad = join(frameworkDir, "Versions/A/Helpers/chrome_crashpad_handler");
    const helperApp = join(appPath, "Contents/Frameworks/Electron Helper.app");

    for (const dir of [
      join(appPath, "Contents/Resources/bin"),
      join(appPath, "Contents/Resources/runtimes/bin"),
      join(appPath, "Contents/Resources/host/node_modules/node-pty/prebuilds/darwin-arm64"),
      join(frameworkDir, "Versions/A/Libraries"),
      join(frameworkDir, "Versions/A/Helpers"),
      join(helperApp, "Contents/MacOS"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    for (const bin of [computerBin, bunBin, ptyNode, spawnHelper, frameworkMain, libffmpeg, crashpad]) {
      writeFakeMachO64(bin);
    }
    writeFileSync(npxShim, '#!/bin/sh\nexec "$DIR/bun" x "$@"\n');

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const sha = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    const result = signMacAppBundle(appPath, {
      resolved: { identity: sha, label: "Ramulus Local", mode: "signed", source: "keychain" },
      entitlementsPath,
      execRun: (cmd, args) => {
        calls.push({ cmd, args });
      },
      execCapture: () =>
        `designated => identifier "dev.ramulus.desktop" and certificate leaf = H"${sha.toLowerCase()}"\n`,
    });

    expect(result.signedMode).toBe("signed");
    expect(result.designatedRequirement).toBe(
      `identifier "dev.ramulus.desktop" and certificate leaf = H"${sha.toLowerCase()}"`,
    );

    // Every signing call must avoid `--deep`; only the final verification uses `--verify --deep --strict`.
    const signCalls = calls.filter((c) => !c.args.includes("--verify"));
    for (const call of signCalls) {
      expect(call.cmd).toBe("codesign");
      expect(call.args).not.toContain("--deep");
    }

    // ramulus-computer gets an explicit stable identifier.
    expect(signCalls[0]?.args).toEqual([
      "--force",
      "--sign",
      sha,
      "--identifier",
      COMPUTER_BINARY_IDENTIFIER,
      computerBin,
    ]);

    // Inside-out ordering: resources & native addons -> inner framework binaries -> framework -> helper -> outer app.
    const signedOrder = signCalls.map((c) => c.args[c.args.length - 1]);
    expect(signedOrder).toEqual([
      computerBin,
      bunBin,
      ptyNode,
      spawnHelper,
      crashpad,
      libffmpeg,
      frameworkDir,
      helperApp,
      appPath,
    ]);
    // Main framework binary is not signed separately from its `.framework` bundle, and shell shims are skipped.
    expect(signedOrder).not.toContain(frameworkMain);
    expect(signedOrder).not.toContain(npxShim);

    // Helper and outer app receive entitlements.
    expect(signCalls.find((c) => c.args.at(-1) === helperApp)?.args).toContain("--entitlements");
    expect(signCalls.find((c) => c.args.at(-1) === appPath)?.args).toContain("--entitlements");

    // Developer ID signing enables Hardened Runtime (`--options runtime`) and passes entitlements to ramulus-computer.
    const devCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const devSha = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
    signMacAppBundle(appPath, {
      resolved: {
        identity: devSha,
        label: "Developer ID Application: Example Corp (ABCDE12345)",
        mode: "signed",
        source: "keychain",
      },
      entitlementsPath,
      execRun: (cmd, args) => {
        devCalls.push({ cmd, args });
      },
      execCapture: () =>
        'designated => identifier "dev.ramulus.desktop" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"\n',
    });
    const devSignCalls = devCalls.filter((c) => !c.args.includes("--verify"));
    expect(devSignCalls[0]?.args).toEqual([
      "--force",
      "--sign",
      devSha,
      "--options",
      "runtime",
      "--identifier",
      COMPUTER_BINARY_IDENTIFIER,
      "--entitlements",
      entitlementsPath,
      computerBin,
    ]);
    expect(devSignCalls.every((c) => c.args.includes("--options") && c.args.includes("runtime"))).toBe(true);

    // Strict deep verification runs last.
    expect(calls.at(-1)).toEqual({ cmd: "codesign", args: ["--verify", "--deep", "--strict", appPath] });
  });
});

describe("ensureLocalMacSigningCert", () => {
  it("returns immediately without touching openssl or keychain when Ramulus Local is already valid", () => {
    if (process.platform !== "darwin") return;
    const sha = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
    const calls: string[] = [];
    const result = ensureLocalMacSigningCert({
      execCapture: (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        return `  1) ${sha} "Ramulus Local"\n     1 valid identities found\n`;
      },
      execRun: (cmd, args) => {
        calls.push(`RUN ${cmd} ${args.join(" ")}`);
      },
    });
    expect(result).toEqual({ sha1: sha, name: "Ramulus Local", created: false, trusted: true });
    expect(calls).toEqual(["/usr/bin/security find-identity -v -p codesigning"]);
  });

  it("generates via /usr/bin/openssl, imports with -T /usr/bin/codesign, and trusts for codeSign", () => {
    if (process.platform !== "darwin") return;
    const tempRoot = makeTempDir("ramulus-cert-unit-");
    const fakeKeychain = join(tempRoot, "login.keychain-db");
    writeFileSync(fakeKeychain, "");
    const sha = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";
    let imported = false;
    let trusted = false;
    const captured: Array<{ cmd: string; args: readonly string[] }> = [];
    const ran: Array<{ cmd: string; args: readonly string[] }> = [];

    const result = ensureLocalMacSigningCert({
      tempRoot,
      execCapture: (cmd, args) => {
        captured.push({ cmd, args });
        if (cmd === "/usr/bin/security" && args[0] === "find-identity" && args.includes("-v")) {
          return trusted
            ? `  1) ${sha} "Ramulus Local"\n     1 valid identities found\n`
            : "     0 valid identities found\n";
        }
        if (cmd === "/usr/bin/security" && args[0] === "default-keychain") {
          return `    "${fakeKeychain}"\n`;
        }
        if (cmd === "/usr/bin/security" && args[0] === "find-identity") {
          return imported
            ? `  1) ${sha} "Ramulus Local" (CSSMERR_TP_NOT_TRUSTED)\n`
            : "     0 valid identities found\n";
        }
        if (cmd === "/usr/bin/security" && args[0] === "import") {
          imported = true;
          return "1 identity imported.\n";
        }
        return "";
      },
      execRun: (cmd, args) => {
        ran.push({ cmd, args });
        if (cmd === "/usr/bin/security" && args[0] === "add-trusted-cert") {
          trusted = true;
        }
      },
    });

    expect(result).toEqual({ sha1: sha, name: "Ramulus Local", created: true, trusted: true });
    expect(captured.some((c) => c.cmd === "/usr/bin/openssl" && c.args[0] === "req")).toBe(true);
    expect(captured.some((c) => c.cmd === "/usr/bin/openssl" && c.args[0] === "pkcs12")).toBe(true);
    const importCall = captured.find((c) => c.cmd === "/usr/bin/security" && c.args[0] === "import");
    expect(importCall?.args).toContain("-T");
    expect(importCall?.args).toContain("/usr/bin/codesign");
    expect(importCall?.args).toContain(fakeKeychain);
    expect(ran).toEqual([
      {
        cmd: "/usr/bin/security",
        args: expect.arrayContaining(["add-trusted-cert", "-r", "trustRoot", "-p", "codeSign"]),
      },
    ]);
  });
});
