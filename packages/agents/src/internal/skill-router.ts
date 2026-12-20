// Ramulus Skill Routers:
// - System router (`ramulus-env`): always-on, zero-install router folding all built-in Ramulus skills
//   under `ramulus-env/.skills/<name>` with ZERO slash/picker stubs (constant O(1) prompt overhead).
// - User router (`ramulus-skills`): opt-in router folding N user Library skills into a single index skill
//   while optionally generating `disable-model-invocation: true` slash/picker stubs for Claude Code,
//   Codex, Pi, and DeepSeek Harness.
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LibrarySkill } from "@ramulus/core";

const MAX_ROUTER_DESC_BYTES = 1024;
export const SKILL_ROUTER_NAME = "ramulus-skills";
export const SYSTEM_SKILL_ROUTER_NAME = "ramulus-env";
const STAGE_STAMP_FILE = ".ramulus-stage.json";

async function writeOwned(path: string, text: string, ensureDir = true): Promise<void> {
  if (ensureDir) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, text, { flag: "wx", mode: 0o600 });
    await rename(staging, path);
  } catch (error) {
    await unlink(staging).catch(() => undefined);
    throw error;
  }
}

function hashStageInputs(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

async function readStageStamp(stampPath: string): Promise<string | null> {
  try {
    const raw = await readFile(stampPath, "utf8");
    const parsed = JSON.parse(raw) as { digest?: unknown };
    return typeof parsed.digest === "string" ? parsed.digest : null;
  } catch {
    return null;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function isBuiltinSystemSkill(skill: LibrarySkill): boolean {
  return skill.source === "builtin";
}

/** Companion-turn skills stay behind ramulus-env and are never globally auto-discovered. */
export function isCompanionSystemSkill(skill: LibrarySkill): boolean {
  return isBuiltinSystemSkill(skill) && skill.name.startsWith("ramulus-companion-");
}

/** Built-in skills that may be exposed as first-level native Skills to general sessions. */
export function isGeneralBuiltinSkill(skill: LibrarySkill): boolean {
  return isBuiltinSystemSkill(skill) && !isCompanionSystemSkill(skill);
}

export function isSkillRoutable(skill: LibrarySkill): boolean {
  if (skill.name === SKILL_ROUTER_NAME || skill.name === SYSTEM_SKILL_ROUTER_NAME) return false;
  if ((skill.routerPolicy ?? "routed") === "direct") return false;
  if (skill.disableModelInvocation) return false;
  return true;
}

function capUtf8Bytes(text: string, maxBytes: number): string {
  let out = text;
  while (Buffer.byteLength(out, "utf8") > maxBytes) {
    out = out.slice(0, -1);
  }
  return out;
}

function clipWordBoundary(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const slice = normalized.slice(0, maxChars);
  const cut = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf(","), slice.lastIndexOf(";"));
  const clean = cut >= Math.floor(maxChars * 0.55) ? slice.slice(0, cut) : slice;
  return clean.replace(/[,;:.\s-]+$/, "");
}

function buildBoundedRouterDescription(prefix: string, skills: readonly LibrarySkill[], descSliceMax: number): string {
  const names = skills.map((s) => `${s.name} (${clipWordBoundary(s.description, descSliceMax)})`);
  let out = prefix;
  for (const [i, name] of names.entries()) {
    const seg = (i === 0 ? "" : "; ") + name;
    if (Buffer.byteLength(out + seg, "utf8") <= MAX_ROUTER_DESC_BYTES - 24) {
      out += seg;
    } else {
      const remaining = names.length - i;
      const tail = `; and ${remaining} more`;
      if (Buffer.byteLength(out + tail, "utf8") <= MAX_ROUTER_DESC_BYTES) out += tail;
      break;
    }
  }
  return capUtf8Bytes(out, MAX_ROUTER_DESC_BYTES);
}

/** Builds a Codex-safe <= 1024 UTF-8 byte description summarizing all routed user Library skills. */
export function buildSkillRouterDescription(skills: readonly LibrarySkill[]): string {
  const prefix = `Index of ${skills.length} Ramulus Library skills (load on demand): `;
  return buildBoundedRouterDescription(prefix, skills, 64);
}

/** Builds a Codex-safe <= 1024 UTF-8 byte description summarizing Ramulus built-in environment skills. */
export function buildSystemSkillRouterDescription(skills: readonly LibrarySkill[]): string {
  if (skills.length === 0) {
    return "Ramulus environment skills index (built-in capabilities — read SKILL.md on demand)";
  }
  const prefix = `Ramulus environment skills (${skills.length} built-in — read SKILL.md on demand): `;
  return buildBoundedRouterDescription(prefix, skills, 44);
}

export async function writeSkillDir(skillDir: string, skill: LibrarySkill): Promise<void> {
  const frontLines = [
    `name: ${skill.name}`,
    `description: ${JSON.stringify(skill.description)}`,
    ...(skill.disableModelInvocation ? [`disable-model-invocation: true`] : []),
    ...(skill.userInvocable === false ? [`user-invocable: false`] : []),
    ...(skill.argumentHint ? [`argument-hint: ${JSON.stringify(skill.argumentHint)}`] : []),
  ];
  const refs = skill.references ?? {};
  const validRefs = Object.entries(refs).filter(
    ([rel]) => !rel.includes("..") && !rel.startsWith("/") && !rel.startsWith("\\"),
  );
  // Deduplicate directory creation once per skill directory + unique reference subdirectories.
  const dirsToCreate = new Set<string>([skillDir]);
  for (const [rel] of validRefs) {
    dirsToCreate.add(dirname(join(skillDir, "references", rel)));
  }
  await Promise.all([...dirsToCreate].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })));

  await Promise.all([
    writeOwned(join(skillDir, "SKILL.md"), `---\n${frontLines.join("\n")}\n---\n\n${skill.text}\n`, false),
    ...validRefs.map(([rel, body]) => writeOwned(join(skillDir, "references", rel), `${body.trim()}\n`, false)),
    writeOwned(
      join(skillDir, "manifest.json"),
      `${JSON.stringify(
        {
          name: skill.name,
          source: skill.source ?? "library",
          version: skill.version ?? "1.0.0",
          digest: skill.digest ?? null,
          references: Object.keys(refs).sort(),
        },
        null,
        2,
      )}\n`,
      false,
    ),
  ]);
}

