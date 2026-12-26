import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { prootNpmEnv } from "./proot-npm.ts";

const proc = vi.hoisted(() => new Map<string, string>());
vi.mock(import("node:fs/promises"), async (original) => {
  const fs = await original();
  return { ...fs, readFile: vi.fn(async (file: string) => proc.get(file) ?? "") as unknown as typeof fs.readFile };
});

afterEach(() => {
  proc.clear();
  vi.unstubAllGlobals();
});

it.each([
  ["@opencode/cli", "postinstall.mjs"],
  ["@anthropic-ai/claude-code", "install.cjs"],
])("only changes the %s npm postinstall under PRoot and preserves the caller's options", async (name, script) => {
  const dir = await mkdtemp(join(tmpdir(), "agent npm "));
  const env = { NPM_CONFIG_NODE_OPTIONS: "--no-warnings" };
  try {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    proc.set("/proc/self/status", "TracerPid:\t123\n");
    proc.set("/proc/123/comm", "debugger\n");
    expect(await prootNpmEnv(name, env, dir)).toBe(env);
    proc.set("/proc/123/comm", "proot\n");
    expect(await prootNpmEnv("other", env, dir)).toBe(env);
    const child = await prootNpmEnv(name, env, dir);
    expect(child.npm_config_node_options).toContain("--no-warnings");
    expect(env).toEqual({ NPM_CONFIG_NODE_OPTIONS: "--no-warnings" });
    const entry = join(dir, script);
    const probe = 'try { fs.linkSync("missing", "unused") } catch (error) { process.stdout.write(error.code) }';
    await writeFile(
      entry,
      (script.endsWith(".mjs") ? 'import fs from "node:fs";' : 'const fs = require("node:fs");') + probe,
    );
    const run = (pkg: string, event: string, args = [entry]) =>
      execFileSync(process.execPath, args, {
        cwd: dir,
        env: {
          ...process.env,
          NODE_OPTIONS: child.npm_config_node_options,
          npm_package_name: pkg,
          npm_lifecycle_event: event,
        },
        encoding: "utf8",
      });
    expect(run(name, "postinstall")).toBe("EXDEV");
    if (name === "@anthropic-ai/claude-code") {
      expect(run(name, "postinstall", ["-e", "require('./install.cjs')"])).toBe("EXDEV");
    }
    expect(run(name, "postinstall", ["-e", `const fs = require("node:fs");${probe}`])).toBe("ENOENT");
    expect(run(name, "preinstall")).toBe("ENOENT");
    expect(run("other", "postinstall")).toBe("ENOENT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
