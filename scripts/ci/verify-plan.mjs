// Pure planner for local tiered verification (`scripts/verify.ts`).
// Separates fast edit-loop (`--fast`), optional offline (`--changed`), and full workspace (`verify`)
// checks, and automatically selects matching side-checks (docs i18n, CI/release contract tests,
// license audits, and scoped Rust crates) from the changed file set.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { developerDocs } from "./plan.mjs";

const BIOME_EXT_RE = /\.(?:[cm]?[jt]sx?|css|json|jsonc|grit)$/i;
const DOCS_I18N_RE =
  /^(docs\/|(?:README|ARCHITECTURE|DESIGN)(?:\.zh-CN)?\.md$|(?:apps|packages|scripts)\/[^/]+\/README(?:\.zh-CN)?\.md$|packages\/i18n\/src\/docs-i18n\.test\.ts$)/;
const CI_SCRIPT_RE =
  /^(\.github\/(workflows\/|actions\/|rulesets\/|dependabot\.yml$)|scripts\/(ci\/|release|distribution-notices|license-policy|npm\/|verify\.ts$|verify-[\w-]+\.mjs$|accept-visual\.mjs$|computer-test\.mjs$|doctor-dev\.mjs$))/;
const LICENSE_RE =
  /^(package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|THIRD_PARTY_NOTICES\.md$|(?:apps|packages)\/[^/]+\/package\.json$|scripts\/(check-licenses\.ts$|license-policy\.|integration-icons\.|distribution-notices\.))/;
const ARCH_RE =
  /^(package\.json$|pnpm-workspace\.yaml$|(?:apps|packages)\/[^/]+\/package\.json$|apps\/host\/src\/application\/|scripts\/check-architecture\.ts$)/;
const GLOBAL_CHECK_CONFIG_RE = /^(biome\.json$|biome\.fast\.json$|knip\.json$|tsconfig\.json$|lint\/)/;
const WORKSPACE_RE = /^(apps|packages)\/([^/]+)\/(.+)$/;
const SOURCE_CODE_RE = /\.(?:[cm]?[jt]sx?|css)$/i;
const TEST_FILE_RE = /(?:^|\/)[^/]+\.test\.[cm]?[jt]sx?$/;

function findSiblingTestFiles(pkgDir, relPath, root) {
  const stem = relPath.replace(/\.[cm]?[jt]sx?$/i, "");
  if (stem === relPath) return [];
  const matches = [];
  for (const ext of [".test.ts", ".test.tsx", ".test.mts", ".test.js", ".test.mjs"]) {
    const candidateRel = `${stem}${ext}`;
    if (existsSync(join(root, pkgDir, candidateRel))) {
      matches.push(candidateRel);
    }
  }
  return matches;
}

export function loadWorkspacePackages(root = process.cwd()) {
  const byDir = new Map();
  for (const group of ["apps", "packages"]) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = join(groupDir, entry.name, "package.json");
      if (!existsSync(pkgPath)) continue;
      const manifest = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof manifest.name !== "string") continue;
      const dir = `${group}/${entry.name}`;
      byDir.set(dir, {
        dir,
        name: manifest.name,
        hasTypecheck: Boolean(manifest.scripts?.typecheck),
        hasTest: Boolean(manifest.scripts?.test),
      });
    }
  }
  return byDir;
}