export interface StageSystemSkillRouterOptions {
  skills: readonly LibrarySkill[];
  skillsRoot: string;
  /**
   * Optional Host-private directory (e.g. `<dataDir>/library/.system-skill-cache`) where the
   * immutable `.skills/` tree is populated once per content digest and symlinked into each
   * agent's `ramulus-env/.skills`, cutting brand-new Agent cold-start staging from ~60-80 fs writes to 1 symlink.
   */
  sharedCacheRoot?: string | undefined;
}

export interface StageSystemSkillRouterResult {
  routerSkillPath: string;
  routedNames: string[];
}

const sharedSystemCacheInFlight = new Map<string, Promise<string>>();

async function ensureSharedSystemSkillsDir(
  cacheRoot: string,
  contentDigest: string,
  builtins: readonly LibrarySkill[],
): Promise<string> {
  const targetDir = join(cacheRoot, contentDigest);
  const readyMarker = join(targetDir, ".ready");
  if (await fileExists(readyMarker)) return targetDir;

  const existing = sharedSystemCacheInFlight.get(targetDir);
  if (existing) return existing;

  const build = (async () => {
    if (await fileExists(readyMarker)) return targetDir;
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const stagingDir = join(cacheRoot, `.tmp-${contentDigest}-${randomUUID()}`);
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    try {
      await Promise.all(builtins.map((s) => writeSkillDir(join(stagingDir, s.name), s)));
      await writeOwned(join(stagingDir, ".ready"), `${contentDigest}\n`, false);
      try {
        await rename(stagingDir, targetDir);
      } catch (err) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        if (!(await fileExists(readyMarker))) throw err;
      }
      return targetDir;
    } catch (err) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  })();

  sharedSystemCacheInFlight.set(targetDir, build);
  try {
    return await build;
  } finally {
    if (sharedSystemCacheInFlight.get(targetDir) === build) {
      sharedSystemCacheInFlight.delete(targetDir);
    }
  }
}

