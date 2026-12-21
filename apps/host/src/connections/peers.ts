// Zero-trust Peer Host management, local capacity reporting, scheduling recommendation,
// and cross-Host Agent dispatch / receipt reconciliation reusing @ramulus/client & @ramulus/relay-transport.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, cpus, platform } from "node:os";
import { join } from "node:path";
import {
  claimCloudHost,
  createRemoteHostConnection,
  type HostClient,
  HostRequestError,
  inspectHostInvitation,
  type ObserveOptions,
  parseHostInvitation,
  prepareDeviceRedemption,
  type RemoteHostBinding,
  type RouteFetch,
  redeemHostInvitation,
} from "@ramulus/client";
import type {
  AgentReport,
  Assignment,
  CloudHostDirectoryEntry,
  CommandOf,
  CompanionDelegation,
  CompanionSummary,
  DeviceGrant,
  HostCapacitySnapshot,
  HostCompanionDefaults,
  HostConnections,
  PeerHostSummary,
  Receipt,
  SchedulingCandidate,
  SchedulingRecommendation,
} from "@ramulus/core";
import {
  closeRelayFetch,
  createRelayFetch,
  generateRelayKey,
  getRelayFetchTelemetry,
  getRelayResponseTime,
  pingRelayHost,
  probeRelayFetch,
  relayPublicKey,
  suspendRelayFetch,
  waitForRelayFetchIdle,
} from "@ramulus/relay-transport";
import type { Executors } from "../application/agents/executors.ts";
import { CommandError } from "../application/command-error.ts";
import type { CommandStore } from "../application/ports.ts";
import { configuredPeerUdpEndpoint, createNativeDirectRtc, dialPeerUdp } from "./peer-udp.ts";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const DEFAULT_CAPACITY_REFRESH_MS = 60_000;
const CAPACITY_REFRESH_TIMEOUT_MS = 10_000;
const TEST_PEER_TIMEOUT_MS = 12_000;
const MAX_MEMOIZED_RELAY_FETCHES = 128;
const PEER_STREAM_ID_PREFIX = "peer-";

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface StoredPeerBinding {
  alias: string;
  enabled: boolean;
  binding: RemoteHostBinding;
}

interface ActivePeerRuntime {
  alias: string;
  enabled: boolean;
  binding: RemoteHostBinding;
  grant: DeviceGrant;
  connection: ReturnType<typeof createRemoteHostConnection>;
  abort: AbortController | null;
  capacity: HostCapacitySnapshot | null;
  error: string | null;
  status: PeerHostSummary["connection"];
}

/** Preserve the last applied cursor while replacing just the event stream.
 * An ordinary disconnect still goes through the manager's snapshot recovery. */
export async function* observePeerEvents(
  connection: ActivePeerRuntime["connection"],
  since: number,
  signal: AbortSignal,
  options: ObserveOptions,
) {
  while (!signal.aborted) {
    const path = new AbortController();
    const unsubscribe = connection.subscribe((handoff) => {
      if (handoff) path.abort();
    });
    try {
      const lifetime = AbortSignal.any([path.signal, signal]);
      for await (const event of connection.client.observe(since, lifetime, undefined, options)) {
        if (lifetime.aborted) break;
        yield event;
        if ("seq" in event && typeof event.seq === "number") since = Math.max(since, event.seq);
      }
      if (!path.signal.aborted) return;
    } catch (err) {
      if (!path.signal.aborted) throw err;
    } finally {
      unsubscribe();
      path.abort();
    }
  }
}

function grantAllowsDispatch(grant: DeviceGrant): boolean {
  return grant.capabilities.includes("dispatch");
}

function grantAllowsDispatchWorkspace(
  grant: DeviceGrant,
  workspaceId: string,
  allowDerivedWorktree?: boolean,
): boolean {
  if (!grant.capabilities.includes("dispatch")) return false;
  const scopedIds = grant.agentDispatchWorkspaceIds;
  if (!scopedIds?.length) {
    return (
      grant.scope !== "selected_workspaces" || grant.workspaceIds.includes(workspaceId) || Boolean(allowDerivedWorktree)
    );
  }
  return scopedIds.includes(workspaceId) || Boolean(allowDerivedWorktree);
}

export interface PeerHostManagerOptions {
  repo: CommandStore;
  executors: Executors;
  hostId: string;
  hostName: string;
  dataDir: string;
  isAgentActive: (agentId: string) => boolean;
  getSlotLimits?: () => { hostLimit: number | null; queueLimit: number | null; executorLimit?: number | null };
  getCompanionSlotUsage?: () => { active: number; queued: number };
  getComputerTags?: () => readonly string[];
  onRemoteAssignmentEvent?: (
    peerHostId: string,
    remoteAgentId: string,
    state: string,
    attention: string | null,
  ) => void;
  onRemoteReportEvent?: (peerHostId: string, report: AgentReport) => void;
  onRemoteCompanionDelegationEvent?: (peerHostId: string, delegation: CompanionDelegation) => void;
  onRemoteCompanionCatalogChanged?: (peerHostId: string) => void;
  now?: () => number;
  capacityRefreshMs?: number;
  routeFetch?: RouteFetch;
  traversal?: { endpoint?: string | undefined; policy: () => AbortSignal };
}

async function loadOrCreatePeerRelayKey(peersDir: string): Promise<string> {
  const file = join(peersDir, "relay-client-key");
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) {
      relayPublicKey(existing);
      return existing;
    }
  } catch {
    // Missing or unreadable key file; generate a fresh persisted key below.
  }
  const { privateKey } = await generateRelayKey();
  try {
    mkdirSync(peersDir, { recursive: true, mode: 0o700 });
    const stage = mkdtempSync(join(peersDir, ".relay-client-key-"));
    try {
      const staged = join(stage, "key");
      writeFileSync(staged, privateKey, { mode: 0o600 });
      renameSync(staged, file);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  } catch {
    // Best-effort persistence; fall back to the stable instance key in memory.
  }
  return privateKey;
}