export function planLocalVerification({
  mode,
  changedFiles = [],
  existingFiles = null,
  deletedFiles = [],
  baseCommit = null,
  direct = false,
  fullCheck = false,
  withDeadcode = false,
  noRust = false,
  packagesByDir = new Map(),
  root = process.cwd(),
}) {
  const normalized = [...new Set(changedFiles.map((f) => String(f).replaceAll("\\", "/")).filter(Boolean))].sort();
  const existingSet = existingFiles
    ? new Set(existingFiles.map((f) => String(f).replaceAll("\\", "/")))
    : new Set(normalized);
  const deleted = [...new Set(deletedFiles.map((f) => String(f).replaceAll("\\", "/")).filter(Boolean))].sort();

  const biomeFiles = normalized.filter(
    (f) =>
      existingSet.has(f) &&
      BIOME_EXT_RE.test(f) &&
      !f.startsWith("builtins/") &&
      !f.startsWith("native/computer/crates/"),
  );
  const touchedDocs = normalized.some((f) => developerDocs.test(f) || DOCS_I18N_RE.test(f));
  const touchedCiScripts = normalized.some((f) => CI_SCRIPT_RE.test(f));
  const touchedLicenses = normalized.some((f) => LICENSE_RE.test(f));
  const touchedArch = normalized.some((f) => ARCH_RE.test(f));
  const touchedGlobalConfig = normalized.some((f) => GLOBAL_CHECK_CONFIG_RE.test(f));
  const touchedRust = normalized.some((f) => f.startsWith("native/computer/") && !developerDocs.test(f));
  const touchedManifests = normalized.some((f) => /(?:^|\/)package\.json$|^pnpm-workspace\.yaml$|^knip\.json$/.test(f));

  const directPackages = new Map();
  for (const file of normalized) {
    const match = WORKSPACE_RE.exec(file);
    if (!match || /^README(?:\.zh-CN)?\.md$/.test(match[3])) continue;
    const dir = `${match[1]}/${match[2]}`;
    const rel = match[3];
    const pkg = packagesByDir.get(dir);
    if (!pkg) continue;
    let entry = directPackages.get(pkg.name);
    if (!entry) {
      entry = { ...pkg, files: [], relatedInputs: [], testFiles: [] };
      directPackages.set(pkg.name, entry);
    }
    entry.files.push(rel);
    if (existingSet.has(file)) {
      if (TEST_FILE_RE.test(rel)) {
        entry.testFiles.push(rel);
      } else if (SOURCE_CODE_RE.test(rel)) {
        // In fast edit-loop mode, prefer co-located sibling tests (`foo.ts` -> `foo.test.ts(x)`)
        // to avoid barrel re-exports pulling 100+ unrelated tests via `vitest related`.
        const siblings = findSiblingTestFiles(dir, rel, root);
        if (siblings.length > 0) {
          for (const s of siblings) {
            if (!entry.testFiles.includes(s)) entry.testFiles.push(s);
          }
        } else {
          entry.relatedInputs.push(rel);
        }
      }
    }
  }

  const packages = [...directPackages.values()].sort((a, b) => a.name.localeCompare(b.name));
  const runFullRootCheck = mode === "full" || fullCheck || (mode === "changed" && touchedGlobalConfig);
  const runDeadcode =
    !runFullRootCheck && mode === "changed" && (withDeadcode || touchedManifests || deleted.length > 0);
  const runArch = !runFullRootCheck && (mode === "changed" || touchedArch);
  const runFastBiome = !runFullRootCheck && biomeFiles.length > 0;

  return {
    mode,
    baseCommit,
    direct: mode === "fast" ? true : direct,
    changedFileCount: normalized.length,
    biomeFiles,
    packages,
    checks: {
      fullRootCheck: runFullRootCheck,
      fastBiome: runFastBiome,
      arch: runArch,
      deadcode: runDeadcode,
      docsI18n: mode !== "full" && touchedDocs,
      ciContracts: mode !== "full" && touchedCiScripts,
      licenses: mode !== "full" && touchedLicenses,
      rust: mode !== "full" && !noRust && touchedRust,
    },
    deferredToCi:
      mode === "full" || runFullRootCheck
        ? []
        : [
            "full type-aware Biome (nursery/noFloatingPromises, nursery/useExhaustiveSwitchCases)",
            ...(!runDeadcode ? ["cross-file Knip dead-code audit (`pnpm lint:deadcode`)"] : []),
            ...(mode === "fast" || direct ? ["transitive dependent packages & cross-platform CI matrix"] : []),
          ],
  };
}
