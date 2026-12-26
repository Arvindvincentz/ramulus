// Companion Host Module composition: Stage 1 services (Defaults, Multi-Companion Registry,
// Workspace Sync, Dual-Plane Publication, Priority Dispatcher) + Stage 2-3 subsystems
// (Three-Tier Memory & Compaction, Cross-Host Delegation, 7-Channel Triggers & Notifications, Marketplace).
import type {
  Command,
  CompanionDelegation,
  CompanionInstanceConfig,
  CompanionPendingPermission,
  CompanionSummary,
  CompanionTokenPrincipal,
  HostCompanionDefaults,
} from "@ramulus/core";
import type { ProfileCatalog } from "@ramulus/profile";
import type { Context } from "hono";
import type { PeerHostManager } from "../../connections/peers.ts";
import type { PushNotificationService } from "../../connections/push.ts";
import type { SecretVault } from "../../security/vault.ts";
import type { AttachmentStore } from "../../storage/attachments.ts";
import type { AgentAccessService } from "../agents/access.ts";
import type { AuthResolver } from "../agents/auth-resolver.ts";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import type { McpHealthService } from "../library/mcp-health.ts";
import type { McpMarketService } from "../library/mcp-market.ts";
import type { McpOAuthService } from "../library/mcp-oauth.ts";
import type { McpRouterService } from "../library/mcp-router.ts";
import type { SkillsSourceService } from "../library/skills-source.ts";
import type {
  CommandStore,
  CompanionCommandContext,
  CompanionHostModule,
  RelayWebhookPayload,
  RelayWebhookResult,
} from "../ports.ts";
import type { Scheduler } from "../scheduling/scheduler.ts";
import { CompanionAvatarAssetStore } from "./avatar-store.ts";
import { CompanionDefaultsService } from "./defaults.ts";
import { CompanionDelegationService, type RelayAttachmentInput } from "./delegation.ts";
import { CompanionDispatcher } from "./dispatcher.ts";
import { CompanionMemoryService } from "./memory.ts";
import { CompanionPublicationService } from "./publication.ts";
import { CompanionRegistryService } from "./registry.ts";
import { CompanionTriggerService } from "./triggers.ts";
import { CompanionWorkspaceSyncService } from "./workspace-sync.ts";

export * from "./avatar-store.ts";
export * from "./defaults.ts";
export * from "./delegation.ts";
export * from "./dispatcher.ts";
export * from "./http-routes.ts";
export * from "./memory.ts";
export * from "./publication.ts";
export * from "./registry.ts";
export * from "./triggers.ts";
export * from "./workspace-sync.ts";

interface CompanionStage23Hooks {
  handleCommand?: (
    cmd: Command,
    ctx: CompanionCommandContext,
  ) => Promise<Record<string, string> | null> | Record<string, string> | null;
  handlePublicWebhook?: (payload: RelayWebhookPayload) => Promise<RelayWebhookResult>;
  listPublicHooks?: () => Array<{ publicHookId: string; offlinePolicy: "reject_503" | "relay_buffer" }>;
  onScheduleTriggerFire?: (companionId: string, triggerId: string, scheduledAt: number) => Promise<void> | void;
  handleDirectWebhook?: (c: Context) => Promise<Response> | Response;
  handlePublicWebhookHttp?: (c: Context) => Promise<Response> | Response;
  listDelegationTargets?: () => Promise<unknown> | unknown;
  getMemoryOverview?: (companionId: string, query: { tier?: string }) => unknown;
  getMemoryFile?: (companionId: string, relPath: string) => unknown;
  listMemoryRuns?: (companionId: string) => unknown;
  listDelegations?: (companionId: string) => unknown;
  getDelegationAttachment?: (
    companionId: string,
    delegationId: string,
    name: string,
  ) => { bytes: Buffer; mime: string; sha256: string };
  relayCreateDelegation?: (body: {
    delegation: CompanionDelegation;
    attachments?: RelayAttachmentInput[];
  }) => Promise<unknown>;
  relayGetDelegation?: (delegationId: string) => unknown;
  relayCancelDelegation?: (delegationId: string) => Promise<unknown>;
  relayReplyDelegation?: (delegationId: string, text: string) => Promise<unknown>;
  relayUploadAttachment?: (delegationId: string, body: RelayAttachmentInput) => Promise<unknown>;
  relayGetArtifact?: (delegationId: string, name: string) => { bytes: Buffer; mime: string; sha256: string };
  listTriggers?: (companionId: string) => unknown;
  listTriggerRuns?: (companionId: string, opts?: { triggerId?: string; limit?: number }) => unknown;
  previewTrigger?: (companionId: string, triggerId: string, body: unknown) => unknown;
  listNotificationDeliveries?: (companionId: string, opts?: { limit?: number }) => unknown;
  close?: () => Promise<void> | void;
}

