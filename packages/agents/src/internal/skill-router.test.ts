import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibrarySkill } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  buildSkillRouterDescription,
  buildSystemSkillRouterDescription,
  cleanupClaudeCommandStubs,
  isBuiltinSystemSkill,
  isCompanionSystemSkill,
  isGeneralBuiltinSkill,
  isSkillRoutable,
  SKILL_ROUTER_NAME,
  SYSTEM_SKILL_ROUTER_NAME,
  stageSkillsWithRouter,
  stageSystemSkillRouter,
} from "./skill-router.ts";

function makeSkill(name: string, overrides: Partial<LibrarySkill> = {}): LibrarySkill {
  return {
    kind: "skill",
    name,
    description: overrides.description ?? `Skill ${name} for testing workflows`,
    text: overrides.text ?? `# ${name}\nDo the ${name} workflow carefully.`,
    ...overrides,
  };
}

describe("Skill Router staging", () => {
  it("caps router description to <= 1024 UTF-8 bytes even with 80 CJK+ASCII skills", () => {
    const many = Array.from({ length: 80 }, (_, i) =>
      makeSkill(`skill-${i}`, {
        description: `中文技能描述-${i} 用于验证超长字节截断以及 Codex 的 1024 字节上限约束`,
      }),
    );
    const desc = buildSkillRouterDescription(many);
    expect(Buffer.byteLength(desc, "utf8")).toBeLessThanOrEqual(1024);
    expect(desc).toContain("Index of 80 Ramulus Library skills");
    expect(desc).toContain("more");
  });

  it("folds routed skills into ramulus-skills/.skills and generates Claude command stubs while keeping direct skills top-level", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-skill-router-claude-"));
    const skillsRoot = join(root, "skills");
    const commandsDir = join(root, "commands");
    try {
      const skills: LibrarySkill[] = [
        makeSkill("code-review", {
          references: { "checklist.md": "Check edge cases." },
          argumentHint: "[pr-number]",
        }),
        makeSkill("release-notes", { userInvocable: false }),
        makeSkill("always-direct", { routerPolicy: "direct" }),
        makeSkill("manual-only", { disableModelInvocation: true }),
      ];

      expect(isSkillRoutable(skills[0]!)).toBe(true);
      expect(isSkillRoutable(skills[2]!)).toBe(false);
      expect(isSkillRoutable(skills[3]!)).toBe(false);

      const res = await stageSkillsWithRouter({
        executor: "claude",
        skills,
        skillsRoot,
        claudeCommandsDir: commandsDir,
        generateSlashStubs: true,
      });

      expect(res.routedNames).toEqual(["code-review", "release-notes"]);
      expect(res.directNames).toEqual(["always-direct", "manual-only"]);
      expect(res.routerSkillPath).toBe(join(skillsRoot, SKILL_ROUTER_NAME, "SKILL.md"));

      // Hidden routed skills + references
      expect(existsSync(join(skillsRoot, SKILL_ROUTER_NAME, ".skills", "code-review", "SKILL.md"))).toBe(true);
      expect(
        existsSync(join(skillsRoot, SKILL_ROUTER_NAME, ".skills", "code-review", "references", "checklist.md")),
      ).toBe(true);
      expect(existsSync(join(skillsRoot, "code-review"))).toBe(false);

      // Direct skills stay top-level
      expect(existsSync(join(skillsRoot, "always-direct", "SKILL.md"))).toBe(true);
      expect(existsSync(join(skillsRoot, "manual-only", "SKILL.md"))).toBe(true);

      // Claude command stub generated for user-invocable routed skill only
      const cmdFile = join(commandsDir, "code-review.md");
      expect(existsSync(cmdFile)).toBe(true);
      const cmdBody = await readFile(cmdFile, "utf8");
      expect(cmdBody).toContain("disable-model-invocation: true");
      expect(cmdBody).toContain('argument-hint: "[pr-number]"');
      expect(cmdBody).toContain("$ARGUMENTS");
      expect(existsSync(join(commandsDir, "release-notes.md"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("generates Codex stub dirs with disable-model-invocation and agents/openai.yaml", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-skill-router-codex-"));
    const skillsRoot = join(root, "skills");
    try {
      const res = await stageSkillsWithRouter({
        executor: "codex",
        skills: [makeSkill("triage-bug", { description: "Triage incoming bugs" })],
        skillsRoot,
        generateSlashStubs: true,
      });

      expect(res.routedNames).toEqual(["triage-bug"]);
      const stubMd = await readFile(join(skillsRoot, "triage-bug", "SKILL.md"), "utf8");
      expect(stubMd).toContain("disable-model-invocation: true");
      const openaiYaml = await readFile(join(skillsRoot, "triage-bug", "agents", "openai.yaml"), "utf8");
      expect(openaiYaml).toContain("allow_implicit_invocation: false");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("identifies built-in system skills and caps ramulus-env description to <= 1024 UTF-8 bytes", () => {
    const builtin = makeSkill("ramulus-core", { source: "builtin" });
    const companion = makeSkill("ramulus-companion-worker", { source: "builtin" });
    const user = makeSkill("team-lint", { source: "library" });
    expect(isBuiltinSystemSkill(builtin)).toBe(true);
    expect(isBuiltinSystemSkill(user)).toBe(false);
    expect(isCompanionSystemSkill(companion)).toBe(true);
    expect(isGeneralBuiltinSkill(builtin)).toBe(true);
    expect(isGeneralBuiltinSkill(companion)).toBe(false);
    expect(isSkillRoutable(makeSkill(SYSTEM_SKILL_ROUTER_NAME))).toBe(false);

    const manyBuiltins = Array.from({ length: 80 }, (_, i) =>
      makeSkill(`ramulus-cap-${i}`, {
        source: "builtin",
        description: `内置能力描述-${i} 用于验证系统技能路由器的 1024 字节上限以及截断后缀`,
      }),
    );
    const desc = buildSystemSkillRouterDescription(manyBuiltins);
    expect(Buffer.byteLength(desc, "utf8")).toBeLessThanOrEqual(1024);
    expect(desc).toContain("80 built-in");
    expect(desc).toContain("more");

    // Word-boundary clipping avoids chopping trigger keywords mid-word.
    const genuiDesc = buildSystemSkillRouterDescription([
      makeSkill("ramulus-genui", {
        source: "builtin",
        description: "Inline interactive charts, diagrams, comparisons, reports, timelines, math, 3D & mini-tools.",
      }),
    ]);
    expect(genuiDesc).toContain("ramulus-genui (Inline interactive charts, diagrams)");
    expect(genuiDesc).not.toMatch(/ramulus-genui \([^)]*,\s*[a-z]\)/);
  });

  it("stages built-in skills under ramulus-env/.skills with zero top-level slash stubs and coexists with ramulus-skills", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-env-coexist-"));
    const skillsRoot = join(root, "skills");
    const commandsDir = join(root, "commands");
    try {
      const builtins: LibrarySkill[] = [
        makeSkill("ramulus-core", {
          source: "builtin",
          description: "Ramulus identity and CLI recovery",
          references: { "exit-codes.md": "Exit 6 means outcome_unknown." },
        }),
        makeSkill("ramulus-worktree", {
          source: "builtin",
          description: "Git Worktree topology and safe cleanup",
        }),
      ];
      const userSkills: LibrarySkill[] = [
        makeSkill("code-review", {
          source: "library",
          description: "Review PRs thoroughly",
          argumentHint: "[pr]",
        }),
        makeSkill("pinned-guide", {
          source: "library",
          routerPolicy: "direct",
          description: "Always direct",
        }),
      ];

      const sysRes = await stageSystemSkillRouter({ skills: [...builtins, ...userSkills], skillsRoot });
      expect(sysRes).not.toBeNull();
      expect(sysRes?.routedNames).toEqual(["ramulus-core", "ramulus-worktree"]);
      expect(sysRes?.routerSkillPath).toBe(join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"));

      // Built-in skills live strictly under ramulus-env/.skills with ZERO top-level stubs.
      expect(existsSync(join(skillsRoot, "ramulus-core"))).toBe(false);
      expect(existsSync(join(skillsRoot, "ramulus-worktree"))).toBe(false);
      expect(existsSync(join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "SKILL.md"))).toBe(true);
      expect(
        existsSync(
          join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "references", "exit-codes.md"),
        ),
      ).toBe(true);
      expect(existsSync(join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "manifest.json"))).toBe(
        true,
      );

      const envMd = await readFile(sysRes!.routerSkillPath, "utf8");
      expect(envMd).toContain(`name: ${SYSTEM_SKILL_ROUTER_NAME}`);
      expect(envMd).toContain(join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "SKILL.md"));
      expect(envMd).toContain(
        join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-core", "references", "exit-codes.md"),
      );
      expect(envMd).toContain(join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, ".skills", "ramulus-worktree", "SKILL.md"));
      expect(envMd).toContain("Read a reference only when its condition applies");

      // Now stage user router with preserveTopLevel so ramulus-env is preserved while stale dirs are cleaned.
      await stageSkillsWithRouter({
        executor: "claude",
        skills: [makeSkill("obsolete-user", { routerPolicy: "direct" })],
        skillsRoot,
        preserveTopLevel: new Set([SYSTEM_SKILL_ROUTER_NAME]),
      });
      expect(existsSync(join(skillsRoot, "obsolete-user"))).toBe(true);

      const userRes = await stageSkillsWithRouter({
        executor: "claude",
        skills: userSkills,
        skillsRoot,
        claudeCommandsDir: commandsDir,
        generateSlashStubs: true,
        preserveTopLevel: new Set([SYSTEM_SKILL_ROUTER_NAME]),
      });
      expect(userRes.routedNames).toEqual(["code-review"]);
      expect(userRes.directNames).toEqual(["pinned-guide"]);

      // Both routers + direct user skill coexist; obsolete-user was cleaned; zero built-in command stubs exist.
      const topEntries = (await readdir(skillsRoot)).sort();
      expect(topEntries).toEqual(["pinned-guide", SYSTEM_SKILL_ROUTER_NAME, SKILL_ROUTER_NAME]);
      expect(existsSync(join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME, "SKILL.md"))).toBe(true);
      expect(existsSync(join(skillsRoot, SKILL_ROUTER_NAME, ".skills", "code-review", "SKILL.md"))).toBe(true);
      expect(existsSync(join(commandsDir, "code-review.md"))).toBe(true);
      expect(existsSync(join(commandsDir, "ramulus-core.md"))).toBe(false);

      // Calling stageSystemSkillRouter with zero built-ins cleans ramulus-env and returns null.
      expect(await stageSystemSkillRouter({ skills: [], skillsRoot })).toBeNull();
      expect(existsSync(join(skillsRoot, SYSTEM_SKILL_ROUTER_NAME))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("only routes official CLI tasks to the native tools guide when enabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-router-native-cli-"));
    const skillsRoot = join(root, "skills");
    const core = makeSkill("ramulus-core", { source: "builtin" });
    const native = makeSkill("ramulus-native-cli", { source: "builtin", nativeTools: ["gh"] });
    try {
      const enabled = await stageSystemSkillRouter({ skills: [core, native], skillsRoot });
      expect(await readFile(enabled!.routerSkillPath, "utf8")).toContain("Settings → Native CLI tools");
      const disabled = await stageSystemSkillRouter({ skills: [core], skillsRoot });
      expect(await readFile(disabled!.routerSkillPath, "utf8")).not.toMatch(
        /\*\*ramulus-native-cli\*\*|`ramulus-native-cli`|Settings → Native CLI tools/,
      );
      expect(existsSync(join(skillsRoot, "ramulus-env", ".skills", native.name))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("routes requested editing separately from ordinary capture and removes Studio when disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-router-studio-"));
    const skillsRoot = join(root, "skills");
    const computer = makeSkill("ramulus-computer", { source: "builtin" });
    const studio = makeSkill("ramulus-video-studio", {
      source: "builtin",
      references: { "timeline.md": "Render a timeline." },
    });
    try {
      const withBoth = await stageSystemSkillRouter({ skills: [computer, studio], skillsRoot });
      const index = await readFile(withBoth!.routerSkillPath, "utf8");
      expect(index).toContain("computer studio");
      expect(index).toContain("Skip Studio for routine tasks, screenshots and raw capture");
      expect(index).toContain("Never start recording from an edit request");
      expect(index).toContain("timeline.md");
      const computerOnly = await stageSystemSkillRouter({ skills: [computer], skillsRoot });
      const disabled = await readFile(computerOnly!.routerSkillPath, "utf8");
      expect(disabled).not.toMatch(/ramulus-video-studio|computer studio|Skip Studio/);
      expect(existsSync(join(skillsRoot, "ramulus-env", ".skills", studio.name))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits disabled browser/computer routing steps from ramulus-env SKILL.md decision tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-sys-router-filtered-"));
    const skillsRoot = join(root, "skills");
    try {
      const onlyCore = await stageSystemSkillRouter({
        skills: [makeSkill("ramulus-core", { source: "builtin" })],
        skillsRoot,
      });
      expect(onlyCore).not.toBeNull();
      const coreMd = await readFile(onlyCore!.routerSkillPath, "utf8");
      expect(coreMd).toContain("ramulus-core");
      expect(coreMd).not.toContain("ramulus-browser");
      expect(coreMd).not.toContain("ramulus-computer");
      expect(coreMd).not.toContain("handoff --wait");

      const withBrowser = await stageSystemSkillRouter({
        skills: [makeSkill("ramulus-core", { source: "builtin" }), makeSkill("ramulus-browser", { source: "builtin" })],
        skillsRoot,
      });
      const browserMd = await readFile(withBrowser!.routerSkillPath, "utf8");
      expect(browserMd).toContain("ramulus-browser");
      expect(browserMd).not.toContain("ramulus-computer");
      expect(browserMd).toContain("handoff --wait");
      expect(browserMd).not.toContain("escalate");
      expect(browserMd).not.toContain("screen recording");

      const withComputer = await stageSystemSkillRouter({
        skills: [makeSkill("ramulus-computer", { source: "builtin" })],
        skillsRoot,
      });
      const computerMd = await readFile(withComputer!.routerSkillPath, "utf8");
      expect(computerMd).toContain("screen recording");
      expect(computerMd).toContain("ramulus-computer");
      expect(computerMd).toContain("existing window");
      expect(computerMd).toContain("background input");
      expect(computerMd).toContain("inspect, act and verify");
      expect(computerMd).toContain("Check uncertain outcomes before retrying");
      expect(computerMd).not.toContain("desktop_bridge");
      expect(computerMd).not.toContain("Go Live");
      const all = await stageSystemSkillRouter({
        skills: ["ramulus-browser", "ramulus-computer", "ramulus-computer-live"].map((name) =>
          makeSkill(name, { source: "builtin" }),
        ),
        skillsRoot,
      });
      const routes = await readFile(all!.routerSkillPath, "utf8");
      expect(routes).toMatch(/Chrome.*`ramulus-computer`.*desktop_bridge.*existing profile.*headless/);
      expect(routes).toContain("cannot attach to the user’s Chrome profile");
      expect(routes).toContain("in-page dialogs");
      expect(routes).toContain("system file picker");
      expect(routes).toContain("return to the original tab to verify");
      expect(routes).toContain("only for an explicit “Go Live” request");
      expect(routes).toContain("failed background input never imply consent");
      expect(computerMd).not.toMatch(/display create|virtual[-_ ]display/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prunes stale Ramulus-managed .claude/commands stubs on skill removal/rename/disable while preserving non-Ramulus files", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-claude-cmd-cleanup-"));
    const skillsRoot = join(root, "skills");
    const commandsDir = join(root, "commands");
    try {
      await stageSkillsWithRouter({
        executor: "claude",
        skills: [makeSkill("alpha-tool"), makeSkill("beta-tool")],
        skillsRoot,
        claudeCommandsDir: commandsDir,
        generateSlashStubs: true,
      });
      // Plant a custom non-Ramulus markdown command alongside the generated stubs.
      const customCmd = join(commandsDir, "custom-user.md");
      await writeFile(customCmd, "# Custom user command\nDo something manual.\n", "utf8");
      expect(existsSync(join(commandsDir, "alpha-tool.md"))).toBe(true);
      expect(existsSync(join(commandsDir, "beta-tool.md"))).toBe(true);

      // 1. Rename/remove alpha-tool -> gamma-tool: alpha-tool.md pruned, beta-tool.md & gamma-tool.md present, custom preserved.
      await stageSkillsWithRouter({
        executor: "claude",
        skills: [makeSkill("beta-tool"), makeSkill("gamma-tool")],
        skillsRoot,
        claudeCommandsDir: commandsDir,
        generateSlashStubs: true,
      });
      expect(existsSync(join(commandsDir, "alpha-tool.md"))).toBe(false);
      expect(existsSync(join(commandsDir, "beta-tool.md"))).toBe(true);
      expect(existsSync(join(commandsDir, "gamma-tool.md"))).toBe(true);
      expect(existsSync(customCmd)).toBe(true);

      // 2. Toggle generateSlashStubs off -> all Ramulus stubs pruned even on restage, custom preserved.
      await stageSkillsWithRouter({
        executor: "claude",
        skills: [makeSkill("beta-tool"), makeSkill("gamma-tool")],
        skillsRoot,
        claudeCommandsDir: commandsDir,
        generateSlashStubs: false,
      });
      expect(existsSync(join(commandsDir, "beta-tool.md"))).toBe(false);
      expect(existsSync(join(commandsDir, "gamma-tool.md"))).toBe(false);
      expect(existsSync(customCmd)).toBe(true);

      // 3. Re-enable stubs, then simulate skillRouter.enabled = false via cleanupClaudeCommandStubs().
      await stageSkillsWithRouter({
        executor: "claude",
        skills: [makeSkill("delta-tool")],
        skillsRoot,
        claudeCommandsDir: commandsDir,
        generateSlashStubs: true,
      });
      expect(existsSync(join(commandsDir, "delta-tool.md"))).toBe(true);
      await cleanupClaudeCommandStubs(commandsDir);
      expect(existsSync(join(commandsDir, "delta-tool.md"))).toBe(false);
      expect(existsSync(customCmd)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
