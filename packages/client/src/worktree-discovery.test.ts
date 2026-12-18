import {
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type HostEvent,
  hostProofPayload,
  type RemoteHostBinding,
  type Snapshot,
  type WorktreeDiscoverySnapshot,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import { createHostDirectoryStore } from "./host-directory.ts";
import { createHostStore } from "./store.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

function b64u(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function makeSnapshot(hostId: string, projectId: string, wsId: string, repoKey: string): Snapshot {
  const now = Date.now();
  return {
    seq: 1,
    host: { id: hostId, dataEpoch: "ep-1", name: hostId, kind: "local", status: "online", version: "0.0.1" },
    executors: [],
    projects: [{ id: projectId, name: `Project ${hostId}`, personal: false, createdAt: now }],
    workspaces: [
      {
        id: wsId,
        projectId,
        hostId,
        name: "main",
        path: `/work/${hostId}/repo`,
        branch: "main",
        primary: true,
        worktree: false,
        role: null,
        unavailable: null,
        archived: false,
        createdAt: now,
        git: {
          repoKey,
          gitCommonDir: `/work/${hostId}/repo/.git`,
          primaryPath: `/work/${hostId}/repo`,
          headCommit: "abc1234",
          detached: false,
        },
      },
    ],
    agents: [],
    library: [],
    schedules: [],
    runs: [],
    notifications: [],
    worktreeDiscoverySettings: DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  };
}

function makeDiscoveryPayload(
  hostId: string,
  projectId: string,
  wsId: string,
  repoKey: string,
): WorktreeDiscoverySnapshot {
  return {
    settings: DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
    projects: [
      {
        projectId,
        hostId,
        candidates: [
          {
            path: `/work/${hostId}/wt-feat`,
            branch: "feat/remote",
            headCommit: "def5678",
            primary: false,
            detached: false,
            locked: false,
            repoKey,
            sourceWorkspaceId: wsId,
            sourceWorkspaceName: "main",
            suggestedName: "feat/remote",
            updatedAt: 1_700_000_000_000,
          },
        ],
        ignored: [],
        prunableCount: 0,
        repoCount: 1,
        watchingCount: 1,
        autoAdoptedCount: 0,
        autoAdoptCapped: false,
        scannedAt: 1_700_000_000_000,
        scanDurationMs: 0.5,
      },
    ],
    scannedAt: 1_700_000_000_000,
    scanDurationMs: 0.5,
  };
}

describe("@ramulus/client worktree discovery", () => {
  it("supports ETag 304 caching on worktreeDiscovery() and invalidates HostStore resources on SSE worktree_discovery events", async () => {
    const snap = makeSnapshot("h-local", "p-1", "w-1", "1111222233334444");
    const discoveryPayload = makeDiscoveryPayload("h-local", "p-1", "w-1", "1111222233334444");
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const encoder = new TextEncoder();
    let discoveryRequests = 0;

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "tok",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                sseController = ctrl;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (url.pathname === "/api/worktrees/discovery") {
          discoveryRequests += 1;
          const inm = new Headers(init?.headers).get("if-none-match");
          if (inm === 'W/"disc-v1"') {
            return new Response(null, { status: 304, headers: { etag: 'W/"disc-v1"' } });
          }
          return new Response(JSON.stringify(discoveryPayload), {
            status: 200,
            headers: { "content-type": "application/json", etag: 'W/"disc-v1"' },
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const first = await client.worktreeDiscovery!();
    const second = await client.worktreeDiscovery!();
    expect(discoveryRequests).toBe(2);
    expect(second).toEqual(first);

    const store = createHostStore(client, { reconnectDelayMs: 50 });
    cleanup.push(() => store.dispose?.());
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    expect(store.getState().worktreeDiscoverySettings).toEqual(DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS);

    // Seed ResourceCache under `worktreeDiscovery:all`
    await store.resources!.read("worktreeDiscovery:all", () => client.worktreeDiscovery!(), { staleTimeMs: 60_000 });
    expect(store.resources!.peek("worktreeDiscovery:all")?.stale).toBe(false);

    // Emit ephemeral SSE `worktree_discovery` event -> marks resource stale!
    await vi.waitFor(() => expect(sseController).not.toBeNull());
    sseController!.enqueue(
      encoder.encode(
        `event: worktree_discovery\ndata: ${JSON.stringify({
          type: "worktree.discovery.updated",
          projectIds: ["p-1"],
          repoKey: "rk-h-local",
          at: Date.now(),
        })}\n\n`,
      ),
    );
    await vi.waitFor(() => expect(store.resources!.peek("worktreeDiscovery:all")?.stale).toBe(true));

    // Emit durable `host.worktreeDiscovery.updated` -> updates store state
    const updatedEvent: HostEvent = {
      seq: 2,
      type: "host.worktreeDiscovery.updated",
      settings: {
        ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
        mode: "suggest",
        includeDetached: false,
      },
    };
    sseController!.enqueue(encoder.encode(`event: host\nid: 2\ndata: ${JSON.stringify(updatedEvent)}\n\n`));
    await vi.waitFor(() => expect(store.getState().worktreeDiscoverySettings).toEqual(updatedEvent.settings));
  });

  it("scopes multi-Host worktreeDiscovery() snapshots and unscopes worktree.adoptBatch items in HostDirectory", async () => {
    const localSnap = makeSnapshot("h-local", "p-local", "w-local", "1111222233334444");
    const remoteSnap = makeSnapshot("h-remote", "p-remote", "w-remote", "5555666677778888");
    remoteSnap.workspaces[0]!.linkedAgentId = "a-remote";
    const localDisc = makeDiscoveryPayload("h-local", "p-local", "w-local", "1111222233334444");
    const remoteDisc = makeDiscoveryPayload("h-remote", "p-remote", "w-remote", "5555666677778888");

    const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const publicKey = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));

    const capturedRemoteBatches: Array<Record<string, unknown>> = [];

    const makeFetch =
      (snap: Snapshot, disc: WorktreeDiscoverySnapshot, isRemote: boolean): typeof fetch =>
      async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/host/identity") {
          if (isRemote) {
            const nonce = url.searchParams.get("nonce")!;
            const identity = { hostId: "h-remote", dataEpoch: "ep-1", instanceId: "inst-r", publicKey };
            const sig = new Uint8Array(
              await crypto.subtle.sign("Ed25519", pair.privateKey, hostProofPayload(identity, nonce)),
            );
            return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
          }
          return Response.json({
            hostId: "h-local",
            dataEpoch: "ep-1",
            instanceId: "inst-l",
            publicKey: "test",
            signature: "test",
            nonce: url.searchParams.get("nonce"),
          });
        }
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/events") {
          return new Response(new ReadableStream<Uint8Array>(), { headers: { "content-type": "text/event-stream" } });
        }
        if (url.pathname === "/api/worktrees/discovery") {
          return Response.json(disc);
        }
        if (url.pathname === "/api/commands" && isRemote) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          capturedRemoteBatches.push(parsed);
          return Response.json({
            commandId: parsed.commandId,
            status: "accepted",
            result: { adoptedWorkspaceIds: "w-new-1", skippedAlreadyRegistered: "" },
            error: null,
            at: Date.now(),
          });
        }
        return new Response(null, { status: 404 });
      };

    const localClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "local",
      fetch: makeFetch(localSnap, localDisc, false),
    });

    const remoteBinding: RemoteHostBinding = {
      hostId: "h-remote",
      dataEpoch: "ep-1",
      publicKey,
      name: "Remote Mac",
      alias: "Remote Mac",
      grant: {
        id: "dg-1",
        name: "Client",
        expiresAt: Date.now() + 86_400_000,
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["read", "operate", "admin"],
        devicePublicKey: publicKey,
        paths: ["lan"],
        revokedAt: null,
      },
      routes: [{ kind: "lan", origin: "https://remote.lan.invalid" }],
      mode: "auto",
      token: "A".repeat(43),
    };

    const store = createHostDirectoryStore(localClient, () => makeFetch(remoteSnap, remoteDisc, true), {
      initialHosts: [{ binding: remoteBinding, enabled: true }],
    });
    cleanup.push(() => store.dispose?.());
    store.start();

    await vi.waitFor(() => {
      const sources = store.getState().hostSources ?? [];
      expect(sources.map((s) => ({ key: s.key, conn: s.connection, err: s.error }))).toEqual([
        expect.objectContaining({ conn: "live" }),
        expect.objectContaining({ conn: "live" }),
      ]);
    });

    // Multi-Host fan-out merges local + scoped remote projects matching store.getState().projects
    const stateProjects = store.getState().projects;
    const stateWorkspaces = store.getState().workspaces;
    const remoteProjId = stateProjects.find((p) => p.name === "Project h-remote")!.id;
    const localProjId = stateProjects.find((p) => p.name === "Project h-local")!.id;
    const remoteWsId = stateWorkspaces.find((w) => w.projectId === remoteProjId)!.id;

    const combined = await store.client.worktreeDiscovery!();
    expect(combined.projects.map((p) => p.projectId).sort()).toEqual([localProjId, remoteProjId].sort());
    const remoteEntry = combined.projects.find((p) => p.projectId === remoteProjId);
    expect(remoteEntry?.candidates[0]?.sourceWorkspaceId).toBe(remoteWsId);

    // Batch adopt against scoped remote project unscopes both projectId and items[*].sourceWorkspaceId
    const receipt = await store.command("worktree.adoptBatch", {
      projectId: remoteProjId,
      items: [
        {
          sourceWorkspaceId: remoteWsId,
          path: "/work/h-remote/wt-feat",
          name: "feat/remote",
        },
      ],
    });
    expect(receipt.status).toBe("accepted");
    const capturedRemoteBatch = capturedRemoteBatches[0];
    expect(capturedRemoteBatch?.projectId).toBe("p-remote");
    expect(
      (capturedRemoteBatch?.items as Array<{ sourceWorkspaceId: string }> | undefined)?.[0]?.sourceWorkspaceId,
    ).toBe("w-remote");
    expect(receipt.result?.adoptedWorkspaceIds).toContain("~w-new-1");
    const linkedAgentId = stateWorkspaces.find((w) => w.id === remoteWsId)!.linkedAgentId!;
    expect(linkedAgentId).toBe(remoteWsId.replace("~w-remote", "~a-remote"));
    await store.command("worktree.linkAgent", { workspaceId: remoteWsId, agentId: linkedAgentId });
    expect(capturedRemoteBatches[1]).toMatchObject({ workspaceId: "w-remote", agentId: "a-remote" });
  });
});
