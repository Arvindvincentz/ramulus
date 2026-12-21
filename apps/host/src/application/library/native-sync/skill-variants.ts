import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LibraryEntry, NativeInventoryItem } from "@ramulus/core";
import { shouldIgnoreSkillInstallEntry } from "../skill-store.ts";
import { sha256Hex } from "./markers.ts";

/** Compare only potential collisions. Keep contents (including scripts) out of the inventory.
 * Don't follow links inside a package or claim uninspectable trees match. */
function fingerprints(root: string): Map<string, string> | null {
  const files = new Map<string, string>();
  let bytes = 0;
  let visited = 0;
  function walk(path: string, prefix: string, depth: number): boolean {
    if (depth > 24) return false;
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (shouldIgnoreSkillInstallEntry(item.name)) continue;
      if (++visited > 500) return false;
      const full = join(path, item.name);
      const relative = prefix + item.name;
      if (item.isDirectory()) {
        if (!walk(full, `${relative}/`, depth + 1)) return false;
      } else {
        if (!item.isFile()) return false;
        bytes += lstatSync(full).size;
        if (bytes > 32 * 1024 * 1024) return false;
        files.set(relative, createHash("sha256").update(readFileSync(full)).digest("hex"));
      }
    }
    return true;
  }
  try {
    return walk(root, "", 0) && files.has("SKILL.md") ? files : null;
  } catch {
    return null;
  }
}

/** Keep local variants separate from both the Library copy and one another. A matching
 * name alone must never let a bulk takeover discard a different Agent's own files. */
export function markNativeSkillVariants(
  items: NativeInventoryItem[],
  entries: readonly LibraryEntry[],
  storeRoot: string,
) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const groups = new Map<string, NativeInventoryItem[]>();
  for (const item of items) {
    if (item.kind !== "skill" || item.managedByRamulus || item.meta?.builtinSkill === "true") continue;
    const key =
      item.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || item.name;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const primary = group[0];
    if (!primary || (group.length === 1 && !primary.libraryEntryId)) continue;
    const resource = primary.libraryEntryId ? byId.get(primary.libraryEntryId)?.resource : undefined;
    const library = resource?.kind === "skill" ? resource : null;
    const baseline = library ? join(storeRoot, library.name) : primary.path;
    const reference = fingerprints(baseline);
    const variants = group.map((item) => {
      const copy = item.path === baseline ? reference : fingerprints(item.path);
      if (!copy || !reference) return { item, changes: null, copy };
      const paths = new Set([...reference.keys(), ...copy.keys()]);
      const changes = [...paths].filter((name) => reference.get(name) !== copy.get(name)).sort();
      return { item, changes, copy };
    });
    const divergent = variants.some((v) => v.changes === null || v.changes.length > 0);
    if (!divergent) continue;
    for (const { item, changes, copy } of variants) {
      if (library && changes?.length === 0) continue;
      // Compare the first Agent against a different local tree too, rather than itself.
      const other =
        !library && changes?.length === 0 ? variants.find((v) => v.changes === null || v.changes.length) : undefined;
      const base = other ? other.copy : reference;
      const differences = other ? other.changes : changes;
      const added = differences?.filter((file) => !base?.has(file)) ?? [];
      const removed = differences?.filter((file) => !copy?.has(file)) ?? [];
      const modified = differences?.filter((file) => base?.has(file) && copy?.has(file)) ?? [];
      const imported = entries.find(
        (e) => e.resource.kind === "skill" && e.origin?.kind === "local_dir" && e.origin.path === item.path,
      );
      item.meta = {
        ...item.meta,
        skillVariant: library ? "library" : "native",
        // The change list below is truncated and says nothing about the contents.
        // Reuse the complete file digests, independent of directory traversal order.
        ...(copy
          ? { fingerprint: sha256Hex(JSON.stringify([...copy.keys()].sort().map((path) => [path, copy.get(path)]))) }
          : {}),
        ...(!library ? { skillReference: other?.item.path ?? primary.path } : {}),
        ...(imported ? { skillImportedAs: imported.resource.name } : {}),
        ...(differences === null
          ? {}
          : {
              skillChanges: modified.slice(0, 12).join("\n"),
              skillAdded: added.slice(0, 12).join("\n"),
              skillRemoved: removed.slice(0, 12).join("\n"),
              skillChangeCount: String(differences.length),
            }),
      };
    }
  }
}
