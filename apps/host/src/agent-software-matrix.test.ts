// Exercise the real runner and Host from installer selection through version
// verification. All downloads and executable payloads are local fixtures.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { AGENT_MANIFESTS } from "@ramulus/agents";
import { expect, it, vi } from "vitest";
import { AgentSoftware } from "./agents/software.ts";

const windows = process.platform === "win32";

async function launcher(dir: string, command: string, body: string) {
  const binary = join(dir, windows ? `${command}.cmd` : command);
  if (windows) {
    await writeFile(join(dir, `${command}.cjs`), body);
    await writeFile(binary, `@echo off\r\nnode "%~dp0${command}.cjs" %*\r\n`);
  } else {
    await writeFile(binary, `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
  }
  return binary;
}

it.each(AGENT_MANIFESTS)(
  "installs and updates $id using its declared commands",
  async (manifest) => {
    const { id, installer, command } = manifest;
    if (!installer || !command) throw new Error("Missing software recipe");
    const scriptUrl = windows ? installer.windowsPsUrl : installer.unixScriptUrl;
    const home = await mkdtemp(join(tmpdir(), "Agent CLI "));
    const tools = join(home, "tools");
    const bin = scriptUrl
      ? join(home, ".local", "bin")
      : join(home, "lib", "node_modules", installer.npmPackage!, "bin");
    const versionFile = join(home, "version");
    const log = join(home, "calls");
    const software = new AgentSoftware(
      join(home, "executors"),
      {
        env: {
          HOME: home,
          USERPROFILE: home,
          SystemRoot: process.env.SystemRoot,
          PATH: [tools, bin, dirname(process.execPath)].join(delimiter),
          TMPDIR: home,
          TEMP: home,
          VERSION_FILE: versionFile,
          CALLS: log,
        },
        tools: { supported: () => false },
      },
      () => null,
      () => {},
    );
    const download = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (!scriptUrl || String(input) !== scriptUrl) return new Response(null, { status: 404 });
      return Object.defineProperty(new Response("# fixture installer"), "url", { value: scriptUrl });
    });
    try {
      await mkdir(tools);
      await mkdir(bin, { recursive: true });
      const body = `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      const { VERSION_FILE, CALLS } = process.env;
      if (args[0] === "--version") {
        console.log(fs.readFileSync(VERSION_FILE, "utf8"));
      } else {
        const first = !fs.existsSync(VERSION_FILE);
        fs.appendFileSync(CALLS, JSON.stringify({ args, configure: process.env.CONFIGURE }) + "\\n");
        if (first) fs.renameSync(process.env.PENDING, process.env.EXECUTABLE);
        fs.writeFileSync(VERSION_FILE, first ? "1.0.0" : "2.0.0");
      }
    `;
      const exe = await launcher(bin, command, body);
      const pending = `${exe}.pending`;
      await rename(exe, pending);
      const install = `process.env.PENDING = ${JSON.stringify(pending)}; process.env.EXECUTABLE = ${JSON.stringify(exe)};\n`;
      await launcher(tools, scriptUrl ? (windows ? "powershell" : "bash") : "npm", install + body);
      const strategy = scriptUrl ? "native_default" : "npm_global";
      const before = await software.status(id);
      expect(before?.availableStrategies).toContain(strategy);
      if (scriptUrl) {
        await expect(software.request(id, { action: "install", strategy })).rejects.toMatchObject({
          code: "confirmation_required",
        });
        expect(download).not.toHaveBeenCalled();
      }
      await software.request(id, { action: "install", strategy, confirmedExternalInstaller: true, version: "1.0.0" });
      const verified = async (version: string) =>
        vi.waitFor(
          async () => {
            const row = await software.status(id);
            expect(row, row?.error ?? id).toMatchObject({
              phase: "complete",
              installedVersion: version,
              canUpdate: true,
            });
          },
          { timeout: 5000 },
        );
      await verified("1.0.0");
      await software.request(id, { action: "update", version: "2.0.0" });
      await verified("2.0.0");
      const calls = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(calls).toHaveLength(2);
      if (scriptUrl) {
        expect(download).toHaveBeenCalledTimes(1);
        if (id === "goose") expect(calls[0].configure).toBe("false");
        expect(calls[1].args).toEqual(id === "opencode" ? ["upgrade", "2.0.0"] : installer.selfUpdateArgs);
      } else {
        expect(calls[0].args).toContain(`${installer.npmPackage}@1.0.0`);
        expect(calls[1].args).toContain(`${installer.npmPackage}@2.0.0`);
      }
    } finally {
      download.mockRestore();
      await software.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  15000,
);

it.each(["missing", "replaced"])("recovers a %s native executable without a second updater", async (mode) => {
  const home = await mkdtemp(join(tmpdir(), "native-recovery-"));
  const binary = join(home, ".local", "bin");
  await mkdir(binary, { recursive: true });
  const path = await launcher(binary, "agy", 'console.log("1.0.0");');
  const original = await readFile(path);
  const nativeUpdate = vi.fn(async () => {
    await rm(path);
    if (mode === "replaced") await writeFile(path, "other installation", { mode: 0o700 });
    throw new Error("interrupted while replacing CLI");
  });
  const activated = vi.fn();
  const software = new AgentSoftware(
    join(home, "executors"),
    {
      env: { PATH: binary, HOME: home, USERPROFILE: home },
      tools: { nativeUpdate },
    },
    () => null,
    activated,
  );
  try {
    const results = await Promise.allSettled(
      [1, 2].map(() => software.request("agy", { action: "update", version: "2.0.0" })),
    );
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    await vi.waitFor(async () => expect((await software.status("agy"))?.phase).toBe("failed"), { timeout: 5000 });
    expect(nativeUpdate).toHaveBeenCalledTimes(1);
    expect(activated).not.toHaveBeenCalled();
    expect(await readFile(path)).toEqual(mode === "missing" ? original : Buffer.from("other installation"));
    const backups = (await readdir(binary)).filter((name) => name.startsWith(".ramulus-update-"));
    if (mode === "replaced") {
      expect(backups).toHaveLength(1);
      expect(await readFile(join(binary, backups[0]!, basename(path)))).toEqual(original);
    } else {
      expect(backups).toHaveLength(0);
    }
  } finally {
    await software.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("stops fallback when a successful installer leaves a broken command", async () => {
  const home = await mkdtemp(join(tmpdir(), "partial-install-"));
  const bin = join(home, "bin");
  await mkdir(bin);
  await launcher(bin, "npm", "process.exit(1)");
  await launcher(bin, "brew", "process.exit(1)");
  const nativeInstall = vi.fn(async () => {
    await launcher(bin, "codex", "process.exit(1)");
  });
  const software = new AgentSoftware(
    join(home, "executors"),
    {
      env: { HOME: home, USERPROFILE: home, PATH: [bin, dirname(process.execPath)].join(delimiter) },
      tools: { nativeInstall, supported: () => false },
    },
    () => null,
    () => {},
  );
  try {
    await software.request("codex", { action: "install" });
    await vi.waitFor(
      async () =>
        expect(await software.status("codex")).toMatchObject({
          phase: "failed",
          error: expect.stringContaining("--version"),
        }),
      { timeout: 5000 },
    );
    expect(nativeInstall).toHaveBeenCalledTimes(1);
  } finally {
    await software.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("upgrades a real offline npm installation through the platform launcher", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "Agent CLI 工具 ")));
  const tools = join(home, "tools");
  const appData = join(home, "AppData", "Roaming");
  const prefix = windows ? join(appData, "npm") : join(home, ".local");
  const bin = windows ? prefix : join(prefix, "bin");
  const nodeDir = dirname(process.execPath);
  const npm = join(nodeDir, windows ? "." : "../lib", "node_modules/npm/bin/npm-cli.js");
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    SystemRoot: process.env.SystemRoot,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    PATH: [tools, bin, nodeDir].join(delimiter),
    NPM_CONFIG_PREFIX: prefix,
    NPM_CONFIG_CACHE: join(home, "cache"),
    NPM_CONFIG_OFFLINE: "true",
    NPM_CONFIG_IGNORE_SCRIPTS: "true",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
  };
  const software = new AgentSoftware(
    join(home, "executors"),
    { env },
    () => null,
    () => {},
  );
  const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
  try {
    await mkdir(tools);
    await mkdir(bin, { recursive: true });
    // Substitute only the package spec. npm owns extraction, permissions,
    // symlinks and the Windows .cmd shim. Never use the host's global prefix.
    await launcher(
      tools,
      "npm",
      `
      const specs = ${JSON.stringify(["1.0.0", "2.0.0"].map((v) => `@google/gemini-cli@${v}`))};
      const index = specs.indexOf(process.argv.pop());
      if (index < 0) process.exit(2);
      const archives = ${JSON.stringify(["1.0.0", "2.0.0"].map((v) => join(home, `google-gemini-cli-${v}.tgz`)))};
      process.argv[1] = ${JSON.stringify(npm)};
      process.argv.push("--offline", "--ignore-scripts", archives[index]);
      require(process.argv[1]);
    `,
    );
    for (const version of ["1.0.0", "2.0.0"]) {
      await writeFile(
        join(home, "package.json"),
        JSON.stringify({
          name: "@google/gemini-cli",
          version,
          bin: { gemini: "cli.cjs" },
          files: ["cli.cjs"],
        }),
      );
      await writeFile(join(home, "cli.cjs"), '#!/usr/bin/env node\nconsole.log(require("./package.json").version);\n');
      await promisify(execFile)(process.execPath, [npm, "pack", "--offline", "--ignore-scripts"], {
        cwd: home,
        env,
        timeout: 15000,
      });
      await software.request(
        "gemini",
        version === "1.0.0" ? { action: "install", strategy: "npm_global", version } : { action: "update", version },
      );
      await vi.waitFor(
        async () => {
          const status = await software.status("gemini");
          expect(status, status?.logTail.join("\n")).toMatchObject({
            phase: "complete",
            installedVersion: version,
            provenance: { kind: "package_manager", manager: "npm", scope: "global" },
          });
          expect(
            status?.provenance?.kind === "package_manager" && status.provenance.prefix?.replaceAll("\\", "/"),
          ).toBe(prefix.replaceAll("\\", "/"));
        },
        { timeout: 15000 },
      );
    }
  } finally {
    probe.mockRestore();
    await software.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60000);