interface CompanionStage23ServicesInput {
  hostName?: string;
  vault?: SecretVault | null;
  scheduler?: Scheduler | null;
  peers?: PeerHostManager | null;
  push?: PushNotificationService | null;
  mcpOAuth?: McpOAuthService | null;
  mcpHealth?: McpHealthService | null;
  mcpMarket?: McpMarketService | null;
  mcpRouter?: McpRouterService | null;
  skillsSource?: SkillsSourceService | null;
  fetchImpl?: typeof fetch;
}

export interface CompanionHostService extends CompanionHostModule {
  readonly repo: CommandStore;
  readonly attachments: AttachmentStore | undefined;
  readonly avatars: CompanionAvatarAssetStore;
  readonly defaults: CompanionDefaultsService;
  readonly sync: CompanionWorkspaceSyncService;
  readonly registry: CompanionRegistryService;
  readonly publication: CompanionPublicationService;
  readonly dispatcher: CompanionDispatcher;
  readonly memory: CompanionMemoryService;
  readonly delegation: CompanionDelegationService;
  readonly triggers: CompanionTriggerService;
  stage23: CompanionStage23Hooks | null;
  attachStage23(hooks: CompanionStage23Hooks): void;
  attachStage23Services(services: CompanionStage23ServicesInput): void;
  startStage3(): void;
  onRemoteCompanionDelegationEvent(peerHostId: string, delegation: CompanionDelegation): Promise<void>;
  onRemoteCompanionCatalogChanged(peerHostId: string): void;
  onPeerOnline(peerHostId: string): void;
}

function stringifyResult(obj: Record<string, unknown> | null): Record<string, string> | null {
  if (!obj) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? v : String(v);
  }
  return out;
}

