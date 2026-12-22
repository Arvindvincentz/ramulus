// Dual-plane publication (companion.publish with opId idempotency & 409 command_conflict,
// immutable artifact storage, companion.turn.silence, companion.choice.answer), Matters CRUD + MATTER.md,
// and Stage 1 companion.worker.report handling.
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isCompanionProgressUpdate, parseMatterMd, renderMatterMd, sanitizeCompanionSlug } from "@ramulus/companion";
import type {
  CommandOf,
  CompanionArtifact,
  CompanionMatter,
  CompanionPublicMessage,
  CompanionTokenPrincipal,
  CompanionTurn,
  CompanionWorkerSession,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { CompanionRegistryService } from "./registry.ts";
import {
  assertCompanionPathContained,
  atomicWriteText,
  companionArtifactsDir,
  companionFileVersion,
  companionTurnOutputDir,
  isPathInside,
} from "./workspace-sync.ts";

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

function hashPayload(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function mapTurnSourceToMessageSource(
  sourceKind: CompanionTurn["sourceKind"] | undefined,
): CompanionPublicMessage["sourceKind"] {
  switch (sourceKind) {
    case "cli":
      return "cli";
    case "schedule":
      return "schedule";
    case "internal_wake":
      return "worker_wake";
    case "ramulus_event":
    case "filesystem":
    case "webhook":
    case "mcp":
      return "trigger";
    default:
      return "chat";
  }
}

function safeArtifactFilename(name: string): string {
  const clean = basename(name)
    .replace(/[/\\:\0<>|"?*]/g, "_")
    .trim();
  return clean || "artifact.bin";
}

export interface PublicationCallbacks {
  onWorkerReported?: (
    worker: CompanionWorkerSession,
    status: CommandOf<"companion.worker.report">["status"],
    turnId: string,
  ) => void;
  hasWorkerFollowUp?: (workerId: string) => boolean;
  onChoiceAnswered?: (companionId: string, text: string, matterId: string | null) => Promise<void> | void;
  onMessagePublished?: (message: CompanionPublicMessage) => Promise<void> | void;
}

export class CompanionPublicationService {
  private readonly repo: CommandStore;
  private readonly registry: CompanionRegistryService;
  private readonly hostId: string;
  private readonly dataDir: string;
  private readonly now: () => number;
  private callbacks: PublicationCallbacks = {};

  constructor(options: {
    repo: CommandStore;
    registry: CompanionRegistryService;
    hostId: string;
    dataDir: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.registry = options.registry;
    this.hostId = options.hostId;
    this.dataDir = options.dataDir;
    this.now = options.now ?? Date.now;
  }

  attachCallbacks(callbacks: PublicationCallbacks): void {
    this.callbacks = callbacks;
  }

  private requireMainPrincipal(
    principal: CompanionTokenPrincipal | null | undefined,
    companionId: string,
    turnId?: string | null,
  ): CompanionTokenPrincipal {
    if (!principal) {
      throw new CommandError("forbidden", "This operation requires an authenticated Companion turn token");
    }
    if (principal.role !== "main") {
      throw new CommandError("forbidden", `Companion ${principal.role} sessions cannot publish to the public stream`);
    }
    if (principal.companionId !== companionId) {
      throw new CommandError("forbidden", "Companion token cannot act on a different Companion");
    }
    if (turnId && turnId !== principal.turnId) {
      throw new CommandError("forbidden", "Companion token cannot act on a different turn");
    }
    return principal;
  }

  publish(
    cmd: CommandOf<"companion.publish">,
    principal: CompanionTokenPrincipal | null | undefined,
  ): Record<string, string> {
    const verified = this.requireMainPrincipal(principal, cmd.companionId, cmd.turnId);
    const companionId = verified.companionId;
    const turnId = verified.turnId;
    const companion = this.registry.requireCompanion(companionId);

    const payloadHash = hashPayload({
      intent: cmd.intent,
      text: cmd.text,
      mood: cmd.mood ?? null,
      artifacts: cmd.artifacts ?? [],
      refs: cmd.refs ?? [],
      choices: cmd.choices ?? [],
      matterId: cmd.matterId ?? null,
      urgency: cmd.urgency,
    });

    const existingOp = this.repo.companionPublishOp(companionId, cmd.opId);
    if (existingOp) {
      if (existingOp.payloadHash !== payloadHash) {
        throw new CommandError(
          "command_conflict",
          `Publish opId "${cmd.opId}" was already used with a different payload`,
        );
      }
      return {
        messageId: existingOp.messageId,
        seq: String(existingOp.data.seq ?? ""),
        opId: cmd.opId,
        deduplicated: "true",
      };
    }

    if (cmd.matterId) {
      const matter = this.repo.companionMatter(cmd.matterId);
      if (!matter || matter.companionId !== companionId) {
        throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
      }
    }

    const ts = this.now();
    if (cmd.intent !== "progress") {
      this.repo.delta({
        type: "companion.phase",
        companionId,
        turnId,
        phase: "publishing",
        startedAt: ts,
      });
    }

    const messageId = newId("cmsg");
    const artifacts: CompanionArtifact[] = [];
    const turnOutDir = companionTurnOutputDir(this.dataDir, companionId, turnId);

    for (const artInput of cmd.artifacts ?? []) {
      let resolvedAbs: string;
      let sourceRelPath: string | null = null;
      // Resolve inside <companionDir> first; if not inside <companionDir>, allow turn's private outputDirectory.
      try {
        const insideCompanion = assertCompanionPathContained(companion.workspacePath, artInput.path);
        resolvedAbs = insideCompanion.absPath;
        sourceRelPath = insideCompanion.relPath;
      } catch (companionErr) {
        if (existsSync(turnOutDir)) {
          try {
            const insideTurnOut = assertCompanionPathContained(turnOutDir, artInput.path);
            resolvedAbs = insideTurnOut.absPath;
            sourceRelPath = null;
          } catch {
            throw companionErr;
          }
        } else {
          throw companionErr;
        }
      }

      const st = statSync(resolvedAbs);
      if (!st.isFile()) {
        throw new CommandError("invalid_path", `Artifact path is not a file: ${artInput.path}`);
      }

      const bytes = readFileSync(resolvedAbs);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const artifactId = newId("cart");
      const safeName = safeArtifactFilename(artInput.name);
      const immutableRelPath = `artifacts/${artifactId}/${safeName}`;
      const destPath = join(companionArtifactsDir(this.dataDir, companionId), artifactId, safeName);
      mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
      const tmpDest = `${destPath}.${randomUUID()}.tmp`;
      try {
        copyFileSync(resolvedAbs, tmpDest);
        renameSync(tmpDest, destPath);
      } catch (err) {
        try {
          unlinkSync(tmpDest);
        } catch {
          // ignore cleanup
        }
        throw err;
      }

      artifacts.push({
        artifactId,
        companionId,
        turnId,
        messageId,
        name: artInput.name,
        mime: artInput.mime,
        sizeBytes: bytes.byteLength,
        sha256,
        sourceRelPath,
        immutableRelPath,
        width: null,
        height: null,
        lqip: null,
        createdAt: ts,
      });
    }

    let seq = 0;
    const deduplicatedState: { op: ReturnType<CommandStore["companionPublishOp"]> } = { op: null };
    let publishedMessage: CompanionPublicMessage | null = null;

    this.repo.write(() => {
      const raceCheck = this.repo.companionPublishOp(companionId, cmd.opId);
      if (raceCheck) {
        if (raceCheck.payloadHash !== payloadHash) {
          throw new CommandError(
            "command_conflict",
            `Publish opId "${cmd.opId}" was already used with a different payload`,
          );
        }
        seq = Number(raceCheck.data.seq ?? 0);
        deduplicatedState.op = raceCheck;
        return;
      }

      const turn = this.repo.companionTurn(turnId);
      seq = this.repo.nextCompanionMessageSeq(companionId);
      const workersCount = this.repo.runningCompanionWorkers(companionId).length;
      const delegationsCount = this.repo
        .companionDelegations(companionId)
        .filter((d) => ["pending_delivery", "accepted", "running", "needs_input"].includes(d.status)).length;

      const triggerSourceLabel = turn?.triggerId
        ? (this.repo.companionTrigger(turn.triggerId)?.title ?? turn.triggerId)
        : null;

      const message: CompanionPublicMessage = {
        messageId,
        seq,
        companionId,
        hostId: this.hostId,
        turnId,
        role: "companion",
        intent: cmd.intent,
        mood: cmd.mood ?? null,
        text: cmd.text,
        sourceKind: mapTurnSourceToMessageSource(turn?.sourceKind),
        sourceLabel: triggerSourceLabel,
        matterId: cmd.matterId ?? null,
        urgency: cmd.urgency,
        choices: (cmd.choices ?? []).map((c) => ({
          id: c.id ?? newId("ch"),
          label: c.label,
          chosen: false,
        })),
        refs: cmd.refs ?? [],
        artifacts,
        execSummary:
          cmd.intent === "answer" && turn
            ? {
                durationMs: Math.max(0, ts - (turn.startedAt ?? turn.queuedAt)),
                toolCount: turn.toolCount,
                workerCount: workersCount,
                delegationCount: delegationsCount,
                publicDelivery: "published",
              }
            : null,
        clientCommandId: cmd.commandId,
        createdAt: ts,
      };

      this.repo.saveCompanionMessage(message);
      publishedMessage = message;
      for (const art of artifacts) {
        this.repo.saveCompanionArtifact(art);
      }
      // A milestone has a durable ID for replay, but the user still needs a
      // reply. Keep the normal post-tool fallback available for chat and CLI.
      if (turn && !((turn.sourceKind === "chat" || turn.sourceKind === "cli") && isCompanionProgressUpdate(message))) {
        this.repo.saveCompanionTurn({
          ...turn,
          publicDelivery: "published",
          silenceReason: null,
        });
      }
      this.repo.saveCompanionPublishOp({
        companionId,
        opId: cmd.opId,
        payloadHash,
        messageId,
        createdAt: ts,
        data: {
          messageId,
          seq: String(seq),
          turnId,
          intent: cmd.intent,
          artifactIds: artifacts.map((a) => a.artifactId),
        },
      });
    });

    if (deduplicatedState.op) {
      return {
        messageId: deduplicatedState.op.messageId,
        seq: String(deduplicatedState.op.data.seq ?? ""),
        opId: cmd.opId,
        deduplicated: "true",
      };
    }

    if (publishedMessage) {
      void this.callbacks.onMessagePublished?.(publishedMessage);
    }

    return {
      messageId,
      seq: String(seq),
      opId: cmd.opId,
    };
  }

  silenceTurn(
    cmd: CommandOf<"companion.turn.silence">,
    principal: CompanionTokenPrincipal | null | undefined,
  ): Record<string, string> {
    const verified = this.requireMainPrincipal(principal, cmd.companionId, cmd.turnId);
    const companionId = verified.companionId;
    const turnId = verified.turnId;
    const payloadHash = hashPayload({ silence: true, reason: cmd.reason });

    const existingOp = this.repo.companionPublishOp(companionId, cmd.opId);
    if (existingOp) {
      if (existingOp.payloadHash !== payloadHash) {
        throw new CommandError(
          "command_conflict",
          `Silence opId "${cmd.opId}" was already used with a different payload`,
        );
      }
      return {
        turnId,
        publicDelivery: existingOp.data.publicDelivery === "published" ? "published" : "silenced",
        opId: cmd.opId,
        deduplicated: "true",
      };
    }

    const ts = this.now();
    let publicDelivery = "silenced";
    this.repo.write(() => {
      const turn = this.repo.companionTurn(turnId);
      if (!turn || turn.companionId !== companionId) {
        throw new CommandError("not_found", `Companion turn not found: ${turnId}`);
      }
      // Some runtimes explicitly close a wake after publishing its result.
      // A later silence cannot retract that already delivered message.
      if (turn.publicDelivery === "published") publicDelivery = "published";
      else this.repo.saveCompanionTurn({ ...turn, publicDelivery: "silenced", silenceReason: cmd.reason });
      this.repo.saveCompanionPublishOp({
        companionId,
        opId: cmd.opId,
        payloadHash,
        messageId: turnId,
        createdAt: ts,
        data: {
          turnId,
          publicDelivery,
          reason: cmd.reason,
        },
      });
    });

    return {
      turnId,
      publicDelivery,
      opId: cmd.opId,
    };
  }

  answerChoice(cmd: CommandOf<"companion.choice.answer">): { messageId: string; choiceId: string } {
    this.registry.requireCompanion(cmd.companionId);
    const msg = this.repo.companionMessage(cmd.messageId);
    if (!msg || msg.companionId !== cmd.companionId) {
      throw new CommandError("not_found", `Companion message not found: ${cmd.messageId}`);
    }
    const targetChoice = msg.choices.find((c) => c.id === cmd.choiceId);
    if (!targetChoice) {
      throw new CommandError("not_found", `Choice not found: ${cmd.choiceId}`);
    }

    const updatedMsg: CompanionPublicMessage = {
      ...msg,
      choices: msg.choices.map((c) => ({ ...c, chosen: c.id === cmd.choiceId })),
    };

    this.repo.write(() => {
      this.repo.saveCompanionMessage(updatedMsg);
    });

    if (this.callbacks.onChoiceAnswered) {
      void Promise.resolve(this.callbacks.onChoiceAnswered(cmd.companionId, targetChoice.label, msg.matterId)).catch(
        (err) => {
          console.error("[companion-publication] choice answer dispatch failed:", err);
        },
      );
    }

    return { messageId: msg.messageId, choiceId: targetChoice.id };
  }

  getPublishReceipt(companionId: string, opId: string) {
    this.registry.requireCompanion(companionId);
    return this.repo.companionPublishOp(companionId, opId);
  }

  readArtifact(
    companionId: string,
    artifactId: string,
    variant: "thumb" | "full" = "full",
  ): { artifact: CompanionArtifact; filePath: string; etag: string } {
    this.registry.requireCompanion(companionId);
    const artifact = this.repo.companionArtifact(artifactId);
    if (!artifact || artifact.companionId !== companionId) {
      throw new CommandError("not_found", `Artifact not found: ${artifactId}`);
    }
    const baseArtifactsDir = companionArtifactsDir(this.dataDir, companionId);
    if (!existsSync(baseArtifactsDir)) {
      throw new CommandError("not_found", "Artifact storage unavailable");
    }
    const realBase = realpathSync(baseArtifactsDir);
    const candidate = resolve(this.dataDir, "state", "companions", companionId, artifact.immutableRelPath);
    if (!existsSync(candidate)) {
      throw new CommandError("not_found", "Artifact file missing");
    }
    const realFile = realpathSync(candidate);
    if (!isPathInside(realBase, realFile)) {
      throw new CommandError("invalid_path", "Artifact path escapes storage boundary");
    }
    return {
      artifact,
      filePath: realFile,
      etag: `"${artifact.sha256}-${variant}"`,
    };
  }

  // ── Matters CRUD + MATTER.md ──

  listMatters(companionId: string): CompanionMatter[] {
    this.registry.requireCompanion(companionId);
    return this.repo.companionMatters(companionId);
  }

  createMatter(cmd: CommandOf<"companion.matter.create">): CompanionMatter {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const baseSlug = sanitizeCompanionSlug(cmd.slug ?? cmd.title, "matter");
    let slug = baseSlug;
    if (this.repo.companionMatterBySlug(companion.companionId, slug)) {
      if (cmd.slug) {
        throw new CommandError("conflict", `Matter slug "${slug}" already exists`);
      }
      for (let i = 2; i < 1000; i++) {
        const candidate = `${baseSlug.slice(0, Math.max(1, 80 - String(i).length - 1))}-${i}`;
        if (!this.repo.companionMatterBySlug(companion.companionId, candidate)) {
          slug = candidate;
          break;
        }
      }
    }

    const ts = this.now();
    const fileRelPath = `matters/${slug}/MATTER.md`;
    const matter: CompanionMatter = {
      matterId: newId("cm"),
      companionId: companion.companionId,
      slug,
      title: cmd.title.trim(),
      status: "active",
      coordinationId: cmd.coordinationId ?? null,
      linkedWorkerIds: [],
      linkedAgentRefs: [],
      linkedDelegationIds: [],
      fileRelPath,
      createdAt: ts,
      updatedAt: ts,
    };

    const mdTarget = assertCompanionPathContained(companion.workspacePath, fileRelPath, { allowMissing: true });
    const notesTarget = assertCompanionPathContained(companion.workspacePath, `matters/${slug}/notes`, {
      allowMissing: true,
    });
    mkdirSync(notesTarget.absPath, { recursive: true });
    atomicWriteText(mdTarget.absPath, renderMatterMd(matter, cmd.notes ?? ""));

    this.repo.write(() => this.repo.saveCompanionMatter(matter));
    return matter;
  }

  updateMatter(cmd: CommandOf<"companion.matter.update">): CompanionMatter {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const existing = this.repo.companionMatter(cmd.matterId);
    if (!existing || existing.companionId !== companion.companionId) {
      throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
    }
    const next: CompanionMatter = {
      ...existing,
      ...(cmd.title !== undefined ? { title: cmd.title.trim() } : {}),
      ...(cmd.status !== undefined ? { status: cmd.status } : {}),
      ...(cmd.linkedWorkerIds !== undefined ? { linkedWorkerIds: [...cmd.linkedWorkerIds] } : {}),
      ...(cmd.linkedAgentRefs !== undefined ? { linkedAgentRefs: [...cmd.linkedAgentRefs] } : {}),
      ...(cmd.linkedDelegationIds !== undefined ? { linkedDelegationIds: [...cmd.linkedDelegationIds] } : {}),
      updatedAt: this.now(),
    };

    const mdTarget = assertCompanionPathContained(companion.workspacePath, next.fileRelPath, { allowMissing: true });
    if (
      cmd.expectedVersion !== undefined &&
      (!existsSync(mdTarget.absPath) || companionFileVersion(readFileSync(mdTarget.absPath)) !== cmd.expectedVersion)
    ) {
      throw new CommandError("conflict", "Matter notes changed since this edit started.");
    }
    let body = cmd.notes;
    if (body === undefined && existsSync(mdTarget.absPath)) {
      body = parseMatterMd(readFileSync(mdTarget.absPath, "utf8")).body;
    }
    atomicWriteText(mdTarget.absPath, renderMatterMd(next, body ?? ""));

    this.repo.write(() => this.repo.saveCompanionMatter(next));
    return next;
  }

  resolveMatter(cmd: CommandOf<"companion.matter.resolve">): CompanionMatter {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const existing = this.repo.companionMatter(cmd.matterId);
    if (!existing || existing.companionId !== companion.companionId) {
      throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
    }
    const next: CompanionMatter = {
      ...existing,
      status: "resolved",
      updatedAt: this.now(),
    };
    const mdTarget = assertCompanionPathContained(companion.workspacePath, next.fileRelPath, { allowMissing: true });
    let body = existsSync(mdTarget.absPath) ? parseMatterMd(readFileSync(mdTarget.absPath, "utf8")).body : "";
    if (cmd.summary?.trim()) {
      body = body ? `${body}\n\n## Resolution\n\n${cmd.summary.trim()}` : `## Resolution\n\n${cmd.summary.trim()}`;
    }
    atomicWriteText(mdTarget.absPath, renderMatterMd(next, body));
    this.repo.write(() => this.repo.saveCompanionMatter(next));
    return next;
  }

  archiveMatter(cmd: CommandOf<"companion.matter.archive">): CompanionMatter {
    const companion = this.registry.checkAvailability(cmd.companionId, { throwIfUnavailable: true });
    const existing = this.repo.companionMatter(cmd.matterId);
    if (!existing || existing.companionId !== companion.companionId) {
      throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
    }
    const next: CompanionMatter = {
      ...existing,
      status: "archived",
      updatedAt: this.now(),
    };
    const mdTarget = assertCompanionPathContained(companion.workspacePath, next.fileRelPath, { allowMissing: true });
    const body = existsSync(mdTarget.absPath) ? parseMatterMd(readFileSync(mdTarget.absPath, "utf8")).body : "";
    atomicWriteText(mdTarget.absPath, renderMatterMd(next, body));
    this.repo.write(() => this.repo.saveCompanionMatter(next));
    return next;
  }

  // ── Stage 1 Worker Report Hook ──

  reportWorker(
    cmd: CommandOf<"companion.worker.report">,
    principal: CompanionTokenPrincipal | null | undefined,
  ): CompanionWorkerSession {
    if (!principal || principal.role !== "worker") {
      throw new CommandError("forbidden", "Worker report requires an authenticated Companion Worker token");
    }
    if (principal.companionId !== cmd.companionId || principal.workerId !== cmd.workerId) {
      throw new CommandError("forbidden", "Worker token does not match target Companion or Worker ID");
    }
    const companion = this.registry.requireCompanion(cmd.companionId);
    const worker = this.repo.companionWorker(cmd.workerId);
    if (!worker || worker.companionId !== cmd.companionId) {
      throw new CommandError("not_found", `Companion worker not found: ${cmd.workerId}`);
    }

    // The native turn can still be closing after its last report. A late
    // checkpoint must not reactivate a finished Worker without a slot.
    if (worker.status !== "running") {
      throw new CommandError("invalid_state", `Worker is ${worker.status}`);
    }
    const verifiedArtifacts: string[] = [];
    for (const rel of cmd.artifacts ?? []) {
      const checked = assertCompanionPathContained(companion.workspacePath, rel);
      verifiedArtifacts.push(checked.relPath);
    }

    const ts = this.now();
    const nextStatus: CompanionWorkerSession["status"] =
      cmd.status === "partial"
        ? "running"
        : this.callbacks.hasWorkerFollowUp?.(worker.workerId)
          ? "queued"
          : cmd.status === "failed"
            ? "failed"
            : "idle";
    const updated: CompanionWorkerSession = {
      ...worker,
      status: nextStatus,
      latestProgress: cmd.summary,
      reportSummary: cmd.summary,
      reportArtifacts: verifiedArtifacts,
      updatedAt: ts,
      endedAt: nextStatus === "failed" ? ts : worker.endedAt,
    };

    this.repo.write(() => {
      this.repo.saveCompanionWorker(updated);
    });
    this.callbacks.onWorkerReported?.(updated, cmd.status, principal.turnId);
    return updated;
  }
}