export function createMemoizedPeerRouteFetch(
  peersDir: string,
  traversal?: PeerHostManagerOptions["traversal"],
): RouteFetch {
  let keyPromise: Promise<string> | null = null;
  const getPrivateKey = () => {
    keyPromise ??= loadOrCreatePeerRelayKey(peersDir).catch((err) => {
      keyPromise = null;
      throw err;
    });
    return keyPromise;
  };
  const directFetch = globalThis.fetch.bind(globalThis);
  const relayFetches = new Map<
    string,
    { adapter: typeof fetch; getInner: () => Promise<typeof fetch> | null; current: () => typeof fetch | undefined }
  >();

  const fetchRoute: RouteFetch = (route, hostId) => {
    if (route.kind !== "relay") return directFetch;
    const cacheKey = `${hostId}\0${route.origin}\0${route.hostPublicKey}\0${route.accessToken}`;
    const cached = relayFetches.get(cacheKey);
    if (cached) {
      relayFetches.delete(cacheKey);
      relayFetches.set(cacheKey, cached);
      return cached.adapter;
    }
    let resolved: Promise<typeof fetch> | null = null;
    let current: typeof fetch | undefined;
    const adapter: typeof fetch = async (input, init) => {
      resolved ??= getPrivateKey()
        .then((privateKey) =>
          createRelayFetch({
            relayUrl: route.origin,
            hostId,
            hostPublicKey: route.hostPublicKey,
            accessToken: route.accessToken,
            privateKey,
          }),
        )
        .catch((err) => {
          resolved = null;
          throw err;
        });
      current = await resolved;
      return current(input, init);
    };
    relayFetches.set(cacheKey, { adapter, getInner: () => resolved, current: () => current });
    if (relayFetches.size > MAX_MEMOIZED_RELAY_FETCHES) {
      const oldest = relayFetches.keys().next().value;
      if (oldest !== undefined) {
        const evicted = relayFetches.get(oldest);
        relayFetches.delete(oldest);
        const inner = evicted?.getInner();
        if (inner) void inner.then((fn) => closeRelayFetch(fn)).catch(() => {});
      }
    }
    return adapter;
  };
  fetchRoute.relayResponseTime = getRelayResponseTime;
  fetchRoute.relaySession = (route, hostId) => {
    const send = relayFetches
      .get(`${hostId}\0${route.origin}\0${route.hostPublicKey}\0${route.accessToken}`)
      ?.current();
    if (!send) return;
    return {
      connected: () => getRelayFetchTelemetry(send)?.connected === true,
      pacingLegacyDownloads: () => getRelayFetchTelemetry(send)?.pacingLegacyDownloads === true,
      probe: (ms) => probeRelayFetch(send, ms),
      ping: (ms) => pingRelayHost(send, ms),
      idle: () => waitForRelayFetchIdle(send),
      suspend: (ms) => suspendRelayFetch(send, ms),
    };
  };
  if (traversal) {
    fetchRoute.nativeDirect = {
      policy: traversal.policy,
      create(route, hostId) {
        traversal.policy().throwIfAborted();
        const send = relayFetches
          .get(`${hostId}\0${route.origin}\0${route.hostPublicKey}\0${route.accessToken}`)
          ?.current();
        if (!send) throw new Error("Missing authenticated Relay adapter");
        return createNativeDirectRtc(send);
      },
    };
  }
  const endpoint = configuredPeerUdpEndpoint(traversal?.endpoint);
  if (endpoint && traversal) {
    fetchRoute.peerRelay = {
      endpoint,
      async open(route, input) {
        const policy = traversal.policy();
        const signal = AbortSignal.any([policy, input.signal]);
        signal.throwIfAborted();
        const cacheKey = `${input.hostId}\0${route.origin}\0${route.hostPublicKey}\0${route.accessToken}`;
        const inner = relayFetches.get(cacheKey)?.getInner();
        if (!inner || input.endpoint !== endpoint) throw new Error("Missing active Relay adapter");
        return dialPeerUdp({ ...input, signal }, await inner, await getPrivateKey());
      },
    };
  }
  return fetchRoute;
}

export class PeerHostManager {
  private readonly repo: CommandStore;
  private readonly executors: Executors;
  private readonly hostId: string;
  private readonly hostName: string;
  private readonly peersDir: string;
  private readonly isAgentActive: (agentId: string) => boolean;
  private readonly getSlotLimits?: () => {
    hostLimit: number | null;
    queueLimit: number | null;
    executorLimit?: number | null;
  };
  private readonly getCompanionSlotUsage?: () => { active: number; queued: number };
  private readonly getComputerTags?: () => readonly string[];
  private readonly onRemoteAssignmentEvent?: (
    peerHostId: string,
    remoteAgentId: string,
    state: string,
    attention: string | null,
  ) => void;
  private readonly onRemoteReportEvent?: (peerHostId: string, report: AgentReport) => void;
  private readonly onRemoteCompanionDelegationEvent?: (peerHostId: string, delegation: CompanionDelegation) => void;
  private readonly onRemoteCompanionCatalogChanged?: (peerHostId: string) => void;
  private readonly now: () => number;
  private readonly capacityRefreshMs: number;
  private readonly peers = new Map<string, ActivePeerRuntime>();
  private readonly paired = new Set<string>();
  private readonly routeFetch: RouteFetch;

