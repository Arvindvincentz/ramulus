import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { distributionNotices } from "../distribution-notices.mjs";
import { checkWeb, webDigest } from "../release.mjs";

// Notes live outside the static tree. Accumulating several commits before a release must
// neither cause a worker update by itself nor discard an earlier important notice.
export function webNotes(root) {
  // Git omits this directory when the last shipped note has been retired.
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort()
    .map((name) => {
      if (!/^[a-z0-9][a-z0-9-]{0,79}\.json$/.test(name) || !lstatSync(join(root, name)).isFile())
        throw Error("Unexpected Web note file");
      const note = JSON.parse(readFileSync(join(root, name), "utf8"));
      if (
        !["quiet", "feature", "important"].includes(note.level) ||
        Object.keys(note).some((key) => !["level", "en", "zh-CN"].includes(key)) ||
        [note.en, note["zh-CN"]].some(
          (s) => typeof s !== "string" || !s.trim() || s !== s.trim() || /[\r\n]/.test(s) || s.length > 160,
        )
      )
        throw Error(`Invalid bilingual Web note in ${name}`);
      return { id: name.slice(0, -5), ...note };
    });
}

export function stageWeb(dir, root, notes, identity) {
  if (
    !/^[0-9a-f]{40}$/.test(identity.revision) ||
    !/^[1-9]\d*$/.test(identity.run) ||
    !/^[1-9]\d*$/.test(identity.attempt)
  )
    throw Error("Expected the source revision, workflow run and attempt");
  // Artifact upload excludes hidden paths. Reject them here, along with private
  // hosting controls, before computing a digest that cannot survive transfer.
  const paths = readdirSync(root, { recursive: true });
  if (paths.some((path) => /(^|[\\/])\.|^_(headers|redirects|worker\.js|routes\.json)([\\/]|$)/.test(path)))
    throw Error("Web artifacts cannot supply hidden files or hosting policy");
  const digest = webDigest(root);
  const build = checkWeb(root, "");
  const worker = JSON.parse(/^const build = (\{.*\});$/m.exec(readFileSync(join(root, "sw.js"), "utf8"))[1]);
  if (!worker.remote || worker.release.important || worker.release.summary || !/^[0-9a-f]{20}$/.test(build))
    throw Error("Expected a remote Web bundle without a release stamp");
  distributionNotices("web", root, true);
  const receipt = { schema: 1, ...identity, build, digest, notes: webNotes(notes) };
  mkdirSync(dir);
  cpSync(root, join(dir, "web"), { recursive: true });
  if (webDigest(join(dir, "web")) !== digest) throw Error("Web build changed while staging");
  writeFileSync(join(dir, "web-candidate.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

if (import.meta.main) {
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const { GITHUB_SHA, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  if (revision !== GITHUB_SHA) throw Error("Web checkout differs from the selected workflow revision");
  const { digest, build } = stageWeb(resolve(process.argv[2]), resolve("apps/web/dist"), resolve("apps/web/changes"), {
    revision,
    run,
    attempt,
  });
  console.log({ revision, run, attempt, digest, build });
}
