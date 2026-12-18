import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { NATIVE_SYNC_SPECS } from "@ramulus/agents";
import type { ExecutorId, NativeSyncProblem } from "@ramulus/core";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import { extractMarkerBlock, mergeInstructionBlock, sha256Hex } from "./markers.ts";

export const MAX_INSTRUCTION_BYTES = 4 * 1024 * 1024;

export function readInstructionFile(root: string, relativePath: string): string | null {
  const parts = relativePath.split(/[\\/]/);
  if (isAbsolute(relativePath) || parts.some((part) => !part || part === "." || part === ".."))
    throw new Error("Invalid instruction path");
  let path = root;
  try {
    for (const part of parts) {
      path = join(path, part);
      if (lstatSync(path).isSymbolicLink()) throw new Error("Instruction path points to a symbolic link");
    }
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_INSTRUCTION_BYTES)
      throw new Error("Expected a regular instruction file up to 4 MiB");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** A recorded delivery can only suppress session injection while the managed text still matches. */

export function currentInstructionBody(record: NativeAppliedRecord): string | null {
  if (record.kind !== "instruction" || record.meta?.mirrorFile) return null;
  try {
    const text = readInstructionFile(dirname(record.path), basename(record.path));
    if (text === null) return null;
    const { blockBody } = extractMarkerBlock(text);
    if (blockBody === null || sha256Hex(blockBody) !== record.hash) return null;
    mergeInstructionBlock(text, null);
    return blockBody;
  } catch {
    return null;
  }
}

export function currentInstructionRecord(record: NativeAppliedRecord): boolean {
  return currentInstructionBody(record) !== null;
}

/** Match entire paragraphs and never remove a substring from other session guidance. */
export function instructionOffset(text: string, value: string) {
  if (!value) return -1;
  return `\n\n${text}\n\n`.indexOf(`\n\n${value}\n\n`);
}

export function appliedInstructionBody(records: readonly NativeAppliedRecord[], setId: string) {
  const record = records.find((r) => r.kind === "instruction" && r.entryKey === setId && !r.meta?.mirrorFile);
  return record ? (currentInstructionBody(record) ?? "") : "";
}

export function preserveProjectFile(repo: CommandStore, workspaceId: string, path: string) {
  const ws = repo.workspace(workspaceId);
  if (!ws) throw new Error("Workspace not found");
  const file = NATIVE_SYNC_SPECS.map((s) => s.project?.instructionsFile).find(
    (f) => f && resolve(ws.path, f) === resolve(path),
  );
  if (!file) throw new Error("Unknown project instruction file");
  repo.write(() => {
    const settings = repo.librarySettings();
    const locals = settings.nativeSync.localInstructionFiles ?? [];
    if (!locals.some((item) => item.workspaceId === workspaceId && item.file === file)) {
      repo.saveLibrarySettings({
        ...settings,
        nativeSync: { ...settings.nativeSync, localInstructionFiles: [...locals, { workspaceId, file }] },
      });
    }
    for (const record of repo.nativeApplied()) {
      if (
        record.kind === "instruction" &&
        record.executor.startsWith(`ws:${workspaceId}:`) &&
        (resolve(record.path) === resolve(path) || record.meta?.mirrorFile === file)
      )
        repo.deleteNativeApplied(record.id);
    }
  });
}

export interface InstructionOwner {
  executor: ExecutorId;
  body: string;
  header?: string | undefined;
}

interface InstructionPlan {
  repo: CommandStore;
  workspaceId: string;
  root: string;
  mirror: boolean;
  file: string;
  owners: InstructionOwner[];
  previous: NativeAppliedRecord[];
  setId: string;
  now: number;
  backup: (path: string) => boolean;
  force?: ReadonlySet<string> | undefined;
  problems: NativeSyncProblem[];
  withdrawn?: Set<string> | undefined;
}

/** One path, one managed block. Decide withdrawal only after collecting every reader. */
export function reconcileInstructionFile(plan: InstructionPlan): boolean {
  const { repo, workspaceId, root, mirror, file, owners, previous, setId, now } = plan;
  const path = join(root, file);
  const executorIds = [
    ...new Set([
      ...owners.map((o) => o.executor),
      ...previous.map((p) => p.meta?.owner ?? p.executor.slice(`ws:${workspaceId}:`.length)),
    ]),
  ].sort();
  const executor = executorIds[0];
  if (!executor) return false;
  const wanted = owners.filter((o) => o.body);
  const divergent = new Set(wanted.map((o) => o.body)).size > 1;
  const body = divergent ? null : (wanted[0]?.body ?? null);
  let current: string | null = null;
  const problem = (issue: NonNullable<NativeSyncProblem["instructionIssue"]>, message: string) => {
    const id =
      "project-instruction:" +
      sha256Hex(JSON.stringify([workspaceId, path, issue, current, wanted.map((o) => [o.executor, o.body])]));
    const p: NativeSyncProblem = {
      id,
      workspaceId,
      executor,
      kind: "instruction",
      name: file,
      entryId: null,
      path,
      detectedAt: now,
      code: issue === "shared_path" ? "unsupported_format" : issue === "modified" ? "user_modified" : "io_error",
      instructionIssue: issue,
      affectedExecutors: executorIds,
      message,
    };
    return p;
  };
  const fail = (p: NativeSyncProblem) => {
    plan.problems.push(p);
    return previous.length > 0;
  };
  if (divergent)
    plan.problems.push(
      problem(
        "shared_path",
        "Different Agent instructions target the same project file. Align the assignments or keep the file local.",
      ),
    );
  if (!body && !previous.length) return false;
  let next: ReturnType<typeof mergeInstructionBlock>;
  try {
    current = readInstructionFile(root, file);
    next = mergeInstructionBlock(current, body, wanted[0]?.header ? { newFileHeader: wanted[0].header } : {});
  } catch {
    return fail(problem("unreadable", "The instruction file or its markers could not be read safely."));
  }
  const parsed = extractMarkerBlock(current ?? "");
  const hash = parsed.blockBody === null ? null : sha256Hex(parsed.blockBody);
  const owned = previous.some((record) => record.hash === hash);
  // A changed file, a removed marker, or an unknown block must not be adopted silently.
  if (!owned && (previous.length || parsed.hasBlock) && hash !== next.blockHash) {
    const conflict = problem("modified", "The project instruction block has changed on disk.");
    if (divergent) return true;
    if (!plan.force?.has(conflict.id)) return fail(conflict);
  }
  if (!body && !parsed.hasBlock) next = { nextContent: current, blockHash: null };
  if (next.nextContent !== current) {
    if (next.nextContent && Buffer.byteLength(next.nextContent) > MAX_INSTRUCTION_BYTES)
      return fail(problem("write_failed", "The resulting file exceeds 4 MiB."));
    if (current !== null) {
      let saved = false;
      try {
        saved = plan.backup(path);
      } catch {
        /* fail closed below */
      }
      if (!saved) return fail(problem("backup_failed", "Could not back up the project file. Nothing was replaced."));
    }
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      if (next.nextContent !== null) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(temp, next.nextContent, {
          flag: "wx",
          mode: current === null ? 0o600 : lstatSync(path).mode & 0o777,
        });
      }
      if (readInstructionFile(root, file) !== current)
        return fail(problem("write_failed", "The file changed while preparing the write. Review it again."));
      if (next.nextContent === null) rmSync(path);
      else if (current === null) linkSync(temp, path);
      else renameSync(temp, path);
      if (readInstructionFile(root, file) !== next.nextContent) throw new Error("Instruction write changed");
    } catch {
      return fail(problem("write_failed", "Could not verify the project instruction file after writing."));
    } finally {
      rmSync(temp, { force: true });
    }
  }
  // Store only one receipt per owner and scope. A mirror must never stand in for the primary file.
  const keep = new Set<string>();
  const records: NativeAppliedRecord[] = [];
  if (next.blockHash)
    for (const owner of wanted) {
      const key = `ws:${workspaceId}:${owner.executor}`;
      const executor = mirror ? `${key}:mirror:${sha256Hex(resolve(root))}` : key;
      const id = `${executor}:instruction:${setId}`;
      keep.add(id);
      if (!previous.some((p) => p.id === id && p.hash === next.blockHash && current === next.nextContent)) {
        records.push({
          id,
          executor,
          kind: "instruction",
          entryKey: setId,
          entryId: null,
          path,
          hash: next.blockHash,
          syncedAt: now,
          ...(mirror ? { meta: { mirrorFile: file, owner: owner.executor } } : {}),
        });
      }
    }
  const retired = previous.filter((p) => !keep.has(p.id));
  if (retired.length || records.length)
    repo.write(() => {
      for (const p of retired) repo.deleteNativeApplied(p.id);
      for (const p of records) repo.saveNativeApplied(p);
    });
  if (previous.length && !next.blockHash && parsed.hasBlock && owned) plan.withdrawn?.add(path);
  return !!next.blockHash;
}

/** Resolve only a known relative target, including conflicts reported in a sibling checkout. */
export function projectInstructionPath(repo: CommandStore, problem: NativeSyncProblem) {
  const ws = problem.workspaceId ? repo.workspace(problem.workspaceId) : null;
  if (
    !ws ||
    !NATIVE_SYNC_SPECS.some((s) => s.project?.instructionsFile === problem.name) ||
    !resolve(problem.path).endsWith(sep + problem.name.split("/").join(sep))
  )
    throw new Error("Unknown instruction target");
  return join(ws.path, problem.name);
}