  constructor(options: PeerHostManagerOptions) {
    this.repo = options.repo;
    this.executors = options.executors;
    this.hostId = options.hostId;
    this.hostName = options.hostName;
    this.peersDir = join(options.dataDir, "peers");
    this.isAgentActive = options.isAgentActive;
    if (options.getSlotLimits) this.getSlotLimits = options.getSlotLimits;
    if (options.getCompanionSlotUsage) this.getCompanionSlotUsage = options.getCompanionSlotUsage;
    if (options.getComputerTags) this.getComputerTags = options.getComputerTags;
    if (options.onRemoteAssignmentEvent) this.onRemoteAssignmentEvent = options.onRemoteAssignmentEvent;
    if (options.onRemoteReportEvent) this.onRemoteReportEvent = options.onRemoteReportEvent;
    if (options.onRemoteCompanionDelegationEvent)
      this.onRemoteCompanionDelegationEvent = options.onRemoteCompanionDelegationEvent;
    if (options.onRemoteCompanionCatalogChanged)
      this.onRemoteCompanionCatalogChanged = options.onRemoteCompanionCatalogChanged;
    this.now = options.now ?? Date.now;
    this.capacityRefreshMs = Math.max(50, options.capacityRefreshMs ?? DEFAULT_CAPACITY_REFRESH_MS);
    this.routeFetch = options.routeFetch ?? createMemoizedPeerRouteFetch(this.peersDir, options.traversal);
  }

  /** Restores saved Peer bindings from `<dataDir>/peers/` (0o600 credentials stay outside SQLite snapshots). */
  start(): void {
    for (const summary of this.repo.peerHosts()) {
      if (summary.paired) continue;
      const stored = this.readBindingFile(summary.hostId);
      if (!stored) continue;
      this.mountPeer(stored, false);
    }
  }

  syncPairedConnections(rows: HostConnections["hosts"]): void {
    const selected = new Map(rows.map((row) => [row.binding.hostId, row]));
    const previous = new Set([
      ...this.paired,
      ...this.repo
        .peerHosts()
        .filter((peer) => peer.paired)
        .map((peer) => peer.hostId),
    ]);
    for (const id of previous) {
      if (selected.has(id)) continue;
      this.unmountPeer(id);
      this.repo.write(() => this.repo.deletePeerHost(id));
      this.paired.delete(id);
    }
    for (const [id, row] of selected) {
      const active = this.peers.get(id);
      const alias = row.binding.alias || row.binding.name;
      if (
        this.paired.has(id) &&
        active?.alias === alias &&
        active.enabled === row.enabled &&
        JSON.stringify(active.binding) === JSON.stringify(row.binding)
      ) {
        continue;
      }
      this.paired.add(id);
      this.mountPeer({ ...row, alias });
    }
  }

  private bindingPath(hostId: string): string {
    return join(this.peersDir, `${hostId.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}.json`);
  }

  private writeBindingFile(stored: StoredPeerBinding): void {
    mkdirSync(this.peersDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.bindingPath(stored.binding.hostId), JSON.stringify(stored, null, 2), { mode: 0o600 });
  }

