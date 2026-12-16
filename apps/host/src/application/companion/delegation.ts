// Cross-Companion & Cross-Host Delegation lifecycle, sha256 attachment/artifact verification,
// isolated state/companions/<companionId>/delegations/<delegationId>/ storage, peer_direct & client_relay
// transport, cancelRequested tombstones, and coalesced P2 private_wake notifications.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import type {
  CommandOf,
  CompanionDelegation,
  CompanionDelegationArtifact,
  CompanionDelegationAttachment,
  CompanionSummary,
  CompanionTokenPrincipal,
  CompanionTurn,
  HostCompanionDefaults,
  PeerHostSummary,
} from "@ramulus/core";
import type { PeerHostManager } from "../../connections/peers.ts";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { CompanionDispatcher } from "./dispatcher.ts";
import type { CompanionRegistryService } from "./registry.ts";
import { companionDelegationDir } from "./workspace-sync.ts";

export interface CompanionDelegationTarget {
  hostId: string;
  hostName: string;
  dataEpoch: string;
  companionId: string;
  slug: string;
  name: string;
  isPrimary: boolean;
  status: CompanionSummary["status"];
  local: boolean;
  transportMode: "local" | "peer_direct" | "client_relay";
  transportModes: Array<"local" | "peer_direct" | "client_relay">;
  eligible: boolean;
  ineligibleReason: string | null;
}

export interface RelayAttachmentInput {
  name: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  contentBase64: string;
}