export function createCompanionHostModule(options: {
  repo: CommandStore;
  executors: Executors;
  agentAccess: AgentAccessService;
  authResolver: AuthResolver;
  attachments?: AttachmentStore;
  profileCatalog: ProfileCatalog;
  hostId: string;
  hostName?: string;
  dataEpoch: string;
  dataDir: string;
  companionsDir: string;
  vault?: SecretVault | null;
  scheduler?: Scheduler | null;
  peers?: PeerHostManager | null;
  push?: PushNotificationService | null;
  mcpOAuth?: McpOAuthService | null;
  mcpHealth?: McpHealthService | null;
  mcpMarket?: McpMarketService | null;
  mcpRouter?: McpRouterService | null;
  skillsSource?: SkillsSourceService | null;
  getLocalHostBaseUrl?: () => string | null;
  resolveWritableRoots?: (dir: string) => string[] | undefined;
  fetchImpl?: typeof fetch;
  now?: () => number;
  privateWakeCoalesceMs?: number;
}): CompanionHostService {
  const avatars = new CompanionAvatarAssetStore(options.dataDir);
  const defaults = new CompanionDefaultsService({
    repo: options.repo,
    hostId: options.hostId,
    ...(options.now ? { now: options.now } : {}),
  });

  const sync = new CompanionWorkspaceSyncService({
    repo: options.repo,
    dataDir: options.dataDir,
    profileCatalog: options.profileCatalog,
    executors: options.executors,
  });

  const registry = new CompanionRegistryService({
    repo: options.repo,
    defaults,
    sync,
    hostId: options.hostId,
    dataEpoch: options.dataEpoch,
    dataDir: options.dataDir,
    companionsDir: options.companionsDir,
    ...(options.now ? { now: options.now } : {}),
  });

  const publication = new CompanionPublicationService({
    repo: options.repo,
    registry,
    hostId: options.hostId,
    dataDir: options.dataDir,
    ...(options.now ? { now: options.now } : {}),
  });

  const dispatcher = new CompanionDispatcher({
    repo: options.repo,
    registry,
    sync,
    executors: options.executors,
    agentAccess: options.agentAccess,
    authResolver: options.authResolver,
    ...(options.attachments ? { attachments: options.attachments } : {}),
    profileCatalog: options.profileCatalog,
    hostId: options.hostId,
    dataDir: options.dataDir,
    ...(options.getLocalHostBaseUrl ? { getLocalHostBaseUrl: options.getLocalHostBaseUrl } : {}),
    ...(options.resolveWritableRoots ? { resolveWritableRoots: options.resolveWritableRoots } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.privateWakeCoalesceMs !== undefined ? { privateWakeCoalesceMs: options.privateWakeCoalesceMs } : {}),
  });

  const runtimeServices: CompanionStage23ServicesInput = {
    ...(options.hostName ? { hostName: options.hostName } : {}),
    ...(options.vault !== undefined ? { vault: options.vault } : {}),
    ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
    ...(options.peers !== undefined ? { peers: options.peers } : {}),
    ...(options.push !== undefined ? { push: options.push } : {}),
    ...(options.mcpOAuth !== undefined ? { mcpOAuth: options.mcpOAuth } : {}),
    ...(options.mcpHealth !== undefined ? { mcpHealth: options.mcpHealth } : {}),
    ...(options.mcpMarket !== undefined ? { mcpMarket: options.mcpMarket } : {}),
    ...(options.mcpRouter !== undefined ? { mcpRouter: options.mcpRouter } : {}),
    ...(options.skillsSource !== undefined ? { skillsSource: options.skillsSource } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  };

  const memory = new CompanionMemoryService({
    repo: options.repo,
    registry,
    sync,
    dispatcher,
    dataDir: options.dataDir,
    ...(options.now ? { now: options.now } : {}),
  });

  let delegation = new CompanionDelegationService({
    repo: options.repo,
    hostId: options.hostId,
    hostName: runtimeServices.hostName ?? options.hostId,
    dataEpoch: options.dataEpoch,
    dataDir: options.dataDir,
    companionsDir: options.companionsDir,
    registry,
    dispatcher,
    getDefaults: () => defaults.get(),
    peers: runtimeServices.peers ?? null,
    ...(options.now ? { now: options.now } : {}),
    ...(options.privateWakeCoalesceMs !== undefined ? { wakeCoalesceMs: options.privateWakeCoalesceMs } : {}),
  });

  let triggers = new CompanionTriggerService({
    repo: options.repo,
    hostId: options.hostId,
    companionsDir: options.companionsDir,
    defaults,
    registry,
    dispatcher,
    vault: runtimeServices.vault ?? null,
    scheduler: runtimeServices.scheduler ?? null,
    push: runtimeServices.push ?? null,
    mcpOAuth: runtimeServices.mcpOAuth ?? null,
    mcpRouter: runtimeServices.mcpRouter ?? null,
    ...(runtimeServices.fetchImpl ? { fetchImpl: runtimeServices.fetchImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  const buildDefaultStage23Hooks = (): CompanionStage23Hooks => ({
    handleCommand: async (cmd, ctx) => {
      const principal: CompanionTokenPrincipal | null | undefined = ctx.companionPrincipal;
      const review =
        principal && options.agentAccess.isCompanionMemoryReview(principal.turnId)
          ? dispatcher.activeMemoryReview(principal.turnId)
          : undefined;
      switch (cmd.type) {
        case "companion.memory.write":
          return memory.write(cmd, review);
        case "companion.memory.pin":
          return memory.pin(cmd);
        case "companion.memory.archive":
          return memory.archive(cmd, review);
        case "companion.memory.delete":
          return memory.deleteFile(cmd);
        case "companion.memory.organize":
          return memory.organize(cmd);
        case "companion.memory.rollback":
          return memory.rollback(cmd);
        case "companion.memory.resolve_conflict":
          return memory.resolveConflict(cmd);
        case "companion.delegate.start": {
          const d = await delegation.start(cmd, principal ?? undefined);
          return {
            delegationId: d.delegationId,
            status: d.status,
            transportMode: d.transportMode,
          };
        }
        case "companion.delegate.cancel": {
          const d = await delegation.cancel(cmd);
          return { delegationId: d.delegationId, status: d.status };
        }
        case "companion.delegate.reply": {
          const d = await delegation.reply(cmd);
          return { delegationId: d.delegationId, status: d.status, version: String(d.version) };
        }
        case "companion.delegate.report": {
          const d = await delegation.report(cmd, principal ?? undefined);
          return { delegationId: d.delegationId, status: d.status, version: String(d.version) };
        }
        case "companion.delegate.relayAccept": {
          const d = await delegation.relayAccept(cmd);
          return { delegationId: d.delegationId, status: d.status, version: String(d.version) };
        }
        case "companion.delegate.relayDeliverResult": {
          const d = await delegation.relayDeliverResult(cmd);
          return { delegationId: d.delegationId, status: d.status, version: String(d.version) };
        }
        case "companion.trigger.upsert": {
          const t = triggers.upsertTrigger(cmd);
          return { triggerId: t.triggerId, slug: t.slug, health: t.health };
        }
        case "companion.trigger.enable": {
          const t = triggers.enableTrigger(cmd);
          return { triggerId: t.triggerId, enabled: String(t.enabled), health: t.health };
        }
        case "companion.trigger.remove": {
          triggers.removeTrigger(cmd);
          return { triggerId: cmd.triggerId, removed: "true" };
        }
        case "companion.trigger.test": {
          const run = await triggers.testTrigger(cmd);
          return {
            runId: run.runId,
            outcome: run.outcome,
            ...(run.turnId ? { turnId: run.turnId } : {}),
          };
        }
        case "companion.webhook.rotatePublicHook": {
          const t = triggers.rotatePublicHook(cmd);
          return stringifyResult({
            triggerId: t.triggerId,
            ...(t.source.type === "webhook" && t.source.relayPublicHookId
              ? { relayPublicHookId: t.source.relayPublicHookId }
              : {}),
          });
        }
        case "companion.notify.webhook.test": {
          const res = await triggers.testNotificationWebhook(cmd);
          return stringifyResult({
            ok: String(res.ok),
            ...(res.statusCode !== null ? { statusCode: String(res.statusCode) } : {}),
            ...(res.detail ? { detail: res.detail } : {}),
          });
        }
        default:
          throw new CommandError("unsupported", `Unknown Companion command: ${cmd.type}`);
      }
    },
    handlePublicWebhook: (payload) => triggers.handlePublicWebhookRpc(payload),
    listPublicHooks: () => triggers.listPublicHooks(),
    onScheduleTriggerFire: (companionId, triggerId, scheduledAt) =>
      triggers.onScheduleTriggerFire(companionId, triggerId, scheduledAt),
    handleDirectWebhook: async (c) => {
      const triggerId = c.req.param("triggerId") ?? "";
      const rawBody = await c.req.text();
      const headers = c.req.header();
      const res = await triggers.handleDirectWebhookHttp(triggerId, headers, rawBody);
      return c.json(res.body, res.status as 200 | 202 | 401 | 403 | 404 | 413);
    },
    handlePublicWebhookHttp: async (c) => {
      const publicHookId = c.req.param("publicHookId") ?? "";
      const rawBody = await c.req.text();
      const headers = c.req.header();
      const res = await triggers.handlePublicWebhookHttp(publicHookId, headers, rawBody);
      return c.json(res.body, res.status as 200 | 202 | 401 | 403 | 404 | 413);
    },
    listDelegationTargets: () => delegation.listTargets(),
    getMemoryOverview: (companionId, query) =>
      memory.overview(companionId, {
        ...(query.tier === "hot" || query.tier === "warm" || query.tier === "archive" ? { tier: query.tier } : {}),
      }),
    getMemoryFile: (companionId, relPath) => memory.readFile(companionId, relPath, { recordAccess: true }),
    listMemoryRuns: (companionId) => memory.listRuns(companionId),
    listDelegations: (companionId) => delegation.listDelegations(companionId),
    getDelegationAttachment: (companionId, delegationId, name) =>
      delegation.getOutboundAttachment(companionId, delegationId, name),
    relayCreateDelegation: (body) =>
      delegation.relayAccept({
        type: "companion.delegate.relayAccept",
        commandId: `relay-${Date.now()}`,
        delegation: body.delegation,
        ...(body.attachments ? { attachments: body.attachments } : {}),
      }),
    relayGetDelegation: (delegationId) => delegation.getRelayDelegation(delegationId),
    relayCancelDelegation: (delegationId) => delegation.relayCancelDelegation(delegationId),
    relayReplyDelegation: (delegationId, text) => {
      const existing = delegation.getRelayDelegation(delegationId);
      return delegation.reply({
        type: "companion.delegate.reply",
        commandId: `relay-reply-${Date.now()}`,
        companionId: existing.toCompanion.companionId,
        delegationId,
        text,
      });
    },
    relayUploadAttachment: (delegationId, body) => delegation.relayUploadAttachment(delegationId, body),
    relayGetArtifact: (delegationId, name) => delegation.getRelayArtifact(delegationId, name),
    listTriggers: (companionId) => triggers.listTriggers(companionId),
    listTriggerRuns: (companionId, opts) => triggers.listTriggerRuns(companionId, opts),
    previewTrigger: (companionId, triggerId, body) => triggers.previewTrigger(companionId, triggerId, body),
    listNotificationDeliveries: (companionId, opts) => triggers.listNotificationDeliveries(companionId, opts),
    close: async () => {
      triggers.close();
      delegation.close();
    },
  });

  dispatcher.attachMemoryIdleCallback((companionId) => memory.onIdle(companionId));

  registry.attachLifecycleCallbacks({
    onCompanionSessionInvalidate: (companionId, reason) => dispatcher.invalidateCompanionSession(companionId, reason),
    onCompanionTeardown: (companionId) => {
      memory.clearIdleCheck(companionId);
      dispatcher.teardownCompanion(companionId);
      triggers.cleanupCompanionTriggers(companionId);
      delegation.cleanupCompanionDelegations(companionId);
    },
  });

  publication.attachCallbacks({
    hasWorkerFollowUp: (workerId) => dispatcher.hasWorkerFollowUp(workerId),
    onWorkerReported: (worker, status, turnId) => dispatcher.workerReported(worker, status, turnId),
    onChoiceAnswered: async (companionId, label, matterId) => {
      const companion = registry.getCompanion(companionId);
      if (!companion || companion.status !== "active") return;
      await dispatcher.sendUserMessage({
        type: "companion.send",
        commandId: `choice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        companionId,
        text: label,
        matterId,
        mode: "queue",
      });
    },
    onMessagePublished: (msg) => triggers.handleMessagePublished(msg),
  });

  dispatcher.attachDelegateCallback((delegationId, status, error) => {
    delegation.onDelegateTurnFinished(delegationId, status, error);
  });

  const service: CompanionHostService = {
    repo: options.repo,
    attachments: options.attachments,
    avatars,
    defaults,
    sync,
    registry,
    publication,
    dispatcher,
    get memory() {
      return memory;
    },
    get delegation() {
      return delegation;
    },
    get triggers() {
      return triggers;
    },
    stage23: buildDefaultStage23Hooks(),
    attachStage23(hooks) {
      service.stage23 = hooks;
    },
    attachStage23Services(services) {
      Object.assign(runtimeServices, services);
      triggers.close();
      delegation.close();

      delegation = new CompanionDelegationService({
        repo: options.repo,
        hostId: options.hostId,
        hostName: runtimeServices.hostName ?? options.hostId,
        dataEpoch: options.dataEpoch,
        dataDir: options.dataDir,
        companionsDir: options.companionsDir,
        registry,
        dispatcher,
        getDefaults: () => defaults.get(),
        peers: runtimeServices.peers ?? null,
        ...(options.now ? { now: options.now } : {}),
        ...(options.privateWakeCoalesceMs !== undefined ? { wakeCoalesceMs: options.privateWakeCoalesceMs } : {}),
      });

      triggers = new CompanionTriggerService({
        repo: options.repo,
        hostId: options.hostId,
        companionsDir: options.companionsDir,
        defaults,
        registry,
        dispatcher,
        vault: runtimeServices.vault ?? null,
        scheduler: runtimeServices.scheduler ?? null,
        push: runtimeServices.push ?? null,
        mcpOAuth: runtimeServices.mcpOAuth ?? null,
        mcpRouter: runtimeServices.mcpRouter ?? null,
        ...(runtimeServices.fetchImpl ? { fetchImpl: runtimeServices.fetchImpl } : {}),
        ...(options.now ? { now: options.now } : {}),
      });

      dispatcher.attachDelegateCallback((delegationId, status, error) => {
        delegation.onDelegateTurnFinished(delegationId, status, error);
      });

      service.stage23 = buildDefaultStage23Hooks();
    },
    startStage3() {
      triggers.start();
      delegation.resyncPendingDeliveries();
    },
    async onRemoteCompanionDelegationEvent(peerHostId, remoteDelegation) {
      await delegation.onPeerDelegationUpdate(peerHostId, remoteDelegation);
    },
    onRemoteCompanionCatalogChanged(peerHostId) {
      delegation.refreshRemoteCatalog(peerHostId);
    },
    onPeerOnline(peerHostId) {
      delegation.refreshRemoteCatalog(peerHostId);
      delegation.resyncPendingDeliveries(peerHostId);
    },
    bootstrapPrimaryCompanion(): CompanionInstanceConfig | null {
      return registry.bootstrapPrimaryCompanion();
    },
    recover(): void {
      dispatcher.recover();
    },
    snapshotData(): {
      companionDefaults: HostCompanionDefaults;
      companions: CompanionSummary[];
      primaryCompanionId: string | null;
      companionPermissions: CompanionPendingPermission[];
    } {
      const companions = registry.listSummaries();
      const primary =
        companions.find((p) => p.isPrimary && p.status !== "archived") ??
        companions.find((p) => p.status !== "archived") ??
        null;
      return {
        companionDefaults: defaults.get(),
        companions,
        primaryCompanionId: primary?.companionId ?? null,
        companionPermissions: dispatcher.listPendingPermissions(),
      };
    },
    getDefaults(): HostCompanionDefaults {
      return defaults.get();
    },
    listCompanions(): CompanionSummary[] {
      return registry.listSummaries();
    },
    getCompanion(companionId: string): CompanionInstanceConfig | null {
      return registry.getCompanion(companionId);
    },
    async handleCommand(cmd: Command, ctx: CompanionCommandContext): Promise<Record<string, string> | null> {
      const principal: CompanionTokenPrincipal | null | undefined = ctx.companionPrincipal;
      switch (cmd.type) {
        case "companion.defaults.update": {
          const updated = defaults.update(cmd.patch);
          if (!updated.autoMemoryExtract) dispatcher.cancelAutomaticReviews();
          return { hostId: updated.hostId, updatedAt: String(updated.updatedAt) };
        }
        case "companion.create":
          return registry.createCompanion(cmd);
        case "companion.configure":
          return stringifyResult(registry.configureCompanion(cmd));
        case "companion.setPrimary":
          return registry.setPrimaryCompanion(cmd.companionId);
        case "companion.markRead":
          return stringifyResult(registry.markRead(cmd.companionId, cmd.lastReadSeq));
        case "companion.session.reset":
          return stringifyResult(registry.resetSession(cmd.companionId, cmd.reason));
        case "companion.pause":
          return registry.pauseCompanion(cmd.companionId);
        case "companion.resume": {
          const res = registry.resumeCompanion(cmd.companionId);
          if (res.status === "active") {
            delegation.flushBatchedPrivateWake(cmd.companionId);
          }
          return res;
        }
        case "companion.archive":
          return stringifyResult(registry.archiveCompanion(cmd.companionId, cmd.archived));
        case "companion.delete": {
          const res = registry.deleteCompanion(cmd.companionId, cmd.deleteFiles, ctx.authorityId);
          return {
            deletedCompanionId: res.deletedCompanionId,
            deletedFiles: String(res.deletedFiles),
            ...(res.nextPrimaryCompanionId ? { nextPrimaryCompanionId: res.nextPrimaryCompanionId } : {}),
          };
        }
        case "companion.bindDirectory":
          return stringifyResult(registry.bindDirectory(cmd));
        case "companion.unbindDirectory":
          return stringifyResult(registry.unbindDirectory(cmd.companionId));
        case "companion.grant.workspace":
          return registry.grantWorkspace(cmd, ctx.authorityId ?? "local-operator");
        case "companion.notify.rule.update": {
          const rule = triggers.updateNotificationRule(cmd);
          return { ruleId: rule.ruleId };
        }
        case "companion.send": {
          const sent = await dispatcher.sendUserMessage(cmd);
          return { messageId: sent.messageId, turnId: sent.turnId, queued: String(sent.queued) };
        }
        case "companion.turn.cancel":
          return await dispatcher.cancelTurn(cmd);
        case "companion.turn.retry":
          return dispatcher.retryTurn(cmd);
        case "companion.turn.check":
          return dispatcher.checkTurn(cmd);
        case "companion.permission.answer": {
          if (principal) {
            throw new CommandError("forbidden", "Companion tokens cannot approve native permission requests");
          }
          return await dispatcher.answerPermission(cmd);
        }
        case "companion.turn.silence":
          return publication.silenceTurn(cmd, principal);
        case "companion.publish":
          return publication.publish(cmd, principal);
        case "companion.choice.answer":
          return publication.answerChoice(cmd);
        case "companion.worker.start": {
          const worker = dispatcher.startWorker(
            cmd,
            principal?.role === "main" ? { mainTurnId: principal.turnId } : undefined,
          );
          return { workerId: worker.workerId, taskId: worker.taskId, scratchRelDir: worker.scratchRelDir };
        }
        case "companion.worker.send":
          return dispatcher.sendWorkerMessage(cmd);
        case "companion.worker.stop": {
          const w = await dispatcher.stopWorker(cmd);
          return { workerId: w.workerId, status: w.status };
        }
        case "companion.worker.archive": {
          const w = await dispatcher.archiveWorker(cmd);
          return { workerId: w.workerId, status: w.status };
        }
        case "companion.worker.report": {
          const w = publication.reportWorker(cmd, principal);
          return { workerId: w.workerId, status: w.status };
        }
        case "companion.matter.create": {
          const m = publication.createMatter(cmd);
          return { matterId: m.matterId, slug: m.slug, fileRelPath: m.fileRelPath };
        }
        case "companion.matter.update": {
          const m = publication.updateMatter(cmd);
          return { matterId: m.matterId, status: m.status };
        }
        case "companion.matter.resolve": {
          const m = publication.resolveMatter(cmd);
          return { matterId: m.matterId, status: m.status };
        }
        case "companion.matter.archive": {
          const m = publication.archiveMatter(cmd);
          return { matterId: m.matterId, status: m.status };
        }
        default: {
          if (service.stage23?.handleCommand) {
            return await service.stage23.handleCommand(cmd, ctx);
          }
          throw new CommandError("unsupported", `Companion command "${cmd.type}" requires Stage 2-3 (M2A)`);
        }
      }
    },
    async handlePublicWebhook(payload: RelayWebhookPayload): Promise<RelayWebhookResult> {
      if (service.stage23?.handlePublicWebhook) {
        return service.stage23.handlePublicWebhook(payload);
      }
      return {
        status: 501,
        body: { error: { code: "not_implemented", message: "Relay webhook triggers are enabled in Stage 3 (M2A)" } },
      };
    },
    listPublicHooks() {
      return service.stage23?.listPublicHooks?.() ?? [];
    },
    async onScheduleTriggerFire(companionId: string, triggerId: string, scheduledAt: number): Promise<void> {
      if (service.stage23?.onScheduleTriggerFire) {
        await service.stage23.onScheduleTriggerFire(companionId, triggerId, scheduledAt);
      }
    },
    async close(): Promise<void> {
      await dispatcher.close();
      await service.stage23?.close?.();
    },
  };

  return service;
}
