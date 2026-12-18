// Bounded feedback only. Keep the legacy verify:* runners available for explicit reproduction.
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { workingChanges } from "./ci/dev-plan.mjs";
import { reserve } from "./ci/local-budget.mjs";
import { planLocalVerification } from "./ci/verify-plan.mjs";

const { values } = parseArgs({
  options: { test: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" } },
});
if (values.help) {
  console.log(
    "pnpm verify:local [--test packages/<package>/src/<file>.test.ts] [--json]\nChecks working tree bytes, including staged and untracked files. Review the index separately.",
  );
  process.exit(0);
}
const start = Date.now();
const require = createRequire(import.meta.url);
const files = workingChanges();
const base = "HEAD";
const { biomeFiles } = planLocalVerification({
  mode: "fast",
  changedFiles: files,
  existingFiles: files.filter((f) => statSync(f, { throwIfNoEntry: false })?.isFile()),
});
const selected = biomeFiles.slice(0, 80);

execFileSync("git", ["diff", "--check", base, "--"], { stdio: "inherit" });
if (selected.length)
  execFileSync(
    process.execPath,
    [
      require.resolve("@biomejs/biome/bin/biome"),
      "check",
      "--config-path=biome.fast.json",
      "--error-on-warnings",
      "--no-errors-on-unmatched",
      ...selected.map((f) => `./${f}`),
    ],
    { stdio: values.json ? ["ignore", "ignore", "inherit"] : "inherit", timeout: 15000 },
  );
if (values.test) {
  const m = /^((?:apps|packages)\/[\w-]+)\/(src\/[\w./-]+\.test\.tsx?)$/.exec(values.test);
  if (!m || values.test.includes("..") || !statSync(values.test).isFile())
    throw new Error("Select one exact workspace test file");
  await reserve("focused test");
  execFileSync(
    process.execPath,
    [join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"), "run", "--maxWorkers=1", m[2]],
    {
      cwd: m[1],
      stdio: values.json ? ["ignore", "ignore", "inherit"] : "inherit",
      timeout: 60000,
    },
  );
}
const result = {
  base,
  files: files.length,
  biomeInputs: selected.length,
  deferredFiles: biomeFiles.slice(selected.length),
  test: values.test ?? "unrun",
  elapsedMs: Date.now() - start,
};
console.log(
  values.json
    ? JSON.stringify(result)
    : `Local feedback only. ${JSON.stringify(result)}\nUse pnpm verify:remote plan for remaining CI coverage.`,
);