  private readBindingFile(hostId: string): StoredPeerBinding | null {
    const file = this.bindingPath(hostId);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as StoredPeerBinding;
    } catch {
      return null;
    }
  }

  private toSummary(p: ActivePeerRuntime): PeerHostSummary {
    return {
      alias: p.alias,
      hostId: p.binding.hostId,
      dataEpoch: p.binding.dataEpoch,
      name: p.binding.name,
      enabled: p.enabled,
      ...(this.paired.has(p.binding.hostId) && {
        paired: true,
        delegationWorkspaceIds: p.grant.agentDispatchWorkspaceIds ?? [],
      }),
      connection: p.enabled ? p.status : "disabled",
      activeRoute: p.connection.path(),
      paths: p.grant.paths,
      capabilities: p.grant.capabilities,
      scope: p.grant.scope,
      allowedWorkspaceIds: p.grant.workspaceIds,
      expiresAt: p.grant.expiresAt,
      capacity: p.capacity,
      error: p.error,
    };
  }

  private persistSummary(p: ActivePeerRuntime): PeerHostSummary {
    const summary = this.toSummary(p);
    this.repo.write(() => this.repo.savePeerHost(summary));
    return summary;
  }

  private mountPeer(stored: StoredPeerBinding, persist = true): PeerHostSummary {
    this.unmountPeer(stored.binding.hostId);
    const connection = createRemoteHostConnection(stored.binding, this.routeFetch);
    const runtime: ActivePeerRuntime = {
      alias: stored.alias,
      enabled: stored.enabled,
      binding: stored.binding,
      grant: stored.binding.grant,
      connection,
      abort: null,
      capacity: null,
      error: null,
      status: stored.enabled ? "connecting" : "disabled",
    };
    this.peers.set(stored.binding.hostId, runtime);
    if (stored.enabled) this.startObservingPeer(runtime);
    return persist ? this.persistSummary(runtime) : this.toSummary(runtime);
  }

  private unmountPeer(hostId: string): void {
    const existing = this.peers.get(hostId);
    if (!existing) return;
    existing.abort?.abort();
    existing.connection.stop();
    this.peers.delete(hostId);
  }

  private async readPairedGrant(peer: ActivePeerRuntime, signal?: AbortSignal): Promise<DeviceGrant> {
    const client = peer.connection.client;
    const grant = await client.deviceGrant?.(signal);
    if (signal?.aborted || this.peers.get(peer.binding.hostId) !== peer || !peer.enabled) {
      throw new CommandError("peer_unavailable", "Paired Host connection changed");
    }
    if (!grant || grant.id !== peer.binding.grant.id) {
      throw new CommandError("peer_dispatch_forbidden", "Paired Host device grant changed");
    }
    if (JSON.stringify(peer.grant) !== JSON.stringify(grant)) {
      peer.grant = grant;
      if (!grantAllowsDispatch(grant)) peer.capacity = null;
      this.persistSummary(peer);
    }
    return grant;
  }

  private startObservingPeer(peer: ActivePeerRuntime): void {
    peer.abort?.abort();
    peer.connection.start();
    const controller = new AbortController();
    peer.abort = controller;
    const { signal } = controller;
    void (async () => {
      let attempt = 0;
      while (!signal.aborted && peer.enabled && this.peers.get(peer.binding.hostId) === peer) {
        let capacityTimer: ReturnType<typeof setInterval> | null = null;
        try {
          if (this.paired.has(peer.binding.hostId)) {
            const grant = await this.readPairedGrant(peer, signal);
            if (!grantAllowsDispatch(grant)) {
              if (peer.status !== "live" || peer.capacity) {
                peer.capacity = null;
                peer.status = "live";
                peer.error = null;
                this.persistSummary(peer);
              }
              attempt = 0;
              if (!(await sleepWithAbort(this.capacityRefreshMs, signal))) return;
              continue;
            }
          }
          const snap = await peer.connection.client.snapshot(signal);
          if (signal.aborted) return;
          const freshCapacity = await peer.connection.client.capacity?.(signal).catch(() => null);
          if (signal.aborted) return;
          peer.capacity = freshCapacity ?? snap.capacity ?? peer.capacity ?? null;
          peer.status = "live";
          peer.error = null;
          attempt = 0;
          this.persistSummary(peer);
          for (const agent of snap.agents) {
            if (agent.assignmentId) {
              this.onRemoteAssignmentEvent?.(peer.binding.hostId, agent.id, agent.state, agent.attention);
            }
          }

          let refreshingCapacity = false;
          capacityTimer = setInterval(() => {
            if (refreshingCapacity || signal.aborted || !peer.enabled || this.peers.get(peer.binding.hostId) !== peer) {
              return;
            }
            refreshingCapacity = true;
            const capSignal = AbortSignal.any([signal, AbortSignal.timeout(CAPACITY_REFRESH_TIMEOUT_MS)]);
            void peer.connection.client
              .capacity?.(capSignal)
              .then((cap) => {
                if (!cap || signal.aborted || !peer.enabled || this.peers.get(peer.binding.hostId) !== peer) return;
                const prev = peer.capacity;
                peer.capacity = cap;
                // Only persist SQLite + emit `peer.upserted` (which invalidates `/api/snapshot`) when
                // structural capacity fields actually changed — not when only `observedAt` ticked.
                let unchanged = false;
                if (prev !== null) {
                  const { observedAt: _prevAt, ...prevRest } = prev;
                  const { observedAt: _nextAt, ...nextRest } = cap;
                  unchanged = JSON.stringify(prevRest) === JSON.stringify(nextRest);
                }
                if (!unchanged) {
                  this.persistSummary(peer);
                }
              })
              .catch(() => {})
              .finally(() => {
                refreshingCapacity = false;
              });
          }, this.capacityRefreshMs);
          capacityTimer.unref();

          const observeOpts: ObserveOptions = {
            streamId: `${PEER_STREAM_ID_PREFIX}${randomUUID().slice(0, 12)}`,
            focus: [],
            profile: "constrained",
          };
          for await (const ev of observePeerEvents(peer.connection, snap.seq, signal, observeOpts)) {
            if (signal.aborted) return;
            if (ev.type === "agent.upserted") {
              this.onRemoteAssignmentEvent?.(peer.binding.hostId, ev.agent.id, ev.agent.state, ev.agent.attention);
            } else if (ev.type === "report.created") {
              this.onRemoteReportEvent?.(peer.binding.hostId, ev.report);
            } else if (ev.type === "companion.delegation.upserted") {
              this.onRemoteCompanionDelegationEvent?.(peer.binding.hostId, ev.delegation);
            } else if (ev.type === "companion.upserted" || ev.type === "companion.removed") {
              this.onRemoteCompanionCatalogChanged?.(peer.binding.hostId);
            }
          }
          if (signal.aborted || !peer.enabled || this.peers.get(peer.binding.hostId) !== peer) return;
          peer.status = "reconnecting";
          peer.error = "Peer event stream closed";
          try {
            this.persistSummary(peer);
          } catch (persistErr) {
            console.warn(`[peers] failed to persist reconnect summary (${peer.binding.hostId}):`, persistErr);
          }
        } catch (err) {
          if (signal.aborted || !peer.enabled || this.peers.get(peer.binding.hostId) !== peer) return;
          peer.status = "reconnecting";
          peer.error = err instanceof Error ? err.message : String(err);
          try {
            this.persistSummary(peer);
          } catch (persistErr) {
            console.warn(`[peers] failed to persist error summary (${peer.binding.hostId}):`, persistErr);
          }
        } finally {
          if (capacityTimer !== null) {
            clearInterval(capacityTimer);
            capacityTimer = null;
          }
        }
        const baseDelay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(attempt, 5));
        const jitter = baseDelay * (0.75 + Math.random() * 0.5);
        const delayMs = Math.min(RECONNECT_MAX_MS, Math.max(RECONNECT_MIN_MS, Math.round(jitter)));
        attempt++;
        const ok = await sleepWithAbort(delayMs, signal);
        if (!ok) return;
      }
    })();
  }

  list(): PeerHostSummary[] {
    return this.repo.peerHosts();
  }

  /** Inspects a peer invitation string before redemption (operator review step). */
  async inspectInvitation(invitationText: string) {
    const invitation = parseHostInvitation(invitationText);
    const inspected = await inspectHostInvitation(invitation, this.routeFetch);
    return {
      hostId: inspected.preview.hostId,
      hostName: inspected.preview.name,
      dataEpoch: inspected.invitation.dataEpoch,
      capabilities: inspected.preview.capabilities,
      scope: inspected.preview.scope,
      workspaceIds: inspected.preview.workspaceIds,
      workspaces: inspected.preview.workspaces,
      paths: inspected.preview.paths,
      expiresAt: inspected.preview.expiresAt,
    };
  }

  /** Redeems an operator-supplied peer invitation and binds the remote Host. */
  async addPeer(input: { invitation: string; alias?: string }): Promise<PeerHostSummary> {
    const invitation = parseHostInvitation(input.invitation);
    if (invitation.hostId === this.hostId) {
      throw new CommandError("invalid", "Cannot add the local Host as its own Peer");
    }
    if (this.paired.has(invitation.hostId)) {
      throw new CommandError("invalid", "This Host already shares its paired connection for delegation");
    }
    const inspected = await inspectHostInvitation(invitation, this.routeFetch);
    const redemption = await prepareDeviceRedemption(inspected, `peer:${this.hostName}`);
    const binding = await redeemHostInvitation(
      inspected.invitation,
      redemption,
      this.routeFetch,
      undefined,
      inspected.preview.name,
    );
    const alias = (input.alias?.trim() || inspected.preview.name || binding.hostId).slice(0, 64);
    const stored: StoredPeerBinding = { alias, enabled: true, binding };
    this.writeBindingFile(stored);
    return this.mountPeer(stored, true);
  }

  hasPeer(hostId: string): boolean {
    return this.peers.has(hostId) || this.paired.has(hostId);
  }

  /**
   * Zero-QR Cloud Peer Mesh auto-peering: verifies a same-account mesh-opted-in Host via Ed25519
   * `POST /api/host/cloud-claim` using the owner's Cloud access token and mounts it as a trusted Peer.
   */
  async addCloudMeshPeer(input: { entry: CloudHostDirectoryEntry; accessToken: string }): Promise<PeerHostSummary> {
    const { entry, accessToken } = input;
    if (entry.hostId === this.hostId) {
      throw new CommandError("invalid", "Cannot add the local Host as its own Peer");
    }
    const existing = this.peers.get(entry.hostId);
    if (existing) {
      return this.persistSummary(existing);
    }
    if (this.paired.has(entry.hostId)) {
      throw new CommandError("invalid", "This Host already shares its paired connection for delegation");
    }
    const binding = await claimCloudHost(
      entry,
      accessToken,
      `mesh:${this.hostName}`,
      this.routeFetch,
      AbortSignal.timeout(12_000),
    );
    const alias = (entry.name.trim() || binding.hostId).slice(0, 64);
    const stored: StoredPeerBinding = { alias, enabled: true, binding };
    this.writeBindingFile(stored);
    return this.mountPeer(stored, true);
  }

  hasAutomaticRelayPeer() {
    for (const peer of this.peers.values()) {
      if (peer.enabled && peer.binding.mode === "auto" && peer.connection.path() === "relay") return true;
    }
    return false;
  }
  notifyNetworkChange() {
    for (const peer of this.peers.values()) {
      if (peer.enabled) peer.connection.notifyNetworkChange();
    }
  }

  setNatTraversal(enabled: boolean) {
    for (const peer of this.peers.values()) {
      peer.connection.setNatTraversal(enabled && peer.binding.allowNatTraversal !== false);
    }
  }

  setEnabled(hostId: string, enabled: boolean): PeerHostSummary {
    if (this.paired.has(hostId)) {
      throw new CommandError("invalid", "Change this Host's connection in the paired Hosts settings");
    }
    const peer = this.peers.get(hostId);
    const stored = this.readBindingFile(hostId);
    if (!peer || !stored) throw new CommandError("not_found", "Peer Host not found");
    stored.enabled = enabled;
    this.writeBindingFile(stored);
    peer.enabled = enabled;
    if (enabled) {
      peer.status = "connecting";
      this.startObservingPeer(peer);
    } else {
      peer.abort?.abort();
      peer.connection.stop();
      peer.status = "disabled";
    }
    return this.persistSummary(peer);
  }

  removePeer(hostId: string): boolean {
    if (this.paired.has(hostId)) {
      throw new CommandError("invalid", "Change this Host's connection in the paired Hosts settings");
    }
    this.unmountPeer(hostId);
    const file = this.bindingPath(hostId);
    if (existsSync(file)) {
      try {
        unlinkSync(file);
      } catch {
        // ignore
      }
    }
    const existed = !!this.repo.peerHost(hostId);
    this.repo.write(() => this.repo.deletePeerHost(hostId));
    return existed;
  }

  async testPeer(hostId: string): Promise<{
    ok: boolean;
    latencyMs: number;
    capacity?: HostCapacitySnapshot;
    error?: string;
  }> {
    const peer = this.peers.get(hostId);
    if (!peer) throw new CommandError("not_found", "Peer Host not found");
    const t0 = performance.now();
    const timeout = AbortSignal.timeout(TEST_PEER_TIMEOUT_MS);
    try {
      const cap =
        (await peer.connection.client.capacity?.(timeout).catch(() => null)) ??
        (await peer.connection.client.snapshot(timeout)).capacity ??
        null;
      const latencyMs = Math.round(performance.now() - t0);
      if (cap) peer.capacity = cap;
      peer.status = "live";
      peer.error = null;
      this.persistSummary(peer);
      return { ok: true, latencyMs, ...(cap ? { capacity: cap } : {}) };
    } catch (err) {
      const latencyMs = Math.round(performance.now() - t0);
      const message = err instanceof Error ? err.message : String(err);
      peer.error = message;
      peer.status = "reconnecting";
      this.persistSummary(peer);
      return { ok: false, latencyMs, error: message };
    }
  }

  clientForPeer(hostId: string): HostClient | null {
    const peer = this.peers.get(hostId);
    if (!peer || !peer.enabled) return null;
    return peer.connection.client;
  }

  /** Computes the live capacity snapshot for THIS local Host (`GET /api/capacity`). */
  localCapacity(): HostCapacitySnapshot {
    const agents = this.repo.activeAgentStatusRows();
    const activeByExecutor = new Map<string, number>();
    let hostUsed = 0;
    let pendingAgents = 0;
    for (const a of agents) {
      if (this.isAgentActive(a.id) || a.state === "running" || a.state === "waiting") {
        hostUsed++;
        activeByExecutor.set(a.executor, (activeByExecutor.get(a.executor) ?? 0) + 1);
      }
      if (a.state === "pending") pendingAgents++;
    }
    const companionSlots = this.getCompanionSlotUsage?.() ?? { active: 0, queued: 0 };
    hostUsed += companionSlots.active;
    const queueUsed = pendingAgents + companionSlots.queued;
    const infos = this.executors.list();
    const cpuCount = Math.max(1, cpus().length);
    const defaultHostLimit = Math.max(4, Math.min(16, cpuCount));
    const configuredLimits = this.getSlotLimits?.();
    const hostLimit = configuredLimits ? configuredLimits.hostLimit : defaultHostLimit;
    const queueLimit = configuredLimits ? configuredLimits.queueLimit : 32;
    const executorLimit =
      configuredLimits?.executorLimit !== undefined
        ? configuredLimits.executorLimit
        : hostLimit !== null
          ? Math.max(2, Math.min(8, Math.ceil(hostLimit / 2)))
          : null;
    return {
      hostId: this.hostId,
      observedAt: this.now(),
      slots: {
        hostUsed,
        hostLimit,
        queueUsed,
        queueLimit,
      },
      executors: infos.map((info) => ({
        id: info.id,
        status: info.readiness.status,
        used: activeByExecutor.get(info.id) ?? 0,
        limit: executorLimit,
        modelsCount: info.readiness.models.length,
      })),
      platform: {
        os: platform(),
        arch: arch(),
        tags: [...new Set([platform(), arch(), "local", ...(this.getComputerTags?.() ?? [])])],
      },
    };
  }

  /** Ranks local Host + enabled Peers for scheduling an Agent task (`POST /api/scheduling/recommend`). */
  recommend(input: {
    executor?: string;
    preferredHostId?: string;
    tags?: readonly string[];
    allowedPeerHostIds?: readonly string[];
    workspaceId?: string;
  }): SchedulingRecommendation {
    const candidates: SchedulingCandidate[] = [];
    const scoreOne = (cap: HostCapacitySnapshot, hostName: string, local: boolean): SchedulingCandidate => {
      const reasons: string[] = [];
      const availHost = cap.slots.hostLimit !== null ? Math.max(0, cap.slots.hostLimit - cap.slots.hostUsed) : null;
      const execInfo = input.executor
        ? cap.executors.find((e) => e.id === input.executor)
        : cap.executors.find((e) => e.status === "ready");
      const execStatus = execInfo?.status ?? (input.executor ? "not-installed" : "ready");
      const availExec = execInfo && execInfo.limit !== null ? Math.max(0, execInfo.limit - execInfo.used) : null;
      let score = 0;
      if (execStatus === "ready") {
        score += 50;
        reasons.push(`executor ${execInfo?.id ?? "default"} ready`);
      } else {
        score -= 100;
        reasons.push(`executor status=${execStatus}`);
      }
      score -= cap.slots.hostUsed * 6 + (execInfo?.used ?? 0) * 8;
      if (availHost === 0) score -= 50;
      if (availExec === 0) score -= 50;
      reasons.push(
        cap.slots.hostLimit !== null
          ? `activity ${cap.slots.hostUsed}, reference ${cap.slots.hostLimit}`
          : `active ${cap.slots.hostUsed}`,
      );
      if (local) {
        score += 10;
        reasons.push("local host locality bonus");
      }
      if (input.preferredHostId && cap.hostId === input.preferredHostId) {
        score += 25;
        reasons.push("preferred host");
      }
      if (input.tags?.length) {
        const matched = input.tags.filter((t) => cap.platform.tags.includes(t));
        score += matched.length * 12;
        if (matched.length) reasons.push(`tags matched: ${matched.join(",")}`);
      }
      return {
        hostId: cap.hostId,
        hostName,
        local,
        score,
        availableHostSlots: availHost,
        availableExecutorSlots: availExec,
        executorStatus: execStatus,
        platform: cap.platform,
        reasons,
      };
    };

    const localCandidate = scoreOne(this.localCapacity(), this.hostName, true);
    candidates.push(localCandidate);
    const allowedSet = input.allowedPeerHostIds ? new Set(input.allowedPeerHostIds) : null;
    for (const peer of this.peers.values()) {
      if (!peer.enabled || !peer.capacity) continue;
      if (allowedSet && !allowedSet.has(peer.binding.hostId)) continue;
      candidates.push(scoreOne(peer.capacity, peer.alias || peer.binding.name, false));
    }
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0] ?? localCandidate;
    return { ...best, candidates };
  }

  /** Dispatches an `agent.create` command to an enabled Peer Host using a deterministic commandId for receipt recovery. */
  async dispatchRemoteAgent(
    peerHostId: string,
    commandId: string,
    input: Omit<CommandOf<"agent.create">, "type" | "commandId">,
    shouldDispatch?: () => boolean,
    options?: { allowDerivedWorktree?: boolean },
  ): Promise<{ receipt: Receipt; dataEpoch: string }> {
    const peer = this.peers.get(peerHostId);
    if (!peer || !peer.enabled) {
      throw new CommandError("peer_unavailable", `Peer Host ${peerHostId} is disabled or not found`);
    }
    const managed = this.paired.has(peerHostId);
    if (managed) {
      const wasAuthorized = grantAllowsDispatch(peer.grant);
      let grant: DeviceGrant;
      try {
        grant = await this.readPairedGrant(peer, AbortSignal.timeout(TEST_PEER_TIMEOUT_MS));
      } catch (error) {
        if (error instanceof CommandError) throw error;
        if (error instanceof HostRequestError && (error.status === 401 || error.status === 403)) {
          throw new CommandError("peer_dispatch_forbidden", error.message);
        }
        throw new CommandError("peer_unavailable", "Unable to verify the destination Host's current device grant");
      }
      if (!grantAllowsDispatchWorkspace(grant, input.workspaceId, options?.allowDerivedWorktree)) {
        throw new CommandError(
          "peer_dispatch_forbidden",
          "Paired Host has no delegation permission for this workspace",
        );
      }
      if (!wasAuthorized) this.startObservingPeer(peer);
    }
    if (shouldDispatch && !shouldDispatch()) throw new CommandError("assignment_cancelled", "Assignment was cancelled");
    try {
      const receipt = await peer.connection.client.command(
        "agent.create",
        managed ? { ...input, pairedDispatch: true } : input,
        commandId,
      );
      return { receipt, dataEpoch: peer.binding.dataEpoch };
    } catch (error) {
      if (managed && error instanceof HostRequestError && error.status === 403) {
        throw new CommandError("peer_dispatch_forbidden", error.message);
      }
      throw error;
    }
  }

  /** Creates a managed worktree on an enabled Peer Host prior to cross-Host delegation. */
  async createRemoteWorktree(
    peerHostId: string,
    commandId: string,
    input: Omit<CommandOf<"worktree.create">, "type" | "commandId">,
  ): Promise<{ receipt: Receipt; dataEpoch: string }> {
    const peer = this.peers.get(peerHostId);
    if (!peer || !peer.enabled) {
      throw new CommandError("peer_unavailable", `Peer Host ${peerHostId} is disabled or not found`);
    }
    const managed = this.paired.has(peerHostId);
    if (managed) {
      let grant: DeviceGrant;
      try {
        grant = await this.readPairedGrant(peer, AbortSignal.timeout(TEST_PEER_TIMEOUT_MS));
      } catch (error) {
        if (error instanceof CommandError) throw error;
        if (error instanceof HostRequestError && (error.status === 401 || error.status === 403)) {
          throw new CommandError("peer_worktree_dispatch_forbidden", error.message);
        }
        throw new CommandError("peer_unavailable", "Unable to verify destination Host grant for worktree creation");
      }
      if (!grantAllowsDispatchWorkspace(grant, input.sourceWorkspaceId)) {
        throw new CommandError(
          "peer_worktree_dispatch_forbidden",
          "Paired Host has no delegation permission to create a worktree in this repository",
        );
      }
    }
    try {
      const receipt = await peer.connection.client.command("worktree.create", input, commandId);
      return { receipt, dataEpoch: peer.binding.dataEpoch };
    } catch (error) {
      if (error instanceof HostRequestError && error.status === 403) {
        throw new CommandError("peer_worktree_dispatch_forbidden", error.message);
      }
      throw error;
    }
  }

  /** Requests a remote Peer Host to stop a delegated Agent cleanly. */
  async stopRemoteAgent(peerHostId: string, remoteAgentId: string): Promise<boolean> {
    const peer = this.peers.get(peerHostId);
    if (!peer || !peer.enabled) return false;
    try {
      const receipt = await peer.connection.client.command("agent.stop", {
        agentId: remoteAgentId,
        cascade: false,
      });
      return receipt.status === "accepted";
    } catch {
      return false;
    }
  }

  /** Fetches structured `AgentReport`s for a remote delegated Agent so parent Host stays in sync. */
  async fetchRemoteAgentReports(peerHostId: string, remoteAgentId: string): Promise<AgentReport[]> {
    const peer = this.peers.get(peerHostId);
    if (!peer?.enabled) return [];
    try {
      const res = await this.peerFetch(
        peerHostId,
        `/api/orchestration/reports?agentId=${encodeURIComponent(remoteAgentId)}`,
      );
      if (!res.ok) return [];
      const data = (await res.json()) as unknown;
      return Array.isArray(data) ? (data as AgentReport[]) : [];
    } catch {
      return [];
    }
  }

  /** Queries original commandId receipt on a Peer Host to reconcile an `unknown` cross-Host Assignment. */
  async reconcileRemoteAssignment(
    assignment: Assignment,
  ): Promise<{ receipt: Receipt | null; dataEpoch: string } | null> {
    if (!assignment.dispatchCommandId) return null;
    const peer = this.peers.get(assignment.targetHostId);
    if (!peer || !peer.enabled) return null;
    const receipt = (await peer.connection.client.getReceipt?.(assignment.dispatchCommandId)) ?? null;
    return { receipt, dataEpoch: peer.binding.dataEpoch };
  }

  async readRemoteAssignmentAgent(hostId: string, agentId: string) {
    const peer = this.peers.get(hostId);
    if (!peer?.enabled) return null;
    return (await peer.connection.client.agentById?.(agentId, AbortSignal.timeout(5_000))) ?? null;
  }

  hasCompanionCapability(hostId: string): boolean {
    const peer = this.peers.get(hostId);
    return Boolean(
      peer &&
        peer.enabled &&
        peer.grant.capabilities.includes("operate") &&
        (!this.paired.has(hostId) || grantAllowsDispatch(peer.grant)),
    );
  }

  private async peerFetch(hostId: string, path: string, init: RequestInit = {}): Promise<Response> {
    const peer = this.peers.get(hostId);
    if (!peer || !peer.enabled) {
      throw new CommandError("peer_unavailable", `Peer Host ${hostId} is disabled or not found`);
    }
    const activeKind = peer.connection.path();
    const activeRoute = activeKind ? peer.binding.routes.find((r) => r.kind === activeKind) : undefined;
    const routes = [...(activeRoute ? [activeRoute] : []), ...peer.binding.routes.filter((r) => r !== activeRoute)];
    if (routes.length === 0) {
      throw new CommandError("peer_unavailable", `Peer Host ${hostId} has no configured routes`);
    }
    let lastErr: unknown = null;
    for (const route of routes) {
      const origin = route.kind === "relay" ? "https://ramulus-host.internal" : route.origin.replace(/\/+$/, "");
      const headers = new Headers(init.headers);
      headers.set("authorization", `Ramulus-Device ${peer.binding.token}`);
      headers.set("x-ramulus-host", peer.binding.hostId);
      headers.set("x-ramulus-epoch", peer.binding.dataEpoch);
      if (init.body !== undefined && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      try {
        const fetchFn = this.routeFetch(route, peer.binding.hostId);
        return await fetchFn(`${origin}${path}`, {
          ...init,
          headers,
          redirect: "error",
          signal: init.signal ?? AbortSignal.timeout(TEST_PEER_TIMEOUT_MS),
        });
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new CommandError("peer_unavailable", String(lastErr));
  }

  async listPeerCompanions(
    hostId: string,
  ): Promise<{ defaults: HostCompanionDefaults; companions: CompanionSummary[] }> {
    const [companionsRes, defRes] = await Promise.all([
      this.peerFetch(hostId, "/api/companions"),
      this.peerFetch(hostId, "/api/companions/defaults"),
    ]);
    if (!companionsRes.ok)
      throw new CommandError("peer_unavailable", `Peer companions fetch failed (${companionsRes.status})`);
    if (!defRes.ok)
      throw new CommandError("peer_unavailable", `Peer companion defaults fetch failed (${defRes.status})`);
    return {
      companions: (await companionsRes.json()) as CompanionSummary[],
      defaults: (await defRes.json()) as HostCompanionDefaults,
    };
  }

  async relayCompanionDelegation(
    hostId: string,
    payload: {
      delegation: CompanionDelegation;
      attachments?: Array<{ name: string; mime: string; sizeBytes: number; sha256: string; contentBase64: string }>;
      opId?: string;
    },
  ): Promise<CompanionDelegation> {
    const res = await this.peerFetch(hostId, "/api/companions/relay/delegations", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      throw new CommandError(
        errBody?.error?.code ?? "peer_unavailable",
        errBody?.error?.message ?? `Peer delegation relay failed (${res.status})`,
      );
    }
    return (await res.json()) as CompanionDelegation;
  }

  async uploadPeerDelegationAttachment(
    hostId: string,
    delegationId: string,
    payload: { name: string; mime: string; sizeBytes: number; sha256: string; contentBase64: string },
  ): Promise<void> {
    const res = await this.peerFetch(
      hostId,
      `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}/attachments`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      throw new CommandError(
        errBody?.error?.code ?? "peer_unavailable",
        errBody?.error?.message ?? `Peer attachment upload failed (${res.status})`,
      );
    }
  }

  async getPeerDelegationStatus(hostId: string, delegationId: string): Promise<CompanionDelegation> {
    const res = await this.peerFetch(hostId, `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}`);
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      throw new CommandError(
        errBody?.error?.code ?? "peer_unavailable",
        errBody?.error?.message ?? `Peer delegation status failed (${res.status})`,
      );
    }
    return (await res.json()) as CompanionDelegation;
  }

  async cancelPeerDelegation(hostId: string, delegationId: string): Promise<CompanionDelegation> {
    const res = await this.peerFetch(
      hostId,
      `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}/cancel`,
      {
        method: "POST",
        body: "{}",
      },
    );
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      throw new CommandError(
        errBody?.error?.code ?? "peer_unavailable",
        errBody?.error?.message ?? `Peer delegation cancel failed (${res.status})`,
      );
    }
    return (await res.json()) as CompanionDelegation;
  }

  async replyPeerDelegation(hostId: string, delegationId: string, text: string): Promise<CompanionDelegation> {
    const res = await this.peerFetch(
      hostId,
      `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}/reply`,
      {
        method: "POST",
        body: JSON.stringify({ text }),
      },
    );
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      throw new CommandError(
        errBody?.error?.code ?? "peer_unavailable",
        errBody?.error?.message ?? `Peer delegation reply failed (${res.status})`,
      );
    }
    return (await res.json()) as CompanionDelegation;
  }

  async downloadPeerDelegationArtifact(
    hostId: string,
    delegationId: string,
    name: string,
  ): Promise<{ bytes: Uint8Array; mime: string }> {
    const res = await this.peerFetch(
      hostId,
      `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}/artifacts/${encodeURIComponent(name)}`,
    );
    if (!res.ok) {
      throw new CommandError("peer_unavailable", `Peer delegation artifact download failed (${res.status})`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    return { bytes: buf, mime: res.headers.get("content-type") ?? "application/octet-stream" };
  }

  close(): void {
    for (const hostId of [...this.peers.keys()]) this.unmountPeer(hostId);
  }
}
