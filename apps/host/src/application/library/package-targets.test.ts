import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PackageSourceProbeResult, Routes } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";

it("assigns only inspected new packages and preserves previous targets on updates", async () => {
  const root = mkdtempSync(join(tmpdir(), "library-package-targets-"));
  const home = join(root, "home");
  const source = join(root, "packages");
  mkdirSync(home);
  for (const [name, native] of [
    ["editor", true],
    ["lead", false],
  ] as const) {
    const dir = join(source, "profiles", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "PROFILE.md"),
      `---
name: ${name}
version: "1.0.0"
description: "Editor for project documentation."
category: knowledge
grantPreset: coordinator
archetype: planner
nativeSubagentEligible: ${native}
---
# Editor

Review the latest project documentation.
`,
    );
  }
  for (const name of ["welcome", "default"]) {
    const dir = join(source, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---
name: ${name}
description: Review onboarding documents
---
# Welcome
Read the project introduction.
`,
    );
  }
  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: join(root, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Library package test",
    },
    { adapters: [createControlledAdapter("codex")], probeOnStart: false, nativeSyncHome: home },
  );
  try {
    const app = createApp(host);
    const request = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const workspaceId = host.snapshot().workspaces[0]?.id;
    expect(workspaceId).toBeTruthy();
    const result = await request(Routes.libraryPackagesProbe, { source });
    const probe = PackageSourceProbeResult.parse(await result.json());
    expect(probe.supportsInitialTargets).toBe(true);
    const selection = (name: string) => {
      const candidate = probe.candidates.find((c) => c.name === name);
      if (!candidate) throw new Error(name);
      return { ...candidate, targets: [{ workspaceId, executor: "codex" }] };
    };
    const save = (initialTargets: unknown[]) =>
      request(Routes.libraryPackagesInstall, { source, initialTargets, replaceExisting: true });
    expect(selection("lead").nativeSubagentEligible).toBe(false);
    expect(selection("editor").nativeSubagentEligible).toBe(true);
    expect((await save([selection("welcome"), selection("lead")])).status).toBe(400);
    expect(
      (await save([{ ...selection("welcome"), targets: [{ workspaceId: "missing", executor: "codex" }] }])).status,
    ).toBe(400);
    expect((await save([{ ...selection("welcome"), digest: "changed" }])).status).toBe(400);
    expect(host.repo.library().some((entry) => entry.resource.name === "welcome")).toBe(false);
    const saved = await save([selection("welcome"), selection("editor")]);
    expect(saved.status, await saved.text()).toBe(200);
    const read = (name: string) => host.repo.library().find((entry) => entry.resource.name === name)?.targets;
    const targets = [{ workspaceId, executor: "codex", mode: "enable" }];
    expect(read("welcome")).toEqual(targets);
    expect(read("editor")).toEqual(targets);
    expect(read("lead")).toEqual([]);
    expect(read("default")).toEqual([]);
    const replaced = await save([{ ...selection("welcome"), targets: [{ workspaceId: null, executor: "codex" }] }]);
    expect(replaced.status).toBe(200);
    expect(read("welcome")).toEqual(targets);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
