import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createHost } from "../../../host.ts";
import { createControlledAdapter } from "../../../testing/controlled-adapter.ts";
import { executeCommand } from "../../commands.ts";
import { importNativeSubagent, preserveNativeFields } from "./subagent-import.ts";

it("preserves native profile metadata without retaining inline connection configurations", () => {
  expect(
    importNativeSubagent(
      '---\nmodel: alpha\neffort: high\nskills: [lint]\nmcpServers: [docs, {"key":"not a portable reference"}]\n---\nInspect.',
      "check",
      false,
    ),
  ).toEqual(
    expect.objectContaining({
      model: "alpha",
      effort: "high",
      optionalLibrarySkills: ["lint"],
      optionalLibraryMcp: ["docs"],
      text: "Inspect.",
    }),
  );
  expect(
    importNativeSubagent(
      'description = "Checks"\nmodel = "alpha"\nmodel_reasoning_effort = "high"\ndeveloper_instructions = """\nInspect.\n"""',
      "check",
      true,
    ),
  ).toEqual(
    expect.objectContaining({
      model: "alpha",
      effort: "high",
      text: "Inspect.",
    }),
  );
});

it("imports a Droid, preserves its original, and edits and assigns to Claude and a project Droid", async () => {
  const root = mkdtempSync(join(tmpdir(), "droid-"));
  const home = join(root, "home");
  const personalDir = join(root, "personal");
  const original = join(home, ".factory", "droids", "check.md");
  const source = "---\nname: check\ndescription: Inspect docs\nmcpServers: [docs]\ntools: [Read]\n---\nReview.";
  mkdirSync(join(home, ".factory", "droids"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(original, source);
  const host = createHost(
    {
      home,
      personalDir,
      dataDir: join(root, "data"),
      port: 0,
      host: "127.0.0.1",
      hostName: "Droid test",
      webDist: null,
    },
    { adapters: [createControlledAdapter("claude")], probeOnStart: false, nativeSyncHome: home },
  );
  try {
    const workspaceId = host.snapshot().workspaces[0]?.id ?? "";
    const inventory = await host.nativeSync.scanNativeInventory();
    expect(inventory.items).toContainEqual(
      expect.objectContaining({ kind: "profile", name: "check", executor: "factory-droid" }),
    );
    const { entryId } = await host.nativeSync.importNativeItem("factory-droid", "profile", "check", {
      targetExecutors: ["factory-droid", "claude"],
    });
    const entry = host.snapshot().library.find((e) => e.id === entryId);
    if (entry?.resource.kind !== "profile") throw Error("Missing profile");
    expect(entry.resource.optionalLibraryMcp).toEqual(["docs"]);
    expect(readFileSync(original, "utf8")).toBe(source);
    const edit = await executeCommand(host, {
      type: "library.update",
      commandId: "edit-droid",
      entryId,
      revision: entry.revision,
      resource: { ...entry.resource, text: "Inspect links." },
    });
    expect(edit.status).toBe("accepted");
    await host.nativeSync.syncNow("edit");
    expect(readFileSync(original, "utf8")).toContain("Inspect links.");
    expect(readFileSync(original, "utf8")).toContain("tools: [Read]");
    expect(host.nativeSync.status().backups.some((b) => b.paths.includes(original))).toBe(true);
    const claude = readFileSync(join(home, ".claude", "agents", "check.md"), "utf8");
    expect(claude).toContain("Inspect links.");
    expect(claude).toContain('  - "docs"');
    expect(
      (
        await executeCommand(host, {
          type: "library.target",
          commandId: "disable-droid",
          entryId,
          target: { workspaceId: null, executor: "factory-droid" },
          enabled: false,
        })
      ).status,
    ).toBe("accepted");
    expect(
      (
        await executeCommand(host, {
          type: "library.target",
          commandId: "project-droid",
          entryId,
          target: { workspaceId, executor: "factory-droid" },
          enabled: true,
        })
      ).status,
    ).toBe("accepted");
    await host.nativeSync.syncNow("project");
    const projectFile = join(personalDir, ".factory", "droids", "check.md");
    expect(readFileSync(projectFile, "utf8")).toContain("Inspect links.");
    writeFileSync(projectFile, "Use my version.");
    await host.nativeSync.syncNow("project");
    expect(readFileSync(projectFile, "utf8")).toBe("Use my version.");
    const conflict = host.nativeSync
      .status()
      .problems.find((p) => p.workspaceId === workspaceId && p.entryId === entryId);
    expect(conflict?.code).toBe("user_modified");
    if (!conflict) throw Error("Missing conflict");
    await host.nativeSync.resolveConflict(conflict.id, "use_ramulus");
    expect(readFileSync(projectFile, "utf8")).toContain("Inspect links.");
    expect(host.nativeSync.status().backups.some((b) => b.paths.includes(projectFile))).toBe(true);
    writeFileSync(projectFile, "Local only");
    await host.nativeSync.syncNow("project");
    await host.nativeSync.resolveConflict(conflict.id, "keep_mine");
    expect(readFileSync(projectFile, "utf8")).toBe("Local only");
    expect(
      host.repo
        .libraryEntry(entryId)
        ?.targets.some((t) => t.executor === "factory-droid" && t.workspaceId === workspaceId),
    ).toBe(false);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("retains source-only native permissions when editing Codex and Claude roles", () => {
  const toml = 'name = "old"\nsandbox_mode = "read-only"\ndeveloper_instructions = """\nOld\n"""\n';
  const updated = 'name = "new"\ndeveloper_instructions = """\nUpdated\n"""\n';
  const next = preserveNativeFields(toml, updated, true);
  expect(next).toContain('sandbox_mode = "read-only"');
  expect(next).not.toContain("Old");
  expect(preserveNativeFields(next, updated, true)).toBe(next);
  const role = "---\nname: old\ntools:\n  - Read\n  - Grep\n---\nOld";
  const edited = "---\nname: edited\n---\nUpdated";
  const result = preserveNativeFields(role, edited, false);
  expect(result).toContain("tools:\n  - Read\n  - Grep");
  expect(result).not.toContain("name: old");
  expect(preserveNativeFields(result, edited, false)).toBe(result);
});
