import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface WorkspacePackage {
  dir: string;
  name: string;
  deps: Map<string, string>;
  workspaceDeps: string[];
}

const CLIENT_SIDE_PACKAGES = new Set([
  "@ramulus/client",
  "@ramulus/workbench-ui",
  "@ramulus/cli",
  "@ramulus/desktop",
  "@ramulus/mobile",
  "@ramulus/web",
]);

const HOST_ONLY_PACKAGES = new Set(["@ramulus/host", "@ramulus/engine", "@ramulus/agents", "@ramulus/mcp-client"]);

const UI_SHELL_PACKAGES = new Set(["@ramulus/workbench-ui", "@ramulus/desktop", "@ramulus/mobile", "@ramulus/web"]);

const HOST_APP_RUNTIME_IMPORT_BASELINE = new Set([
  "apps/host/src/application/agents/runtime.ts -> ../../storage/tool-outputs.ts",
  "apps/host/src/application/commands.ts -> ../storage/attachments.ts",
  "apps/host/src/application/companion/dispatcher.ts -> ../../storage/tool-outputs.ts",
  "apps/host/src/application/companion/http-routes.ts -> ../../storage/attachments.ts",
  "apps/host/src/application/scheduling/scheduler.ts -> ../../storage/attachments.ts",
  "apps/host/src/application/worktree.ts -> ../workspace/directory.ts",
  "apps/host/src/application/worktree.ts -> ../workspace/worktree.ts",
]);

function readCatalogKeys(): Set<string> {
  const raw = readFileSync(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8");
  const keys = new Set<string>();
  let inCatalog = false;
  for (const line of raw.split("\n")) {
    if (/^catalog:\s*$/.test(line)) {
      inCatalog = true;
      continue;
    }
    if (inCatalog && /^\S/.test(line) && !line.startsWith("#")) {
      inCatalog = false;
    }
    if (!inCatalog) continue;
    const match = /^\s+['"]?([^'":\s]+)['"]?\s*:/.exec(line);
    if (match?.[1]) keys.add(match[1]);
  }
  return keys;
}

function loadWorkspacePackages(): WorkspacePackage[] {
  const pkgs: WorkspacePackage[] = [];
  for (const group of ["apps", "packages"]) {
    const groupDir = join(REPO_ROOT, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = join(groupDir, entry.name, "package.json");
      if (!existsSync(pkgPath)) continue;
      const json = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      const deps = new Map<string, string>();
      const workspaceDeps: string[] = [];
      for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
        for (const [dep, ver] of Object.entries(json[field] ?? {})) {
          deps.set(dep, ver);
          if (dep.startsWith("@ramulus/")) workspaceDeps.push(dep);
        }
      }
      pkgs.push({
        dir: `${group}/${entry.name}`,
        name: json.name ?? `${group}/${entry.name}`,
        deps,
        workspaceDeps: [...new Set(workspaceDeps)].sort(),
      });
    }
  }
  return pkgs.sort((a, b) => a.dir.localeCompare(b.dir));
}

function detectCycles(pkgs: readonly WorkspacePackage[]): string[][] {
  const byName = new Map(pkgs.map((p) => [p.name, p]));
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const visit = (name: string) => {
    state.set(name, "visiting");
    stack.push(name);
    const pkg = byName.get(name);
    for (const dep of pkg?.workspaceDeps ?? []) {
      const depState = state.get(dep);
      if (depState === "visiting") {
        const idx = stack.indexOf(dep);
        cycles.push([...stack.slice(idx), dep]);
      } else if (!depState && byName.has(dep)) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(name, "visited");
  };

  for (const pkg of pkgs) {
    if (!state.has(pkg.name)) visit(pkg.name);
  }
  return cycles;
}

function collectFiles(dir: string, suffix: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) out.push(full);
  }
  return out.sort();
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, "");
}

function checkHostApplicationLayering(): { violations: string[]; removableBaseline: string[] } {
  const appDir = join(REPO_ROOT, "apps/host/src/application");
  const files = collectFiles(appDir, ".ts").filter((f) => !f.endsWith(".test.ts"));
  const importRe = /\bimport\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  const current = new Set<string>();

  for (const file of files) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
    const clean = stripComments(readFileSync(file, "utf8"));
    for (const match of clean.matchAll(importRe)) {
      const clause = (match[1] ?? "").trim();
      const spec = match[2] ?? "";
      if (!/^(\.\.\/)+(storage|workspace|server)(\/|\.|$)/.test(spec)) continue;
      if (/^type\b/.test(clause)) continue;
      const named = /^\{([\s\S]*)\}$/.exec(clause);
      if (named?.[1]) {
        const items = named[1]
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) continue;
      }
      current.add(`${rel} -> ${spec}`);
    }
  }

  const violations = [...current].filter((entry) => !HOST_APP_RUNTIME_IMPORT_BASELINE.has(entry)).sort();
  const removableBaseline = [...HOST_APP_RUNTIME_IMPORT_BASELINE].filter((entry) => !current.has(entry)).sort();
  return { violations, removableBaseline };
}

