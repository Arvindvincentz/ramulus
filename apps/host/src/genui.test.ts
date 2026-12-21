import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_GENUI_HTML_BYTES } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { openDb } from "./storage/db.ts";
import { GenuiStore, GenuiValidationError } from "./storage/genui.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
}, 30_000);

function setupHost() {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-genui-host-"));
  const adapter = createControlledAdapter();
  const config: HostConfig = {
    home: dir,
    dataDir: join(dir, "host"),
    personalDir: join(dir, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "GenUI Test Host",
  };
  const host = createHost(config, {
    adapters: [adapter],
    probeOnStart: false,
    runtime: { flushMs: 5, stopTimeoutMs: 50 },
  });
  const app = createApp(host);
  const agentApp = createApp(host, { agentSocket: true });
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => host.close(),
  );
  const opHeaders = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
  return { dir, host, app, agentApp, opHeaders };
}

describe("ramulus-genui Host storage, routes, auth boundaries, Fork lineage, Companion & FTS5", () => {
  it("publishes Agent GenUI with idempotent opId, 409 conflict, ETag/304, Fork ancestry read, and strict cross-agent denial", async () => {
    const { dir, host, app, agentApp, opHeaders } = setupHost();
    await host.executors.refresh();
    const wsPath = join(dir, "repo");
    mkdirSync(wsPath, { recursive: true });
    const proj = await executeCommand(host, {
      commandId: "cmd-proj",
      type: "project.create",
      name: "GenUI Proj",
    });
    expect(proj.status).toBe("accepted");
    const projectId = (proj.result as { projectId: string }).projectId;
    const ws = await executeCommand(host, {
      commandId: "cmd-ws",
      type: "workspace.add",
      projectId,
      path: wsPath,
      name: "repo",
    });
    expect(ws.status).toBe("accepted");
    const wsId = (ws.result as { workspaceId: string }).workspaceId;

    const a1Res = await executeCommand(host, {
      commandId: "cmd-a1",
      type: "agent.create",
      workspaceId: wsId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Parent Session",
      mentions: [],
    });
    expect(a1Res.status).toBe("accepted");
    const agent1Id = (a1Res.result as { agentId: string }).agentId;
    const a2Res = await executeCommand(host, {
      commandId: "cmd-a2",
      type: "agent.create",
      workspaceId: wsId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Other Session",
      mentions: [],
    });
    expect(a2Res.status).toBe("accepted");
    const agent2Id = (a2Res.result as { agentId: string }).agentId;

    const env1 = host.agentAccess.envForAgent(agent1Id)!;
    const env2 = host.agentAccess.envForAgent(agent2Id)!;
    const agent1Headers = {
      authorization: `Ramulus-Agent ${env1.RAMULUS_AGENT_TOKEN}`,
      "content-type": "application/json",
    };
    const agent2Headers = {
      authorization: `Ramulus-Agent ${env2.RAMULUS_AGENT_TOKEN}`,
      "content-type": "application/json",
    };

    const html = '<div class="rm-card"><div class="rm-title">Latency</div></div>';
    // 1. Agent 1 publishes its own GenUI surface
    const pub1 = await agentApp.request(`/api/agents/${agent1Id}/genui`, {
      method: "POST",
      headers: agent1Headers,
      body: JSON.stringify({
        title: "Region Latency",
        kind: "chart",
        libs: ["chart"],
        summary: "US-East 42ms vs APAC 115ms",
        html,
        opId: "op-latency-1",
      }),
    });
    expect(pub1.status).toBe(201);
    const meta1 = (await pub1.json()) as { id: string; ref: string; libs: string[]; sha256: string };
    expect(meta1.id).toMatch(/^gen-/);
    expect(meta1.ref).toBe(`::genui{id="${meta1.id}" title="Region Latency"}`);
    expect(meta1.libs).toEqual(["chart"]);

    // 2. Idempotent opId replay returns exact same surface ID
    const replay = await agentApp.request(`/api/agents/${agent1Id}/genui`, {
      method: "POST",
      headers: agent1Headers,
      body: JSON.stringify({
        title: "Region Latency",
        kind: "chart",
        libs: ["chart"],
        summary: "US-East 42ms vs APAC 115ms",
        html,
        opId: "op-latency-1",
      }),
    });
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { id: string }).id).toBe(meta1.id);

    // 3. Conflicting opId payload returns 409
    const conflict = await agentApp.request(`/api/agents/${agent1Id}/genui`, {
      method: "POST",
      headers: agent1Headers,
      body: JSON.stringify({
        title: "Different Title",
        kind: "chart",
        html: "<div>changed</div>",
        opId: "op-latency-1",
      }),
    });
    expect(conflict.status).toBe(409);

    // 4. Cross-agent publish using Agent 2 token to Agent 1 route is strictly forbidden (403)
    const crossPub = await agentApp.request(`/api/agents/${agent1Id}/genui`, {
      method: "POST",
      headers: agent2Headers,
      body: JSON.stringify({ title: "Spoof", html: "<div>no</div>" }),
    });
    expect(crossPub.status).toBe(403);

    // 5. Oversized HTML (> 512 KiB) rejected with 400
    const tooBig = await agentApp.request(`/api/agents/${agent1Id}/genui`, {
      method: "POST",
      headers: agent1Headers,
      body: JSON.stringify({ title: "Oversized", html: "x".repeat(MAX_GENUI_HTML_BYTES + 16) }),
    });
    expect(tooBig.status).toBe(400);

    // 6. Read via GET /api/genui/:id + ETag / 304 conditional cache
    const read1 = await app.request(`/api/genui/${meta1.id}`, { headers: opHeaders });
    expect(read1.status).toBe(200);
    const etag = read1.headers.get("etag");
    expect(etag).toBe(`"genui-${meta1.sha256}"`);
    const doc = (await read1.json()) as { html: string; title: string; summary: string };
    expect(doc.html).toBe(html);
    expect(doc.summary).toBe("US-East 42ms vs APAC 115ms");

    const read304 = await app.request(`/api/genui/${meta1.id}`, {
      headers: { ...opHeaders, "if-none-match": etag! },
    });
    expect(read304.status).toBe(304);

    // 7. List agent GenUI surfaces
    const listRes = await app.request(`/api/agents/${agent1Id}/genui`, { headers: opHeaders });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { items: Array<{ id: string }> };
    expect(listed.items.map((i) => i.id)).toEqual([meta1.id]);

    // 8. Forked child Agent can read ancestor GenUI surface
    const forkRes = await executeCommand(host, {
      commandId: "cmd-fork",
      type: "agent.fork",
      agentId: agent1Id,
    });
    const forkedAgentId = (forkRes.result as { agentId: string }).agentId;
    const forkEnv = host.agentAccess.envForAgent(forkedAgentId)!;
    const forkRead = await agentApp.request(`/api/genui/${meta1.id}?agentId=${forkedAgentId}`, {
      headers: { authorization: `Ramulus-Agent ${forkEnv.RAMULUS_AGENT_TOKEN}` },
    });
    expect(forkRead.status).toBe(200);

    // 9. History FTS5 indexes GenUI title & summary without indexing raw HTML tags
    host.repo.write(() => {
      host.repo.saveTurn({
        id: "t1",
        agentId: agent1Id,
        index: 1,
        status: "completed",
        startedAt: 1000,
        endedAt: 2000,
        message: null,
      });
      host.repo.saveItem({
        id: "m1",
        agentId: agent1Id,
        turnId: "t1",
        order: 1,
        createdAt: 1500,
        kind: "agent_message",
        text: `Here is the breakdown:\n${meta1.ref}`,
        streaming: false,
      });
    });
    const ftsHit = await app.request(`/api/history/search?q=APAC`, { headers: opHeaders });
    expect(ftsHit.status).toBe(200);
    const ftsBody = (await ftsHit.json()) as { hits: Array<{ session: { agentId?: string | null } }> };
    expect(ftsBody.hits.some((h) => h.session.agentId === agent1Id)).toBe(true);
    const ftsHtmlTag = await app.request(`/api/history/search?q=rm-card`, { headers: opHeaders });
    expect(ftsHtmlTag.status).toBe(200);
    const ftsTagBody = (await ftsHtmlTag.json()) as { hits: Array<{ session: { agentId?: string | null } }> };
    expect(ftsTagBody.hits.some((h) => h.session.agentId === agent1Id)).toBe(false);
  });

  it("withdraws disabled GenUI files and prompts without exposing private role guides to other turns", async () => {
    const { host } = setupHost();
    const companion = host.companion.getCompanion(host.snapshot().primaryCompanionId!)!;
    const settings = host.repo.librarySettings();
    for (const enabled of [true, false, true]) {
      const change = await executeCommand(host, {
        commandId: `skills-${enabled}-${host.repo.librarySettings().builtinSkills.disabled.length}`,
        type: "library.settings.update",
        settings: { ...settings, builtinSkills: { enabled: true, disabled: enabled ? [] : ["ramulus-genui"] } },
      });
      expect(change.status).toBe("accepted");
      const sync = host.companion.sync.syncWorkspace(companion, host.companion.getDefaults());
      expect(sync.skillRoots.length).toBeGreaterThan(0);
      for (const root of sync.skillRoots) {
        const has = (name: string) => existsSync(join(companion.workspacePath, root, name, "SKILL.md"));
        expect(has("ramulus-genui")).toBe(enabled);
        for (const role of ["main", "worker", "delegate"]) expect(has(`ramulus-companion-${role}`)).toBe(false);
      }
      expect(/genui/i.test(readFileSync(join(companion.workspacePath, "AGENTS.md"), "utf8"))).toBe(enabled);
    }
  });

  it("supports Companion main turn GenUI publishing while blocking Companion delegate tokens and unauthorized DeviceGrants", async () => {
    const { host, app, agentApp, opHeaders } = setupHost();
    const companionsRes = await app.request("/api/companions", { headers: opHeaders });
    const companions = (await companionsRes.json()) as Array<{ companionId: string }>;
    let companionId = companions[0]?.companionId;
    if (!companionId) {
      const created = await executeCommand(host, {
        commandId: "cmd-companion-create",
        type: "companion.create",
        name: "Mochi",
      });
      companionId = (created.result as { companionId: string }).companionId;
    }

    const companionObj = host.companion.getCompanion(companionId);
    expect(companionObj).not.toBeNull();
    if (companionObj) {
      const syncRes = host.companion.sync.syncWorkspace(companionObj, host.companion.getDefaults());
      expect(syncRes.skillRoots.length).toBeGreaterThan(0);
      const genuiSkillSynced = syncRes.skillRoots.some((root) =>
        existsSync(join(companionObj.workspacePath, root, "ramulus-genui", "SKILL.md")),
      );
      expect(genuiSkillSynced).toBe(true);
      const companionAgentsMd = readFileSync(join(companionObj.workspacePath, "AGENTS.md"), "utf8");
      expect(companionAgentsMd).toContain("ramulus-genui");
      expect(companionAgentsMd).toContain("fenced `genui` HTML block");
    }

    const mainToken = host.agentAccess.issueCompanionToken({
      companionId,
      turnId: "pt-main-1",
      role: "main",
      workspaceGrants: [],
    });
    const delegateToken = host.agentAccess.issueCompanionToken({
      companionId,
      turnId: "pt-del-1",
      role: "delegate",
      delegationId: "del-1",
      workspaceGrants: [],
    });

    // Main Companion turn publishes GenUI
    const pubCompanion = await agentApp.request(`/api/companions/${companionId}/genui`, {
      method: "POST",
      headers: {
        authorization: `Ramulus-Agent ${mainToken.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Daily Digest",
        kind: "card",
        summary: "3 tasks completed today",
        html: '<div class="rm-card"><strong>Daily Digest</strong></div>',
      }),
    });
    expect(pubCompanion.status).toBe(201);
    const companionMeta = (await pubCompanion.json()) as { id: string; ownerKind: string; ownerId: string };
    expect(companionMeta.ownerKind).toBe("companion");
    expect(companionMeta.ownerId).toBe(companionId);

    // Operator can read Companion GenUI
    const opRead = await app.request(`/api/genui/${companionMeta.id}`, { headers: opHeaders });
    expect(opRead.status).toBe(200);

    // Delegate token is denied from publishing Companion GenUI
    const delPub = await agentApp.request(`/api/companions/${companionId}/genui`, {
      method: "POST",
      headers: {
        authorization: `Ramulus-Agent ${delegateToken.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Delegate Attempt", html: "<div>blocked</div>" }),
    });
    expect(delPub.status).toBe(403);

    // Orphan GC removes unreferenced expired blob files while keeping referenced files
    const orphanMeta = host.genui.publish({
      ownerKind: "companion",
      ownerId: companionId,
      workspaceId: null,
      title: "Temp",
      html: "<div>ephemeral-unique-blob-gc</div>",
    });
    // Deleting a secondary Companion via companion.delete atomically cascades its genui_surfaces rows
    const secCompanion = await executeCommand(host, {
      commandId: "cmd-sec-companion",
      type: "companion.create",
      name: "Biscuit",
    });
    const secCompanionId = secCompanion.result!.companionId!;
    const secMeta = host.genui.publish({
      ownerKind: "companion",
      ownerId: secCompanionId,
      workspaceId: null,
      title: "Secondary Companion Surface",
      html: "<div>cascade-delete-companion-genui-blob</div>",
    });
    expect(host.genui.getMeta(secMeta.id)).not.toBeNull();
    await executeCommand(host, {
      commandId: "cmd-del-sec-companion",
      type: "companion.delete",
      companionId: secCompanionId,
      deleteFiles: false,
    });
    expect(host.genui.getMeta(secMeta.id)).toBeNull();

    host.genui.deleteByOwner("companion", companionId);
    const blobPath = join(host.config.dataDir, "genui", orphanMeta.sha256.slice(0, 2), `${orphanMeta.sha256}.html`);
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(blobPath, oldTime, oldTime);
    expect(host.genui.pruneOrphanFiles(24 * 60 * 60 * 1000)).toBeGreaterThanOrEqual(1);

    // Per-owner safety quota blocks runaway loops while allowing idempotent opId replay
    const quotaDb = openDb(join(host.config.dataDir, "host.db"));
    cleanup.push(() => quotaDb.close());
    const bounded = new GenuiStore(quotaDb, host.config.dataDir, Date.now, 2);
    const m1 = bounded.publish({
      ownerKind: "agent",
      ownerId: "ag-quota",
      workspaceId: null,
      title: "Q1",
      html: "<div>1</div>",
      opId: "quota-op-1",
    });
    bounded.publish({
      ownerKind: "agent",
      ownerId: "ag-quota",
      workspaceId: null,
      title: "Q2",
      html: "<div>2</div>",
    });
    // Idempotent replay of quota-op-1 still succeeds even at ceiling
    expect(
      bounded.publish({
        ownerKind: "agent",
        ownerId: "ag-quota",
        workspaceId: null,
        title: "Q1",
        html: "<div>1</div>",
        opId: "quota-op-1",
      }).id,
    ).toBe(m1.id);
    // A 3rd distinct surface fails with GenuiValidationError
    expect(() =>
      bounded.publish({
        ownerKind: "agent",
        ownerId: "ag-quota",
        workspaceId: null,
        title: "Q3",
        html: "<div>3</div>",
      }),
    ).toThrow(GenuiValidationError);
  });

  it("archives local image/video assets on publish, enforces surface-scoped asset reads + Range, and indexes inline ```genui fences in History FTS5", async () => {
    const { dir, host, app, opHeaders } = setupHost();
    await host.executors.refresh();
    const wsPath = join(dir, "repo");
    mkdirSync(wsPath, { recursive: true });
    const proj = await executeCommand(host, {
      commandId: "cmd-proj-assets",
      type: "project.create",
      name: "Asset Proj",
    });
    const projectId = (proj.result as { projectId: string }).projectId;
    const ws = await executeCommand(host, {
      commandId: "cmd-ws-assets",
      type: "workspace.add",
      projectId,
      path: wsPath,
      name: "repo",
    });
    const wsId = (ws.result as { workspaceId: string }).workspaceId;
    const created = await executeCommand(host, {
      commandId: "cmd-ag-assets",
      type: "agent.create",
      workspaceId: wsId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Asset Archiver",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = (created.result as { agentId: string }).agentId;

    const otherRes = await app.request(`/api/agents/${agentId}/genui`, {
      method: "POST",
      headers: { ...opHeaders, "content-type": "application/json" },
      body: JSON.stringify({ title: "Other Card", html: "<div>unrelated</div>" }),
    });
    expect(otherRes.status).toBe(201);
    const otherMeta = (await otherRes.json()) as { id: string };

    // Local image/video asset archival on publish + surface-scoped GET /api/genui/:id/assets/:key + Range
    const shotPath = join(host.config.dataDir, "ephemeral-shot.png");
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4, 5, 6, 7, 8]);
    writeFileSync(shotPath, pngBytes);
    const clipPath = join(host.config.dataDir, "ephemeral-clip.mp4");
    const mp4Bytes = Buffer.from("0123456789abcdefMP4PAYLOAD", "utf8");
    writeFileSync(clipPath, mp4Bytes);

    const bundledRes = await app.request(`/api/agents/${agentId}/genui`, {
      method: "POST",
      headers: { ...opHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Archived Evidence",
        kind: "report",
        html: `<div class="rm-card"><img data-rm-img="${shotPath}" /><div data-rm-video="${clipPath}"></div></div>`,
      }),
    });
    expect(bundledRes.status).toBe(201);
    const bundledMeta = (await bundledRes.json()) as { id: string; bundledAssets?: number };
    expect(bundledMeta.bundledAssets).toBe(2);

    // Delete original temp files — archived Host GenUI assets MUST still load!
    rmSync(shotPath, { force: true });
    rmSync(clipPath, { force: true });

    const storedDocRes = await app.request(`/api/genui/${bundledMeta.id}`, { headers: opHeaders });
    expect(storedDocRes.status).toBe(200);
    const storedDoc = (await storedDocRes.json()) as { html: string };
    const assetMatches = [...storedDoc.html.matchAll(/genui-asset:([a-f0-9]{64}\.[a-z0-9]+)/gi)];
    expect(assetMatches).toHaveLength(2);
    const pngKey = assetMatches.find((m) => m[1]?.endsWith(".png"))?.[1] ?? "";
    const mp4Key = assetMatches.find((m) => m[1]?.endsWith(".mp4"))?.[1] ?? "";
    expect(pngKey).toMatch(/^[a-f0-9]{64}\.png$/);
    expect(mp4Key).toMatch(/^[a-f0-9]{64}\.mp4$/);

    // Authorized read returns exact bytes + ETag/304
    const assetGet = await app.request(`/api/genui/${bundledMeta.id}/assets/${pngKey}`, { headers: opHeaders });
    expect(assetGet.status).toBe(200);
    expect(assetGet.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await assetGet.arrayBuffer()).equals(pngBytes)).toBe(true);
    const assetEtag = assetGet.headers.get("etag") ?? "";
    const asset304 = await app.request(`/api/genui/${bundledMeta.id}/assets/${pngKey}`, {
      headers: { ...opHeaders, "if-none-match": assetEtag },
    });
    expect(asset304.status).toBe(304);

    const download = (surface: string, key: string, filename = "演示.mp4") =>
      app.request(`/api/genui/${surface}/assets/${key}/download-ticket`, {
        method: "POST",
        headers: opHeaders,
        body: JSON.stringify({ filename }),
      });
    expect((await download(otherMeta.id, mp4Key)).status).toBe(404);
    expect((await download(bundledMeta.id, pngKey)).status).toBe(404);
    expect((await download(bundledMeta.id, mp4Key, "bad.html")).status).toBe(400);
    const original = await download(bundledMeta.id, mp4Key);
    expect(original.status).toBe(200);
    const { path: ticketPath } = (await original.json()) as { path: string };
    const saved = await app.request(ticketPath);
    expect(saved.headers.get("content-disposition")).toContain(encodeURIComponent("演示.mp4"));
    expect(saved.headers.get("content-type")).toBe("application/octet-stream");
    expect(Buffer.from(await saved.arrayBuffer())).toEqual(mp4Bytes);

    // HTTP Range 206 support for archived MP4 video playback
    const rangeGet = await app.request(`/api/genui/${bundledMeta.id}/assets/${mp4Key}`, {
      headers: { ...opHeaders, range: "bytes=0-9" },
    });
    expect(rangeGet.status).toBe(206);
    expect(rangeGet.headers.get("content-type")).toBe("video/mp4");
    expect(rangeGet.headers.get("content-range")).toBe(`bytes 0-9/${mp4Bytes.byteLength}`);
    expect(await rangeGet.text()).toBe("0123456789");

    // Video archival has no arbitrary 25 MiB ceiling. The archived asset remains
    // range-readable after the source file is removed.
    const largeClipPath = join(host.config.dataDir, "large-clip.mp4");
    const largeClipBytes = Buffer.alloc(25 * 1024 * 1024 + 1, 0x5a);
    writeFileSync(largeClipPath, largeClipBytes);
    const largeRes = await app.request(`/api/agents/${agentId}/genui`, {
      method: "POST",
      headers: { ...opHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Large Archived Video",
        kind: "report",
        html: `<div data-rm-video="${largeClipPath}"></div>`,
      }),
    });
    expect(largeRes.status).toBe(201);
    const largeMeta = (await largeRes.json()) as { id: string; bundledAssets?: number };
    expect(largeMeta.bundledAssets).toBe(1);
    rmSync(largeClipPath, { force: true });
    const largeDoc = (await (await app.request(`/api/genui/${largeMeta.id}`, { headers: opHeaders })).json()) as {
      html: string;
    };
    const largeKey = /genui-asset:([a-f0-9]{64}\.mp4)/i.exec(largeDoc.html)?.[1] ?? "";
    expect(largeKey).toMatch(/^[a-f0-9]{64}\.mp4$/);
    const largeRange = await app.request(`/api/genui/${largeMeta.id}/assets/${largeKey}`, {
      headers: { ...opHeaders, range: "bytes=0-15" },
    });
    expect(largeRange.status).toBe(206);
    expect(largeRange.headers.get("content-range")).toBe(`bytes 0-15/${largeClipBytes.byteLength}`);
    expect((await largeRange.arrayBuffer()).byteLength).toBe(16);

    // Cross-surface asset isolation: another surface cannot read pngKey even with valid operator auth
    const crossAsset = await app.request(`/api/genui/${otherMeta.id}/assets/${pngKey}`, { headers: opHeaders });
    expect(crossAsset.status).toBe(404);

    // Inline ```genui fence indexing in History FTS5 strips raw HTML/CSS and indexes title + summary + visible text
    const turnId = "turn-genui-inline-fts";
    host.repo.write(() => {
      host.repo.saveTurn({
        id: turnId,
        agentId,
        index: 9,
        status: "completed",
        startedAt: 1000,
        endedAt: 2000,
        message: "Show inline genui",
      });
      host.repo.saveItem({
        id: "item-genui-inline-fts",
        turnId,
        agentId,
        order: 1,
        createdAt: 1500,
        kind: "agent_message",
        streaming: false,
        text: [
          "Key finding below:",
          '```genui title="Q9 Latency Radar" summary="Tokyo p99 18ms"',
          '<style>.hidden-css-token{display:grid}</style><div class="rm-card"><div>VisibleTokenZeta 18ms</div></div>',
          "```",
        ].join("\n"),
      });
    });
    const ftsHitRes = await app.request("/api/history/search?q=VisibleTokenZeta", { headers: opHeaders });
    expect(ftsHitRes.status).toBe(200);
    const ftsHit = (await ftsHitRes.json()) as { hits: Array<{ session: { agentId?: string | null } }> };
    expect(ftsHit.hits.some((h) => h.session.agentId === agentId)).toBe(true);

    const ftsSummaryRes = await app.request("/api/history/search?q=Tokyo", { headers: opHeaders });
    expect(ftsSummaryRes.status).toBe(200);
    const ftsSummaryHit = (await ftsSummaryRes.json()) as { hits: Array<{ session: { agentId?: string | null } }> };
    expect(ftsSummaryHit.hits.some((h) => h.session.agentId === agentId)).toBe(true);

    const ftsCssRes = await app.request("/api/history/search?q=hidden-css-token", { headers: opHeaders });
    expect(ftsCssRes.status).toBe(200);
    const ftsCssMiss = (await ftsCssRes.json()) as { hits: Array<{ session: { agentId?: string | null } }> };
    expect(ftsCssMiss.hits.some((h) => h.session.agentId === agentId)).toBe(false);
  });

  it("archives Companion-relative & raw local media paths while returning actionable warnings for relative/file:// paths and unarchived assets", async () => {
    const { dir, host, app, agentApp, opHeaders } = setupHost();
    await host.executors.refresh();
    const wsPath = join(dir, "repo-paths");
    mkdirSync(wsPath, { recursive: true });
    const proj = await executeCommand(host, {
      commandId: "cmd-proj-paths",
      type: "project.create",
      name: "Paths Proj",
    });
    const ws = await executeCommand(host, {
      commandId: "cmd-ws-paths",
      type: "workspace.add",
      projectId: proj.result!.projectId!,
      path: wsPath,
      name: "repo-paths",
    });
    const ag = await executeCommand(host, {
      commandId: "cmd-ag-paths",
      type: "agent.create",
      workspaceId: ws.result!.workspaceId!,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Path Guard",
      mentions: [],
    });
    const agentId = ag.result!.agentId!;

    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
    const absShot = join(dir, "abs-shot.png");
    writeFileSync(absShot, pngBytes);
    const fileUriShot = `file://${absShot}`;

    // 1. Accidental raw <img src="/abs/..."> & file:// URI get archived cleanly AND still return clear author warnings,
    //    while missing relative path reports unarchived_local_asset + relative_media_path.
    const rawRes = await app.request(`/api/agents/${agentId}/genui`, {
      method: "POST",
      headers: { ...opHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Mixed Paths",
        html: `<div class="rm-card"><img src="${absShot}" alt="raw" /><img data-rm-img="${fileUriShot}" /><img data-rm-img="./missing-rel.png" /></div>`,
      }),
    });
    expect(rawRes.status).toBe(201);
    const rawMeta = (await rawRes.json()) as { id: string; bundledAssets?: number; warnings?: string[] };
    expect(rawMeta.bundledAssets).toBe(1);
    expect(rawMeta.warnings?.some((w) => w.includes("[raw_local_media_src]"))).toBe(true);
    expect(rawMeta.warnings?.some((w) => w.includes("[file_uri_media_path]"))).toBe(true);
    expect(rawMeta.warnings?.some((w) => w.includes("[relative_media_path]"))).toBe(true);
    expect(rawMeta.warnings?.some((w) => w.includes("[unarchived_local_asset]"))).toBe(true);

    const rawDoc = (await (await app.request(`/api/genui/${rawMeta.id}`, { headers: opHeaders })).json()) as {
      html: string;
    };
    expect(rawDoc.html).not.toContain(`src="${absShot}"`);
    expect(rawDoc.html).toContain('data-rm-img="genui-asset:');

    // 2. Companion publish archives files inside <companionDir> while blocking ../ traversal with warnings
    const companionCreate = await executeCommand(host, {
      commandId: "cmd-companion-paths",
      type: "companion.create",
      name: "Pebble",
    });
    const companionId = companionCreate.result!.companionId!;
    const companionObj = host.companion.getCompanion(companionId)!;
    mkdirSync(join(companionObj.workspacePath, "outputs"), { recursive: true });
    const companionRelShot = join(companionObj.workspacePath, "outputs", "companion-chart.png");
    writeFileSync(companionRelShot, pngBytes);
    const companionToken = host.agentAccess.issueCompanionToken({
      companionId,
      turnId: "pt-paths-1",
      role: "main",
      workspaceGrants: [],
    });
    const companionPub = await agentApp.request(`/api/companions/${companionId}/genui`, {
      method: "POST",
      headers: {
        authorization: `Ramulus-Agent ${companionToken.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Companion Visual",
        html: '<div class="rm-card"><img data-rm-img="outputs/companion-chart.png" /><img data-rm-img="../escape.png" /></div>',
      }),
    });
    expect(companionPub.status).toBe(201);
    const companionMeta = (await companionPub.json()) as { id: string; bundledAssets?: number; warnings?: string[] };
    expect(companionMeta.bundledAssets).toBe(1);
    expect(
      companionMeta.warnings?.some((w) => w.includes("[unarchived_local_asset]") && w.includes("../escape.png")),
    ).toBe(true);
    expect(companionMeta.warnings?.some((w) => w.includes("[relative_media_path]"))).toBe(true);
  });
});
