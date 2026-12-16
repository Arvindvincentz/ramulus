import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Command, DEFAULT_LIBRARY_SETTINGS } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import { runHookDryRun } from "./hook-test.ts";

it("supports local Skill probe/install/update protection, portable Skill/Profile/Suite export & import, Hook dry-run, Agent file write-block, Native Sync Skill Router, and Agent-token 403 boundaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-skills-hooks-"));
  const fakeHome = join(root, "home");
  const sourceDir = join(root, "skill-repo");
  const exportRoot = join(root, "exports");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(exportRoot, { recursive: true });

  // Create a local skill repository with 2 skills (one with references/)
  mkdirSync(join(sourceDir, "skills", "alpha-skill", "references"), { recursive: true });
  writeFileSync(
    join(sourceDir, "skills", "alpha-skill", "SKILL.md"),
    `---\nname: alpha-skill\ndescription: Alpha workflow skill\n---\n\n# Alpha\nRun alpha checks.\n`,
    "utf8",
  );
  writeFileSync(join(sourceDir, "skills", "alpha-skill", "references", "guide.md"), "Alpha reference guide.\n", "utf8");
  mkdirSync(join(sourceDir, "skills", "beta-skill"), { recursive: true });
  writeFileSync(
    join(sourceDir, "skills", "beta-skill", "SKILL.md"),
    `---\nname: beta-skill\ndescription: Beta helper skill\n---\n\n# Beta\nRun beta checks.\n`,
    "utf8",
  );

  const codexAdapter = createControlledAdapter("codex");
  const claudeAdapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home: fakeHome,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Skills Hooks Test",
    },
    { adapters: [codexAdapter, claudeAdapter], probeOnStart: false, nativeSyncHome: fakeHome },
  );
  const send = (command: Command) => executeCommand(host, command);
  const app = createApp(host);

  try {
    await host.executors.refresh();
    const workspace = host.snapshot().workspaces[0]!;
    mkdirSync(join(workspace.path, ".git", "info"), { recursive: true });

    // 1. Probe & install from local directory
    const probe = await host.skillsSource.probeSource(sourceDir);
    expect(probe.sourceKind).toBe("local_dir");
    expect(probe.candidates.map((c) => c.name).sort()).toEqual(["alpha-skill", "beta-skill"]);

    const installed = await host.skillsSource.installFromSource({
      source: sourceDir,
      targets: [
        { workspaceId: null, executor: "claude", mode: "enable" },
        { workspaceId: null, executor: "codex", mode: "enable" },
      ],
    });
    expect(installed.installed.map((i) => i.name).sort()).toEqual(["alpha-skill", "beta-skill"]);
    const alphaId = installed.installed.find((i) => i.name === "alpha-skill")!.entryId;

    // 2. Local edit protection on update
    const alphaEntry = host.repo.libraryEntry(alphaId)!;
    expect(alphaEntry.resource.kind).toBe("skill");
    await send({
      type: "library.update",
      commandId: "edit-alpha-locally",
      entryId: alphaId,
      revision: alphaEntry.revision,
      resource: {
        ...alphaEntry.resource,
        text: "# Alpha\nLocally customized instructions.",
      } as typeof alphaEntry.resource,
    });
    writeFileSync(
      join(sourceDir, "skills", "alpha-skill", "SKILL.md"),
      `---\nname: alpha-skill\ndescription: Alpha workflow skill\n---\n\n# Alpha\nUpstream v2 instructions.\n`,
      "utf8",
    );
    await expect(host.skillsSource.applyUpdate(alphaId)).rejects.toThrow(/locally modified/i);
    const updated = await host.skillsSource.applyUpdate(alphaId, { replaceEdits: true });
    expect(updated.updated).toBe(true);
    expect((host.repo.libraryEntry(alphaId)!.resource as { text: string }).text).toContain("Upstream v2");

    // 3. Skill Router inside Native Sync (Claude + Codex) and clean withdrawal
    await send({
      type: "library.settings.update",
      commandId: "enable-skill-router-sync",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        skillRouter: { enabled: true, generateSlashStubs: true },
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          executors: {
            claude: { enabled: true, kinds: ["skill"], skillDelivery: "copy" },
            codex: { enabled: true, kinds: ["skill"], skillDelivery: "copy" },
          },
        },
      },
    });
    const syncStatus = await host.nativeSync.syncNow("skill_router_test");
    expect(syncStatus.problems).toEqual([]);
    expect(existsSync(join(fakeHome, ".claude", "skills", "ramulus-skills", "SKILL.md"))).toBe(true);
    expect(
      existsSync(join(fakeHome, ".claude", "skills", "ramulus-skills", ".skills", "alpha-skill", "SKILL.md")),
    ).toBe(true);
    expect(existsSync(join(fakeHome, ".claude", "commands", "alpha-skill.md"))).toBe(true);
    const claudeSettingsOn = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8")) as {
      permissions?: { allow?: string[] };
    };
    expect(claudeSettingsOn.permissions?.allow?.some((r) => r.includes("/ramulus-skills/**)"))).toBe(true);
    expect(existsSync(join(fakeHome, ".codex", "skills", "ramulus-skills", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".codex", "skills", "alpha-skill", "agents", "openai.yaml"))).toBe(true);

    // Disable Skill Router -> ramulus-skills, Claude command stub, and Claude permissions.allow are cleanly withdrawn, direct skills appear
    await send({
      type: "library.settings.update",
      commandId: "disable-skill-router",
      settings: {
        ...host.repo.librarySettings(),
        skillRouter: { enabled: false, generateSlashStubs: true },
      },
    });
    await host.nativeSync.syncNow("disable_skill_router");
    expect(existsSync(join(fakeHome, ".claude", "skills", "ramulus-skills"))).toBe(false);
    expect(existsSync(join(fakeHome, ".claude", "commands", "alpha-skill.md"))).toBe(false);
    const claudeSettingsOff = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8")) as {
      permissions?: { allow?: string[] };
    };
    expect(claudeSettingsOff.permissions?.allow?.some((r) => r.includes("/ramulus-skills/**)")) ?? false).toBe(false);
    expect(existsSync(join(fakeHome, ".claude", "skills", "alpha-skill", "SKILL.md"))).toBe(true);

    // 4. Portable directory export -> import round-trip for Skill, Profile, and Suite
    const exportedSkill = host.skillsSource.exportLibraryPackage(alphaId, join(exportRoot, "skill-out"));
    expect(existsSync(join(exportedSkill.path, "SKILL.md"))).toBe(true);

    const addedProfile = await send({
      type: "library.add",
      commandId: "add-custom-profile",
      resource: {
        kind: "profile",
        name: "custom-reviewer",
        description: "Custom reviewer profile",
        text: "# Custom Reviewer\nReview carefully.",
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: ["alpha-skill"],
        optionalLibraryMcp: [],
        access: "read-only",
        model: "gpt-5",
        effort: "high",
        nativeSubagentEligible: true,
        version: "1.0.0",
      },
    });
    const profileId = addedProfile.result!.entryId!;
    const exportedProfile = host.skillsSource.exportLibraryPackage(profileId, join(exportRoot, "profile-out"));
    expect(existsSync(join(exportedProfile.path, "PROFILE.md"))).toBe(true);

    const addedSuite = await send({
      type: "library.add",
      commandId: "add-custom-suite",
      resource: {
        kind: "suite",
        name: "custom-duo",
        description: "Custom duo suite",
        text: "# Custom Duo\nCoordinate lead and reviewer.",
        orchestration: {
          schemaVersion: 1,
          mode: "council",
          entryProfile: "custom-reviewer",
          worktreePolicy: "optional",
          delegationRules: [],
          acceptanceGates: [
            {
              id: "tests-pass",
              description: "All unit tests pass",
              requiredReportStatus: "done",
              humanApprovalRequired: false,
            },
          ],
        },
        profiles: [
          {
            kind: "profile",
            name: "custom-reviewer",
            description: "Custom reviewer profile",
            text: "# Custom Reviewer\nReview carefully.",
            bundledSkills: [],
            bundledMcp: [],
            optionalLibrarySkills: [],
            optionalLibraryMcp: [],
            access: "read-only",
            nativeSubagentEligible: true,
            version: "1.0.0",
          },
        ],
        sharedSkills: [],
        templates: { "checklist.md": "- [ ] Verify tests\n" },
        version: "1.0.0",
      },
    });
    const suiteId = addedSuite.result!.entryId!;
    const exportedSuite = host.skillsSource.exportLibraryPackage(suiteId, join(exportRoot, "suite-out"));
    expect(existsSync(join(exportedSuite.path, "SUITE.md"))).toBe(true);

    // Import exported packages back into Library
    const importedProfile = host.skillsSource.importLibraryPackage(exportedProfile.path);
    expect(importedProfile.kind).toBe("profile");
    expect(importedProfile.name).toBe("custom-reviewer");
    const importedSuite = host.skillsSource.importLibraryPackage(exportedSuite.path);
    expect(importedSuite.kind).toBe("suite");
    expect(importedSuite.name).toBe("custom-duo");

    // 5. Hook dry-run runner (success + failure)
    const okHook = await runHookDryRun(
      {
        kind: "hook",
        name: "echo-payload",
        event: "on-prompt",
        command: `node -e "const fs=require('fs');const raw=fs.readFileSync(0,'utf8');console.log('GOT:'+JSON.parse(raw).event);"`,
        matcher: "",
        timeout: 5,
      },
      workspace.path,
    );
    expect(okHook.timedOut).toBe(false);
    expect(okHook.exitCode).toBe(0);
    expect(okHook.stdout.trim()).toBe("GOT:on-prompt");

    const failHook = await runHookDryRun(
      {
        kind: "hook",
        name: "fail-hook",
        event: "before-tool",
        command: `node -e "console.error('blocked');process.exit(2);"`,
        matcher: "",
        timeout: 5,
      },
      workspace.path,
    );
    expect(failHook.timedOut).toBe(false);
    expect(failHook.exitCode).toBe(2);
    expect(failHook.stderr.trim()).toBe("blocked");

    // 6. Agent file write-block + .git/info/exclude via HTTP route
    const instrAdd = await send({
      type: "library.add",
      commandId: "add-instr-for-block",
      resource: { kind: "instruction", name: "Team Rules", order: 0, text: "Always write clear tests." },
      targets: [{ workspaceId: workspace.id, executor: "claude", mode: "enable" }],
    });
    expect(instrAdd.status).toBe("accepted");
    const opHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };
    const blockRes = await app.request(`/api/workspaces/${workspace.id}/agent-files/write-block`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ file: "CLAUDE.md", executor: "claude", addToGitExclude: true }),
    });
    expect(blockRes.status).toBe(200);
    const blockBody = (await blockRes.json()) as { existed: boolean; excluded: boolean };
    expect(blockBody.existed).toBe(false);
    expect(blockBody.excluded).toBe(true);
    expect(readFileSync(join(workspace.path, "CLAUDE.md"), "utf8")).toContain("Always write clear tests.");
    expect(readFileSync(join(workspace.path, ".git", "info", "exclude"), "utf8")).toContain("CLAUDE.md");

    // 7. Security boundary: Ramulus-Agent token is forbidden (403) from settings, hooks, native sync, and hook dry-run
    const createdAgent = await send({
      type: "agent.create",
      commandId: "create-agent-for-sec-test",
      workspaceId: workspace.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "hello",
      mentions: [],
    });
    const agentId = createdAgent.result!.agentId!;
    const agentToken = host.agentAccess.issueSessionToken(agentId)!;
    const agentHeaders = {
      Authorization: `Ramulus-Agent ${agentToken}`,
      "Content-Type": "application/json",
    };

    const hookAdd = await send({
      type: "library.add",
      commandId: "add-hook-for-sec-test",
      resource: { kind: "hook", name: "guard-hook", event: "before-tool", command: "echo hi", matcher: "", timeout: 5 },
    });
    const hookId = hookAdd.result!.entryId!;

    // 7a. Native Sync status -> 403
    expect((await app.request("/api/library/native-sync/status", { headers: agentHeaders })).status).toBe(403);
    // 7b. Hook dry-run -> 403
    expect(
      (
        await app.request(`/api/library/hooks/${hookId}/test`, {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({ workspaceId: workspace.id }),
        })
      ).status,
    ).toBe(403);
    // 7c. library.settings.update -> 403
    expect(
      (
        await app.request("/api/commands", {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({
            type: "library.settings.update",
            commandId: "agent-settings-attempt",
            settings: DEFAULT_LIBRARY_SETTINGS,
          }),
        })
      ).status,
    ).toBe(403);
    // 7d. Enabling a Hook target -> 403
    expect(
      (
        await app.request("/api/commands", {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({
            type: "library.target",
            commandId: "agent-hook-enable-attempt",
            entryId: hookId,
            target: { workspaceId: workspace.id, executor: "claude" },
            enabled: true,
          }),
        })
      ).status,
    ).toBe(403);

    // 7e. Global native agent files HTTP routes work for operator and reject Ramulus-Agent tokens (403)
    const gfList = await app.request("/api/library/global-files", { headers: opHeaders });
    expect(gfList.status).toBe(200);
    const gfEntries = (await gfList.json()) as Array<{ executor: string; displayPath: string }>;
    expect(gfEntries).toHaveLength(21);
    expect(gfEntries.some((e) => e.executor === "omp" && e.displayPath === "~/.omp/agent/AGENTS.md")).toBe(true);

    const gfPut = await app.request("/api/library/global-files/claude", {
      method: "PUT",
      headers: opHeaders,
      body: JSON.stringify({ text: "# Saved over HTTP\n" }),
    });
    expect(gfPut.status).toBe(200);
    expect(readFileSync(join(fakeHome, ".claude", "CLAUDE.md"), "utf8")).toBe("# Saved over HTTP\n");

    expect((await app.request("/api/library/global-files", { headers: agentHeaders })).status).toBe(403);
    expect(
      (
        await app.request("/api/library/global-files/claude", {
          method: "PUT",
          headers: agentHeaders,
          body: JSON.stringify({ text: "unauthorized" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/library/global-files/claude/write-block", {
          method: "POST",
          headers: agentHeaders,
        })
      ).status,
    ).toBe(403);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
