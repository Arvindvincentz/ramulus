import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryEntry, LibrarySkill } from "@ramulus/core";
import { expect, it } from "vitest";
import { SkillStoreService } from "./skill-store.ts";

it("reads the linked Skill directly without installing it and refuses to replace a missing directory with a saved snapshot", () => {
  const root = mkdtempSync(join(tmpdir(), "reader-"));
  try {
    const store = new SkillStoreService(root);
    const linkedDir = join(root, "source");
    const entry: LibraryEntry & { resource: LibrarySkill } = {
      id: "demo",
      revision: 1,
      createdAt: 1,
      targets: [],
      resource: { kind: "skill", name: "demo", description: "Example", text: "Cached text", linkedDir },
    };
    const managed = store.skillDirPath(entry.resource.name);
    expect(store.listFiles(entry).files).toEqual([]);
    expect(() => store.readFile(entry, "SKILL.md")).toThrow(/unavailable/);
    expect(existsSync(store.rootDir)).toBe(false);
    mkdirSync(linkedDir);
    writeFileSync(join(linkedDir, "SKILL.md"), "Live body");
    expect(store.listFiles(entry).files.map((f) => f.path)).toEqual(["SKILL.md"]);
    expect(store.readFile(entry, "SKILL.md").text).toBe("Live body");
    expect(existsSync(managed)).toBe(false);
    rmSync(linkedDir, { recursive: true });
    mkdirSync(managed, { recursive: true });
    writeFileSync(join(managed, "SKILL.md"), "Other folder");
    expect(store.listFiles(entry).files).toEqual([]);
    expect(() => store.writeFile(entry, "SKILL.md", "Replacement")).toThrow(/unavailable/);
    expect(() => store.deleteFile(entry, "examples/foo.txt")).toThrow(/unavailable/);
    expect(() => store.ensureMaterialized(entry.resource)).toThrow(/unavailable/);
    expect(readFileSync(join(managed, "SKILL.md"), "utf8")).toBe("Other folder");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("preserves registered native tools through editor saves and respects changes in SKILL.md", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-tools-"));
  try {
    const store = new SkillStoreService(root);
    const entry: LibraryEntry & { resource: LibrarySkill } = {
      id: "demo",
      revision: 1,
      createdAt: 1,
      targets: [],
      resource: {
        kind: "skill",
        name: "check-device",
        description: "Inspect a device",
        text: "Check connections",
        nativeTools: ["gh", "adb"],
      },
    };
    store.syncFromResource(entry.resource);
    const { text } = store.readFile(entry, "SKILL.md");
    expect(text).toContain('nativeTools: ["gh","adb"]');
    const saved = store.writeFile(entry, "SKILL.md", text.replace("connections", "devices"));
    expect(saved.updatedSkill.nativeTools).toEqual(["gh", "adb"]);
    const changed = store.writeFile(entry, "SKILL.md", text.replace('["gh","adb"]', "[simctl]"));
    expect(changed.updatedSkill.nativeTools).toEqual(["simctl"]);
    const invalid = store.writeFile(entry, "SKILL.md", text.replace('["gh","adb"]', "[unregistered]"));
    expect(invalid.updatedSkill.nativeTools).toBeUndefined();
    const removed = store.writeFile(entry, "SKILL.md", text.replace(/^nativeTools: .*$/m, ""));
    expect(removed.updatedSkill.nativeTools).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not create a missing store during a read or resurrect a removed reference on guarded save", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-read-"));
  try {
    const store = new SkillStoreService(root);
    const entry: LibraryEntry & { resource: LibrarySkill } = {
      id: "demo",
      revision: 1,
      createdAt: 1,
      targets: [],
      resource: {
        kind: "skill",
        name: "demo",
        description: "Example",
        text: "# Demo",
        references: { "guide.md": "notes" },
      },
    };
    expect(store.listFiles(entry).files).toEqual([]);
    expect(() => store.readFile(entry, "SKILL.md")).toThrow(/unavailable/);
    expect(existsSync(store.rootDir)).toBe(false);
    store.syncFromResource(entry.resource);
    const file = store.readFile(entry, "references/guide.md");
    const path = join(store.skillDirPath("demo"), file.path);
    rmSync(path);
    expect(() => store.writeFile(entry, file.path, "Changes", { expectedHash: file.hash })).toThrow(/removed/);
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
