import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeInventoryItem } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../../../host.ts";
import { createControlledAdapter } from "../../../testing/controlled-adapter.ts";
import { executeCommand } from "../../commands.ts";
import { markNativeSkillVariants } from "./skill-variants.ts";

it("compares file contents only for collisions and keeps private file contents in the Host", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-variants-"));
  try {
    const items: NativeInventoryItem[] = ["codex", "claude"].map((executor) => ({
      kind: "skill",
      name: "review",
      executor,
      path: join(root, executor),
      summary: "Review",
      managedByRamulus: false,
      libraryEntryId: null,
    }));
    for (const { path } of items) {
      mkdirSync(path);
      writeFileSync(join(path, "SKILL.md"), "Review");
    }
    markNativeSkillVariants(items, [], root);
    expect(items.some((i) => i.meta?.skillVariant)).toBe(false);
    writeFileSync(join(root, "claude", "note.md"), "private text");
    markNativeSkillVariants(items, [], root);
    expect(items.every((i) => i.meta?.skillVariant === "native")).toBe(true);
    expect(items[1]?.meta?.skillAdded).toBe("note.md");
    expect(items[0]?.meta?.skillRemoved).toBe("note.md");
    expect(JSON.stringify(items)).not.toContain("private text");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("distinguishes variants that change the same paths and groups identical copies", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-copies-"));
  try {
    const items: NativeInventoryItem[] = ["codex", "claude", "gemini"].map((executor) => ({
      kind: "skill",
      name: "review",
      executor,
      path: join(root, executor),
      summary: "Review",
      managedByRamulus: false,
      libraryEntryId: null,
    }));
    for (const item of items) {
      mkdirSync(item.path);
      writeFileSync(join(item.path, "SKILL.md"), "Review");
      writeFileSync(join(item.path, "extra.md"), item.executor === "claude" ? "one" : "two");
    }
    markNativeSkillVariants(items, [], root);
    expect(items.map((item) => item.meta?.skillChanges)).toEqual(["extra.md", "extra.md", "extra.md"]);
    const fingerprints = items.map((item) => item.meta?.fingerprint);
    expect(fingerprints.every(Boolean)).toBe(true);
    expect(fingerprints[0]).toBe(fingerprints[2]);
    expect(fingerprints[0]).not.toBe(fingerprints[1]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("preserves the Library and Agent copies when importing a variant", async () => {
  const root = mkdtempSync(join(tmpdir(), "native-review-"));
  const home = join(root, "home");
  const source = join(home, ".codex", "skills", "review");
  mkdirSync(source, { recursive: true });
  const local = "---\nname: review\ndescription: Local copy\nnativeTools: [adb, simctl]\n---\n\nLocal review\n";
  writeFileSync(join(source, "SKILL.md"), local);
  const host = createHost(
    {
      home,
      personalDir: join(root, "personal"),
      dataDir: join(root, "data"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Variants",
    },
    {
      adapters: [createControlledAdapter("codex")],
      probeOnStart: false,
      nativeSyncHome: home,
      env: { HOME: home, PATH: "" },
    },
  );
  try {
    const resource = { kind: "skill", name: "review", description: "Library copy", text: "Library review" } as const;
    const added = await executeCommand(host, {
      type: "library.add",
      commandId: "add-review-skill",
      resource,
      targets: [],
    });
    expect(added.status).toBe("accepted");
    const path = join(host.nativeSync.skillStore.ensureMaterialized(resource), "SKILL.md");
    const before = readFileSync(path, "utf8");
    writeFileSync(join(source, "SKILL.md"), before);
    const identical = (await host.nativeSync.scanNativeInventory()).items.find(
      (i) => i.executor === "codex" && i.name === "review",
    );
    expect(identical?.libraryEntryId).toBeTruthy();
    expect(identical?.meta?.skillVariant).toBeUndefined();
    writeFileSync(join(source, "SKILL.md"), local);
    const item = (await host.nativeSync.scanNativeInventory()).items.find(
      (i) => i.executor === "codex" && i.name === "review",
    );
    expect(item?.meta?.skillChanges).toBe("SKILL.md");
    await expect(host.nativeSync.importNativeItem("codex", "skill", "review")).rejects.toThrow(/already exists/);
    expect(readFileSync(path, "utf8")).toBe(before);
    const copy = await host.skillsSource.installFromSource({
      source,
      subpaths: [""],
      targets: [],
      replaceExisting: false,
      coexistOnConflict: true,
      linkLocal: false,
    });
    const variant = copy.installed[0];
    expect(variant?.name).toBe("review-review");
    expect(host.libraryCatalog.getSkill("review-review")?.nativeTools).toEqual(["adb", "simctl"]);
    const again = (await host.nativeSync.scanNativeInventory()).items.find(
      (i) => i.executor === "codex" && i.name === "review",
    );
    expect(again?.meta?.skillImportedAs).toBe(variant?.name);
    const repeat = await host.skillsSource.installFromSource({
      source,
      subpaths: [""],
      targets: [],
      replaceExisting: false,
      coexistOnConflict: true,
      linkLocal: false,
    });
    expect(repeat.installed).toEqual([]);
    expect(repeat.skipped).toEqual(["review"]);
    expect(host.snapshot().library.find((e) => e.id === variant?.entryId)?.targets).toEqual([]);
    expect(existsSync(join(host.nativeSync.skillStore.rootDir, "review-review", "SKILL.md"))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readFileSync(join(source, "SKILL.md"), "utf8")).toBe(local);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