/**
 * Stages all built-in Ramulus skills under `<skillsRoot>/ramulus-env/.skills/<name>/` and writes
 * a single top-level `<skillsRoot>/ramulus-env/SKILL.md` index with zero slash/picker stubs.
 */
export async function stageSystemSkillRouter(
  options: StageSystemSkillRouterOptions,
): Promise<StageSystemSkillRouterResult | null> {
  const builtins = options.skills.filter(isBuiltinSystemSkill);
  const routerDir = join(options.skillsRoot, SYSTEM_SKILL_ROUTER_NAME);
  if (builtins.length === 0) {
    await rm(routerDir, { recursive: true, force: true });
    return null;
  }

  const routerSkillPath = join(routerDir, "SKILL.md");
  const stampPath = join(routerDir, STAGE_STAMP_FILE);
  const contentDigest = hashStageInputs({
    v: 3,
    builtins: builtins.map((s) => ({
      name: s.name,
      description: s.description,
      digest: s.digest ?? null,
      version: s.version ?? null,
      // Prefer precomputed content digest instead of JSON-stringifying and SHA-256 hashing
      // hundreds of KB of immutable builtin skill text + references on every Agent launch.
      ...(s.digest ? {} : { text: s.text, references: s.references ?? null }),
      disableModelInvocation: s.disableModelInvocation ?? false,
      userInvocable: s.userInvocable ?? true,
      argumentHint: s.argumentHint ?? null,
    })),
  });
  const digest = hashStageInputs({
    v: 5,
    skillsRoot: options.skillsRoot,
    contentDigest,
    sharedCacheRoot: options.sharedCacheRoot ?? null,
  });
  const hiddenSkillsRoot = join(routerDir, ".skills");
  const firstSkillCheck = builtins[0] ? join(hiddenSkillsRoot, builtins[0].name, "SKILL.md") : routerSkillPath;
  if (
    (await readStageStamp(stampPath)) === digest &&
    (await fileExists(routerSkillPath)) &&
    (await fileExists(firstSkillCheck))
  ) {
    return {
      routerSkillPath,
      routedNames: builtins.map((s) => s.name),
    };
  }

  await mkdir(routerDir, { recursive: true, mode: 0o700 });
  await rm(hiddenSkillsRoot, { recursive: true, force: true });

  let linkedShared = false;
  if (options.sharedCacheRoot) {
    try {
      const sharedDir = await ensureSharedSystemSkillsDir(options.sharedCacheRoot, contentDigest, builtins);
      await symlink(sharedDir, hiddenSkillsRoot, "dir");
      linkedShared = true;
    } catch {
      await rm(hiddenSkillsRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (!linkedShared) {
    await mkdir(hiddenSkillsRoot, { recursive: true, mode: 0o700 });
  }

  const desc = buildSystemSkillRouterDescription(builtins);
  const indexLines = builtins.map((s) => {
    const skillPath = join(hiddenSkillsRoot, s.name, "SKILL.md");
    const summary = s.description.replace(/\s+/g, " ").trim();
    const refKeys = Object.keys(s.references ?? {})
      .filter((rel) => !rel.includes("..") && !rel.startsWith("/") && !rel.startsWith("\\"))
      .sort();
    const refLine =
      refKeys.length > 0
        ? `\n  References: ${refKeys.map((rel) => `\`${join(hiddenSkillsRoot, s.name, "references", rel)}\``).join(", ")}`
        : "";
    return `- **${s.name}**: ${summary}\n  Read: \`${skillPath}\`${refLine}`;
  });
  const hasBrowser = builtins.some((s) => s.name === "ramulus-browser");
  const hasComputer = builtins.some((s) => s.name === "ramulus-computer");
  const decisionSteps: string[] = ["1. **Code / files / single-tree git / CLI tests** → use your native tools first."];
  if (hasBrowser) {
    decisionSteps.push(
      `${decisionSteps.length + 1}. **Web pages, local dev servers, DOM \`@eN\` controls, Console/Network/HAR, responsive themes** → **always use \`ramulus-browser\` first** (use \`snapshot\` and \`batch\`; never install Playwright or pixel-click ordinary web pages).`,
    );
  }
  if (builtins.some((s) => s.name === "ramulus-video-studio")) {
    decisionSteps.push(
      `${decisionSteps.length + 1}. **Requested video edits, captions, product tutorials or Studio project exports** → read \`ramulus-video-studio\` for \`computer studio\`. Skip Studio for routine tasks, screenshots and raw capture. Never start recording from an edit request.`,
    );
  }
  if (hasComputer) {
    decisionSteps.push(
      `${decisionSteps.length + 1}. **Native apps, OS dialogs and screen recording** → use \`ramulus-computer\`. Match an existing window in \`targets\` and prefer background input. Never substitute the primary display or move windows without permission.`,
    );
  }
  if (hasBrowser || hasComputer) {
    decisionSteps.push(
      `${decisionSteps.length + 1}. **Logins, 2FA, CAPTCHAs, password prompts, or destructive approvals** → pause and request a human **\`handoff --wait\`**; never bypass security gates.`,
    );
  }
  const decisionTree = ["## Capability Routing Decision Tree", ...decisionSteps].join("\n");
  await Promise.all([
    ...(linkedShared ? [] : builtins.map((s) => writeSkillDir(join(hiddenSkillsRoot, s.name), s))),
    writeOwned(
      routerSkillPath,
      `---\nname: ${SYSTEM_SKILL_ROUTER_NAME}\ndescription: ${JSON.stringify(desc)}\n---\n\n# Ramulus Environment Skills Index\n\n${decisionTree}\n\nChoose the matching guide for this task. Reuse guidance already read in this session. Read a reference only when its condition applies. Keep required checks and approvals.\n\n${indexLines.join("\n")}\n`,
      false,
    ),
  ]);
  await writeOwned(stampPath, `${JSON.stringify({ digest })}\n`, false);

  return {
    routerSkillPath,
    routedNames: builtins.map((s) => s.name),
  };
}

export interface StageSkillRouterOptions {
  executor: string;
  skills: readonly LibrarySkill[];
  skillsRoot: string;
  /** Optional `.claude/commands` directory for Claude Code `/name` stubs. */
  claudeCommandsDir?: string;
  generateSlashStubs?: boolean;
  /** Top-level directory names inside `skillsRoot` to keep intact during stale cleanup (e.g. `ramulus-env`). */
  preserveTopLevel?: ReadonlySet<string>;
}

export interface StageSkillRouterResult {
  routedNames: string[];
  directNames: string[];
  routerSkillPath: string | null;
  stubPaths: string[];
}

function isRamulusClaudeCommandStub(content: string): boolean {
  return (
    content.includes("disable-model-invocation: true") &&
    content.includes(SKILL_ROUTER_NAME) &&
    content.includes("$ARGUMENTS")
  );
}

/**
 * Removes stale Ramulus-managed `.md` command stubs from a Host-owned `.claude/commands` directory.
 * Preserves any entry in `keepFileNames` as well as any non-Ramulus markdown files.
 */
export async function cleanupClaudeCommandStubs(
  claudeCommandsDir: string,
  keepFileNames: ReadonlySet<string> = new Set(),
): Promise<void> {
  const existing = await readdir(claudeCommandsDir).catch(() => [] as string[]);
  const candidates = existing.filter((name) => name.endsWith(".md") && !keepFileNames.has(name));
  if (candidates.length === 0) return;
  await Promise.all(
    candidates.map(async (name) => {
      const full = join(claudeCommandsDir, name);
      const body = await readFile(full, "utf8").catch(() => null);
      if (body !== null && isRamulusClaudeCommandStub(body)) {
        await unlink(full).catch(() => undefined);
      }
    }),
  );
}

export async function stageSkillsWithRouter(options: StageSkillRouterOptions): Promise<StageSkillRouterResult> {
  const { executor, skills, skillsRoot, claudeCommandsDir, generateSlashStubs = true, preserveTopLevel } = options;
  const routed = skills.filter(isSkillRoutable);
  const direct = skills.filter((s) => !isSkillRoutable(s));

  const keepTopLevel = new Set<string>(direct.map((s) => s.name));
  if (routed.length > 0) keepTopLevel.add(SKILL_ROUTER_NAME);
  if (preserveTopLevel) {
    for (const name of preserveTopLevel) keepTopLevel.add(name);
  }

  const supportsSkillStub =
    generateSlashStubs && (executor === "codex" || executor === "pi" || executor === "deepseek-harness");
  const supportsClaudeCommandStub = generateSlashStubs && executor === "claude" && Boolean(claudeCommandsDir);

  if (supportsSkillStub) {
    for (const s of routed) {
      if (s.userInvocable !== false) keepTopLevel.add(s.name);
    }
  }

  const keepClaudeCommands = new Set<string>();
  if (supportsClaudeCommandStub && claudeCommandsDir) {
    for (const s of routed) {
      if (s.userInvocable !== false) keepClaudeCommands.add(`${s.name}.md`);
    }
  }

  // Clean stale skill folders inside Host-owned skillsRoot and stale Ramulus command stubs in parallel
  const existing = await readdir(skillsRoot).catch(() => [] as string[]);
  const stale = existing.filter((name) => !keepTopLevel.has(name));
  await Promise.all([
    ...stale.map((name) => rm(join(skillsRoot, name), { recursive: true, force: true })),
    ...(claudeCommandsDir ? [cleanupClaudeCommandStubs(claudeCommandsDir, keepClaudeCommands)] : []),
  ]);

  const directTask =
    direct.length > 0 ? Promise.all(direct.map((s) => writeSkillDir(join(skillsRoot, s.name), s))) : null;

  const stubPaths: string[] = [];
  if (routed.length === 0) {
    await directTask;
    return { routedNames: [], directNames: direct.map((s) => s.name), routerSkillPath: null, stubPaths };
  }

  // Stage hidden `.skills/<name>` under ramulus-skills so recursive scanners don't double-load them
  const routerDir = join(skillsRoot, SKILL_ROUTER_NAME);
  const hiddenSkillsRoot = join(routerDir, ".skills");
  const routerSkillPath = join(routerDir, "SKILL.md");
  const stampPath = join(routerDir, STAGE_STAMP_FILE);
  const digest = hashStageInputs({
    v: 1,
    executor,
    skillsRoot,
    claudeCommandsDir: claudeCommandsDir ?? null,
    generateSlashStubs,
    routed: routed.map((s) => ({
      name: s.name,
      description: s.description,
      digest: s.digest ?? null,
      version: s.version ?? null,
      text: s.text,
      references: s.references ?? null,
      hasCode: s.hasCode ?? false,
      userInvocable: s.userInvocable ?? true,
      argumentHint: s.argumentHint ?? null,
    })),
  });

  if (supportsSkillStub) {
    for (const s of routed) {
      if (s.userInvocable !== false) stubPaths.push(join(skillsRoot, s.name, "SKILL.md"));
    }
  } else if (supportsClaudeCommandStub && claudeCommandsDir) {
    for (const s of routed) {
      if (s.userInvocable !== false) stubPaths.push(join(claudeCommandsDir, `${s.name}.md`));
    }
  }

  if ((await readStageStamp(stampPath)) === digest && (await fileExists(routerSkillPath))) {
    await directTask;
    return {
      routedNames: routed.map((s) => s.name),
      directNames: direct.map((s) => s.name),
      routerSkillPath,
      stubPaths,
    };
  }

  await rm(hiddenSkillsRoot, { recursive: true, force: true });
  await mkdir(hiddenSkillsRoot, { recursive: true, mode: 0o700 });

  const desc = buildSkillRouterDescription(routed);
  const indexLines = routed.map((s) => {
    const skillPath = join(hiddenSkillsRoot, s.name, "SKILL.md");
    const codeLine = s.hasCode ? `\n  With code: \`skills.${s.name}(args)\` in \`run_code\`` : "";
    return `- **${s.name}**: ${s.description.replace(/\s+/g, " ").trim()}\n  Read: \`${skillPath}\`${codeLine}`;
  });

  const stubTasks: Promise<void>[] = [];
  if (supportsSkillStub) {
    for (const s of routed) {
      if (s.userInvocable === false) continue;
      const targetMd = join(hiddenSkillsRoot, s.name, "SKILL.md");
      const stubDir = join(skillsRoot, s.name);
      const front = [
        `name: ${s.name}`,
        `description: ${JSON.stringify(s.description)}`,
        `disable-model-invocation: true`,
        ...(s.argumentHint ? [`argument-hint: ${JSON.stringify(s.argumentHint)}`] : []),
      ].join("\n");
      const stubMd = join(stubDir, "SKILL.md");
      stubTasks.push(
        writeOwned(stubMd, `---\n${front}\n---\n\nRead and follow the full skill instructions at \`${targetMd}\`.\n`),
      );
      if (executor === "codex") {
        stubTasks.push(
          writeOwned(join(stubDir, "agents", "openai.yaml"), `policy:\n  allow_implicit_invocation: false\n`),
        );
      }
    }
  } else if (supportsClaudeCommandStub && claudeCommandsDir) {
    await mkdir(claudeCommandsDir, { recursive: true, mode: 0o700 });
    for (const s of routed) {
      if (s.userInvocable === false) continue;
      const targetMd = join(hiddenSkillsRoot, s.name, "SKILL.md");
      const cmdPath = join(claudeCommandsDir, `${s.name}.md`);
      const front = [
        `description: ${JSON.stringify(s.description)}`,
        `disable-model-invocation: true`,
        ...(s.argumentHint ? [`argument-hint: ${JSON.stringify(s.argumentHint)}`] : []),
      ].join("\n");
      stubTasks.push(
        writeOwned(
          cmdPath,
          `---\n${front}\n---\n\nRead \`${targetMd}\` and follow its instructions with arguments: $ARGUMENTS\n`,
          false,
        ),
      );
    }
  }

  await Promise.all([
    ...(directTask ? [directTask] : []),
    ...routed.map((s) => writeSkillDir(join(hiddenSkillsRoot, s.name), s)),
    writeOwned(
      routerSkillPath,
      `---\nname: ${SKILL_ROUTER_NAME}\ndescription: ${JSON.stringify(desc)}\n---\n\n# Ramulus Library Skills Index\n\nWhen a task matches one of the skills below, read its \`SKILL.md\` (and any referenced files in its \`references/\` directory) and follow it:\n\n${indexLines.join("\n")}\n`,
      false,
    ),
    ...stubTasks,
  ]);
  await writeOwned(stampPath, `${JSON.stringify({ digest })}\n`, false);

  return {
    routedNames: routed.map((s) => s.name),
    directNames: direct.map((s) => s.name),
    routerSkillPath,
    stubPaths,
  };
}