export interface CompanionDelegationServiceDeps {
  repo: CommandStore;
  hostId: string;
  hostName: string;
  dataEpoch: string;
  dataDir: string;
  companionsDir: string;
  registry: CompanionRegistryService;
  dispatcher: CompanionDispatcher;
  getDefaults: () => HostCompanionDefaults;
  peers?: PeerHostManager | null;
  now?: () => number;
  wakeCoalesceMs?: number;
  retryBaseMs?: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sanitizeLeafName(name: string): string {
  const leaf = basename(name.trim()).replaceAll(/[\0/\\]/g, "_");
  if (!leaf || leaf === "." || leaf === "..") {
    throw new CommandError("invalid_path", `Invalid delegation file name: ${name}`);
  }
  return leaf;
}

function assertContainedRealPath(rootDir: string, candidatePath: string): string {
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) {
    throw new CommandError("not_found", "Containment root does not exist");
  }
  const realRoot = realpathSync(absRoot);
  const absCandidate = resolve(candidatePath);
  if (!existsSync(absCandidate)) {
    throw new CommandError("not_found", `Path not found: ${candidatePath}`);
  }
  const st = lstatSync(absCandidate);
  if (st.isSymbolicLink()) {
    const resolvedTarget = realpathSync(absCandidate);
    if (resolvedTarget !== realRoot && !resolvedTarget.startsWith(`${realRoot}${sep}`)) {
      throw new CommandError("forbidden", "Symlink escapes Companion containment boundary");
    }
    return resolvedTarget;
  }
  const realCandidate = realpathSync(absCandidate);
  if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${sep}`)) {
    throw new CommandError("forbidden", "Path escapes Companion containment boundary");
  }
  return realCandidate;
}

export class CompanionDelegationService {
  readonly #deps: CompanionDelegationServiceDeps;
  readonly #now: () => number;
  readonly #wakeCoalesceMs: number;
  readonly #retryBaseMs: number;
  readonly #wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryAttempts = new Map<string, number>();
  readonly #earlyCancelTombstones = new Set<string>();
  readonly #peerCatalogCache = new Map<
    string,
    { defaults: HostCompanionDefaults; companions: CompanionSummary[]; updatedAt: number }
  >();
  #closed = false;

  constructor(deps: CompanionDelegationServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#wakeCoalesceMs = Math.max(10, deps.wakeCoalesceMs ?? 50);
    this.#retryBaseMs = Math.max(25, deps.retryBaseMs ?? 250);
  }

  private getPeers(): PeerHostManager | null {
    return this.#deps.peers ?? null;
  }

  listDelegations(companionId: string): CompanionDelegation[] {
    const companion = this.#deps.registry.getCompanion(companionId);
    if (!companion) throw new CommandError("not_found", `Companion not found: ${companionId}`);
    return this.#deps.repo.companionDelegations(companionId);
  }

  async listTargets(): Promise<CompanionDelegationTarget[]> {
    const defaults = this.#deps.getDefaults();
    const localCompanions = this.#deps.repo.companionSummaries().filter((p) => p.status !== "archived");
    const targets: CompanionDelegationTarget[] = localCompanions.map((companion) => {
      const eligible = companion.status === "active";
      const ineligibleReason = eligible
        ? null
        : companion.status === "paused"
          ? "Companion is paused"
          : "Companion workspace is unavailable";
      return {
        hostId: this.#deps.hostId,
        hostName: this.#deps.hostName,
        dataEpoch: this.#deps.dataEpoch,
        companionId: companion.companionId,
        slug: companion.slug,
        name: companion.name,
        isPrimary: companion.isPrimary,
        status: companion.status,
        local: true,
        transportMode: "local",
        transportModes: ["local"],
        eligible,
        ineligibleReason,
      };
    });

    const peers = this.getPeers();
    const peerSummaries = this.#deps.repo.peerHosts();
    for (const peer of peerSummaries) {
      if (!peer.enabled) continue;
      const hasCompanionCap = peers ? peers.hasCompanionCapability(peer.hostId) : peer.capabilities.includes("operate");
      let remoteCatalog: { defaults: HostCompanionDefaults; companions: CompanionSummary[] } | null = null;
      if (peers && hasCompanionCap && peer.connection !== "disabled") {
        try {
          remoteCatalog = await peers.listPeerCompanions(peer.hostId);
          if (this.#peerCatalogCache.has(peer.hostId)) this.#peerCatalogCache.delete(peer.hostId);
          else if (this.#peerCatalogCache.size >= 64) {
            const oldest = this.#peerCatalogCache.keys().next().value;
            if (oldest !== undefined) this.#peerCatalogCache.delete(oldest);
          }
          this.#peerCatalogCache.set(peer.hostId, { ...remoteCatalog, updatedAt: this.#now() });
        } catch {
          const cached = this.#peerCatalogCache.get(peer.hostId);
          if (cached) remoteCatalog = { defaults: cached.defaults, companions: cached.companions };
        }
      } else {
        const cached = this.#peerCatalogCache.get(peer.hostId);
        if (cached) remoteCatalog = { defaults: cached.defaults, companions: cached.companions };
      }

      if (!remoteCatalog) continue;
      const peerDirectOnline = peer.connection === "live";
      const transportModes: Array<"local" | "peer_direct" | "client_relay"> = peerDirectOnline
        ? ["peer_direct", "client_relay"]
        : ["client_relay"];
      const primaryMode: "peer_direct" | "client_relay" = peerDirectOnline ? "peer_direct" : "client_relay";

      for (const remoteCompanion of remoteCatalog.companions) {
        if (remoteCompanion.status === "archived") continue;
        let eligible = remoteCompanion.status === "active";
        let ineligibleReason: string | null = eligible
          ? null
          : remoteCompanion.status === "paused"
            ? "Target Companion is paused"
            : "Target Companion workspace is unavailable";
        if (!defaults.allowCrossHostDelegation) {
          eligible = false;
          ineligibleReason = "Local Host allowCrossHostDelegation is disabled";
        } else if (!remoteCatalog.defaults.allowCrossHostDelegation) {
          eligible = false;
          ineligibleReason = `Peer Host ${peer.name} has allowCrossHostDelegation disabled`;
        } else if (!hasCompanionCap) {
          eligible = false;
          ineligibleReason = `Peer Host ${peer.name} grant is missing 'companion' capability`;
        }
        targets.push({
          hostId: peer.hostId,
          hostName: peer.name,
          dataEpoch: peer.dataEpoch,
          companionId: remoteCompanion.companionId,
          slug: remoteCompanion.slug,
          name: remoteCompanion.name,
          isPrimary: remoteCompanion.isPrimary,
          status: remoteCompanion.status,
          local: false,
          transportMode: primaryMode,
          transportModes,
          eligible,
          ineligibleReason,
        });
      }
    }

    return targets;
  }

  refreshRemoteCatalog(peerHostId: string): void {
    const peers = this.getPeers();
    if (!peers || !peers.hasCompanionCapability(peerHostId)) return;
    void peers
      .listPeerCompanions(peerHostId)
      .then((catalog) => {
        this.#peerCatalogCache.set(peerHostId, { ...catalog, updatedAt: this.#now() });
      })
      .catch(() => {});
  }

  private resolveFromAttachmentBytes(
    fromCompanionWorkspacePath: string,
    att: NonNullable<CommandOf<"companion.delegate.start">["attachments"]>[number],
  ): { meta: CompanionDelegationAttachment; bytes: Buffer } {
    const safeName = sanitizeLeafName(att.name);
    if (!att.path) {
      throw new CommandError("invalid_input", `Attachment '${safeName}' requires a Companion-relative path`);
    }
    const candidate = resolve(fromCompanionWorkspacePath, att.path);
    const realPath = assertContainedRealPath(fromCompanionWorkspacePath, candidate);
    const bytes = readFileSync(realPath);
    const actualSha = sha256Hex(bytes);
    if (att.sha256 && att.sha256 !== actualSha) {
      throw new CommandError("integrity_error", `Attachment '${safeName}' sha256 mismatch`);
    }
    if (att.sizeBytes !== undefined && att.sizeBytes !== bytes.byteLength) {
      throw new CommandError("integrity_error", `Attachment '${safeName}' sizeBytes mismatch`);
    }
    return {
      meta: {
        name: safeName,
        mime: att.mime,
        sizeBytes: bytes.byteLength,
        sha256: actualSha,
      },
      bytes,
    };
  }

  private writeAttachmentToDelegation(
    ownerCompanionId: string,
    delegationId: string,
    meta: CompanionDelegationAttachment,
    bytes: Uint8Array,
  ): void {
    const actualSha = sha256Hex(bytes);
    if (actualSha !== meta.sha256 || bytes.byteLength !== meta.sizeBytes) {
      throw new CommandError("integrity_error", `Attachment '${meta.name}' failed sha256 verification`);
    }
    const delivDir = companionDelegationDir(this.#deps.dataDir, ownerCompanionId, delegationId);
    const attDir = join(delivDir, "attachments");
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, sanitizeLeafName(meta.name)), bytes);
  }

  private writeArtifactToDelegation(
    ownerCompanionId: string,
    delegationId: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
    expectedSha256?: string,
    expectedSizeBytes?: number,
  ): CompanionDelegationArtifact {
    const safeName = sanitizeLeafName(name);
    const actualSha = sha256Hex(bytes);
    if (expectedSha256 && actualSha !== expectedSha256) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sha256 mismatch`);
    }
    if (expectedSizeBytes !== undefined && bytes.byteLength !== expectedSizeBytes) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sizeBytes mismatch`);
    }
    const delivDir = companionDelegationDir(this.#deps.dataDir, ownerCompanionId, delegationId);
    const artDir = join(delivDir, "artifacts");
    mkdirSync(artDir, { recursive: true });
    const absDest = join(artDir, safeName);
    writeFileSync(absDest, bytes);
    const relPath = relative(this.#deps.dataDir, absDest).replaceAll("\\", "/");
    return {
      name: safeName,
      mime,
      sizeBytes: bytes.byteLength,
      sha256: actualSha,
      immutableRelPath: relPath,
    };
  }

  private loadRelayAttachmentPayloads(
    fromCompanionId: string,
    delegation: CompanionDelegation,
  ): RelayAttachmentInput[] {
    if (delegation.attachments.length === 0) return [];
    const attDir = join(
      companionDelegationDir(this.#deps.dataDir, fromCompanionId, delegation.delegationId),
      "attachments",
    );
    const out: RelayAttachmentInput[] = [];
    for (const att of delegation.attachments) {
      const safeName = sanitizeLeafName(att.name);
      const abs = join(attDir, safeName);
      if (!existsSync(abs)) {
        throw new CommandError(
          "not_found",
          `Missing staged attachment '${safeName}' for delegation ${delegation.delegationId}`,
        );
      }
      const bytes = readFileSync(abs);
      if (sha256Hex(bytes) !== att.sha256) {
        throw new CommandError("integrity_error", `Staged attachment '${safeName}' failed sha256 integrity check`);
      }
      out.push({
        name: safeName,
        mime: att.mime,
        sizeBytes: bytes.byteLength,
        sha256: att.sha256,
        contentBase64: bytes.toString("base64"),
      });
    }
    return out;
  }

  async start(
    cmd: CommandOf<"companion.delegate.start">,
    principal?: CompanionTokenPrincipal,
  ): Promise<CompanionDelegation> {
    if (principal) {
      if (principal.companionId !== cmd.fromCompanionId) {
        throw new CommandError("forbidden", "Companion token does not match fromCompanionId");
      }
      // Zero transitive trust: a delegated session may not spawn further delegations.
      if (principal.role === "delegate") {
        throw new CommandError("forbidden", "Delegate sessions cannot initiate transitive delegations");
      }
    }

    const fromCompanion = this.#deps.registry.getCompanion(cmd.fromCompanionId);
    if (!fromCompanion || fromCompanion.status === "archived") {
      throw new CommandError("not_found", `Source Companion not available: ${cmd.fromCompanionId}`);
    }

    if (cmd.opId) {
      const existingByOp = this.#deps.repo.companionDelegationByOpId(this.#deps.hostId, cmd.fromCompanionId, cmd.opId);
      if (existingByOp) return existingByOp;
    }

    const isLocal = cmd.toCompanion.hostId === this.#deps.hostId;
    const defaults = this.#deps.getDefaults();
    let transportMode: "local" | "peer_direct" | "client_relay";
    if (isLocal) {
      if (cmd.toCompanion.companionId === cmd.fromCompanionId) {
        throw new CommandError("invalid", "A Companion cannot delegate to itself");
      }
      const targetCompanion = this.#deps.registry.checkAvailability(cmd.toCompanion.companionId, {
        throwIfUnavailable: true,
      });
      if (targetCompanion.status !== "active") {
        throw new CommandError(
          "invalid_state",
          `Target Companion is ${targetCompanion.status}: ${cmd.toCompanion.companionId}`,
        );
      }
      transportMode = "local";
    } else {
      if (!defaults.allowCrossHostDelegation) {
        throw new CommandError("forbidden", "Cross-Host delegation is disabled on this Host");
      }
      const peers = this.getPeers();
      const peerRecord: PeerHostSummary | undefined = this.#deps.repo
        .peerHosts()
        .find((p) => p.hostId === cmd.toCompanion.hostId);
      const hasCompanionCap = peers
        ? peers.hasCompanionCapability(cmd.toCompanion.hostId)
        : Boolean(peerRecord?.capabilities.includes("operate"));
      if (peerRecord && peerRecord.enabled && peerRecord.connection === "live" && hasCompanionCap && peers) {
        transportMode = "peer_direct";
      } else {
        transportMode = "client_relay";
      }
    }

    const delegationId = newId("del");
    const ts = this.#now();

    const stagedAttachments: Array<{ meta: CompanionDelegationAttachment; bytes: Buffer }> = [];
    for (const att of cmd.attachments ?? []) {
      stagedAttachments.push(this.resolveFromAttachmentBytes(fromCompanion.workspacePath, att));
    }

    for (const { meta, bytes } of stagedAttachments) {
      this.writeAttachmentToDelegation(cmd.fromCompanionId, delegationId, meta, bytes);
    }

    const delegation: CompanionDelegation = {
      delegationId,
      coordinationId: cmd.coordinationId ?? null,
      fromCompanion: {
        hostId: this.#deps.hostId,
        dataEpoch: this.#deps.dataEpoch,
        companionId: cmd.fromCompanionId,
      },
      toCompanion: {
        hostId: cmd.toCompanion.hostId,
        dataEpoch: cmd.toCompanion.dataEpoch,
        companionId: cmd.toCompanion.companionId,
      },
      transportMode,
      title: cmd.title,
      brief: cmd.brief,
      matterId: cmd.matterId ?? null,
      attachments: stagedAttachments.map((a) => a.meta),
      status: isLocal ? "running" : "pending_delivery",
      version: isLocal ? 2 : 1,
      cancelRequested: false,
      resultSummary: null,
      needsInputPrompt: null,
      resultArtifacts: [],
      wakeDispatchedVersion: 0,
      createdAt: ts,
      updatedAt: ts,
      endedAt: null,
    };

    if (isLocal) {
      for (const { meta, bytes } of stagedAttachments) {
        this.writeAttachmentToDelegation(cmd.toCompanion.companionId, delegationId, meta, bytes);
      }
    }

    this.#deps.repo.write(() => {
      this.#deps.repo.saveCompanionDelegation(delegation, { direction: "outbound", opId: cmd.opId ?? null });
      if (cmd.matterId) {
        const matter = this.#deps.repo.companionMatter(cmd.matterId);
        if (
          matter &&
          matter.companionId === cmd.fromCompanionId &&
          !matter.linkedDelegationIds.includes(delegationId)
        ) {
          this.#deps.repo.saveCompanionMatter({
            ...matter,
            linkedDelegationIds: [...matter.linkedDelegationIds, delegationId],
            updatedAt: ts,
          });
        }
      }
    });

    if (isLocal) {
      const targetDir = companionDelegationDir(this.#deps.dataDir, cmd.toCompanion.companionId, delegationId);
      mkdirSync(targetDir, { recursive: true });
      try {
        this.#deps.dispatcher.enqueueDelegateTurn({
          companionId: cmd.toCompanion.companionId,
          delegationId,
          promptText: `Delegation "${delegation.title}" from ${fromCompanion.slug} (${fromCompanion.companionId}):\n\n${delegation.brief}`,
          delegationDir: targetDir,
          attachments: stagedAttachments.map(({ meta }) => ({
            ...meta,
            path: join(targetDir, "attachments", sanitizeLeafName(meta.name)),
          })),
        });
      } catch (err) {
        const failTs = this.#now();
        const failed: CompanionDelegation = {
          ...delegation,
          status: "failed",
          version: delegation.version + 1,
          resultSummary: err instanceof Error ? err.message : String(err),
          updatedAt: failTs,
          endedAt: failTs,
        };
        this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(failed));
        throw err;
      }
      return delegation;
    }

    if (transportMode === "peer_direct") {
      await this.tryDeliverPeerDirect(delegation);
    }

    return this.#deps.repo.companionDelegation(delegationId) ?? delegation;
  }

  private async tryDeliverPeerDirect(delegation: CompanionDelegation): Promise<void> {
    if (this.#closed) return;
    const latest = this.#deps.repo.companionDelegation(delegation.delegationId);
    if (!latest || latest.status !== "pending_delivery") return;
    if (latest.cancelRequested) {
      this.markCancelledLocal(latest);
      return;
    }
    const peers = this.getPeers();
    if (!peers || !peers.hasCompanionCapability(latest.toCompanion.hostId)) {
      this.schedulePeerRetry(latest.delegationId);
      return;
    }

    try {
      const attachments = this.loadRelayAttachmentPayloads(latest.fromCompanion.companionId, latest);
      const remote = await peers.relayCompanionDelegation(latest.toCompanion.hostId, {
        delegation: latest,
        attachments,
      });
      this.#retryAttempts.delete(latest.delegationId);
      const existingTimer = this.#retryTimers.get(latest.delegationId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.#retryTimers.delete(latest.delegationId);
      }
      const after = this.#deps.repo.companionDelegation(latest.delegationId);
      if (after?.cancelRequested && remote.status !== "cancelled") {
        await peers.cancelPeerDelegation(latest.toCompanion.hostId, latest.delegationId).catch(() => {});
        this.markCancelledLocal(after);
        return;
      }
      // Do not overwrite a newer SSE completion/needs_input/terminal update with a stale HTTP response.
      if (
        after &&
        (after.version > remote.version ||
          after.status === "completed" ||
          after.status === "failed" ||
          after.status === "cancelled" ||
          after.status === "needs_input")
      ) {
        return;
      }
      const base = after ?? latest;
      const merged: CompanionDelegation = {
        ...base,
        status: remote.status,
        version: Math.max(base.version, remote.version),
        updatedAt: this.#now(),
      };
      this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(merged));
    } catch (err) {
      if (err instanceof CommandError && (err.code === "forbidden" || err.code === "not_found")) {
        const failed: CompanionDelegation = {
          ...latest,
          status: "failed",
          version: latest.version + 1,
          resultSummary: err.message,
          updatedAt: this.#now(),
          endedAt: this.#now(),
        };
        this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(failed));
        this.scheduleBatchedPrivateWake(failed.fromCompanion.companionId);
        return;
      }
      this.schedulePeerRetry(latest.delegationId);
    }
  }

  private schedulePeerRetry(delegationId: string): void {
    if (this.#closed || this.#retryTimers.has(delegationId)) return;
    const attempt = (this.#retryAttempts.get(delegationId) ?? 0) + 1;
    this.#retryAttempts.set(delegationId, attempt);
    const delayMs = Math.min(30_000, this.#retryBaseMs * 2 ** Math.min(attempt - 1, 6));
    const timer = setTimeout(() => {
      this.#retryTimers.delete(delegationId);
      try {
        const current = this.#deps.repo.companionDelegation(delegationId);
        if (!current || current.status !== "pending_delivery") return;
        void this.tryDeliverPeerDirect(current).catch((err) => {
          console.error(`[companion:delegation] peer retry failed (${delegationId}):`, err);
        });
      } catch (err) {
        console.error(`[companion:delegation] peer retry lookup failed (${delegationId}):`, err);
      }
    }, delayMs);
    timer.unref?.();
    this.#retryTimers.set(delegationId, timer);
  }

  /** Re-attempts any pending peer_direct delegations (e.g., on Peer reconnect or Host startup). */
  resyncPendingDeliveries(peerHostId?: string): void {
    const seen = new Set<string>();
    for (const d of this.#deps.repo.companionDelegations()) {
      if (seen.has(d.delegationId)) continue;
      seen.add(d.delegationId);
      if (d.status !== "pending_delivery" || d.transportMode !== "peer_direct") continue;
      if (peerHostId && d.toCompanion.hostId !== peerHostId) continue;
      void this.tryDeliverPeerDirect(d).catch((err) => {
        console.error(`[companion:delegation] resync delivery failed (${d.delegationId}):`, err);
      });
    }
  }

  private markCancelledLocal(existing: CompanionDelegation): CompanionDelegation {
    const ts = this.#now();
    const updated: CompanionDelegation = {
      ...existing,
      cancelRequested: true,
      status: "cancelled",
      version: existing.version + 1,
      updatedAt: ts,
      endedAt: ts,
    };
    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(updated));
    return updated;
  }

  async cancel(cmd: CommandOf<"companion.delegate.cancel">): Promise<CompanionDelegation> {
    const existing = this.#deps.repo.companionDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (
      existing.fromCompanion.companionId !== cmd.companionId &&
      existing.toCompanion.companionId !== cmd.companionId
    ) {
      throw new CommandError("forbidden", "Delegation does not belong to specified Companion");
    }
    if (existing.status === "completed" || existing.status === "failed" || existing.status === "cancelled") {
      return existing;
    }

    const ts = this.#now();
    if (existing.toCompanion.hostId === this.#deps.hostId) {
      await this.#deps.dispatcher.cancelDelegateTurns(existing.delegationId);
      const updated = this.markCancelledLocal(existing);
      if (existing.fromCompanion.hostId === this.#deps.hostId) {
        this.scheduleBatchedPrivateWake(existing.fromCompanion.companionId);
      }
      return updated;
    }

    // Origin Host cancelling remote delegation: record cancelRequested tombstone first.
    const tombstoned: CompanionDelegation = {
      ...existing,
      cancelRequested: true,
      status: "cancelled",
      version: existing.version + 1,
      updatedAt: ts,
      endedAt: ts,
    };
    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(tombstoned));

    if (existing.transportMode === "peer_direct") {
      const peers = this.getPeers();
      await peers?.cancelPeerDelegation(existing.toCompanion.hostId, existing.delegationId).catch(() => {});
    }
    return tombstoned;
  }

  async reply(cmd: CommandOf<"companion.delegate.reply">): Promise<CompanionDelegation> {
    const existing = this.#deps.repo.companionDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (
      existing.fromCompanion.companionId !== cmd.companionId &&
      existing.toCompanion.companionId !== cmd.companionId
    ) {
      throw new CommandError("forbidden", "Delegation does not belong to specified Companion");
    }
    if (existing.status !== "needs_input") {
      throw new CommandError("invalid_state", `Delegation is in status '${existing.status}', expected 'needs_input'`);
    }

    const ts = this.#now();
    if (existing.toCompanion.hostId === this.#deps.hostId) {
      const targetCompanion = this.#deps.registry.checkAvailability(existing.toCompanion.companionId, {
        throwIfUnavailable: true,
      });
      if (targetCompanion.status !== "active") {
        throw new CommandError(
          "invalid_state",
          `Target Companion is ${targetCompanion.status}: ${existing.toCompanion.companionId}`,
        );
      }
      const updated: CompanionDelegation = {
        ...existing,
        status: "running",
        version: existing.version + 1,
        needsInputPrompt: cmd.text,
        updatedAt: ts,
        endedAt: null,
      };
      this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(updated));
      const targetDir = companionDelegationDir(
        this.#deps.dataDir,
        updated.toCompanion.companionId,
        updated.delegationId,
      );
      mkdirSync(targetDir, { recursive: true });
      try {
        this.#deps.dispatcher.enqueueDelegateTurn({
          companionId: updated.toCompanion.companionId,
          delegationId: updated.delegationId,
          promptText: `User/Caller reply to your question:\n${cmd.text}`,
          delegationDir: targetDir,
        });
      } catch (err) {
        this.#deps.repo.write(() =>
          this.#deps.repo.saveCompanionDelegation({
            ...existing,
            version: updated.version + 1,
            updatedAt: this.#now(),
          }),
        );
        throw err;
      }
      return updated;
    }

    if (existing.transportMode === "peer_direct") {
      const peers = this.getPeers();
      if (peers) {
        await peers.replyPeerDelegation(existing.toCompanion.hostId, existing.delegationId, cmd.text);
      }
    }
    const updated: CompanionDelegation = {
      ...existing,
      status: "running",
      version: existing.version + 1,
      needsInputPrompt: cmd.text,
      updatedAt: ts,
      endedAt: null,
    };
    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(updated));
    return updated;
  }

  async report(
    cmd: CommandOf<"companion.delegate.report">,
    principal?: CompanionTokenPrincipal,
  ): Promise<CompanionDelegation> {
    if (
      !principal ||
      principal.role !== "delegate" ||
      principal.companionId !== cmd.companionId ||
      principal.delegationId !== cmd.delegationId
    ) {
      throw new CommandError("forbidden", "companion.delegate.report requires a matching delegate CompanionToken");
    }

    const existing = this.#deps.repo.companionDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (existing.toCompanion.companionId !== cmd.companionId || existing.toCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError("forbidden", "Delegation target does not match this Companion/Host");
    }
    if (existing.cancelRequested || existing.status === "cancelled") {
      return existing.status === "cancelled" ? existing : this.markCancelledLocal(existing);
    }

    const targetCompanion = this.#deps.registry.requireCompanion(cmd.companionId);
    const delivDir = companionDelegationDir(this.#deps.dataDir, cmd.companionId, cmd.delegationId);
    const companionRootDir = targetCompanion.workspacePath;
    const savedArtifacts: CompanionDelegationArtifact[] = [];

    for (const art of cmd.artifacts ?? []) {
      const safeName = sanitizeLeafName(art.name);
      let srcRealPath: string;
      if (art.path) {
        const candidateFromDeliv = resolve(delivDir, art.path);
        const candidateFromCompanion = resolve(companionRootDir, art.path);
        if (existsSync(candidateFromDeliv)) {
          srcRealPath = assertContainedRealPath(delivDir, candidateFromDeliv);
        } else {
          srcRealPath = assertContainedRealPath(companionRootDir, candidateFromCompanion);
        }
      } else {
        srcRealPath = assertContainedRealPath(delivDir, join(delivDir, safeName));
      }
      const bytes = readFileSync(srcRealPath);
      const saved = this.writeArtifactToDelegation(
        cmd.companionId,
        cmd.delegationId,
        safeName,
        art.mime,
        bytes,
        art.sha256,
        art.sizeBytes,
      );
      savedArtifacts.push(saved);
    }

    const ts = this.#now();
    const updated: CompanionDelegation = {
      ...existing,
      status: cmd.status,
      version: existing.version + 1,
      resultSummary: cmd.summary,
      needsInputPrompt: cmd.status === "needs_input" ? (cmd.needsInputPrompt ?? cmd.summary) : null,
      resultArtifacts: savedArtifacts.length > 0 ? savedArtifacts : existing.resultArtifacts,
      updatedAt: ts,
      endedAt: cmd.status === "needs_input" ? null : ts,
    };

    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(updated));

    if (updated.fromCompanion.hostId === this.#deps.hostId) {
      this.scheduleBatchedPrivateWake(updated.fromCompanion.companionId);
    }
    return updated;
  }

  /** Host B accepts a cross-Host delegation (via peer_direct HTTP or client_relay command). */
  async relayAccept(cmd: CommandOf<"companion.delegate.relayAccept">): Promise<CompanionDelegation> {
    const defaults = this.#deps.getDefaults();
    if (!defaults.allowCrossHostDelegation) {
      throw new CommandError("forbidden", "Cross-Host delegation is disabled on this target Host");
    }

    const incoming = cmd.delegation;
    if (incoming.toCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError(
        "invalid_input",
        `Target hostId '${incoming.toCompanion.hostId}' does not match this Host`,
      );
    }
    const targetCompanion = this.#deps.registry.checkAvailability(incoming.toCompanion.companionId, {
      throwIfUnavailable: true,
    });
    if (targetCompanion.status !== "active") {
      throw new CommandError(
        "invalid_state",
        `Target Companion is ${targetCompanion.status}: ${incoming.toCompanion.companionId}`,
      );
    }

    const existing = this.#deps.repo.companionDelegation(incoming.delegationId);
    const earlyCancelled = this.#earlyCancelTombstones.delete(incoming.delegationId);
    if (existing?.cancelRequested || existing?.status === "cancelled" || incoming.cancelRequested || earlyCancelled) {
      const ts = this.#now();
      const cancelled: CompanionDelegation = {
        ...(existing ?? incoming),
        cancelRequested: true,
        status: "cancelled",
        version: Math.max(existing?.version ?? 1, incoming.version) + 1,
        updatedAt: ts,
        endedAt: ts,
      };
      this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(cancelled, { direction: "inbound" }));
      return cancelled;
    }
    if (
      existing &&
      (existing.status === "running" ||
        existing.status === "needs_input" ||
        existing.status === "completed" ||
        existing.status === "failed")
    ) {
      return existing;
    }

    const delivDir = companionDelegationDir(this.#deps.dataDir, targetCompanion.companionId, incoming.delegationId);
    mkdirSync(delivDir, { recursive: true });

    const providedByName = new Map((cmd.attachments ?? []).map((a) => [sanitizeLeafName(a.name), a]));
    for (const expected of incoming.attachments) {
      const safeName = sanitizeLeafName(expected.name);
      const stagedPath = join(delivDir, "attachments", safeName);
      if (existsSync(stagedPath)) {
        const bytes = readFileSync(stagedPath);
        if (sha256Hex(bytes) !== expected.sha256) {
          throw new CommandError("integrity_error", `Existing staged attachment '${safeName}' sha256 mismatch`);
        }
        continue;
      }
      const inline = providedByName.get(safeName);
      if (!inline) {
        throw new CommandError("invalid_input", `Missing relay attachment payload for '${safeName}'`);
      }
      if (inline.sha256 !== expected.sha256 || inline.sizeBytes !== expected.sizeBytes) {
        throw new CommandError("integrity_error", `Attachment metadata mismatch for '${safeName}'`);
      }
      const bytes = Buffer.from(inline.contentBase64, "base64");
      this.writeAttachmentToDelegation(targetCompanion.companionId, incoming.delegationId, expected, bytes);
    }

    const ts = this.#now();
    const accepted: CompanionDelegation = {
      ...incoming,
      status: "running",
      version: Math.max(incoming.version, 2),
      updatedAt: ts,
      endedAt: null,
    };
    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(accepted, { direction: "inbound" }));
    try {
      this.#deps.dispatcher.enqueueDelegateTurn({
        companionId: targetCompanion.companionId,
        delegationId: accepted.delegationId,
        promptText: `Cross-Host delegation "${accepted.title}" from ${accepted.fromCompanion.companionId}@${accepted.fromCompanion.hostId}:\n\n${accepted.brief}`,
        delegationDir: delivDir,
        attachments: accepted.attachments.map((meta) => ({
          ...meta,
          path: join(delivDir, "attachments", sanitizeLeafName(meta.name)),
        })),
      });
    } catch (err) {
      const failTs = this.#now();
      this.#deps.repo.write(() =>
        this.#deps.repo.saveCompanionDelegation({
          ...accepted,
          status: "failed",
          version: accepted.version + 1,
          resultSummary: err instanceof Error ? err.message : String(err),
          updatedAt: failTs,
          endedAt: failTs,
        }),
      );
      throw err;
    }
    return accepted;
  }

  /** Host A receives a client-relayed result from Host B and schedules batched P2 wake. */
  async relayDeliverResult(cmd: CommandOf<"companion.delegate.relayDeliverResult">): Promise<CompanionDelegation> {
    const existing = this.#deps.repo.companionDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (existing.fromCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError("forbidden", "relayDeliverResult must target the originating Host");
    }

    // Honor local cancelRequested tombstone without resurrecting completed output.
    if (existing.cancelRequested || existing.status === "cancelled") {
      return existing;
    }
    if (cmd.version < existing.version) {
      return existing;
    }
    if (cmd.version === existing.version && existing.status === cmd.status) {
      return existing;
    }

    const savedArtifacts: CompanionDelegationArtifact[] = [];
    for (const art of cmd.resultArtifacts ?? []) {
      if (!art.contentBase64) {
        savedArtifacts.push({
          name: sanitizeLeafName(art.name),
          mime: art.mime,
          sizeBytes: art.sizeBytes,
          sha256: art.sha256,
          immutableRelPath:
            art.immutableRelPath ??
            `state/companions/${existing.fromCompanion.companionId}/delegations/${existing.delegationId}/artifacts/${sanitizeLeafName(art.name)}`,
        });
        continue;
      }
      const bytes = Buffer.from(art.contentBase64, "base64");
      savedArtifacts.push(
        this.writeArtifactToDelegation(
          existing.fromCompanion.companionId,
          existing.delegationId,
          art.name,
          art.mime,
          bytes,
          art.sha256,
          art.sizeBytes,
        ),
      );
    }

    const ts = this.#now();
    const updated: CompanionDelegation = {
      ...existing,
      status: cmd.status,
      version: Math.max(existing.version + 1, cmd.version),
      resultSummary: cmd.resultSummary ?? existing.resultSummary,
      needsInputPrompt: cmd.status === "needs_input" ? (cmd.needsInputPrompt ?? existing.needsInputPrompt) : null,
      resultArtifacts: savedArtifacts.length > 0 ? savedArtifacts : existing.resultArtifacts,
      updatedAt: ts,
      endedAt: cmd.status === "needs_input" ? null : ts,
    };

    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(updated));

    if (
      updated.status === "completed" ||
      updated.status === "failed" ||
      updated.status === "needs_input" ||
      updated.status === "cancelled"
    ) {
      this.scheduleBatchedPrivateWake(updated.fromCompanion.companionId);
    }
    return updated;
  }

  /** Called when Peer Host emits `companion.delegation.upserted` over Peer SSE (`peer_direct`). */
  async onPeerDelegationUpdate(peerHostId: string, remote: CompanionDelegation): Promise<void> {
    const existing = this.#deps.repo.companionDelegation(remote.delegationId);
    if (!existing) return;
    if (existing.fromCompanion.hostId !== this.#deps.hostId || existing.toCompanion.hostId !== peerHostId) return;

    if (existing.cancelRequested && remote.status !== "cancelled") {
      const peers = this.getPeers();
      await peers?.cancelPeerDelegation(peerHostId, remote.delegationId).catch(() => {});
      return;
    }

    if (remote.version <= existing.version && remote.status === existing.status) return;

    const peers = this.getPeers();
    const localArtifacts: CompanionDelegationArtifact[] = [];
    if (peers && remote.resultArtifacts.length > 0) {
      for (const art of remote.resultArtifacts) {
        const downloaded = await peers
          .downloadPeerDelegationArtifact(peerHostId, remote.delegationId, art.name)
          .catch(() => null);
        if (downloaded) {
          localArtifacts.push(
            this.writeArtifactToDelegation(
              existing.fromCompanion.companionId,
              existing.delegationId,
              art.name,
              art.mime,
              downloaded.bytes,
              art.sha256,
              art.sizeBytes,
            ),
          );
        } else {
          localArtifacts.push(art);
        }
      }
    }

    const updated: CompanionDelegation = {
      ...existing,
      status: remote.status,
      version: Math.max(existing.version, remote.version),
      resultSummary: remote.resultSummary,
      needsInputPrompt: remote.needsInputPrompt,
      resultArtifacts: localArtifacts.length > 0 ? localArtifacts : existing.resultArtifacts,
      updatedAt: this.#now(),
      endedAt: remote.endedAt,
    };
    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(updated));

    if (
      updated.status === "completed" ||
      updated.status === "failed" ||
      updated.status === "needs_input" ||
      updated.status === "cancelled"
    ) {
      this.scheduleBatchedPrivateWake(updated.fromCompanion.companionId);
    }
  }

  private scheduleBatchedPrivateWake(fromCompanionId: string): void {
    if (this.#closed || this.#wakeTimers.has(fromCompanionId)) return;
    const timer = setTimeout(() => {
      this.#wakeTimers.delete(fromCompanionId);
      try {
        this.flushBatchedPrivateWake(fromCompanionId);
      } catch (err) {
        console.error(`[companion:delegation] batched wake failed (${fromCompanionId}):`, err);
      }
    }, this.#wakeCoalesceMs);
    timer.unref?.();
    this.#wakeTimers.set(fromCompanionId, timer);
  }

  onDelegateTurnFinished(delegationId: string, status: CompanionTurn["status"], error: string | null): void {
    if (this.#closed) return;
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing) return;
    if (
      existing.status === "completed" ||
      existing.status === "failed" ||
      existing.status === "cancelled" ||
      existing.status === "needs_input"
    ) {
      return;
    }
    const ts = this.#now();
    if (existing.cancelRequested || status === "cancelled") {
      const cancelled = this.markCancelledLocal(existing);
      if (cancelled.fromCompanion.hostId === this.#deps.hostId) {
        this.scheduleBatchedPrivateWake(cancelled.fromCompanion.companionId);
      }
      return;
    }
    const summary =
      status === "failed" || status === "unknown"
        ? (error ?? "Delegate turn ended with failure")
        : "Delegate turn finished without calling companion.delegate.report";
    const failed: CompanionDelegation = {
      ...existing,
      status: "failed",
      version: existing.version + 1,
      resultSummary: summary,
      updatedAt: ts,
      endedAt: ts,
    };
    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(failed));
    if (failed.fromCompanion.hostId === this.#deps.hostId) {
      this.scheduleBatchedPrivateWake(failed.fromCompanion.companionId);
    }
  }

  flushBatchedPrivateWake(fromCompanionId: string): void {
    const rawCompanion = this.#deps.registry.getCompanion(fromCompanionId);
    if (!rawCompanion || rawCompanion.status !== "active") return;
    let companion: CompanionSummary | ReturnType<CompanionRegistryService["checkAvailability"]>;
    try {
      companion = this.#deps.registry.checkAvailability(fromCompanionId, { throwIfUnavailable: false });
    } catch {
      return;
    }
    if (companion.status !== "active") return;

    const delegations = this.#deps.repo
      .companionDelegations(fromCompanionId)
      .filter(
        (d) =>
          d.fromCompanion.hostId === this.#deps.hostId &&
          d.fromCompanion.companionId === fromCompanionId &&
          d.wakeDispatchedVersion < d.version &&
          (d.status === "completed" || d.status === "failed" || d.status === "needs_input" || d.status === "cancelled"),
      );
    if (delegations.length === 0) return;

    const lines = delegations.map((d) => {
      const companionObj =
        d.toCompanion.hostId === this.#deps.hostId ? this.#deps.registry.getCompanion(d.toCompanion.companionId) : null;
      const targetLabel = `${companionObj?.slug ?? d.toCompanion.companionId}@${d.toCompanion.hostId}`;
      const detail =
        d.status === "needs_input"
          ? `needs_input: ${d.needsInputPrompt ?? "(no prompt)"}`
          : (d.resultSummary ?? d.status);
      const artNote = d.resultArtifacts.length > 0 ? ` [${d.resultArtifacts.length} artifact(s)]` : "";
      return `- ${d.delegationId} (${targetLabel}, "${d.title}") -> ${d.status}: ${detail}${artNote}`;
    });

    const wakePrompt = [
      `Delegation update batch (${delegations.length}):`,
      ...lines,
      "Review these updates, decide whether to answer/follow up, and publish or silence as appropriate.",
    ].join("\n");

    try {
      this.#deps.dispatcher.enqueueMainTurn({
        companionId: fromCompanionId,
        priority: "P2",
        sourceKind: "internal_wake",
        promptText: wakePrompt,
      });
    } catch {
      // Leave wakeDispatchedVersion untouched so it retries on resume/availability recovery.
      return;
    }

    const ts = this.#now();
    this.#deps.repo.write(() => {
      for (const d of delegations) {
        this.#deps.repo.saveCompanionDelegation({
          ...d,
          wakeDispatchedVersion: d.version,
          updatedAt: ts,
        });
      }
    });
  }

  // ── HTTP / Relay Helpers ──────────────────────────────────────────────────────

  async relayCancelDelegation(
    delegationId: string,
  ): Promise<CompanionDelegation | { delegationId: string; cancelRequested: true; status: "cancelled" }> {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing) {
      if (this.#earlyCancelTombstones.size >= 256) {
        const oldest = this.#earlyCancelTombstones.values().next().value;
        if (oldest !== undefined) this.#earlyCancelTombstones.delete(oldest);
      }
      this.#earlyCancelTombstones.add(delegationId);
      return { delegationId, cancelRequested: true, status: "cancelled" };
    }
    return await this.cancel({
      type: "companion.delegate.cancel",
      commandId: `relay-cancel-${this.#now()}`,
      companionId: existing.toCompanion.companionId,
      delegationId,
    });
  }

  getRelayDelegation(delegationId: string): CompanionDelegation {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${delegationId}`);
    return existing;
  }

  async relayUploadAttachment(delegationId: string, body: RelayAttachmentInput): Promise<{ ok: true }> {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${delegationId}`);
    if (existing.toCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError("forbidden", "Delegation target is not on this Host");
    }
    const safeName = sanitizeLeafName(body.name);
    const bytes = Buffer.from(body.contentBase64, "base64");
    this.writeAttachmentToDelegation(
      existing.toCompanion.companionId,
      delegationId,
      { name: safeName, mime: body.mime, sizeBytes: body.sizeBytes, sha256: body.sha256 },
      bytes,
    );
    return { ok: true };
  }

  getOutboundAttachment(
    companionId: string,
    delegationId: string,
    name: string,
  ): { bytes: Buffer; mime: string; sha256: string } {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing || existing.fromCompanion.companionId !== companionId) {
      throw new CommandError("not_found", `Delegation attachment not found: ${delegationId}/${name}`);
    }
    const safeName = sanitizeLeafName(name);
    const meta = existing.attachments.find((a) => sanitizeLeafName(a.name) === safeName);
    if (!meta) throw new CommandError("not_found", `Attachment '${safeName}' not listed on delegation`);
    const delivDir = companionDelegationDir(this.#deps.dataDir, companionId, delegationId);
    const realPath = assertContainedRealPath(delivDir, join(delivDir, "attachments", safeName));
    const bytes = readFileSync(realPath);
    if (sha256Hex(bytes) !== meta.sha256) {
      throw new CommandError("integrity_error", `Attachment '${safeName}' sha256 mismatch`);
    }
    return { bytes, mime: meta.mime, sha256: meta.sha256 };
  }

  getRelayArtifact(delegationId: string, name: string): { bytes: Buffer; mime: string; sha256: string } {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing || existing.toCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError("not_found", `Relay delegation artifact not found: ${delegationId}/${name}`);
    }
    const safeName = sanitizeLeafName(name);
    const art = existing.resultArtifacts.find((a) => sanitizeLeafName(a.name) === safeName);
    if (!art) throw new CommandError("not_found", `Artifact '${safeName}' not found on delegation`);
    const delivDir = companionDelegationDir(this.#deps.dataDir, existing.toCompanion.companionId, delegationId);
    const realPath = assertContainedRealPath(delivDir, join(delivDir, "artifacts", safeName));
    const bytes = readFileSync(realPath);
    if (sha256Hex(bytes) !== art.sha256) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sha256 mismatch`);
    }
    return { bytes, mime: art.mime, sha256: art.sha256 };
  }

  cleanupCompanionDelegations(companionId: string): void {
    const wakeTimer = this.#wakeTimers.get(companionId);
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      this.#wakeTimers.delete(companionId);
    }
    const delegations = this.#deps.repo.companionDelegations(companionId);
    for (const d of delegations) {
      const retryTimer = this.#retryTimers.get(d.delegationId);
      if (retryTimer) {
        clearTimeout(retryTimer);
        this.#retryTimers.delete(d.delegationId);
      }
      if (d.toCompanion.companionId === companionId && d.toCompanion.hostId === this.#deps.hostId) {
        void this.#deps.dispatcher.cancelDelegateTurns(d.delegationId);
      } else if (
        d.fromCompanion.companionId === companionId &&
        d.fromCompanion.hostId === this.#deps.hostId &&
        d.toCompanion.hostId !== this.#deps.hostId &&
        d.transportMode === "peer_direct" &&
        (d.status === "pending_delivery" || d.status === "running" || d.status === "needs_input")
      ) {
        const peers = this.getPeers();
        if (peers) {
          void peers.cancelPeerDelegation(d.toCompanion.hostId, d.delegationId).catch(() => {});
        }
      }
    }
  }

  close(): void {
    this.#closed = true;
    for (const t of this.#wakeTimers.values()) clearTimeout(t);
    this.#wakeTimers.clear();
    for (const t of this.#retryTimers.values()) clearTimeout(t);
    this.#retryTimers.clear();
  }
}
