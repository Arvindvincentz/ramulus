// Strictly single-Companion private three-tier Markdown Memory service:
// - Architecture invariant: every memory file (`MEMORY.md`, `memory/<topic>.md`,
//   `memory/.archive/YYYY-MM.md`) belongs strictly to ONE Companion instance (`<companionDir>`)
//   and is NEVER shared across Companions or Workbench agents.
// - Clean Markdown + lightweight YAML frontmatter (title, updated, pinned, expires); zero HTML
//   comments, zero backend substring search, zero 3-gram Jaccard heuristics.
// - Revisions split: memory writes ONLY refresh `memoryRevision` (NEVER `runtimeRevision`), so
//   editing memory NEVER resets warm native sessions or clears `nativeRef`.
// - Sidecar access heat (`companion_memory_stats` in SQLite) updated passively with zero Markdown writes.
// - Silent-first automation with atomic rollback snapshots (`state/companions/<id>/memory-snapshots/<snapId>/`);
//   surfaces confirmation conflicts ONLY on major rule contradictions, pinned-file / mass-deletion risks, or secrets.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  COMPANION_HOT_MEMORY_MAX_BYTES,
  COMPANION_HOT_MEMORY_WARN_BYTES,
  COMPANION_WARM_MEMORY_MAX_BYTES,
  COMPANION_WARM_MEMORY_WARN_BYTES,
  detectMemoryChangeRisk,
  extractMemorySummary,
  inferMemoryTier,
  inferMemoryTopic,
  isMemoryFileExpired,
  memoryTitleFromContent,
  normalizeMemoryFilePath,
  normalizeMemoryPath,
  parseMemoryFrontmatter,
  removeMemoryIndexEntry,
  renderDefaultMemoryMd,
  renderMemoryFrontmatter,
  scanMemorySecrets,
  upsertMemoryIndexEntry,
  utf8ByteLength,
} from "@ramulus/companion";
import type {
  CommandOf,
  CompanionInstanceConfig,
  CompanionMemoryConflict,
  CompanionMemoryFileContent,
  CompanionMemoryOverview,
  CompanionMemoryRun,
  CompanionMemoryTier,
  CompanionMemoryTopicFile,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { CompanionDispatcher } from "./dispatcher.ts";
import type { CompanionRegistryService } from "./registry.ts";
import {
  assertCompanionPathContained,
  atomicWriteText,
  type CompanionWorkspaceSyncService,
  companionMemorySnapshotDir,
} from "./workspace-sync.ts";

interface SnapshotFileManifestEntry {
  filePath: string;
  existed: boolean;
  backupRelPath: string;
}

interface SnapshotManifest {
  snapshotId: string;
  runId: string;
  companionId: string;
  createdAt: number;
  files: SnapshotFileManifestEntry[];
}

const SILENT_ORGANIZE_COOLDOWN_MS = 10 * 60_000; // 10 minutes between silent P4 runs

function isoDateFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function appendToArchiveMarkdown(
  existingArchive: string,
  month: string,
  sourceRelPath: string,
  title: string,
  content: string,
  reason?: string,
): string {
  const base = existingArchive.trim() ? existingArchive.trimEnd() : `# Memory Archive (${month})`;
  const parsed = parseMemoryFrontmatter(content);
  const metaParts = [`source: \`${sourceRelPath}\``];
  if (parsed.frontmatter.updated) metaParts.push(`updated: ${parsed.frontmatter.updated}`);
  if (parsed.frontmatter.expires) metaParts.push(`expired: ${parsed.frontmatter.expires}`);
  if (reason?.trim()) metaParts.push(`reason: ${reason.trim()}`);
  const section = `\n\n## ${title}\n_${metaParts.join(" · ")}_\n\n${parsed.body || "(empty)"}\n`;
  return `${base}${section}`;
}

export class CompanionMemoryService {
  private readonly repo: CommandStore;
  private readonly registry: CompanionRegistryService;
  private readonly sync: CompanionWorkspaceSyncService;
  private readonly dispatcher: CompanionDispatcher;
  private readonly dataDir: string;
  private readonly now: () => number;
  /** In-memory cooldown & turn counter for silent P4 auto-extraction per Companion. */
  private readonly lastAutoExtractAt = new Map<string, number>();
  private readonly substantiveTurnsSinceExtract = new Map<string, number>();

  constructor(options: {
    repo: CommandStore;
    registry: CompanionRegistryService;
    sync: CompanionWorkspaceSyncService;
    dispatcher: CompanionDispatcher;
    dataDir: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.registry = options.registry;
    this.sync = options.sync;
    this.dispatcher = options.dispatcher;
    this.dataDir = options.dataDir;
    this.now = options.now ?? Date.now;
  }

  /**
   * Refreshes ONLY `memoryRevision` (soft sync) — NEVER touches `runtimeRevision`,
   * NEVER resets warm sessions, and NEVER clears `nativeRef`.
   */
  private refreshMemoryRevision(companion: CompanionInstanceConfig, changedFiles: string[]): string {
    const snap = this.sync.computeMemorySnapshot(companion.workspacePath);
    if (snap.memoryRevision !== companion.memoryRevision) {
      const updated: CompanionInstanceConfig = {
        ...companion,
        memoryRevision: snap.memoryRevision,
        updatedAt: this.now(),
      };
      this.repo.write(() => {
        this.repo.saveCompanion(updated);
        this.repo.emitCompanionMemoryUpdated(companion.companionId, snap.memoryRevision, changedFiles);
      });
      this.sync.writeManifest(updated);
    } else if (changedFiles.length > 0) {
      this.repo.write(() => {
        this.repo.emitCompanionMemoryUpdated(companion.companionId, snap.memoryRevision, changedFiles);
      });
    }
    return snap.memoryRevision;
  }

  private createSnapshot(companion: CompanionInstanceConfig, runId: string, relPaths: readonly string[]): string {
    const uniquePaths = [...new Set(relPaths)];
    const snapshotId = newId("snap");
    const snapDir = companionMemorySnapshotDir(this.dataDir, companion.companionId, snapshotId);
    mkdirSync(snapDir, { recursive: true, mode: 0o700 });

    const files: SnapshotFileManifestEntry[] = [];
    for (let i = 0; i < uniquePaths.length; i++) {
      const rel = uniquePaths[i];
      if (!rel) continue;
      const checked = assertCompanionPathContained(companion.workspacePath, rel, { allowMissing: true });
      const existed = existsSync(checked.absPath) && statSync(checked.absPath).isFile();
      const backupRelPath = `file-${i}.md`;
      if (existed) {
        const prev = readFileSync(checked.absPath, "utf8");
        atomicWriteText(join(snapDir, backupRelPath), prev, 0o600);
      }
      files.push({ filePath: rel, existed, backupRelPath });
    }

    const manifest: SnapshotManifest = {
      snapshotId,
      runId,
      companionId: companion.companionId,
      createdAt: this.now(),
      files,
    };
    atomicWriteText(join(snapDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
    return snapshotId;
  }

  private listMemoryFilesOnDisk(
    companionDir: string,
    onlyTier?: CompanionMemoryTier,
  ): Array<{
    relPath: string;
    tier: CompanionMemoryTier;
    rawText: string;
    mtimeMs: number;
  }> {
    const out: Array<{ relPath: string; tier: CompanionMemoryTier; rawText: string; mtimeMs: number }> = [];

    const readOne = (relPath: string, tier: CompanionMemoryTier) => {
      try {
        const checked = assertCompanionPathContained(companionDir, relPath, { allowMissing: true });
        if (!existsSync(checked.absPath)) return;
        const st = statSync(checked.absPath);
        if (!st.isFile()) return;
        out.push({
          relPath,
          tier,
          rawText: readFileSync(checked.absPath, "utf8"),
          mtimeMs: Math.round(st.mtimeMs),
        });
      } catch (err) {
        if (err instanceof CommandError && err.code === "invalid_path") throw err;
      }
    };

    if (!onlyTier || onlyTier === "hot") {
      readOne("MEMORY.md", "hot");
    }

    if (!onlyTier || onlyTier === "warm") {
      try {
        const warmDir = assertCompanionPathContained(companionDir, "memory", { allowMissing: true });
        if (existsSync(warmDir.absPath) && statSync(warmDir.absPath).isDirectory()) {
          const names = readdirSync(warmDir.absPath)
            .filter((n) => !n.startsWith(".") && n.endsWith(".md"))
            .sort();
          for (const name of names) {
            readOne(`memory/${name}`, "warm");
          }
        }
      } catch (err) {
        if (err instanceof CommandError && err.code === "invalid_path") throw err;
      }
    }

    if (!onlyTier || onlyTier === "archive") {
      try {
        const archDir = assertCompanionPathContained(companionDir, "memory/.archive", { allowMissing: true });
        if (existsSync(archDir.absPath) && statSync(archDir.absPath).isDirectory()) {
          const names = readdirSync(archDir.absPath)
            .filter((n) => n.endsWith(".md"))
            .sort()
            .reverse();
          for (const name of names) {
            readOne(`memory/.archive/${name}`, "archive");
          }
        }
      } catch (err) {
        if (err instanceof CommandError && err.code === "invalid_path") throw err;
      }
    }

    return out;
  }

  /** Returns strictly private memory overview for ONE Companion (including SQLite sidecar heat stats & run log). */
  overview(companionId: string, query: { tier?: string } = {}): CompanionMemoryOverview {
    const companion = this.registry.checkAvailability(companionId, { throwIfUnavailable: true });
    const onlyTier = query.tier === "hot" || query.tier === "warm" || query.tier === "archive" ? query.tier : undefined;
    const diskFiles = this.listMemoryFilesOnDisk(companion.workspacePath, onlyTier);
    const stats = this.repo.companionMemoryStats(companionId);
    const statByPath = new Map(stats.map((s) => [s.relPath, s]));

    let hotContent = "";
    let hotBytes = 0;
    let hotSecretWarning: string | null = null;
    if (!onlyTier || onlyTier === "hot") {
      const hotEntry = diskFiles.find((f) => f.relPath === "MEMORY.md");
      if (hotEntry) {
        hotContent = hotEntry.rawText;
        hotBytes = utf8ByteLength(hotEntry.rawText);
        const scan = scanMemorySecrets(hotEntry.rawText);
        if (!scan.ok) hotSecretWarning = scan.reason;
      }
    } else {
      const hotChecked = assertCompanionPathContained(companion.workspacePath, "MEMORY.md", { allowMissing: true });
      if (existsSync(hotChecked.absPath) && statSync(hotChecked.absPath).isFile()) {
        hotContent = readFileSync(hotChecked.absPath, "utf8");
        hotBytes = utf8ByteLength(hotContent);
        const scan = scanMemorySecrets(hotContent);
        if (!scan.ok) hotSecretWarning = scan.reason;
      }
    }

    const files: CompanionMemoryTopicFile[] = diskFiles.map((f) => {
      const parsed = parseMemoryFrontmatter(f.rawText);
      const scan = scanMemorySecrets(f.rawText);
      const stat = statByPath.get(f.relPath);
      return {
        relPath: f.relPath,
        tier: f.tier,
        topic: inferMemoryTopic(f.relPath),
        title: memoryTitleFromContent(f.relPath, f.rawText),
        summary: extractMemorySummary(f.rawText),
        sizeBytes: utf8ByteLength(f.rawText),
        updated: parsed.frontmatter.updated ?? isoDateFromMs(f.mtimeMs),
        pinned: Boolean(parsed.frontmatter.pinned),
        expires: parsed.frontmatter.expires ?? null,
        accessCount: stat?.accessCount ?? 0,
        lastAccessedAt: stat?.lastAccessedAt ?? null,
        secretWarning: scan.ok ? null : scan.reason,
      };
    });

    const tierOrder: Record<CompanionMemoryTier, number> = { hot: 0, warm: 1, archive: 2 };
    files.sort((a, b) => {
      const td = tierOrder[a.tier] - tierOrder[b.tier];
      if (td !== 0) return td;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const aAccess = a.lastAccessedAt ?? 0;
      const bAccess = b.lastAccessedAt ?? 0;
      if (aAccess !== bAccess) return bAccess - aAccess;
      return a.relPath.localeCompare(b.relPath);
    });

    const recentRuns = this.repo.companionMemoryRuns(companionId, 30);
    const pendingConflicts: CompanionMemoryConflict[] = [];
    for (const run of recentRuns) {
      if (run.status !== "needs_confirmation") continue;
      for (const c of run.conflicts) {
        if (c.status === "pending") pendingConflicts.push(c);
      }
    }

    return {
      companionId,
      hotPath: "MEMORY.md",
      hotBytes,
      hotLimitBytes: COMPANION_HOT_MEMORY_MAX_BYTES,
      hotContent,
      hotSecretWarning,
      memoryRevision: companion.memoryRevision,
      files,
      recentRuns,
      pendingConflicts,
    };
  }

  /** Reads one memory file belonging strictly to `companionId`, passively bumping SQLite sidecar heat stats. */
  readFile(
    companionId: string,
    rawPath: string,
    opts: { recordAccess?: boolean } = { recordAccess: true },
  ): CompanionMemoryFileContent {
    const companion = this.registry.checkAvailability(companionId, { throwIfUnavailable: true });
    const relPath = normalizeMemoryFilePath(rawPath);
    if (!relPath) {
      throw new CommandError("invalid_path", `Invalid memory path: ${rawPath}`);
    }
    const checked = assertCompanionPathContained(companion.workspacePath, relPath, { allowMissing: false });
    if (!statSync(checked.absPath).isFile()) {
      throw new CommandError("not_found", `Memory file not found: ${relPath}`);
    }
    const content = readFileSync(checked.absPath, "utf8");
    const parsed = parseMemoryFrontmatter(content);
    const scan = scanMemorySecrets(content);

    if (opts.recordAccess !== false) {
      this.repo.recordCompanionMemoryAccess(companionId, relPath, this.now());
    }
    const stat = this.repo.companionMemoryStats(companionId).find((s) => s.relPath === relPath);

    return {
      companionId,
      relPath,
      tier: inferMemoryTier(relPath),
      frontmatter: parsed.frontmatter,
      content,
      body: parsed.body,
      sizeBytes: utf8ByteLength(content),
      accessCount: stat?.accessCount ?? 0,
      lastAccessedAt: stat?.lastAccessedAt ?? null,
      secretWarning: scan.ok ? null : scan.reason,
    };
  }

  /** Passively records access heat from agent tool reads/searches without touching any Markdown file. */
  recordToolMemoryAccess(companionId: string, relPaths: readonly string[]): void {
    const at = this.now();
    const seen = new Set<string>();
    for (const raw of relPaths) {
      const norm = normalizeMemoryFilePath(raw);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      try {
        this.repo.recordCompanionMemoryAccess(companionId, norm, at);
      } catch {
        // Ignore if Companion was deleted mid-turn
      }
    }
  }

  listRuns(companionId: string): CompanionMemoryRun[] {
    this.registry.checkAvailability(companionId, { throwIfUnavailable: true });
    return this.repo.companionMemoryRuns(companionId, 50);
  }

  /** Writes or updates `MEMORY.md` or `memory/<topic>.md` with secret gate, size budget, snapshot & soft revision sync. */
  write(cmd: CommandOf<"companion.memory.write">): Record<string, string> {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    if (companion.status === "archived") {
      throw new CommandError("archived", "Companion is archived");
    }

    const rawTarget = cmd.relPath ?? (cmd.tier === "hot" ? "MEMORY.md" : cmd.topic);
    if (!rawTarget) {
      throw new CommandError("invalid", "Provide topic or relPath for warm memory write");
    }
    const relPath = cmd.tier === "hot" && !cmd.relPath ? "MEMORY.md" : normalizeMemoryFilePath(rawTarget);
    if (!relPath || relPath.startsWith("memory/.archive/")) {
      throw new CommandError("invalid_path", `Invalid writable memory path: ${rawTarget}`);
    }

    const scan = scanMemorySecrets(cmd.content);
    if (!scan.ok) {
      const blockedRun: CompanionMemoryRun = {
        runId: newId("mrun"),
        companionId: companion.companionId,
        kind: "write",
        status: "blocked_secret",
        summary: `Blocked credential write to ${relPath}`,
        changedFiles: [],
        archivedFiles: [],
        snapshotId: null,
        conflicts: [
          {
            conflictId: newId("mcnf"),
            kind: "secret_rejected",
            relPath,
            title: `Secret rejected in ${relPath}`,
            summary: scan.reason,
            existingSnippet: "",
            proposedSnippet: "[redacted]",
            status: "pending",
          },
        ],
        createdAt: this.now(),
      };
      this.repo.write(() => this.repo.saveCompanionMemoryRun(blockedRun));
      throw new CommandError("secret_rejected", scan.reason);
    }

    const target = assertCompanionPathContained(companion.workspacePath, relPath, { allowMissing: true });
    const prevText =
      existsSync(target.absPath) && statSync(target.absPath).isFile() ? readFileSync(target.absPath, "utf8") : "";
    const today = isoDateFromMs(this.now());

    let nextContent: string;
    if (relPath === "MEMORY.md") {
      const cleaned = cmd.content.replace(/\r\n/g, "\n").trim();
      if (cmd.mode === "append" && prevText.trim()) {
        nextContent = `${prevText.trimEnd()}\n${cleaned}\n`;
      } else {
        nextContent = cleaned ? `${cleaned}\n` : renderDefaultMemoryMd();
      }
      const bytes = utf8ByteLength(nextContent);
      if (bytes > COMPANION_HOT_MEMORY_MAX_BYTES) {
        throw new CommandError(
          "hot_budget_exceeded",
          `MEMORY.md exceeds 4 KiB budget (${bytes}/${COMPANION_HOT_MEMORY_MAX_BYTES} bytes). Move details into memory/<topic>.md and keep MEMORY.md as a compact index.`,
        );
      }
    } else {
      const prevParsed = parseMemoryFrontmatter(prevText);
      const incomingParsed = parseMemoryFrontmatter(cmd.content);
      const mergedBody =
        cmd.mode === "append" && prevParsed.body
          ? `${prevParsed.body.trimEnd()}\n\n${incomingParsed.body.trim()}`
          : incomingParsed.body;
      const mergedFm = {
        ...prevParsed.frontmatter,
        ...incomingParsed.frontmatter,
        ...(cmd.title !== undefined ? { title: cmd.title } : {}),
        ...(cmd.pinned !== undefined ? { pinned: cmd.pinned } : {}),
        ...(cmd.expires !== undefined ? { expires: cmd.expires ?? undefined } : {}),
        updated: today,
      };
      if (!mergedFm.title) {
        mergedFm.title = memoryTitleFromContent(relPath, mergedBody);
      }
      if (cmd.expires === null) delete mergedFm.expires;
      nextContent = renderMemoryFrontmatter(mergedFm, mergedBody);
      const bytes = utf8ByteLength(nextContent);
      if (bytes > COMPANION_WARM_MEMORY_MAX_BYTES) {
        throw new CommandError(
          "warm_budget_exceeded",
          `${relPath} exceeds 16 KiB limit (${bytes}/${COMPANION_WARM_MEMORY_MAX_BYTES} bytes). Split into focused topic files.`,
        );
      }
    }

    const finalScan = scanMemorySecrets(nextContent);
    if (!finalScan.ok) {
      throw new CommandError("secret_rejected", finalScan.reason);
    }

    // Check for major direct hard-rule contradiction before blindly overwriting
    if (prevText.trim()) {
      const risk = detectMemoryChangeRisk({
        relPath,
        prevContent: prevText,
        nextContent,
        automated: false,
      });
      if (risk && risk.kind === "contradiction") {
        const runId = newId("mrun");
        const conflictId = newId("mcnf");
        const run: CompanionMemoryRun = {
          runId,
          companionId: companion.companionId,
          kind: "write",
          status: "needs_confirmation",
          summary: risk.summary,
          changedFiles: [],
          archivedFiles: [],
          snapshotId: null,
          conflicts: [
            {
              conflictId,
              kind: "contradiction",
              relPath,
              title: risk.title,
              summary: risk.summary,
              existingSnippet: risk.existingSnippet,
              proposedSnippet: risk.proposedSnippet,
              proposedContent: nextContent,
              status: "pending",
            },
          ],
          createdAt: this.now(),
        };
        this.repo.write(() => this.repo.saveCompanionMemoryRun(run));
        return {
          status: "needs_confirmation",
          runId,
          conflictId,
          relPath,
        };
      }
    }

    const changedFiles = [relPath];
    let updatedHot: string | null = null;
    if (relPath !== "MEMORY.md" && cmd.indexSummary?.trim()) {
      const hotTarget = assertCompanionPathContained(companion.workspacePath, "MEMORY.md", { allowMissing: true });
      const prevHot =
        existsSync(hotTarget.absPath) && statSync(hotTarget.absPath).isFile()
          ? readFileSync(hotTarget.absPath, "utf8")
          : renderDefaultMemoryMd();
      const candidateHot = upsertMemoryIndexEntry(prevHot, {
        relPath,
        topic: inferMemoryTopic(relPath),
        summary: cmd.indexSummary.trim(),
        ...(cmd.indexKeywords?.length ? { keywords: cmd.indexKeywords } : {}),
      });
      if (utf8ByteLength(candidateHot) <= COMPANION_HOT_MEMORY_MAX_BYTES) {
        updatedHot = candidateHot;
        changedFiles.push("MEMORY.md");
      }
    }

    const runId = newId("mrun");
    const snapshotId = this.createSnapshot(companion, runId, changedFiles);

    mkdirSync(dirname(target.absPath), { recursive: true });
    atomicWriteText(target.absPath, nextContent);
    if (updatedHot !== null) {
      const hotTarget = assertCompanionPathContained(companion.workspacePath, "MEMORY.md", { allowMissing: true });
      atomicWriteText(hotTarget.absPath, updatedHot);
    }

    const run: CompanionMemoryRun = {
      runId,
      companionId: companion.companionId,
      kind: "write",
      status: "applied",
      summary: `Updated ${changedFiles.join(", ")}`,
      changedFiles,
      archivedFiles: [],
      snapshotId,
      conflicts: [],
      createdAt: this.now(),
    };
    this.repo.write(() => this.repo.saveCompanionMemoryRun(run));
    const memoryRevision = this.refreshMemoryRevision(companion, changedFiles);

    return {
      status: "applied",
      runId,
      snapshotId,
      relPath,
      memoryRevision,
    };
  }

  /** Toggles `pinned` flag in YAML frontmatter on a warm memory topic file (soft revision sync only). */
  pin(cmd: CommandOf<"companion.memory.pin">): Record<string, string> {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const relPath = normalizeMemoryPath(cmd.relPath);
    if (!relPath) {
      throw new CommandError("invalid_path", `Only warm memory/<topic>.md files can be pinned: ${cmd.relPath}`);
    }
    const target = assertCompanionPathContained(companion.workspacePath, relPath, { allowMissing: false });
    const prev = readFileSync(target.absPath, "utf8");
    const parsed = parseMemoryFrontmatter(prev);
    const { pinned: _oldPinned, ...restFm } = parsed.frontmatter;
    const nextFm = {
      ...restFm,
      updated: isoDateFromMs(this.now()),
      ...(cmd.pinned ? { pinned: true } : {}),
    };
    const nextContent = renderMemoryFrontmatter(nextFm, parsed.body);
    const runId = newId("mrun");
    const snapshotId = this.createSnapshot(companion, runId, [relPath]);
    atomicWriteText(target.absPath, nextContent);

    this.repo.write(() =>
      this.repo.saveCompanionMemoryRun({
        runId,
        companionId: companion.companionId,
        kind: "write",
        status: "applied",
        summary: cmd.pinned ? `Pinned ${relPath}` : `Unpinned ${relPath}`,
        changedFiles: [relPath],
        archivedFiles: [],
        snapshotId,
        conflicts: [],
        createdAt: this.now(),
      }),
    );
    const memoryRevision = this.refreshMemoryRevision(companion, [relPath]);
    return { relPath, pinned: String(cmd.pinned), runId, snapshotId, memoryRevision };
  }

  /** Moves a warm topic file to `memory/.archive/YYYY-MM.md` and cleans up its `MEMORY.md` index row. */
  archive(cmd: CommandOf<"companion.memory.archive">): Record<string, string> {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const relPath = normalizeMemoryPath(cmd.relPath);
    if (!relPath) {
      throw new CommandError("invalid_path", `Only warm memory/<topic>.md files can be archived: ${cmd.relPath}`);
    }
    const target = assertCompanionPathContained(companion.workspacePath, relPath, { allowMissing: false });
    const prev = readFileSync(target.absPath, "utf8");
    const month = isoDateFromMs(this.now()).slice(0, 7);
    const archiveRelPath = `memory/.archive/${month}.md`;
    const archiveTarget = assertCompanionPathContained(companion.workspacePath, archiveRelPath, { allowMissing: true });
    const hotTarget = assertCompanionPathContained(companion.workspacePath, "MEMORY.md", { allowMissing: true });

    const runId = newId("mrun");
    const snapshotId = this.createSnapshot(companion, runId, [relPath, archiveRelPath, "MEMORY.md"]);

    const existingArchive = existsSync(archiveTarget.absPath) ? readFileSync(archiveTarget.absPath, "utf8") : "";
    const title = memoryTitleFromContent(relPath, prev);
    atomicWriteText(
      archiveTarget.absPath,
      appendToArchiveMarkdown(existingArchive, month, relPath, title, prev, cmd.reason),
    );
    unlinkSync(target.absPath);

    const changedFiles = [relPath, archiveRelPath];
    if (existsSync(hotTarget.absPath)) {
      const prevHot = readFileSync(hotTarget.absPath, "utf8");
      const nextHot = removeMemoryIndexEntry(prevHot, relPath);
      if (nextHot !== prevHot) {
        atomicWriteText(hotTarget.absPath, nextHot);
        changedFiles.push("MEMORY.md");
      }
    }

    this.repo.write(() =>
      this.repo.saveCompanionMemoryRun({
        runId,
        companionId: companion.companionId,
        kind: "archive",
        status: "applied",
        summary: `Archived ${relPath} to ${archiveRelPath}`,
        changedFiles,
        archivedFiles: [relPath],
        snapshotId,
        conflicts: [],
        createdAt: this.now(),
      }),
    );
    const memoryRevision = this.refreshMemoryRevision(companion, changedFiles);
    return { runId, snapshotId, archivedFile: relPath, archiveRelPath, memoryRevision };
  }

  /** Deletes a warm or archive memory file (never MEMORY.md) with rollback snapshot. */
  deleteFile(cmd: CommandOf<"companion.memory.delete">): Record<string, string> {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const relPath = normalizeMemoryFilePath(cmd.relPath);
    if (!relPath || relPath === "MEMORY.md") {
      throw new CommandError("invalid_path", "Cannot delete MEMORY.md; edit its contents instead");
    }
    const target = assertCompanionPathContained(companion.workspacePath, relPath, { allowMissing: false });
    const hotTarget = assertCompanionPathContained(companion.workspacePath, "MEMORY.md", { allowMissing: true });

    const runId = newId("mrun");
    const snapshotId = this.createSnapshot(companion, runId, [relPath, "MEMORY.md"]);
    unlinkSync(target.absPath);

    const changedFiles = [relPath];
    if (existsSync(hotTarget.absPath)) {
      const prevHot = readFileSync(hotTarget.absPath, "utf8");
      const nextHot = removeMemoryIndexEntry(prevHot, relPath);
      if (nextHot !== prevHot) {
        atomicWriteText(hotTarget.absPath, nextHot);
        changedFiles.push("MEMORY.md");
      }
    }

    this.repo.write(() =>
      this.repo.saveCompanionMemoryRun({
        runId,
        companionId: companion.companionId,
        kind: "write",
        status: "applied",
        summary: `Deleted ${relPath}`,
        changedFiles,
        archivedFiles: [],
        snapshotId,
        conflicts: [],
        createdAt: this.now(),
      }),
    );
    const memoryRevision = this.refreshMemoryRevision(companion, changedFiles);
    return { runId, snapshotId, deleted: relPath, memoryRevision };
  }

  /**
   * Silent-first memory consolidation & deterministic hard-expiry sweep:
   * 1. Deterministically archives warm topic files with `expires < today` (0 LLM cost).
   * 2. Reconciles missing `MEMORY.md` topic index links when budget permits.
   * 3. In `extract` mode, queues a low-priority `P4` silent extraction/consolidation turn when warranted.
   */
  organize(cmd: CommandOf<"companion.memory.organize">): Record<string, string> {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    if (companion.status === "archived") {
      throw new CommandError("archived", "Companion is archived");
    }

    const today = isoDateFromMs(this.now());
    const month = today.slice(0, 7);
    const archiveRelPath = `memory/.archive/${month}.md`;
    const warmFiles = this.listMemoryFilesOnDisk(companion.workspacePath, "warm");

    const expiredFiles: Array<{ relPath: string; rawText: string }> = [];
    const conflicts: CompanionMemoryConflict[] = [];
    const unindexedWarm: Array<{ relPath: string; title: string; summary: string }> = [];

    const hotTarget = assertCompanionPathContained(companion.workspacePath, "MEMORY.md", { allowMissing: true });
    const prevHot =
      existsSync(hotTarget.absPath) && statSync(hotTarget.absPath).isFile()
        ? readFileSync(hotTarget.absPath, "utf8")
        : renderDefaultMemoryMd();

    // Check hot memory for secrets
    const hotScan = scanMemorySecrets(prevHot);
    if (!hotScan.ok) {
      conflicts.push({
        conflictId: newId("mcnf"),
        kind: "secret_rejected",
        relPath: "MEMORY.md",
        title: "Secret detected in MEMORY.md",
        summary: hotScan.reason,
        existingSnippet: "(contains sensitive credential)",
        proposedSnippet: "Remove secret before L0 context injection can resume.",
        status: "pending",
      });
    }

    for (const wf of warmFiles) {
      const scan = scanMemorySecrets(wf.rawText);
      if (!scan.ok) {
        conflicts.push({
          conflictId: newId("mcnf"),
          kind: "secret_rejected",
          relPath: wf.relPath,
          title: `Secret detected in ${wf.relPath}`,
          summary: scan.reason,
          existingSnippet: "(contains sensitive credential)",
          proposedSnippet: "Clean up sensitive credential from this memory file.",
          status: "pending",
        });
        continue;
      }
      const parsed = parseMemoryFrontmatter(wf.rawText);
      if (isMemoryFileExpired(parsed.frontmatter, today)) {
        if (parsed.frontmatter.pinned) {
          conflicts.push({
            conflictId: newId("mcnf"),
            kind: "pinned_edit",
            relPath: wf.relPath,
            title: `Expired pinned note: ${memoryTitleFromContent(wf.relPath, wf.rawText)}`,
            summary: `Pinned file expired on ${parsed.frontmatter.expires}; confirm before archiving.`,
            existingSnippet: extractMemorySummary(wf.rawText),
            proposedSnippet: `Archive to ${archiveRelPath}`,
            status: "pending",
          });
        } else {
          expiredFiles.push({ relPath: wf.relPath, rawText: wf.rawText });
        }
      } else if (!prevHot.includes(`(${wf.relPath})`)) {
        unindexedWarm.push({
          relPath: wf.relPath,
          title: memoryTitleFromContent(wf.relPath, wf.rawText),
          summary: extractMemorySummary(wf.rawText) || memoryTitleFromContent(wf.relPath, wf.rawText),
        });
      }
    }

    const changedFiles: string[] = [];
    const archivedFiles: string[] = [];
    let nextHot = prevHot;
    let snapshotId: string | null = null;
    const runId = newId("mrun");

    const filesToSnapshot = new Set<string>();
    for (const ef of expiredFiles) {
      filesToSnapshot.add(ef.relPath);
      filesToSnapshot.add(archiveRelPath);
      filesToSnapshot.add("MEMORY.md");
    }
    if (unindexedWarm.length > 0 && hotScan.ok) {
      filesToSnapshot.add("MEMORY.md");
    }

    if (filesToSnapshot.size > 0) {
      snapshotId = this.createSnapshot(companion, runId, [...filesToSnapshot]);
    }

    if (expiredFiles.length > 0) {
      const archiveTarget = assertCompanionPathContained(companion.workspacePath, archiveRelPath, {
        allowMissing: true,
      });
      let archiveText = existsSync(archiveTarget.absPath) ? readFileSync(archiveTarget.absPath, "utf8") : "";
      for (const ef of expiredFiles) {
        const title = memoryTitleFromContent(ef.relPath, ef.rawText);
        archiveText = appendToArchiveMarkdown(archiveText, month, ef.relPath, title, ef.rawText, "expired");
        const efTarget = assertCompanionPathContained(companion.workspacePath, ef.relPath, { allowMissing: true });
        if (existsSync(efTarget.absPath)) unlinkSync(efTarget.absPath);
        nextHot = removeMemoryIndexEntry(nextHot, ef.relPath);
        archivedFiles.push(ef.relPath);
        changedFiles.push(ef.relPath);
      }
      atomicWriteText(archiveTarget.absPath, archiveText);
      changedFiles.push(archiveRelPath);
    }

    if (unindexedWarm.length > 0 && hotScan.ok) {
      for (const item of unindexedWarm) {
        const candidate = upsertMemoryIndexEntry(nextHot, {
          relPath: item.relPath,
          topic: inferMemoryTopic(item.relPath),
          summary: item.summary,
        });
        if (utf8ByteLength(candidate) <= COMPANION_HOT_MEMORY_MAX_BYTES) {
          nextHot = candidate;
        }
      }
    }

    if (nextHot !== prevHot) {
      atomicWriteText(hotTarget.absPath, nextHot);
      changedFiles.push("MEMORY.md");
    }

    const summaryParts: string[] = [];
    if (archivedFiles.length > 0) summaryParts.push(`Archived ${archivedFiles.length} expired note(s)`);
    if (nextHot !== prevHot) summaryParts.push("Synced MEMORY.md index");
    if (conflicts.length > 0) summaryParts.push(`${conflicts.length} item(s) need attention`);

    // Optionally schedule low-priority P4 silent LLM semantic consolidation when requested
    let queuedTurnId: string | null = null;
    if (cmd.mode === "extract") {
      queuedTurnId = this.enqueueSilentExtractTurn(companion, { force: cmd.force, reason: "manual_organize" });
      if (queuedTurnId) summaryParts.push("Queued silent P4 consolidation");
    }

    const runStatus: CompanionMemoryRun["status"] =
      conflicts.length > 0
        ? conflicts.every((c) => c.kind === "secret_rejected")
          ? "blocked_secret"
          : "needs_confirmation"
        : changedFiles.length > 0 || queuedTurnId
          ? "applied"
          : "noop";

    const run: CompanionMemoryRun = {
      runId,
      companionId: companion.companionId,
      kind: cmd.mode === "sweep" ? "expiry_sweep" : "manual_organize",
      status: runStatus,
      summary: summaryParts.length > 0 ? summaryParts.join(" · ") : "Memory is already clean and up to date",
      changedFiles: [...new Set(changedFiles)],
      archivedFiles,
      snapshotId,
      conflicts,
      createdAt: this.now(),
    };
    this.repo.write(() => this.repo.saveCompanionMemoryRun(run));

    const memoryRevision =
      changedFiles.length > 0
        ? this.refreshMemoryRevision(companion, [...new Set(changedFiles)])
        : (companion.memoryRevision ?? "");

    return {
      runId,
      status: run.status,
      archivedCount: String(archivedFiles.length),
      conflictCount: String(conflicts.length),
      ...(snapshotId ? { snapshotId } : {}),
      ...(queuedTurnId ? { queuedTurnId } : {}),
      memoryRevision,
    };
  }

  /**
   * Called passively by CompanionDispatcher / Matter resolution when substantive progress completes.
   * Runs 0-LLM expiry sweep immediately and schedules a quiet P4 silent extraction only when thresholds
   * and cooldown are met.
   */
  maybeScheduleSilentOrganize(
    companionId: string,
    trigger: "chat_turn" | "idle_close" | "matter_resolved",
  ): { swept: boolean; queuedTurnId: string | null } {
    const defaults = this.registry.getDefaults();
    if (!defaults.autoMemoryExtract) return { swept: false, queuedTurnId: null };
    const companion = this.repo.companion(companionId);
    if (!companion || companion.status !== "active") return { swept: false, queuedTurnId: null };

    // 1. Always run deterministic 0-LLM hard-expiry sweep silently if any expired file exists
    let swept = false;
    try {
      const today = isoDateFromMs(this.now());
      const warmFiles = this.listMemoryFilesOnDisk(companion.workspacePath, "warm");
      const hasExpired = warmFiles.some((f) => {
        const parsed = parseMemoryFrontmatter(f.rawText);
        return !parsed.frontmatter.pinned && isMemoryFileExpired(parsed.frontmatter, today);
      });
      if (hasExpired) {
        this.organize({
          type: "companion.memory.organize",
          commandId: newId("cmd"),
          companionId,
          mode: "sweep",
          force: false,
        });
        swept = true;
      }

      if (trigger === "chat_turn") {
        const nextCount = (this.substantiveTurnsSinceExtract.get(companionId) ?? 0) + 1;
        this.substantiveTurnsSinceExtract.set(companionId, nextCount);
      }

      const count = this.substantiveTurnsSinceExtract.get(companionId) ?? 0;
      const hotBytes = (() => {
        try {
          const hot = assertCompanionPathContained(companion.workspacePath, "MEMORY.md", { allowMissing: true });
          return existsSync(hot.absPath) ? statSync(hot.absPath).size : 0;
        } catch {
          return 0;
        }
      })();
      const warmNearCap = warmFiles.some((f) => utf8ByteLength(f.rawText) >= COMPANION_WARM_MEMORY_WARN_BYTES);
      const shouldExtract =
        trigger === "matter_resolved" ||
        (trigger === "idle_close" && count >= 2) ||
        count >= defaults.autoMemoryEveryNTurns ||
        hotBytes >= COMPANION_HOT_MEMORY_WARN_BYTES ||
        warmNearCap;

      if (!shouldExtract) return { swept, queuedTurnId: null };
      const queuedTurnId = this.enqueueSilentExtractTurn(companion, { force: false, reason: trigger });
      if (queuedTurnId) {
        this.substantiveTurnsSinceExtract.set(companionId, 0);
      }
      return { swept, queuedTurnId };
    } catch {
      return { swept, queuedTurnId: null };
    }
  }

  private enqueueSilentExtractTurn(
    companion: CompanionInstanceConfig,
    opts: { force: boolean; reason: string },
  ): string | null {
    const nowMs = this.now();
    const lastAt = this.lastAutoExtractAt.get(companion.companionId) ?? 0;
    if (!opts.force && nowMs - lastAt < SILENT_ORGANIZE_COOLDOWN_MS) {
      return null;
    }
    this.lastAutoExtractAt.set(companion.companionId, nowMs);

    const recentMessages = this.repo.companionMessages(companion.companionId, { limit: 16 }).messages;
    const digestLines = recentMessages
      .filter((m) => m.role !== "system" && m.intent !== "progress")
      .slice(-10)
      .map((m) => `[${m.role}] ${m.text.slice(0, 400).replace(/\s+/g, " ")}`)
      .join("\n");

    const promptText = [
      `[Silent P4 Private Memory Consolidation — trigger: ${opts.reason}]`,
      "Review recent private conversation context alongside YOUR private `MEMORY.md` and `memory/*.md`.",
      "Apply silent-first four-keep / four-reject memory hygiene:",
      "1. Persist only durable user preferences, recurring workflows, stable conventions, or long-horizon facts via `ramulus companion memory write`.",
      "2. Keep `MEMORY.md` <= 4 KiB as concise core preferences + topic index; move detailed notes into `memory/<topic>.md` with clean YAML frontmatter (`title`, `updated`, `pinned`, `expires`) and zero HTML comments.",
      "3. Archive stale or obsolete topic files via `ramulus companion memory archive`.",
      "4. Stay completely silent to the user (`ramulus companion turn silence --id <opId> --reason 'silent_memory_extract'`) UNLESS you discover a major direct contradiction with a pinned/core rule or a credential leak that requires user confirmation.",
      digestLines ? `\nRecent conversation excerpt:\n${digestLines}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      const turn = this.dispatcher.enqueueInternalWake({
        companionId: companion.companionId,
        priority: "P4",
        promptText,
        inputPreview: `Silent memory consolidation (${opts.reason})`,
      });
      return turn.turnId;
    } catch {
      return null;
    }
  }

  /** Restores all snapshotted files from a prior memory run (1-click rollback). */
  rollback(cmd: CommandOf<"companion.memory.rollback">): Record<string, string> {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const run = this.repo.companionMemoryRun(cmd.runId);
    if (!run || run.companionId !== companion.companionId) {
      throw new CommandError("not_found", `Memory run not found: ${cmd.runId}`);
    }
    if (!run.snapshotId) {
      throw new CommandError("invalid", "This memory run has no rollback snapshot");
    }
    if (run.status === "rolled_back") {
      return { runId: run.runId, status: "rolled_back" };
    }

    const snapDir = companionMemorySnapshotDir(this.dataDir, companion.companionId, run.snapshotId);
    const manifestPath = join(snapDir, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new CommandError("not_found", `Memory snapshot manifest missing: ${run.snapshotId}`);
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as SnapshotManifest;
    if (manifest.companionId !== companion.companionId) {
      throw new CommandError("forbidden", "Snapshot belongs to another Companion");
    }

    const restoredFiles: string[] = [];
    for (const entry of manifest.files) {
      const target = assertCompanionPathContained(companion.workspacePath, entry.filePath, { allowMissing: true });
      if (entry.existed) {
        const backupPath = join(snapDir, entry.backupRelPath);
        if (existsSync(backupPath)) {
          atomicWriteText(target.absPath, readFileSync(backupPath, "utf8"));
          restoredFiles.push(entry.filePath);
        }
      } else if (existsSync(target.absPath)) {
        unlinkSync(target.absPath);
        restoredFiles.push(entry.filePath);
      }
    }

    const nowMs = this.now();
    const updatedRun: CompanionMemoryRun = {
      ...run,
      status: "rolled_back",
      resolvedAt: nowMs,
    };
    const rollbackRun: CompanionMemoryRun = {
      runId: newId("mrun"),
      companionId: companion.companionId,
      kind: "rollback",
      status: "applied",
      summary: `Rolled back: ${run.summary}`,
      changedFiles: restoredFiles,
      archivedFiles: [],
      snapshotId: null,
      conflicts: [],
      createdAt: nowMs,
    };
    this.repo.write(() => {
      this.repo.saveCompanionMemoryRun(updatedRun);
      this.repo.saveCompanionMemoryRun(rollbackRun);
    });
    const memoryRevision = this.refreshMemoryRevision(companion, restoredFiles);

    return {
      runId: updatedRun.runId,
      rollbackRunId: rollbackRun.runId,
      status: "rolled_back",
      restoredCount: String(restoredFiles.length),
      memoryRevision,
    };
  }

  /** Resolves a major pending memory conflict (contradiction, pinned edit, mass delete, or secret warning). */
  resolveConflict(cmd: CommandOf<"companion.memory.resolve_conflict">): Record<string, string> {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const run = this.repo.companionMemoryRun(cmd.runId);
    if (!run || run.companionId !== companion.companionId) {
      throw new CommandError("not_found", `Memory run not found: ${cmd.runId}`);
    }
    const targetConflict = run.conflicts.find((c) => c.conflictId === cmd.conflictId);
    if (!targetConflict) {
      throw new CommandError("not_found", `Conflict not found: ${cmd.conflictId}`);
    }

    let snapshotId = run.snapshotId;
    const changedFiles = [...run.changedFiles];

    if (cmd.decision === "accept_proposed") {
      if (targetConflict.kind === "secret_rejected") {
        throw new CommandError("secret_rejected", "Cannot accept content flagged by secret scanner");
      }
      if (targetConflict.kind === "pinned_edit" && !targetConflict.proposedContent) {
        // Archive the expired pinned note
        this.archive({
          type: "companion.memory.archive",
          commandId: newId("cmd"),
          companionId: companion.companionId,
          relPath: targetConflict.relPath,
          reason: "user_confirmed_expired_pinned",
        });
      } else if (targetConflict.proposedContent) {
        const scan = scanMemorySecrets(targetConflict.proposedContent);
        if (!scan.ok) throw new CommandError("secret_rejected", scan.reason);
        const target = assertCompanionPathContained(companion.workspacePath, targetConflict.relPath, {
          allowMissing: true,
        });
        snapshotId = this.createSnapshot(companion, run.runId, [targetConflict.relPath]);
        mkdirSync(dirname(target.absPath), { recursive: true });
        atomicWriteText(target.absPath, targetConflict.proposedContent);
        if (!changedFiles.includes(targetConflict.relPath)) changedFiles.push(targetConflict.relPath);
      }
    }

    const nextConflicts = run.conflicts.map((c) =>
      c.conflictId === cmd.conflictId
        ? {
            ...c,
            status:
              cmd.decision === "accept_proposed"
                ? ("accepted_proposed" as const)
                : cmd.decision === "keep_existing"
                  ? ("kept_existing" as const)
                  : ("dismissed" as const),
          }
        : c,
    );
    const hasPending = nextConflicts.some((c) => c.status === "pending");
    const updatedRun: CompanionMemoryRun = {
      ...run,
      status: hasPending ? "needs_confirmation" : "applied",
      snapshotId,
      changedFiles,
      conflicts: nextConflicts,
      resolvedAt: hasPending ? null : this.now(),
    };
    this.repo.write(() => this.repo.saveCompanionMemoryRun(updatedRun));
    const memoryRevision = this.refreshMemoryRevision(companion, changedFiles);

    return {
      runId: updatedRun.runId,
      conflictId: cmd.conflictId,
      decision: cmd.decision,
      status: updatedRun.status,
      memoryRevision,
    };
  }
}