function main(): void {
  const errors: string[] = [];
  const notices: string[] = [];
  const catalogKeys = readCatalogKeys();
  const pkgs = loadWorkspacePackages();

  // 1. Dependency protocol & catalog compliance across root + workspace packages.
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  for (const field of ["dependencies", "devDependencies"] as const) {
    for (const [dep, ver] of Object.entries(rootPkg[field] ?? {})) {
      if (ver !== "catalog:") {
        errors.push(`root package.json ${field}.${dep} must use "catalog:" (found "${ver}")`);
      } else if (!catalogKeys.has(dep)) {
        errors.push(`root package.json ${field}.${dep} references "catalog:" but is missing from pnpm-workspace.yaml`);
      }
    }
  }

  for (const pkg of pkgs) {
    for (const [dep, ver] of pkg.deps) {
      if (dep.startsWith("@ramulus/")) {
        if (ver !== "workspace:*") {
          errors.push(`${pkg.dir}/package.json: internal dep ${dep} must use "workspace:*" (found "${ver}")`);
        }
      } else if (ver !== "catalog:") {
        errors.push(`${pkg.dir}/package.json: external dep ${dep} must use "catalog:" (found "${ver}")`);
      } else if (!catalogKeys.has(dep)) {
        errors.push(`${pkg.dir}/package.json: external dep ${dep} is missing from pnpm-workspace.yaml catalog`);
      }
    }
  }

  // 2. Acyclic workspace dependency graph.
  for (const cycle of detectCycles(pkgs)) {
    errors.push(`Workspace package dependency cycle detected: ${cycle.join(" -> ")}`);
  }

  // 3. Cross-package layering rules (docs/en/architecture/layering.md).
  for (const pkg of pkgs) {
    if (pkg.name === "@ramulus/core" && pkg.workspaceDeps.length > 0) {
      errors.push(`@ramulus/core cannot depend on other workspace packages: ${pkg.workspaceDeps.join(", ")}`);
    }
    if (pkg.name === "@ramulus/client") {
      const forbidden = pkg.workspaceDeps.filter((d) => d !== "@ramulus/core" && d !== "@ramulus/relay-transport");
      if (forbidden.length > 0) {
        errors.push(
          `@ramulus/client may only depend on @ramulus/core and @ramulus/relay-transport: ${forbidden.join(", ")}`,
        );
      }
    }
    if (CLIENT_SIDE_PACKAGES.has(pkg.name)) {
      const forbidden = pkg.workspaceDeps.filter((d) => HOST_ONLY_PACKAGES.has(d));
      if (forbidden.length > 0) {
        errors.push(`Client-side package ${pkg.name} cannot depend on Host-only packages: ${forbidden.join(", ")}`);
      }
    }
    if (pkg.name === "@ramulus/host") {
      const forbidden = pkg.workspaceDeps.filter((d) => UI_SHELL_PACKAGES.has(d));
      if (forbidden.length > 0) {
        errors.push(`@ramulus/host cannot depend on UI/shell packages: ${forbidden.join(", ")}`);
      }
    }
  }

  // 4. Host internal layering ratchet (`apps/host/src/application/`).
  const hostCheck = checkHostApplicationLayering();
  for (const leak of hostCheck.violations) {
    errors.push(`New Host application -> infrastructure runtime import: ${leak} (use an application port instead)`);
  }
  if (hostCheck.removableBaseline.length > 0) {
    notices.push(
      `Host application baseline can be tightened — remove resolved entries from scripts/check-architecture.ts:\n  - ${hostCheck.removableBaseline.join("\n  - ")}`,
    );
  }

  for (const note of notices) {
    console.log(`[arch-check] TIP: ${note}`);
  }

  if (errors.length > 0) {
    console.error(`[arch-check] FAIL (${errors.length} violation${errors.length === 1 ? "" : "s"}):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `[arch-check] PASS (${pkgs.length} workspace packages, ${catalogKeys.size} catalog pins, 0 boundary violations).`,
  );
}

main();
