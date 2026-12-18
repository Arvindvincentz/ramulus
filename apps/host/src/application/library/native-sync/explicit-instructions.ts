// Operator-initiated writes use the exact file the operator reviewed, even when
// it isn't one of the selected executor's usual native instruction files.
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NATIVE_SYNC_SPECS } from "@ramulus/agents";
import { type ExecutorId, estimateTokens } from "@ramulus/core";
import type { CommandStore } from "../../ports.ts";
import type { LibraryCatalogService } from "../catalog.ts";
import type { NativeSyncBackupStore } from "./backups.ts";
import { extractMarkerBlock, mergeInstructionBlock, sha256Hex } from "./markers.ts";
import { MAX_INSTRUCTION_BYTES, preserveProjectFile, readInstructionFile } from "./project-instructions.ts";

const projectFiles = new Set(
  NATIVE_SYNC_SPECS.flatMap((s) => (s.project?.instructionsFile ? [s.project.instructionsFile] : [])),
);
const allowedFiles = new Set([
  ...projectFiles,
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "GEMINI.md",
  ".cursorrules",
  ".clinerules",
]);

type Workspace = { id: string; path: string };
type Selection = { file: string; executor: ExecutorId };

export class InstructionWriteError extends Error {
  readonly code: "preview_changed" | "backup_failed" | "invalid" | "empty";
  constructor(code: InstructionWriteError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export function prepareInstructionWrite(catalog: LibraryCatalogService, ws: Workspace, input: Selection) {
  if (!allowedFiles.has(input.file)) throw new InstructionWriteError("invalid", "Unknown workspace instruction file");
  const fileText = readInstructionFile(ws.path, input.file);
  const preview = catalog.previewEffective(ws.id, input.executor);
  // The command writes the full Library text. Other files, rules, and personal
  // settings must never be included in a write preview for this path.
  preview.instructionBlocks =
    fileText === null
      ? []
      : [
          {
            source: "native_file",
            label: input.file,
            text: fileText,
            tokens: estimateTokens(fileText),
            bytes: Buffer.byteLength(fileText),
          },
        ];
  const version = sha256Hex(
    JSON.stringify([ws.id, ws.path, input.file, input.executor, fileText, preview.instructions]),
  );
  return { version, preview, local: projectFiles.has(input.file) };
}

function changed(): never {
  throw new InstructionWriteError(
    "preview_changed",
    "The file or instructions changed. Review the latest version before writing.",
  );
}

export function writeReviewedInstructions(
  repo: CommandStore,
  catalog: LibraryCatalogService,
  backups: NativeSyncBackupStore,
  ws: Workspace,
  input: Selection & { version?: string | undefined },
) {
  const { version, preview, local } = prepareInstructionWrite(catalog, ws, input);
  if (input.version !== undefined && input.version !== version) changed();
  const existing = preview.instructionBlocks[0]?.text ?? null;
  const targetPath = join(ws.path, input.file);
  if (!preview.instructions.trim())
    throw new InstructionWriteError(
      "empty",
      "No Library instructions available to write for this workspace and executor",
    );
  const { nextContent } = mergeInstructionBlock(existing, preview.instructions);
  if (nextContent === null) throw new InstructionWriteError("empty", "No instructions to write");
  if (Buffer.byteLength(nextContent) > MAX_INSTRUCTION_BYTES)
    throw new InstructionWriteError("invalid", "The resulting file exceeds 4 MiB.");
  if (nextContent !== existing) {
    if (existing !== null) {
      // Legacy clients may append a first block but cannot replace one blindly.
      if (!input.version && extractMarkerBlock(existing).hasBlock) changed();
      let backedUp = false;
      try {
        backedUp = backups.snapshot([targetPath], "workspace-write-block")?.paths.includes(targetPath) ?? false;
      } catch {
        /* fail closed */
      }
      if (!backedUp)
        throw new InstructionWriteError("backup_failed", "Could not back up the original instruction file");
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    const temporary = `${targetPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, nextContent, { flag: "wx", mode: 0o600 });
      if (readInstructionFile(ws.path, input.file) !== existing) changed();
      if (existing === null) {
        // link instead of rename so a file created after the preview is never replaced.
        try {
          linkSync(temporary, targetPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") changed();
          throw err;
        }
      } else {
        chmodSync(temporary, statSync(targetPath).mode & 0o777);
        renameSync(temporary, targetPath);
      }
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  if (readInstructionFile(ws.path, input.file) !== nextContent) changed();
  if (local) preserveProjectFile(repo, ws.id, targetPath);
  return { existed: existing !== null, bytes: Buffer.byteLength(nextContent, "utf8") };
}
