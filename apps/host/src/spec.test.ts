import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Command,
  type CommandInput,
  type CommandType,
  type Spec,
  type SpecFilesResponse,
  type SpecSearchHit,
  type SpecValidationReport,
  specFsWorkspaceId,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupSpecHost() {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-spec-test-"));
  const adapter = createControlledAdapter("codex", fullCaps);
  const config: HostConfig = {
    home: dir,
    dataDir: join(dir, "host"),
    personalDir: join(dir, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "SpecTestHost",
  };
  const host = createHost(config, {
    adapters: [adapter],
    probeOnStart: false,
    routes: [{ kind: "lan", origin: "https://host.invalid" }],
    runtime: { flushMs: 5, deltaCoalesceMs: 5, stopTimeoutMs: 50 },
  });
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => host.close(),
  );
  await host.executors.refresh();

  let seq = 0;
  const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
    executeCommand(host, { ...input, type, commandId: `cmd-spec-${++seq}` } as unknown as Command);

  const project = await cmd("project.create", { name: "Acme" });
  const projectId = project.result!.projectId!;
  const repoDir = join(dir, "repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src/app.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
  const wsId = (await cmd("workspace.add", { projectId, path: repoDir, name: "acme" })).result!.workspaceId!;

  const app = createApp(host);
  const authHeaders = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
  const req = (path: string, init?: RequestInit) =>
    app.request(`http://127.0.0.1${path}`, init, {
      incoming: { socket: { remoteAddress: "127.0.0.1" } },
    });

  return { dir, repoDir, projectId, wsId, host, adapter, cmd, app, req, authHeaders };
}

describe("Spec Plan B authority, specfs file sync, 4-rule validation, and dispatch governance", () => {
  it("supports managed project, global, and in-repo CRUD with disk scaffold and clean delete", async () => {
    const { projectId, wsId, repoDir, cmd, app, authHeaders } = await setupSpecHost();

    // 1. Managed project spec (standard template -> 4 files)
    const managedRes = await cmd("spec.create", {
      scope: "project",
      projectId,
      workspaceId: wsId,
      storageKind: "managed",
      slug: "auth-refresh",
      title: "Auth Token Refresh",
      summary: "",
      template: "standard",
    });
    expect(managedRes.status).toBe("accepted");
    const managedId = managedRes.result!.specId!;

    const filesRes = await app.request(`/api/specs/${managedId}/files`, { headers: authHeaders });
    expect(filesRes.status).toBe(200);
    const filesBody = (await filesRes.json()) as SpecFilesResponse;
    expect(filesBody.spec.title).toBe("Auth Token Refresh");
    expect(filesBody.spec.status).toBe("active");
    expect(filesBody.files.map((f) => f.relPath)).toEqual(["proposal.md", "design.md", "spec.md", "tasks.md"]);
    expect(existsSync(join(filesBody.spec.rootPath, "tasks.md"))).toBe(true);

    // 2. Global single-file spec
    const globalRes = await cmd("spec.create", {
      scope: "global",
      projectId: null,
      workspaceId: null,
      storageKind: "managed",
      slug: "coding-principles",
      title: "Coding Principles",
      summary: "",
      template: "single",
    });
    expect(globalRes.status).toBe("accepted");
    const globalId = globalRes.result!.specId!;
    const globalFiles = (await (
      await app.request(`/api/specs/${globalId}/files`, { headers: authHeaders })
    ).json()) as SpecFilesResponse;
    expect(globalFiles.files.map((f) => f.relPath)).toEqual(["spec.md"]);

    // 3. In-repo project spec under <repoDir>/specs/<slug>
    const inRepoRes = await cmd("spec.create", {
      scope: "project",
      projectId,
      workspaceId: wsId,
      storageKind: "in_repo",
      slug: "checkout-flow",
      title: "Checkout Flow",
      summary: "",
      template: "standard",
    });
    expect(inRepoRes.status).toBe("accepted");
    const inRepoId = inRepoRes.result!.specId!;
    expect(existsSync(join(repoDir, "specs/checkout-flow/proposal.md"))).toBe(true);

    // 4. Archive & restore (2-state lifecycle)
    const archiveRes = await cmd("spec.update", { specId: managedId, status: "archived", title: "Auth Refresh v1" });
    expect(archiveRes.status).toBe("accepted");
    const updated = (await (await app.request(`/api/specs/${managedId}`, { headers: authHeaders })).json()) as Spec;
    expect(updated.status).toBe("archived");
    expect(updated.title).toBe("Auth Refresh v1");

    // 5. Delete managed spec with deleteFiles: true removes directory and record
    const managedRoot = filesBody.spec.rootPath;
    const delRes = await cmd("spec.delete", { specId: managedId, deleteFiles: true });
    expect(delRes.status).toBe("accepted");
    expect(existsSync(managedRoot)).toBe(false);
    expect((await app.request(`/api/specs/${managedId}`, { headers: authHeaders })).status).toBe(404);

    // Remaining specs are still returned by GET /api/specs
    const list = (await (await app.request("/api/specs", { headers: authHeaders })).json()) as Spec[];
    expect(list.map((s) => s.id).sort()).toEqual([globalId, inRepoId].sort());
  });

  it("syncs task counts and title automatically on unified specfs_ and workspace file writes", async () => {
    const { projectId, wsId, cmd, app, authHeaders } = await setupSpecHost();

    const created = await cmd("spec.create", {
      scope: "project",
      projectId,
      workspaceId: wsId,
      storageKind: "managed",
      slug: "sync-test",
      title: "Initial Sync",
      summary: "",
      template: "standard",
    });
    const specId = created.result!.specId!;
    const specWs = specFsWorkspaceId(specId);

    // Read tasks.md via unified workspace file route using specfs_<specId>
    const readRes = await app.request(`/api/workspaces/${specWs}/file?path=tasks.md`, { headers: authHeaders });
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as { text: string; version: string };

    // Write updated tasks.md via PUT /api/workspaces/specfs_<specId>/file
    const putRes = await app.request(`/api/workspaces/${specWs}/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        path: "tasks.md",
        text: "# Tasks\n\n- [x] Implement parser\n- [x] Add unit tests\n- [ ] Run E2E\n",
        expectedVersion: readJson.version,
      }),
    });
    expect(putRes.status).toBe(200);

    // Create a custom notes.md inside the Spec via unified files/create
    const createNoteRes = await app.request(`/api/workspaces/${specWs}/files/create`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        path: "notes.md",
        kind: "file",
        text: "# Notes\n\nExtra context for migration.\n",
      }),
    });
    expect(createNoteRes.status).toBe(200);

    // Verify specs table synced immediately without manual reindex
    const specAfter = (await (await app.request(`/api/specs/${specId}`, { headers: authHeaders })).json()) as Spec;
    expect(specAfter.taskTotal).toBe(3);
    expect(specAfter.taskDone).toBe(2);

    // Toggle task on line 5 (`- [ ] Run E2E`) via spec.task.toggle
    const toggleRes = await cmd("spec.task.toggle", { specId, taskKey: "tasks.md:5", checked: true });
    expect(toggleRes.status).toBe("accepted");
    const specToggled = (await (await app.request(`/api/specs/${specId}`, { headers: authHeaders })).json()) as Spec;
    expect(specToggled.taskDone).toBe(3);
    expect(readFileSync(join(specToggled.rootPath, "tasks.md"), "utf8")).toContain("- [x] Run E2E");

    // In-repo spec edit via real workspace file endpoint also syncs automatically
    const inRepo = await cmd("spec.create", {
      scope: "project",
      projectId,
      workspaceId: wsId,
      storageKind: "in_repo",
      slug: "repo-sync",
      title: "Repo Sync",
      summary: "",
      template: "single",
    });
    const inRepoId = inRepo.result!.specId!;
    const repoRead = (await (
      await app.request(`/api/workspaces/${wsId}/file?path=specs/repo-sync/spec.md`, { headers: authHeaders })
    ).json()) as { version: string };
    const repoPut = await app.request(`/api/workspaces/${wsId}/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        path: "specs/repo-sync/spec.md",
        text: "# Repo Sync Renamed\n\n- [x] Done one\n- [ ] Pending two\n",
        expectedVersion: repoRead.version,
      }),
    });
    expect(repoPut.status).toBe(200);
    const repoSpecAfter = (await (
      await app.request(`/api/specs/${inRepoId}`, { headers: authHeaders })
    ).json()) as Spec;
    expect(repoSpecAfter.taskTotal).toBe(2);
    expect(repoSpecAfter.taskDone).toBe(1);
  });

  it("runs lightweight 4-rule static validation including code anchor line bounds and archive unchecked tasks", async () => {
    const { projectId, wsId, cmd, app, authHeaders } = await setupSpecHost();

    const created = await cmd("spec.create", {
      scope: "project",
      projectId,
      workspaceId: wsId,
      storageKind: "managed",
      slug: "val-check",
      title: "Validation Check",
      summary: "",
      template: "single",
    });
    const specId = created.result!.specId!;
    const specWs = specFsWorkspaceId(specId);

    // 1. Seed broken links, out-of-range code anchor, valid code anchor, invalid mermaid, and no tasks
    const read1 = (await (
      await app.request(`/api/workspaces/${specWs}/file?path=spec.md`, { headers: authHeaders })
    ).json()) as { version: string };
    await app.request(`/api/workspaces/${specWs}/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        path: "spec.md",
        expectedVersion: read1.version,
        text: [
          "# Validation Check",
          "",
          "Valid anchor: [app](src/app.ts#L1-L3).",
          "Out-of-range anchor: [app-oob](src/app.ts#L99).",
          "Missing file anchor: [missing](src/missing.ts#L1).",
          "Broken doc link: [Design](./missing-doc.md).",
          "",
          "```mermaid",
          "not a valid diagram header",
          "```",
          "",
        ].join("\n"),
      }),
    });

    const valRes1 = await app.request(`/api/specs/${specId}/validate`, { headers: authHeaders });
    expect(valRes1.status).toBe(200);
    const report1 = (await valRes1.json()) as SpecValidationReport;
    const codes1 = report1.issues.map((i) => i.code);
    expect(codes1).toContain("invalid_mermaid");
    expect(codes1).toContain("broken_link");
    expect(codes1).toContain("missing_acceptance");
    expect(report1.issues.filter((i) => i.code === "broken_link")).toHaveLength(3);

    // 2. Replace with clean content + 1 unchecked task, then archive -> flags unchecked_tasks warning
    const read2 = (await (
      await app.request(`/api/workspaces/${specWs}/file?path=spec.md`, { headers: authHeaders })
    ).json()) as { version: string };
    await app.request(`/api/workspaces/${specWs}/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        path: "spec.md",
        expectedVersion: read2.version,
        text: [
          "# Validation Check",
          "",
          "This spec defines the complete acceptance contract for [app](src/app.ts#L1-L3) with clear boundaries and verification steps.",
          "",
          "```mermaid",
          "flowchart LR",
          "  A[Input] --> B[Output]",
          "```",
          "",
          "## Tasks",
          "",
          "- [ ] Verify final integration path",
          "",
        ].join("\n"),
      }),
    });

    const reportClean = (await (
      await app.request(`/api/specs/${specId}/validate`, { headers: authHeaders })
    ).json()) as SpecValidationReport;
    expect(reportClean.issues).toEqual([]);
    expect(reportClean.ok).toBe(true);

    // Archiving with unchecked task surfaces non-blocking unchecked_tasks issue
    await cmd("spec.update", { specId, status: "archived" });
    const reportArchived = (await (
      await app.request(`/api/specs/${specId}/validate`, { headers: authHeaders })
    ).json()) as SpecValidationReport;
    expect(reportArchived.issues.map((i) => i.code)).toContain("unchecked_tasks");
  });

  it("enforces Planning Boundary for revise/verify agents, supports verify-record, and allows implement dispatch", async () => {
    const { projectId, wsId, host, cmd, req, authHeaders } = await setupSpecHost();

    const created = await cmd("spec.create", {
      scope: "project",
      projectId,
      workspaceId: wsId,
      storageKind: "managed",
      slug: "dispatch-fence",
      title: "Dispatch Fence",
      summary: "",
      template: "standard",
    });
    const specId = created.result!.specId!;
    const specWs = specFsWorkspaceId(specId);

    // 1. Dispatch Revise (Planning Boundary: allowCodeWrite = false)
    const reviseRes = await cmd("spec.dispatch", {
      specId,
      mode: "revise",
      target: "single_agent",
      workspaceId: wsId,
      executor: "codex",
      instructions: "Clarify edge cases in design.md",
    });
    expect(reviseRes.status).toBe("accepted");
    const reviseAgentId = reviseRes.result!.agentId!;
    const reviseAgent = host.repo.agent(reviseAgentId)!;
    expect(reviseAgent.scopeFence).toEqual({ kind: "spec", specId, allowCodeWrite: false });

    const reviseToken = host.agentAccess.issueSessionToken(reviseAgentId)!;
    const reviseHeaders = { authorization: `Ramulus-Agent ${reviseToken}`, "content-type": "application/json" };

    // Revise agent CAN read & write inside its fenced specfs_<specId>
    const specRead = await req(`/api/workspaces/${specWs}/file?path=design.md`, { headers: reviseHeaders });
    expect(specRead.status).toBe(200);
    const designDoc = (await specRead.json()) as { version: string };
    const specWrite = await req(`/api/workspaces/${specWs}/file`, {
      method: "PUT",
      headers: reviseHeaders,
      body: JSON.stringify({
        path: "design.md",
        text: "# Design\n\nClarified edge cases and recovery flow.\n",
        expectedVersion: designDoc.version,
      }),
    });
    expect(specWrite.status).toBe(200);

    // Revise agent CANNOT write production workspace source code (403)
    const prodRead = (await (
      await req(`/api/workspaces/${wsId}/file?path=src/app.ts`, { headers: authHeaders })
    ).json()) as { version: string };
    const blockedCodeWrite = await req(`/api/workspaces/${wsId}/file`, {
      method: "PUT",
      headers: reviseHeaders,
      body: JSON.stringify({
        path: "src/app.ts",
        text: "export const hacked = true;\n",
        expectedVersion: prodRead.version,
      }),
    });
    expect(blockedCodeWrite.status).toBe(403);

    // Revise agent CANNOT archive or delete the Spec (human-only governance -> 403)
    const blockedArchive = await req("/api/commands", {
      method: "POST",
      headers: reviseHeaders,
      body: JSON.stringify({
        type: "spec.update",
        commandId: "cmd-agent-archive",
        specId,
        status: "archived",
      }),
    });
    expect(blockedArchive.status).toBe(403);

    const blockedDelete = await req("/api/commands", {
      method: "POST",
      headers: reviseHeaders,
      body: JSON.stringify({
        type: "spec.delete",
        commandId: "cmd-agent-delete",
        specId,
      }),
    });
    expect(blockedDelete.status).toBe(403);

    // 2. Dispatch independent Verify Reviewer (allowCodeWrite = false; can check tasks & record verdict)
    const verifyRes = await cmd("spec.dispatch", {
      specId,
      mode: "verify",
      target: "single_agent",
      workspaceId: wsId,
      executor: "codex",
      instructions: "",
    });
    expect(verifyRes.status).toBe("accepted");
    const reviewerId = verifyRes.result!.agentId!;
    const reviewer = host.repo.agent(reviewerId)!;
    expect(reviewer.scopeFence).toEqual({ kind: "spec", specId, allowCodeWrite: false });

    const reviewerToken = host.agentAccess.issueSessionToken(reviewerId)!;
    const reviewerHeaders = { authorization: `Ramulus-Agent ${reviewerToken}`, "content-type": "application/json" };

    // Reviewer CANNOT write production code (403)
    const reviewerBlockedWrite = await req(`/api/workspaces/${wsId}/file`, {
      method: "PUT",
      headers: reviewerHeaders,
      body: JSON.stringify({
        path: "src/app.ts",
        text: "export const reviewerEdit = true;\n",
        expectedVersion: prodRead.version,
      }),
    });
    expect(reviewerBlockedWrite.status).toBe(403);

    // Seed a concrete task line in tasks.md so reviewer can check it off by explicit ID
    const tasksDoc = (await (
      await req(`/api/workspaces/${specWs}/file?path=tasks.md`, { headers: authHeaders })
    ).json()) as { version: string };
    await req(`/api/workspaces/${specWs}/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        path: "tasks.md",
        text: "# Tasks\n\n- [ ] [#T1] Verify boundary checks\n",
        expectedVersion: tasksDoc.version,
      }),
    });

    // Reviewer CAN check off a verified task & record verification verdict in specs.data.lastVerify
    const checkRes = await req("/api/commands", {
      method: "POST",
      headers: reviewerHeaders,
      body: JSON.stringify({
        type: "spec.task.toggle",
        commandId: "cmd-reviewer-check",
        specId,
        taskKey: "T1",
        checked: true,
      }),
    });
    expect(checkRes.status).toBe(200);

    const recordRes = await req("/api/commands", {
      method: "POST",
      headers: reviewerHeaders,
      body: JSON.stringify({
        type: "spec.verify.record",
        commandId: "cmd-reviewer-record",
        specId,
        outcome: "passed",
        summary: "All tasks and acceptance checks verified on real workspace.",
      }),
    });
    expect(recordRes.status).toBe(200);

    const verifiedSpec = (await (await req(`/api/specs/${specId}`, { headers: authHeaders })).json()) as Spec;
    expect(verifiedSpec.taskDone).toBe(1);
    expect(verifiedSpec.lastVerify).toMatchObject({
      outcome: "passed",
      summary: "All tasks and acceptance checks verified on real workspace.",
      agentId: reviewerId,
    });
    expect(verifiedSpec.linkedAgentIds).toEqual(expect.arrayContaining([reviseAgentId, reviewerId]));

    // 3. Dispatch Implement (draft bundle + single_agent with code write access)
    const draftRes = await cmd("spec.dispatch", {
      specId,
      mode: "implement",
      target: "draft",
      workspaceId: wsId,
      instructions: "",
    });
    expect(draftRes.status).toBe("accepted");
    expect(draftRes.result?.draftPrompt).toContain("Dispatch Fence");

    const implRes = await cmd("spec.dispatch", {
      specId,
      mode: "implement",
      target: "single_agent",
      workspaceId: wsId,
      executor: "codex",
      instructions: "",
    });
    expect(implRes.status).toBe("accepted");
    const implAgentId = implRes.result!.agentId!;
    const implToken = host.agentAccess.issueSessionToken(implAgentId)!;
    const implWrite = await req(`/api/workspaces/${wsId}/file`, {
      method: "PUT",
      headers: { authorization: `Ramulus-Agent ${implToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        path: "src/app.ts",
        text: "export const a = 1;\nexport const b = 2;\nexport const c = 4;\n",
        expectedVersion: prodRead.version,
      }),
    });
    expect(implWrite.status).toBe(200);

    // 4. Search across specs without SQLite FTS
    const searchRes = await req("/api/specs/search?q=Clarified%20edge%20cases", { headers: authHeaders });
    expect(searchRes.status).toBe(200);
    const hits = (await searchRes.json()) as SpecSearchHit[];
    expect(hits.some((h) => h.specId === specId && h.relPath === "design.md")).toBe(true);
  });
});
