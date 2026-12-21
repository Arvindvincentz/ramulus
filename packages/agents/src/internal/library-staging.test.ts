import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LibraryLaunch } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGenericAcpCompactionReminder,
  buildGenericAcpPromptContext,
  formatGenericAcpSkillsManifest,
  mcpConfig,
  stageAgyHooksOverlay,
  stageClaudeLibrary,
  stageClaudePluginAcpLibrary,
  stageCodexSubagents,
  stageCopilotLibrary,
  stageGeminiLibrary,
  stageGenericAcpLibrary,
  stageGrokLibrary,
  stageLibrary,
  stageOmpLibrary,
  stageOpenCodeLibrary,
  stagePiLibrary,
} from "./library.ts";
import { resolveAgentLaunch } from "./process.ts";
import { SKILL_ROUTER_NAME, SYSTEM_SKILL_ROUTER_NAME } from "./skill-router.ts";

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (dir: string, relBase: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, name.name);
      const rel = relBase ? `${relBase}/${name.name}` : name.name;
      if (name.isDirectory()) visit(full, rel);
      else if (name.isFile()) out[rel] = readFileSync(full, "utf8");
    }
  };
  visit(root, "");
  return out;
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("library staging & zero-mutation invariant", () => {
  it.each(["codex", "claude", "gemini", "opencode", "kilo", "copilot", "qoder", "codebuddy"])(
    "exposes full native guides and prunes stale entries for %s",
    async (executor) => {
      const directory = makeTemp("ramulus-native-");
      const root = join(directory, "skills");
      const launch: LibraryLaunch = {
        directory,
        skills: [
          {
            kind: "skill",
            source: "builtin",
            name: "ramulus-browser",
            description: "Inspect web pages",
            text: "# Full guide",
            references: { "workflow.md": "Browser steps" },
          },
          {
            kind: "skill",
            source: "builtin",
            name: "ramulus-companion-main",
            description: "Private",
            text: "# Private role",
          },
        ],
        instructions: "",
        guidanceScenario: "companion",
        servers: [],
        hooks: [],
      };
      const stage = (library: LibraryLaunch) =>
        stageLibrary(library, join(directory, "instructions.md"), root, { executor });
      await stage(launch);
      const guide = join(root, "ramulus-browser");
      expect(readFileSync(join(guide, "SKILL.md"), "utf8")).toContain("# Full guide");
      expect(readFileSync(join(guide, "references", "workflow.md"), "utf8")).toBe("Browser steps\n");
      expect(readdirSync(root).sort()).toEqual(["ramulus-browser", "ramulus-env"]);
      expect(readFileSync(join(root, "ramulus-env", "SKILL.md"), "utf8")).toMatch(
        /Chrome.*desktop_bridge.*existing profile.*headless/,
      );
      await stage({ ...launch, skills: [] });
      expect(readdirSync(root)).toEqual([]);
      await stage(launch);
      expect(existsSync(join(guide, "SKILL.md"))).toBe(true);
    },
  );

  it.each([true, false])("keeps same-name overrides out of sibling caches with user routing %s", async (enabled) => {
    const parent = join(makeTemp("ramulus-overrides-"), "agents");
    const builtin = {
      kind: "skill",
      source: "builtin",
      name: "ramulus-worktree",
      description: "Worktree",
      text: "# Builtin",
    } as const;
    const stage = (id: string, override = false) => {
      const directory = join(parent, id);
      const skills: LibraryLaunch["skills"] = override
        ? [builtin, { ...builtin, text: "# Override", source: "library" }]
        : [builtin];
      return stageLibrary(
        {
          directory,
          skills,
          skillRouter: { enabled, generateSlashStubs: true },
          servers: [],
          hooks: [],
          instructions: "",
          guidanceScenario: "default",
        },
        join(directory, "instructions.md"),
        join(directory, "skills"),
        { executor: "codex" },
      );
    };
    await Promise.all([stage("first"), stage("other")]);
    const path = (id: string, routed = false) =>
      join(parent, id, "skills", ...(routed ? ["ramulus-skills", ".skills"] : []), builtin.name, "SKILL.md");
    await stage("first", true);
    expect(readFileSync(path("first", enabled), "utf8")).toContain("# Override");
    expect(readFileSync(path("other"), "utf8")).toContain("# Builtin");
    await stage("first");
    expect(readFileSync(path("first"), "utf8")).toContain("# Builtin");
  });

  it("refreshes GenUI discovery, the fallback index and ACP reminders together after a policy change", async () => {
    const directory = join(makeTemp("ramulus-toggle-"), "agents", "a");
    const root = join(directory, "skills");
    for (const enabled of [true, false, true]) {
      const names = ["ramulus-worktree", ...(enabled ? ["ramulus-genui"] : [])];
      const launch: LibraryLaunch = {
        directory,
        instructions: "",
        guidanceScenario: "default",
        servers: [],
        hooks: [],
        skills: names.map((name) => ({ kind: "skill", name, description: name, text: "# Guide", source: "builtin" })),
      };
      await stageLibrary(launch, join(directory, "instructions.md"), root, { executor: "codex" });
      expect(readdirSync(root).includes("ramulus-genui")).toBe(enabled);
      expect(existsSync(join(root, "ramulus-worktree", "SKILL.md"))).toBe(true);
      for (const context of [
        readFileSync(join(root, "ramulus-env", "SKILL.md"), "utf8"),
        formatGenericAcpSkillsManifest(launch, root),
        buildGenericAcpCompactionReminder(launch, root),
      ]) {
        expect(context?.includes("ramulus-genui")).toBe(enabled);
        expect(context).toContain("ramulus-worktree");
      }
    }
  });

  it("stages built-in skills under ramulus-env, writes references & manifest.json, cleans stale skills, and leaves user repo & HOME untouched", async () => {
    const fakeRepo = makeTemp("ramulus-repo-");
    const fakeHome = makeTemp("ramulus-home-");
    const agentLibDir = makeTemp("ramulus-lib-");

    writeFileSync(join(fakeRepo, "AGENTS.md"), "# User owned repo instructions\n", "utf8");
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude", "settings.json"), '{"user":true}\n', "utf8");
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "settings.json"), '{"user":true}\n', "utf8");

    const repoBefore = snapshotTree(fakeRepo);
    const homeBefore = snapshotTree(fakeHome);

    const launch: LibraryLaunch = {
      directory: agentLibDir,
      instructions: "## Managed Session\nBe concise.",
      guidanceScenario: "default",
      skills: [
        {
          kind: "skill",
          name: "ramulus-worktree",
          description: "Worktree guide",
          text: "# Worktree\nSee references/playbook.md",
          references: { "playbook.md": "# Playbook\nDetails here." },
          version: "1.0.0",
          source: "builtin",
        },
        {
          kind: "skill",
          name: "stale-skill",
          description: "Will be removed on re-stage",
          text: "# Stale",
        },
      ],
      servers: [],
      hooks: [],
      subagents: [{ name: "reviewer", description: "Code reviewer", text: "# Reviewer" }],
    };

    // 1. Claude staging: built-in skill routes under ramulus-env/.skills + user skill direct + native subagent .md
    const claudeArgs = await stageClaudeLibrary(launch);
    expect(claudeArgs).toContain("--add-dir");
    expect(
      existsSync(
        join(
          agentLibDir,
          ".claude",
          "skills",
          SYSTEM_SKILL_ROUTER_NAME,
          ".skills",
          "ramulus-worktree",
          "references",
          "playbook.md",
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(
          agentLibDir,
          ".claude",
          "skills",
          SYSTEM_SKILL_ROUTER_NAME,
          ".skills",
          "ramulus-worktree",
          "manifest.json",
        ),
      ),
    ).toBe(true);
    expect(existsSync(join(agentLibDir, ".claude", "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"))).toBe(true);
    // Claude discovers the full built-in Skill without a command stub.
    expect(existsSync(join(agentLibDir, ".claude", "skills", "ramulus-worktree", "SKILL.md"))).toBe(true);
    expect(existsSync(join(agentLibDir, ".claude", "commands", "ramulus-worktree.md"))).toBe(false);
    expect(existsSync(join(agentLibDir, ".claude", "skills", "stale-skill", "SKILL.md"))).toBe(true);
    expect(existsSync(join(agentLibDir, ".claude", "agents", "reviewer.md"))).toBe(true);

    // 2. Re-stage with stale-skill removed -> stale user dir cleaned, ramulus-env preserved
    const restaged = await stageLibrary(
      { ...launch, skills: launch.skills.slice(0, 1) },
      join(agentLibDir, "instructions.md"),
      join(agentLibDir, ".claude", "skills"),
    );
    expect(restaged.systemRouterPath).toBe(
      join(agentLibDir, ".claude", "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"),
    );
    expect(restaged.userRouter).toBeNull();
    expect(restaged.directUserNames).toEqual([]);
    expect(existsSync(join(agentLibDir, ".claude", "skills", "stale-skill"))).toBe(false);
    expect(existsSync(join(agentLibDir, ".claude", "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"))).toBe(true);

    // 3. OpenCode, Gemini, Pi, Codex subagents, Claude MCP disabledTools, and Generic ACP staging
    const baseEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: process.env.PATH };
    const ocEnv = await stageOpenCodeLibrary(launch, baseEnv);
    expect(ocEnv.RAMULUS_SKILLS_DIR).toBe(join(agentLibDir, "skills"));
    expect(ocEnv.OPENCODE_CONFIG_CONTENT).toContain(join(agentLibDir, "skills"));
    expect(existsSync(join(agentLibDir, "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"))).toBe(true);
    const ocParsed = JSON.parse(ocEnv.OPENCODE_CONFIG_CONTENT!) as {
      agent?: Record<string, { mode?: string; description?: string; prompt?: string }>;
    };
    expect(ocParsed.agent?.reviewer).toEqual({
      description: "Code reviewer",
      mode: "subagent",
      prompt: "# Reviewer",
    });

    const gemEnv = await stageGeminiLibrary(launch, baseEnv);
    expect(gemEnv.GEMINI_CLI_HOME).toBe(join(agentLibDir, "gemini"));
    expect(gemEnv.RAMULUS_SKILLS_DIR).toContain("skills");
    expect(existsSync(join(gemEnv.RAMULUS_SKILLS_DIR!, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"))).toBe(true);

    // Gemini subagents-only session (no instructions, skills, or hooks) still stages `.gemini/agents/*.md`.
    const gemSubOnlyDir = makeTemp("ramulus-gem-sub-");
    const gemSubEnv = await stageGeminiLibrary(
      {
        directory: gemSubOnlyDir,
        instructions: "",
        guidanceScenario: "default",
        skills: [],
        servers: [],
        hooks: [],
        subagents: [{ name: "auditor", description: "Audit", text: "# Auditor" }],
      },
      baseEnv,
    );
    expect(gemSubEnv.GEMINI_CLI_HOME).toBe(join(gemSubOnlyDir, "gemini"));
    expect(existsSync(join(gemSubOnlyDir, "gemini", ".gemini", "agents", "auditor.md"))).toBe(true);

    // Claude direct MCP disabledTools stages `permissions.deny` in claude-settings.json.
    const claudeDenyDir = makeTemp("ramulus-claude-deny-");
    const claudeDenyArgs = await stageClaudeLibrary({
      directory: claudeDenyDir,
      instructions: "",
      guidanceScenario: "default",
      skills: [],
      hooks: [],
      servers: [
        {
          name: "ramulus-db",
          server: {
            transport: "http",
            url: "https://db.example.com/mcp",
            bearerTokenEnv: null,
            disabledTools: ["drop_table"],
          },
        },
      ],
    });
    expect(claudeDenyArgs).toContain("--settings");
    expect(JSON.parse(readFileSync(join(claudeDenyDir, "claude-settings.json"), "utf8"))).toMatchObject({
      permissions: { deny: ["mcp__ramulus-db__drop_table"] },
    });

    // Codex subagents staging writes valid `.toml` files.
    const codexSubDir = makeTemp("ramulus-codex-sub-");
    const stagedCodexSubs = await stageCodexSubagents({
      directory: codexSubDir,
      instructions: "",
      guidanceScenario: "default",
      skills: [],
      servers: [],
      hooks: [],
      subagents: [
        { name: "reviewer", description: "Strict reviewer", text: "# Review", model: "gpt-6-luna", effort: "high" },
      ],
    });
    expect(stagedCodexSubs).toHaveLength(1);
    const codexSubToml = readFileSync(stagedCodexSubs[0]!.configFile, "utf8");
    expect(codexSubToml).toContain('name = "reviewer"');
    expect(codexSubToml).toContain('model = "gpt-6-luna"');

    const piArgs = await stagePiLibrary(launch, baseEnv);
    expect(piArgs).toContain("--skill");
    expect(piArgs).toContain(join(agentLibDir, "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"));
    expect(piArgs).toContain(
      join(agentLibDir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-worktree", "SKILL.md"),
    );
    expect(piArgs).toContain(join(agentLibDir, "skills", "stale-skill", "SKILL.md"));

    const acpDir = makeTemp("ramulus-acp-");
    const acpEnv = await stageGenericAcpLibrary({ ...launch, directory: acpDir }, baseEnv, "grok");
    expect(acpEnv.RAMULUS_SKILLS_DIR).toBe(join(acpDir, "skills"));
    expect(acpEnv.RAMULUS_INSTRUCTIONS_FILE).toBe(join(acpDir, "instructions.md"));
    const fallbackCtx = buildGenericAcpPromptContext({ ...launch, directory: acpDir }, join(acpDir, "skills"));
    expect(fallbackCtx).toContain("<ramulus-library-context>");
    expect(fallbackCtx).toContain("Be concise.");
    expect(fallbackCtx).toContain(
      `- **${SYSTEM_SKILL_ROUTER_NAME}** (1 built-in Ramulus skills: ramulus-worktree): Read \`${join(acpDir, "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md")}\``,
    );
    expect(fallbackCtx).toContain("stale-skill");
    expect(
      buildGenericAcpPromptContext(
        { directory: acpDir, instructions: "", guidanceScenario: "default", skills: [], servers: [], hooks: [] },
        join(acpDir, "skills"),
      ),
    ).toBeNull();

    // 4. Truly empty session for Generic ACP adds zero env pointers or files
    const emptyDir = makeTemp("ramulus-empty-");
    const emptyEnv = await stageGenericAcpLibrary(
      { directory: emptyDir, instructions: "", guidanceScenario: "default", skills: [], servers: [], hooks: [] },
      baseEnv,
    );
    expect(emptyEnv.RAMULUS_SKILLS_DIR).toBeUndefined();
    expect(emptyEnv.RAMULUS_INSTRUCTIONS_FILE).toBeUndefined();

    // 5. Zero-mutation assertion: repo & fake HOME are byte-identical!
    expect(snapshotTree(fakeRepo)).toEqual(repoBefore);
    expect(snapshotTree(fakeHome)).toEqual(homeBefore);
  });

  it("stages ramulus-env and user ramulus-skills side-by-side across Pi, Claude, Codex, and Generic ACP", async () => {
    const dir = makeTemp("ramulus-dual-router-");
    const launch: LibraryLaunch = {
      directory: dir,
      instructions: "Full instructions body.\nMore guidance details.",
      l0Bootstrap: "Ramulus L0: workspace demo (git:main). Use ramulus-env.",
      guidanceScenario: "default",
      skillRouter: { enabled: true, generateSlashStubs: true },
      skills: [
        {
          kind: "skill",
          name: "ramulus-core",
          description: "Core CLI & receipts",
          text: "# Core",
          source: "builtin",
        },
        {
          kind: "skill",
          name: "ramulus-plans",
          description: "Recurring and one-shot plans",
          text: "# Plans",
          source: "builtin",
        },
        {
          kind: "skill",
          name: "ramulus-spec",
          description: "Spec planning boundary",
          text: "# Spec",
          source: "builtin",
        },
        {
          kind: "skill",
          name: "team-audit",
          description: "Run team audit checklist",
          text: "# Team Audit",
          source: "library",
        },
        {
          kind: "skill",
          name: "direct-style",
          description: "Always direct style rules",
          text: "# Style",
          source: "library",
          routerPolicy: "direct",
        },
      ],
      servers: [],
      hooks: [],
    };

    // Pi gets ramulus-env plus one direct --skill path per general built-in, followed by
    // the user router, direct user skill, and user stub.
    const piArgs = await stagePiLibrary(launch, process.env);
    const skillFlags = piArgs.flatMap((arg, idx) => (arg === "--skill" ? [piArgs[idx + 1]!] : []));
    expect(skillFlags).toEqual([
      join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"),
      join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "SKILL.md"),
      join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-plans", "SKILL.md"),
      join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-spec", "SKILL.md"),
      join(dir, "skills", SKILL_ROUTER_NAME, "SKILL.md"),
      join(dir, "skills", "direct-style", "SKILL.md"),
      join(dir, "skills", "team-audit", "SKILL.md"),
    ]);
    expect(skillFlags).toContain(join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "SKILL.md"));
    expect(skillFlags).toContain(join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-plans", "SKILL.md"));
    expect(existsSync(join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "SKILL.md"))).toBe(true);
    expect(existsSync(join(dir, "skills", SKILL_ROUTER_NAME, ".skills", "team-audit", "SKILL.md"))).toBe(true);

    // Codex staging creates agents/openai.yaml ONLY for user routed stub, never for built-in skills.
    const codexSkills = join(makeTemp("ramulus-codex-dual-"), "skills");
    const codexRes = await stageLibrary(launch, join(dir, "codex-instructions.md"), codexSkills, { executor: "codex" });
    expect(codexRes.systemRouterPath).toBe(join(codexSkills, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"));
    expect(codexRes.userRouter?.routedNames).toEqual(["team-audit"]);
    expect(codexRes.directUserNames).toEqual(["direct-style"]);
    expect(existsSync(join(codexSkills, "team-audit", "agents", "openai.yaml"))).toBe(true);
    expect(readFileSync(join(codexSkills, "ramulus-core", "SKILL.md"), "utf8")).toContain("# Core");

    // Turning user skillRouter off cleans ramulus-skills while keeping ramulus-env intact.
    const directRes = await stageLibrary(
      { ...launch, skillRouter: { enabled: false, generateSlashStubs: true } },
      join(dir, "codex-instructions.md"),
      codexSkills,
      { executor: "codex" },
    );
    expect(directRes.systemRouterPath).toBe(join(codexSkills, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"));
    expect(directRes.userRouter).toBeNull();
    expect(directRes.directUserNames).toEqual(["team-audit", "direct-style"]);
    expect(existsSync(join(codexSkills, SKILL_ROUTER_NAME))).toBe(false);
    expect(existsSync(join(codexSkills, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"))).toBe(true);

    // Generic ACP manifest renders built-in skills as 1 compact line listing skill names + user router + direct user skill.
    const manifest = formatGenericAcpSkillsManifest(launch, join(dir, "skills"));
    expect(manifest).toContain(
      `- **${SYSTEM_SKILL_ROUTER_NAME}** (3 built-in Ramulus skills: ramulus-core, ramulus-plans, ramulus-spec): Read \`${join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md")}\` for routing or its sibling \`.skills/<name>/SKILL.md\` directly.`,
    );
    expect(manifest).toContain(
      `- **${SKILL_ROUTER_NAME}** (1 routed skills): Read \`${join(dir, "skills", SKILL_ROUTER_NAME, "SKILL.md")}\``,
    );
    expect(manifest).toContain("- **direct-style**:");
    expect(manifest.split("\n").filter((l) => l.startsWith("- **"))).toHaveLength(3);

    // Compaction reminder prefers l0Bootstrap + 1-line ramulus-env pointer with built-in roster names.
    const reminder = buildGenericAcpCompactionReminder(launch, join(dir, "skills"));
    expect(reminder).toContain("<ramulus-env-reminder>");
    expect(reminder).toContain("Ramulus L0: workspace demo (git:main). Use ramulus-env.");
    expect(reminder).not.toContain("Full instructions body.");
    expect(reminder).toContain(
      `- **${SYSTEM_SKILL_ROUTER_NAME}** (3 built-in Ramulus skills: ramulus-core, ramulus-plans, ramulus-spec): Read \`${join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md")}\` for routing or its sibling \`.skills/<name>/SKILL.md\` directly.`,
    );

    // Compaction reminder falls back to bounded instructions (~350 tokens / <= 1400 chars) when l0Bootstrap is absent.
    const longInstructions = `${"Alpha rule sentence. ".repeat(120)}`;
    const fallbackReminder = buildGenericAcpCompactionReminder(
      { ...launch, l0Bootstrap: undefined, instructions: longInstructions },
      join(dir, "skills"),
    );
    expect(fallbackReminder).toContain("<ramulus-env-reminder>");
    expect(fallbackReminder).toContain("Alpha rule sentence.");
    expect(fallbackReminder).toContain("…");
    expect(fallbackReminder!.length).toBeLessThan(1800);

    // Empty instructions + no built-in skills returns null reminder.
    expect(
      buildGenericAcpCompactionReminder(
        { directory: dir, instructions: "", guidanceScenario: "default", skills: [], servers: [], hooks: [] },
        join(dir, "skills"),
      ),
    ).toBeNull();
  });

  it("exposes general built-ins directly to Pi while keeping Companion skills behind ramulus-env", async () => {
    const dir = makeTemp("ramulus-pi-companion-isolation-");
    const piArgs = await stagePiLibrary(
      {
        directory: dir,
        instructions: "",
        guidanceScenario: "companion",
        skills: [
          {
            kind: "skill",
            name: "ramulus-core",
            description: "Ramulus identity and CLI recovery",
            text: "# Core",
            source: "builtin",
          },
          {
            kind: "skill",
            name: "ramulus-companion-worker",
            description: "Companion worker role",
            text: "# Companion worker",
            source: "builtin",
          },
        ],
        servers: [],
        hooks: [],
      },
      process.env,
    );
    const skillFlags = piArgs.flatMap((arg, idx) => (arg === "--skill" ? [piArgs[idx + 1]!] : []));
    const skillsRoot = join(dir, "skills");
    const corePath = join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "SKILL.md");
    const companionPath = join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-companion-worker", "SKILL.md");
    expect(skillFlags).toContain(join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"));
    expect(skillFlags).toContain(corePath);
    expect(skillFlags).not.toContain(companionPath);
    expect(existsSync(companionPath)).toBe(true);
  });

  it("prepends Host cliShimDir strictly to child env.PATH without modifying process.env", async () => {
    const shimDir = makeTemp("ramulus-shim-");
    const fakeBin = join(shimDir, "fake-agent");
    writeFileSync(fakeBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const origPath = process.env.PATH;

    const launched = await resolveAgentLaunch("fake", "fake-agent", {
      env: { PATH: `${shimDir}:${origPath ?? ""}` },
      cliShimDir: shimDir,
    });
    expect(launched).toBeTruthy();
    expect(launched?.env.PATH?.startsWith(shimDir)).toBe(true);
    expect(launched?.env.RAMULUS_CLI_BIN).toBe(join(shimDir, "ramulus"));
    expect(process.env.PATH).toBe(origPath);
  });

  it("never mutates an existing ~/.gemini/agents directory when staging Gemini subagents", async () => {
    const fakeHome = makeTemp("ramulus-gem-home-");
    const agentLibDir = makeTemp("ramulus-gem-lib-");
    const realAgentsDir = join(fakeHome, ".gemini", "agents");
    mkdirSync(realAgentsDir, { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "settings.json"), '{"theme":"warm"}\n', "utf8");
    writeFileSync(join(realAgentsDir, "user-helper.md"), "# User Helper\nKeep untouched.\n", "utf8");
    writeFileSync(join(realAgentsDir, "reviewer.md"), "# User Original Reviewer\n", "utf8");

    const homeBefore = snapshotTree(fakeHome);
    const baseEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: process.env.PATH };

    // First stage WITHOUT subagents (must still keep staged `.gemini/agents` as a real directory, not a symlink).
    const firstEnv = await stageGeminiLibrary(
      {
        directory: agentLibDir,
        instructions: "Initial session instructions",
        guidanceScenario: "default",
        skills: [],
        servers: [],
        hooks: [],
      },
      baseEnv,
    );
    const stagedAgentsDir = join(firstEnv.GEMINI_CLI_HOME!, ".gemini", "agents");
    expect(lstatSync(stagedAgentsDir).isSymbolicLink()).toBe(false);
    expect(lstatSync(stagedAgentsDir).isDirectory()).toBe(true);
    expect(readFileSync(join(stagedAgentsDir, "user-helper.md"), "utf8")).toBe("# User Helper\nKeep untouched.\n");

    // Second stage WITH subagents (including one colliding with user's `reviewer.md` and one new `auditor.md`).
    await stageGeminiLibrary(
      {
        directory: agentLibDir,
        instructions: "Updated instructions",
        guidanceScenario: "default",
        skills: [],
        servers: [],
        hooks: [],
        subagents: [
          { name: "reviewer", description: "Ramulus reviewer", text: "# Ramulus Staged Reviewer" },
          { name: "auditor", description: "Ramulus auditor", text: "# Ramulus Auditor" },
        ],
      },
      baseEnv,
    );

    // User's real `~/.gemini/agents` MUST remain byte-identical!
    expect(snapshotTree(fakeHome)).toEqual(homeBefore);
    expect(existsSync(join(realAgentsDir, "auditor.md"))).toBe(false);
    expect(readFileSync(join(realAgentsDir, "reviewer.md"), "utf8")).toBe("# User Original Reviewer\n");

    // Staged directory exposes both staged subagents AND mirrored non-colliding user agents.
    expect(lstatSync(stagedAgentsDir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(stagedAgentsDir, "reviewer.md"), "utf8")).toContain("# Ramulus Staged Reviewer");
    expect(readFileSync(join(stagedAgentsDir, "auditor.md"), "utf8")).toContain("# Ramulus Auditor");
    expect(readFileSync(join(stagedAgentsDir, "user-helper.md"), "utf8")).toBe("# User Helper\nKeep untouched.\n");
  });

  it("explicitly distinguishes HTTP vs SSE MCP transports in mcpConfig and Pi runtime mcp.mjs", async () => {
    const dir = makeTemp("ramulus-pi-mcp-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      API_KEY: "secret-key",
      SSE_TOKEN: "sse-bearer",
      STDIO_TOKEN: "stdio-val",
    };

    const apiKeyPlaceholder = `\${API_KEY}`;
    const sseTokenPlaceholder = `\${SSE_TOKEN}`;
    const stdioTokenPlaceholder = `\${STDIO_TOKEN}`;

    const httpServer = {
      transport: "http" as const,
      url: "https://mcp.example.com/http",
      bearerTokenEnv: null,
      headers: [{ name: "X-API-Key", value: apiKeyPlaceholder }],
    };
    const sseServer = {
      transport: "sse" as const,
      url: "https://mcp.example.com/sse",
      bearerTokenEnv: "SSE_TOKEN",
    };
    const stdioServer = {
      transport: "stdio" as const,
      command: "node",
      args: ["server.js"],
      env: [{ name: "TOKEN", variable: "STDIO_TOKEN" }],
    };

    expect(mcpConfig(httpServer, (k) => `\${${k}}`)).toEqual({
      type: "http",
      url: "https://mcp.example.com/http",
      headers: { "X-API-Key": apiKeyPlaceholder },
    });
    expect(mcpConfig(sseServer, (k) => `\${${k}}`)).toEqual({
      type: "sse",
      url: "https://mcp.example.com/sse",
      headers: { Authorization: `Bearer ${sseTokenPlaceholder}` },
    });
    expect(mcpConfig(stdioServer, (k) => `\${${k}}`)).toEqual({
      command: "node",
      args: ["server.js"],
      env: { TOKEN: stdioTokenPlaceholder },
    });

    // Pi 1.10.0 only supports Streamable HTTP and stdio; legacy SSE must reject honestly with `unsupported`.
    await expect(
      stagePiLibrary(
        {
          directory: dir,
          instructions: "",
          guidanceScenario: "default",
          skills: [],
          hooks: [],
          servers: [{ name: "remote-sse", server: sseServer }],
        },
        env,
      ),
    ).rejects.toMatchObject({ code: "unsupported" });

    const piArgs = await stagePiLibrary(
      {
        directory: dir,
        instructions: "",
        guidanceScenario: "default",
        skills: [],
        hooks: [],
        servers: [
          { name: "remote-http", server: { ...httpServer, startupTimeoutSec: 15, disabledTools: ["dangerous_op"] } },
          { name: "local-stdio", server: stdioServer },
        ],
      },
      env,
    );
    const extIdx = piArgs.indexOf("--extension");
    expect(extIdx).toBeGreaterThanOrEqual(0);
    const extPath = piArgs[extIdx + 1]!;
    const mod = (await import(pathToFileURL(extPath).href)) as {
      default: (pi: { registerMcpServer: (name: string, cfg: unknown) => void }) => void;
    };
    const registered: Array<[string, unknown]> = [];
    mod.default({
      registerMcpServer(name, cfg) {
        registered.push([name, cfg]);
      },
    });
    expect(registered).toEqual([
      [
        "remote-http",
        {
          type: "http",
          url: "https://mcp.example.com/http",
          headers: { "X-API-Key": apiKeyPlaceholder },
          timeout: 15,
          toolExposure: { dangerous_op: "hidden" },
        },
      ],
      ["local-stdio", { command: "node", args: ["server.js"], env: { TOKEN: stdioTokenPlaceholder } }],
    ]);
  });

  it("prunes stale staged subagents on Claude and Gemini when switching from a Suite back to Default", async () => {
    const claudeDir = makeTemp("ramulus-claude-prune-");
    await stageClaudeLibrary({
      directory: claudeDir,
      instructions: "# Suite",
      guidanceScenario: "orchestration",
      skills: [],
      servers: [],
      hooks: [],
      subagents: [
        { name: "builder", description: "Builds", text: "# Builder" },
        { name: "reviewer", description: "Reviews", text: "# Reviewer" },
      ],
    });
    expect(existsSync(join(claudeDir, ".claude", "agents", "builder.md"))).toBe(true);
    expect(existsSync(join(claudeDir, ".claude", "agents", "reviewer.md"))).toBe(true);

    // Switch back to Default (no subagents) -> stale staged subagents must be removed
    await stageClaudeLibrary({
      directory: claudeDir,
      instructions: "# Default",
      guidanceScenario: "default",
      skills: [],
      servers: [],
      hooks: [],
      subagents: [],
    });
    expect(existsSync(join(claudeDir, ".claude", "agents", "builder.md"))).toBe(false);
    expect(existsSync(join(claudeDir, ".claude", "agents", "reviewer.md"))).toBe(false);

    // Gemini: prunes stale Host-staged subagent files while preserving mirrored user ~/.gemini/agents symlinks
    const userHome = makeTemp("ramulus-gem-home-");
    mkdirSync(join(userHome, ".gemini", "agents"), { recursive: true });
    writeFileSync(join(userHome, ".gemini", "agents", "user-own.md"), "# User agent\n");
    const gemDir = makeTemp("ramulus-gem-prune-");
    const env = { ...process.env, HOME: userHome, GEMINI_CLI_HOME: userHome };

    await stageGeminiLibrary(
      {
        directory: gemDir,
        instructions: "# Suite",
        guidanceScenario: "orchestration",
        skills: [],
        servers: [],
        hooks: [],
        subagents: [{ name: "auditor", description: "Audits", text: "# Auditor" }],
      },
      env,
    );
    expect(existsSync(join(gemDir, "gemini", ".gemini", "agents", "auditor.md"))).toBe(true);
    expect(existsSync(join(gemDir, "gemini", ".gemini", "agents", "user-own.md"))).toBe(true);

    await stageGeminiLibrary(
      {
        directory: gemDir,
        instructions: "# Default",
        guidanceScenario: "default",
        skills: [],
        servers: [],
        hooks: [],
        subagents: [],
      },
      env,
    );
    expect(existsSync(join(gemDir, "gemini", ".gemini", "agents", "auditor.md"))).toBe(false);
    expect(existsSync(join(gemDir, "gemini", ".gemini", "agents", "user-own.md"))).toBe(true);
  });

  it("shares one content-addressed .system-skill-cache symlink across sibling agents without cross-agent deletion", async () => {
    const { lstatSync, readlinkSync } = await import("node:fs");
    const libRoot = makeTemp("ramulus-shared-sys-cache-");
    const agent1Dir = join(libRoot, "agents", "agent-1");
    const agent2Dir = join(libRoot, "agents", "agent-2");
    const sharedBuiltins = [
      {
        kind: "skill" as const,
        name: "ramulus-worktree",
        source: "builtin" as const,
        description: "Worktree topology and safe cleanup.",
        text: "# Ramulus Worktree\nUse inner CLI.",
        references: { "ops.md": "# Ops" },
      },
      {
        kind: "skill" as const,
        name: "ramulus-browser",
        source: "builtin" as const,
        description: "Built-in browser automation.",
        text: "# Ramulus Browser\nSnapshot and inspect.",
      },
    ];

    await Promise.all([
      stageLibrary(
        {
          directory: agent1Dir,
          guidanceScenario: "default",
          instructions: "# Agent 1",
          skills: sharedBuiltins,
          servers: [],
          hooks: [],
        },
        join(agent1Dir, "instructions.md"),
        join(agent1Dir, "skills"),
        { executor: "codex" },
      ),
      stageLibrary(
        {
          directory: agent2Dir,
          guidanceScenario: "default",
          instructions: "# Agent 2",
          skills: sharedBuiltins,
          servers: [],
          hooks: [],
        },
        join(agent2Dir, "instructions.md"),
        join(agent2Dir, "skills"),
        { executor: "codex" },
      ),
    ]);

    const skills1 = join(agent1Dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills");
    const skills2 = join(agent2Dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills");
    expect(lstatSync(skills1).isSymbolicLink()).toBe(true);
    expect(lstatSync(skills2).isSymbolicLink()).toBe(true);
    const target1 = readlinkSync(skills1);
    const target2 = readlinkSync(skills2);
    expect(target1).toBe(target2);
    expect(target1.startsWith(join(libRoot, ".system-skill-cache"))).toBe(true);
    expect(readFileSync(join(skills1, "ramulus-worktree", "SKILL.md"), "utf8")).toContain("# Ramulus Worktree");
    expect(readFileSync(join(skills2, "ramulus-browser", "SKILL.md"), "utf8")).toContain("# Ramulus Browser");

    // Removing agent-1 must unlink only its symlink and leave agent-2 + shared cache intact.
    rmSync(agent1Dir, { recursive: true, force: true });
    expect(existsSync(join(skills2, "ramulus-worktree", "references", "ops.md"))).toBe(true);
  });

  it("forwards MCP disabledTools in stageOpenCodeLibrary and stageGeminiLibrary", async () => {
    const ocDir = makeTemp("ramulus-oc-disabled-");
    const ocEnv = await stageOpenCodeLibrary(
      {
        directory: ocDir,
        guidanceScenario: "default",
        instructions: "",
        skills: [],
        hooks: [],
        servers: [
          {
            name: "db",
            server: {
              transport: "http",
              url: "https://db.example.com/mcp",
              bearerTokenEnv: null,
              disabledTools: ["drop_table", "truncate"],
            },
          },
        ],
      },
      {},
    );
    const ocCfg = JSON.parse(ocEnv.OPENCODE_CONFIG_CONTENT!) as { tools?: Record<string, boolean> };
    expect(ocCfg.tools).toEqual({
      db_drop_table: false,
      db_truncate: false,
    });

    const gemHome = makeTemp("ramulus-gem-disabled-home-");
    const gemDir = makeTemp("ramulus-gem-disabled-lib-");
    const gemEnv = await stageGeminiLibrary(
      {
        directory: gemDir,
        guidanceScenario: "default",
        instructions: "",
        skills: [],
        hooks: [],
        servers: [
          {
            name: "db",
            server: {
              transport: "http",
              url: "https://db.example.com/mcp",
              bearerTokenEnv: null,
              disabledTools: ["drop_table"],
            },
          },
        ],
      },
      { HOME: gemHome },
    );
    const extRoot = join(gemEnv.GEMINI_CLI_HOME!, ".gemini", "extensions");
    const extName = readdirSync(extRoot).find((n) => n.startsWith("ramulus-library-"))!;
    const extManifest = JSON.parse(readFileSync(join(extRoot, extName, "gemini-extension.json"), "utf8")) as {
      excludeTools?: string[];
    };
    expect(extManifest.excludeTools).toEqual(["drop_table"]);
  });

  it("stages Copilot .github/skills & .github/agents with --add-dir and prunes stale agents", async () => {
    const dir = makeTemp("ramulus-copilot-stage-");
    const staged = await stageCopilotLibrary(
      {
        directory: dir,
        guidanceScenario: "default",
        instructions: "# Copilot Rules",
        skills: [
          {
            kind: "skill",
            name: "audit",
            source: "library",
            description: "Audit code",
            text: "# Audit Skill",
          },
        ],
        hooks: [],
        servers: [],
        subagents: [
          { name: "reviewer", description: "Code reviewer", text: "# Reviewer" },
          { name: "tester", description: "Test runner", text: "# Tester" },
        ],
      },
      {},
    );
    expect(staged.args).toEqual(["--add-dir", dir]);
    expect(staged.env.RAMULUS_SKILLS_DIR).toBe(join(dir, ".github", "skills"));
    expect(existsSync(join(dir, ".github", "skills", "audit", "SKILL.md"))).toBe(true);
    expect(existsSync(join(dir, ".github", "agents", "reviewer.agent.md"))).toBe(true);
    expect(existsSync(join(dir, ".github", "agents", "tester.agent.md"))).toBe(true);

    // Restaging without subagents or skills prunes stale agent files and omits --add-dir.
    const cleared = await stageCopilotLibrary(
      {
        directory: dir,
        guidanceScenario: "default",
        instructions: "",
        skills: [],
        hooks: [],
        servers: [],
        subagents: [],
      },
      {},
    );
    expect(cleared.args).toEqual([]);
    expect(existsSync(join(dir, ".github", "agents", "reviewer.agent.md"))).toBe(false);
    expect(existsSync(join(dir, ".github", "agents", "tester.agent.md"))).toBe(false);
  });

  it("stages Grok plugin hooks & subagents and rejects unsupported hook events", async () => {
    const dir = makeTemp("ramulus-grok-stage-");
    const empty = await stageGrokLibrary(
      {
        directory: dir,
        guidanceScenario: "default",
        instructions: "# Grok Rules",
        skills: [],
        hooks: [],
        servers: [],
      },
      {},
    );
    expect(empty.pluginDir).toBeNull();

    const staged = await stageGrokLibrary(
      {
        directory: dir,
        guidanceScenario: "default",
        instructions: "# Grok Rules",
        skills: [],
        hooks: [
          {
            id: "h-guard",
            hook: {
              kind: "hook",
              name: "guard",
              event: "before-tool",
              matcher: "shell",
              command: "echo check",
              timeout: 10,
            },
          },
        ],
        servers: [],
        subagents: [{ name: "scout", description: "Explore repo", text: "# Scout" }],
      },
      {},
    );
    expect(staged.pluginDir).toBe(join(dir, "grok-plugin"));
    const manifest = JSON.parse(readFileSync(join(staged.pluginDir!, ".claude-plugin", "plugin.json"), "utf8")) as {
      name: string;
    };
    expect(manifest.name).toBe("ramulus-library");
    const hooksJson = JSON.parse(readFileSync(join(staged.pluginDir!, "hooks", "hooks.json"), "utf8")) as {
      hooks: Record<string, Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }>>;
    };
    expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PreToolUse?.[0]?.hooks[0]).toMatchObject({ command: "echo check", timeout: 10 });
    expect(existsSync(join(staged.pluginDir!, "agents", "scout.md"))).toBe(true);

    // Unsupported hook event rejects with AgentError("unsupported").
    await expect(
      stageGrokLibrary(
        {
          directory: dir,
          guidanceScenario: "default",
          instructions: "",
          skills: [],
          hooks: [
            {
              id: "h-unsupported",
              hook: {
                kind: "hook",
                name: "unsupported",
                event: "claude:Notification",
                matcher: "",
                command: "echo noop",
                timeout: 5,
              },
            },
          ],
          servers: [],
        },
        {},
      ),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("stages Antigravity hooks overlay preserving user bundles and antigravity-cli symlink without mutating ~/.gemini", async () => {
    const userHome = makeTemp("ramulus-agy-user-home-");
    const userGemini = join(userHome, ".gemini");
    const userAppData = join(userGemini, "antigravity-cli");
    const userConfig = join(userGemini, "config");
    mkdirSync(userAppData, { recursive: true });
    mkdirSync(userConfig, { recursive: true });
    writeFileSync(join(userAppData, "oauth.json"), '{"token":"keep"}');
    writeFileSync(
      join(userConfig, "hooks.json"),
      JSON.stringify({ "user-bundle": { SessionStart: [{ type: "command", command: "echo user", timeout: 5 }] } }),
    );
    writeFileSync(join(userConfig, "settings.json"), '{"theme":"warm"}');
    const beforeSnapshot = snapshotTree(userHome);

    const libDir = makeTemp("ramulus-agy-lib-");
    const res = await stageAgyHooksOverlay(
      {
        directory: libDir,
        guidanceScenario: "default",
        instructions: "",
        skills: [],
        servers: [],
        hooks: [
          {
            id: "h-guard",
            hook: {
              kind: "hook",
              name: "guard",
              event: "before-tool",
              matcher: "shell",
              command: "echo guard",
              timeout: 15,
            },
          },
          {
            id: "h-start",
            hook: {
              kind: "hook",
              name: "start",
              event: "session-start",
              matcher: "",
              command: "echo start",
              timeout: 10,
            },
          },
        ],
      },
      { HOME: userHome },
      ["--debug"],
      libDir,
    );

    const dirFlagIdx = res.extraArgs.indexOf("--gemini-dir");
    expect(dirFlagIdx).toBeGreaterThanOrEqual(0);
    const overlayDir = res.extraArgs[dirFlagIdx + 1]!;
    expect(res.extraArgs).toContain("--debug");
    expect(lstatSync(join(overlayDir, "antigravity-cli")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(overlayDir, "antigravity-cli", "oauth.json"), "utf8")).toBe('{"token":"keep"}');
    expect(lstatSync(join(overlayDir, "config", "settings.json")).isSymbolicLink()).toBe(true);

    const mergedHooks = JSON.parse(readFileSync(join(overlayDir, "config", "hooks.json"), "utf8")) as Record<
      string,
      Record<string, unknown[]>
    >;
    expect(mergedHooks["user-bundle"]?.SessionStart).toHaveLength(1);
    expect(mergedHooks["ramulus-library"]?.PreToolUse).toHaveLength(1);
    expect(mergedHooks["ramulus-library"]?.SessionStart).toEqual([
      { type: "command", command: "echo start", timeout: 10 },
    ]);

    // Zero mutation invariant on real user ~/.gemini
    expect(snapshotTree(userHome)).toEqual(beforeSnapshot);
  });

  it("stages Oh My Pi instructions and skill directories via --append-system-prompt= and --skill= flags", async () => {
    const dir = makeTemp("ramulus-omp-stage-");
    const launch: LibraryLaunch = {
      directory: dir,
      guidanceScenario: "default",
      instructions: "## OMP Rules\nKeep edits focused.",
      skills: [
        {
          kind: "skill",
          source: "builtin",
          name: "ramulus-companion-worker",
          text: "# Private role",
          description: "Companion worker",
        },
        {
          kind: "skill",
          name: "ramulus-core",
          source: "builtin",
          description: "Ramulus core CLI",
          text: "# Core",
        },
        {
          kind: "skill",
          name: "probe-skill",
          source: "library",
          description: "Run probe checks",
          text: "# Probe",
        },
      ],
      hooks: [],
      servers: [],
    };

    const staged = await stageOmpLibrary(launch, { PATH: process.env.PATH });
    expect(staged.env.RAMULUS_SKILLS_DIR).toBe(join(dir, "skills"));
    expect(staged.env.RAMULUS_INSTRUCTIONS_FILE).toBe(join(dir, "instructions.md"));
    expect(staged.extraArgs).toEqual([
      `--append-system-prompt=${join(dir, "instructions.md")}`,
      `--skill=${join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME)}`,
      `--skill=${join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core")}`,
      `--skill=${join(dir, "skills", "probe-skill")}`,
    ]);
    expect(readFileSync(join(dir, "instructions.md"), "utf8")).toContain("Keep edits focused.");
    expect(existsSync(join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"))).toBe(true);
    expect(existsSync(join(dir, "skills", "probe-skill", "SKILL.md"))).toBe(true);

    // With user skillRouter enabled, routes user skills behind ramulus-skills while keeping direct skills.
    const routed = await stageOmpLibrary(
      {
        ...launch,
        skillRouter: { enabled: true, generateSlashStubs: true },
        skills: [
          ...launch.skills,
          {
            kind: "skill",
            name: "always-on",
            source: "library",
            routerPolicy: "direct",
            description: "Direct skill",
            text: "# Direct",
          },
        ],
      },
      {},
    );
    expect(routed.extraArgs).toEqual([
      `--append-system-prompt=${join(dir, "instructions.md")}`,
      `--skill=${join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME)}`,
      `--skill=${join(dir, "skills", SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core")}`,
      `--skill=${join(dir, "skills", SKILL_ROUTER_NAME)}`,
      `--skill=${join(dir, "skills", "always-on")}`,
    ]);

    // Empty instructions + empty skills cleans stale skill dirs and emits no flags.
    const empty = await stageOmpLibrary(
      {
        directory: dir,
        guidanceScenario: "default",
        instructions: "   ",
        skills: [],
        hooks: [],
        servers: [],
      },
      {},
    );
    expect(empty.extraArgs).toEqual([]);
    expect(empty.env.RAMULUS_SKILLS_DIR).toBeUndefined();
    expect(empty.env.RAMULUS_INSTRUCTIONS_FILE).toBeUndefined();
    expect(existsSync(join(dir, "skills", "probe-skill"))).toBe(false);
  });

  it("stages Claude-compatible plugin dir, subagents, bounded instructions, and hooks for Qoder and CodeBuddy", async () => {
    for (const executor of ["qoder", "codebuddy"] as const) {
      const dir = makeTemp(`ramulus-${executor}-stage-`);
      const staged = await stageClaudePluginAcpLibrary(
        {
          directory: dir,
          guidanceScenario: "default",
          instructions: `## ${executor} rules\nVerify builds.`,
          skills: [
            {
              kind: "skill",
              name: "ramulus-browser",
              source: "builtin",
              description: "Built-in browser",
              text: "# Browser",
            },
            {
              kind: "skill",
              name: "audit-ui",
              source: "library",
              description: "Audit responsive layouts",
              text: "# Audit UI",
            },
          ],
          subagents: [{ name: "reviewer", description: "Strict reviewer", text: "# Reviewer", model: "claude-sonnet" }],
          hooks: [
            {
              id: "h-guard",
              hook: {
                kind: "hook",
                name: "guard",
                event: "before-tool",
                matcher: "shell",
                command: "echo guard",
                timeout: 12,
              },
            },
          ],
          servers: [],
        },
        {},
        executor,
      );

      const pluginDir = join(dir, "plugin");
      const settingsPath = join(dir, "settings.json");
      expect(staged.extraArgs).toEqual([
        "--plugin-dir",
        pluginDir,
        "--append-system-prompt",
        `## ${executor} rules\nVerify builds.`,
        "--settings",
        settingsPath,
      ]);
      expect(staged.env.RAMULUS_SKILLS_DIR).toBe(join(pluginDir, "skills"));
      expect(staged.env.RAMULUS_INSTRUCTIONS_FILE).toBe(join(dir, "instructions.md"));

      expect(JSON.parse(readFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"))).toEqual({
        name: "ramulus-library",
        version: "1.0.0",
        description: "Ramulus staged session library",
      });
      expect(existsSync(join(pluginDir, "skills", SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"))).toBe(true);
      expect(existsSync(join(pluginDir, "skills", "audit-ui", "SKILL.md"))).toBe(true);
      const subMd = readFileSync(join(pluginDir, "agents", "reviewer.md"), "utf8");
      expect(subMd).toContain("name: reviewer");
      expect(subMd).toContain("# Reviewer");
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }> };
      };
      expect(settings.hooks.PreToolUse).toHaveLength(1);
      expect(settings.hooks.PreToolUse[0]?.hooks[0]).toMatchObject({ command: "echo guard", timeout: 12 });

      // Oversized instructions are cleanly bounded for CLI argv while writing the full file on disk.
      const hugeInstructions = `${"Keep tests deterministic. ".repeat(2000)}END_MARKER`;
      const bounded = await stageClaudePluginAcpLibrary(
        {
          directory: dir,
          guidanceScenario: "default",
          instructions: hugeInstructions,
          skills: [],
          subagents: [],
          hooks: [],
          servers: [],
        },
        {},
        executor,
      );
      const promptIdx = bounded.extraArgs.indexOf("--append-system-prompt");
      expect(promptIdx).toBeGreaterThanOrEqual(0);
      const cliPrompt = bounded.extraArgs[promptIdx + 1]!;
      expect(cliPrompt.length).toBeLessThanOrEqual(32_768);
      expect(cliPrompt).toContain(join(dir, "instructions.md"));
      expect(readFileSync(join(dir, "instructions.md"), "utf8")).toContain("END_MARKER");
      // Empty skills/subagents/hooks pruned stale agents and settings.json and omitted --plugin-dir / --settings.
      expect(bounded.extraArgs).not.toContain("--plugin-dir");
      expect(bounded.extraArgs).not.toContain("--settings");
      expect(existsSync(join(pluginDir, "agents", "reviewer.md"))).toBe(false);
      expect(existsSync(settingsPath)).toBe(false);

      // Unsupported hook event rejects with AgentError("unsupported").
      await expect(
        stageClaudePluginAcpLibrary(
          {
            directory: dir,
            guidanceScenario: "default",
            instructions: "",
            skills: [],
            subagents: [],
            hooks: [
              {
                id: "h-bad",
                hook: {
                  kind: "hook",
                  name: "bad",
                  event: "codex:PermissionRequest",
                  matcher: "",
                  command: "echo nope",
                  timeout: 5,
                },
              },
            ],
            servers: [],
          },
          {},
          executor,
        ),
      ).rejects.toMatchObject({ code: "unsupported" });
    }
  });
});
