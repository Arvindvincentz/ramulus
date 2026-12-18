import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getNativeSyncSpec, type NativeSyncTargetSpec } from "@ramulus/agents";
import {
  type InstructionSetPreview,
  type LibraryInstruction,
  libraryProfileAddress,
  resolveLibraryTarget,
} from "@ramulus/core";
import { CommandError } from "../../command-error.ts";
import type { CommandStore } from "../../ports.ts";
import { resolveEntryResource, resolveInstructionText } from "../catalog.ts";
import { extractMarkerBlock, mergeInstructionBlock, sha256Hex } from "./markers.ts";
import { readInstructionFile } from "./project-instructions.ts";
import { resolveGitInfo } from "./project-sync.ts";

type Change = InstructionSetPreview["changes"][number];
type Part = { name: string; order: number; text: string; extra: boolean };
type Destination = { executor: string; workspaceId: string | null; before: Part[]; after: Part[] };

/** Read-only calculation shared by the preview route and the command's transaction.
 * Include source revisions, resolved linked text and all target bytes in the
 * fingerprint. No instruction text is returned to the caller. */
export function previewInstructionSet(
  repo: CommandStore,
  to: string,
  home: string,
  env: NodeJS.ProcessEnv,
  active: (spec: NativeSyncTargetSpec) => boolean,
  verified?: import("@ramulus/core").NativeSyncStatus["instructionFiles"],
): InstructionSetPreview {
  const settings = repo.librarySettings();
  const from = settings.activeInstructionSetId;
  if (!settings.instructionSets.some((s) => s.id === to))
    throw new CommandError("library_changed", "Instruction set no longer available");
  const workspaces = repo.workspaces();
  const byId = new Map(workspaces.map((ws) => [ws.id, ws]));
  const registered = new Set(workspaces.map((ws) => resolve(ws.path)));
  const destinations = new Map<string, Destination>();
  const dependencies: unknown[] = [from, to, settings.instructionSets, settings.nativeSync];
  for (const entry of repo.library()) {
    if (entry.resource.kind !== "instruction") continue;
    const defaultSet = entry.resource.setId ?? "default";
    if (from === defaultSet || to === defaultSet)
      dependencies.push([entry.id, entry.revision, entry.targets, entry.disabled, entry.offHere]);
    for (const target of entry.targets) {
      const { executor, workspaceId } = target;
      const slot = resolveLibraryTarget(entry, workspaceId, executor);
      if (!slot.enabled) continue;
      const { resource, revision } = resolveEntryResource<LibraryInstruction>(repo, entry, slot);
      const set = resource.setId ?? "default";
      if (set !== from && set !== to) continue;
      const owner = libraryProfileAddress(executor)?.executor ?? executor;
      if (owner !== executor && resolveLibraryTarget(entry, workspaceId, owner).enabled) continue;
      const base = resolveInstructionText(resource).trim();
      const extra = resource.executorAddenda?.[owner]?.trim();
      const text = (extra ? `${base}\n\n${extra}` : base).replaceAll("\r\n", "\n").trim();
      const part = { name: resource.name, order: resource.order, text, extra: !!extra };
      dependencies.push([
        entry.id,
        entry.revision,
        revision,
        set,
        workspaceId,
        executor,
        part.name,
        part.order,
        sha256Hex(text),
      ]);
      const key = JSON.stringify([executor, workspaceId]);
      const dest = destinations.get(key) ?? { executor, workspaceId, before: [], after: [] };
      if (set === from) dest.before.push(part);
      if (set === to) dest.after.push(part);
      destinations.set(key, dest);
    }
  }
  const changes: Change[] = [];
  const files = new Map<
    string,
    { rows: Change[]; hashes: Set<string>; prior: string[]; existing: string | null; malformed: boolean }
  >();
  const receipts = repo.nativeApplied().filter((r) => r.kind === "instruction");
  const roots = new Map<string, string[]>();
  const compare = (a: Part, b: Part) => a.order - b.order;
  for (const { executor, workspaceId, before, after } of destinations.values()) {
    const ws = workspaceId ? byId.get(workspaceId) : undefined;
    const spec = getNativeSyncSpec(executor);
    const prefs = settings.nativeSync;
    const project = spec?.project?.instructionsFile;
    const native =
      spec && active(spec) && (prefs.executors[executor]?.kinds ?? spec.supportedKinds).includes("instruction");
    const row: Change = {
      executor,
      workspaceId,
      workspaceName: ws?.name ?? null,
      file: null,
      state: "session",
      added: after.sort(compare).map((e) => e.name),
      removed: before.sort(compare).map((e) => e.name),
      addenda: [...new Set([...before, ...after].filter((p) => p.extra).map((p) => p.name))],
    };
    const body = after
      .map((p) => p.text)
      .filter(Boolean)
      .join("\n\n");
    if (workspaceId && (!ws || ws.archived || ws.unavailable || !existsSync(ws.path))) {
      changes.push({ ...row, state: "unverified" });
      continue;
    }
    if (!native || (ws ? !prefs.projectSync || !project : !spec?.instructionsFile)) {
      changes.push(row);
      continue;
    }
    let targets: string[];
    if (ws && project) {
      const cached = roots.get(ws.id);
      if (cached) targets = cached;
      else {
        targets = [ws.path];
        if (prefs.followWorktrees?.includes(ws.id)) {
          const git = resolveGitInfo(ws.path);
          for (const sibling of git.worktrees) {
            if (
              !registered.has(resolve(sibling.path)) &&
              existsSync(sibling.path) &&
              git.gitCommonDir &&
              resolveGitInfo(sibling.path, false).gitCommonDir === git.gitCommonDir
            )
              targets.push(sibling.path);
          }
        }
        roots.set(ws.id, targets);
      }
    } else targets = [dirname(spec.instructionsFile?.(home, env) ?? "")];
    for (const root of targets) {
      const relative = ws ? project : basename(spec.instructionsFile?.(home, env) ?? "");
      if (!relative) continue;
      const file = join(root, relative);
      const local = ws && prefs.localInstructionFiles?.some((f) => f.workspaceId === ws.id && f.file === relative);
      const change: Change = { ...row, file, state: local ? "local" : body ? "write" : "withdraw" };
      changes.push(change);
      let group = files.get(file);
      if (!group) {
        const prior = receipts
          .filter((r) => r.path === file)
          .map((r) => r.hash)
          .sort();
        group = { rows: [], hashes: new Set(), prior, existing: null, malformed: false };
        files.set(file, group);
        try {
          const disk = readInstructionFile(root, relative);
          dependencies.push([file, disk === null ? null : sha256Hex(disk), prior]);
          mergeInstructionBlock(disk, null);
          const parsed = extractMarkerBlock(disk ?? "");
          if (parsed.blockBody !== null) group.existing = sha256Hex(parsed.blockBody);
        } catch {
          group.malformed = true;
        }
      }
      if (!local) {
        group.rows.push(change);
        if (body) group.hashes.add(sha256Hex(body));
      }
    }
  }
  for (const group of files.values()) {
    const { hashes, rows, existing, prior, malformed } = group;
    const foreign = existing === null ? prior.length > 0 : !prior.includes(existing) && !hashes.has(existing);
    for (const row of rows) {
      if (malformed) row.state = "unverified";
      else if (hashes.size > 1 || foreign) row.state = "conflict";
      else if (!hashes.size && !prior.length) row.state = "session";
      // Require the current target contents, a matching owner receipt and a
      // verified file on disk. Mirrors have their own receipt per checkout.
      if (verified && row.state === "write" && row.file && existing && hashes.has(existing)) {
        const owner = row.workspaceId === null ? row.executor : `ws:${row.workspaceId}:${row.executor}`;
        const record = receipts.find(
          (r) =>
            r.path === row.file &&
            r.hash === existing &&
            r.entryKey === to &&
            (r.executor === owner || (r.meta?.owner === row.executor && r.executor.startsWith(`${owner}:mirror:`))),
        );
        if (record) verified.push({ path: row.file, executor: row.executor, workspaceId: row.workspaceId, setId: to });
      }
    }
  }
  const version = sha256Hex(JSON.stringify([dependencies, changes]));
  return { from, to, version, changes };
}
