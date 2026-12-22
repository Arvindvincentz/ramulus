import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { binaryOverrideVar, findAgentBinary, resolveAgentLaunch } from "./internal/process.ts";
import * as managedBinary from "./managed-binary.ts";

describe.skipIf(process.platform === "win32")("managed agent selection", () => {
  let root: string;
  let directory: string;
  let env: NodeJS.ProcessEnv;
  let external: string;

  const find = (options = env) => findAgentBinary("codex", "codex", options, root);
  const publish = (version: string, binary: string) =>
    managedBinary.publishManagedBinary(root, "codex", version, binary);

  async function stage() {
    const binary = join(await mkdtemp(join(directory, "version-")), "codex");
    await writeFile(binary, "#!/bin/sh\n", { mode: 0o700 });
    return binary;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ramulus-binary-")));
    directory = join(root, "codex");
    await mkdir(directory);
    const bin = join(root, "bin");
    env = { PATH: bin };
    await mkdir(bin);
    external = join(bin, "codex");
    await writeFile(external, "#!/bin/sh\n", { mode: 0o700 });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("resolves explicit overrides before managed releases and PATH", async () => {
    const override = binaryOverrideVar("codex");
    expect(await find()).toEqual({ path: external, source: "external" });
    const managed = await stage();
    await publish("1.2.3", managed);
    expect(await find()).toEqual({ path: managed, source: "managed", version: "1.2.3" });
    expect(await find({ ...env, [override]: "codex" })).toEqual({
      path: external,
      source: "external",
      overridden: true,
    });
    expect(await find({ ...env, [override]: managed })).toEqual({
      path: managed,
      source: "external",
      overridden: true,
    });
    expect(await find({ ...env, [override]: join(root, "missing") })).toBeNull();
    expect(await find({ ...env, [override]: directory })).toBeNull();
    expect(await find({ ...env, [override]: "" })).toMatchObject({ path: managed, source: "managed" });
  });

  it("uses the supplied home install directory only after PATH and outside explicit overrides", async () => {
    const home = join(root, "home");
    const homeBin = join(home, ".local", "bin");
    const installed = join(homeBin, "codex");
    await mkdir(homeBin, { recursive: true });
    await writeFile(installed, "#!/bin/sh\n", { mode: 0o700 });

    expect(await find({ HOME: home, PATH: env.PATH })).toEqual({ path: external, source: "external" });
    expect(await find({ HOME: home, PATH: "" })).toEqual({ path: installed, source: "external" });
    expect(await find({ HOME: home, PATH: "", [binaryOverrideVar("codex")]: "codex" })).toBeNull();
    expect(await find({ PATH: "" })).toBeNull();
  });

  it("preserves the caller's environment for native binaries and explicit script overrides", async () => {
    const managed = await stage();
    await publish("1.2.3", managed);
    const native = await resolveAgentLaunch("codex", "codex", { env, managedRoot: root });
    expect(native?.env).toBe(env);

    await writeFile(external, "#!/usr/bin/env node\n");
    const overrideEnv = { ...env, [binaryOverrideVar("codex")]: external };
    const overridden = await resolveAgentLaunch("codex", "codex", { env: overrideEnv, managedRoot: root });
    expect(overridden?.env).toBe(overrideEnv);
  });

  it("reads the persisted replacement and retains the previous release", async () => {
    const first = await stage();
    const second = await stage();
    await publish("1.2.3", first);
    const [beforeOrAfter] = await Promise.all([find(), publish("1.2.4", second)]);
    expect([first, second]).toContain(beforeOrAfter?.path);
    expect(await find()).toEqual({ path: second, source: "managed", version: "1.2.4" });
    expect(await readFile(first, "utf8")).toBe("#!/bin/sh\n");
    expect(JSON.parse(await readFile(join(directory, "current.json"), "utf8"))).toEqual({
      version: "1.2.4",
      entry: second.slice(directory.length + 1),
    });
  });

  it("isolates pending and cached reads across an atomic selection change", async () => {
    const first = await stage();
    const second = await stage();
    await publish("1.2.3", first);
    const read = managedBinary.readManagedBinary;
    const latest = { path: second, source: "managed", version: "1.2.4" };
    const spy = vi.spyOn(managedBinary, "readManagedBinary").mockImplementationOnce(async (...args) => {
      const selected = await read(...args);
      // Finish the replacement and look it up while the first read is still in flight.
      await publish("1.2.4", second);
      expect(await find()).toEqual(latest);
      return selected;
    });
    try {
      expect(await find()).toMatchObject({ path: first, version: "1.2.3" });
      expect(await find()).toEqual(latest);
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects invalid publications while preserving the current selection", async () => {
    const active = await stage();
    await publish("1.2.3", active);
    const release = await mkdtemp(join(directory, "version-"));
    const linked = join(release, "codex");
    await symlink(active, linked);
    const noExecute = join(release, "text");
    await writeFile(noExecute, "#!/bin/sh\n", { mode: 0o600 });

    await expect(publish("1.2.4", linked)).rejects.toThrow("escapes its release directory");
    await expect(publish("1.2.4", external)).rejects.toThrow("entry path");
    await expect(publish("1.2.4", noExecute)).rejects.toMatchObject({ code: "EACCES" });
    await expect(publish("../wrong", active)).rejects.toThrow("version");
    await expect(managedBinary.publishManagedBinary(root, "../codex", "1.2.4", active)).rejects.toThrow("ID");
    expect(await find()).toEqual({ path: active, source: "managed", version: "1.2.3" });
  });

  it("surfaces broken or malformed selections even with an executable on PATH", async () => {
    const selected = await stage();
    await publish("1.2.3", selected);
    await rm(selected);
    await expect(find()).rejects.toMatchObject({ code: "ENOENT" });

    const pointer = join(directory, "current.json");
    await writeFile(pointer, JSON.stringify({ version: "1.2.3", entry: external }));
    await expect(find()).rejects.toThrow("entry path");
    await rm(pointer);
    await symlink(external, pointer);
    await expect(find()).rejects.toThrow("selection file");
  });
});
