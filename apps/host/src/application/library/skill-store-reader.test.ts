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
