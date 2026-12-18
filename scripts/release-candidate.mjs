import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { isReleaseBranch, verifyReleaseCI } from "./ci/release.mjs";
import { releaseSummary, releaseVersion, selectVersion } from "./release-version.mjs";

export const repository = "ramulus-ai/ramulus";
export const git = (...args) => execFileSync("git", args, { encoding: "utf8", timeout: 60_000 }).trim();
export function api(path, body, method = "POST") {
  const args = ["api", "--hostname", "github.com", `repos/${repository}/${path}`];
  if (body) args.push("--method", method, "--input", "-");
  return JSON.parse(
    execFileSync("gh", args, {
      input: JSON.stringify(body),
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
      timeout: 60_000,
    }),
  );
}

/** Verify that `sha` passed CI on a protected release branch (`main` or `release/*`). */
export function verifySource(sha, branch = "main", request = api) {
  return verifyReleaseCI(sha, request, branch);
}

export function candidate(tags, channel, requested, summary, revision) {
  const selected = selectVersion(tags, channel, requested);
  return { ...selected, revision, summary: releaseSummary(summary) || `Ramulus ${selected.tag}` };
}

export function changeNotes({ revision, previous, summary }) {
  if (previous) releaseVersion(previous);
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid candidate SHA");
  const range = previous ? `${previous}..${revision}` : revision;
  const log = git("log", "--no-merges", "-50", "--format=%h %s", range, "--");
  const link = previous ? `compare/${previous}...${revision}` : `commits/${revision}`;
  // Render commit subjects as text, without mentions, HTML or workflow commands.
  const lines = log.split("\n").map((line) => `    ${line.slice(0, 220)}`);
  return [
    "## Summary",
    "",
    `    ${summary}`,
    "",
    "## Changes",
    "",
    ...lines,
    "",
    `[Full history](https://github.com/${repository}/${link})`,
    "",
    `Source commit \`${revision}\``,
  ].join("\n");
}

/**
 * Format clean, human-first GitHub Release notes for both stable and beta releases:
 * direct installer download table on top, explicit macOS signing + Windows first-launch
 * instructions, commit changelog, and a collapsed guide explaining auto-updater/runtime files.
 */
export function formatReleaseNotes({
  version,
  tag,
  channel,
  scope = "full",
  revision,
  previous = "",
  summary = "",
  signing = { mac: true, win: false },
  changes = null,
}) {
  const baseUrl = `https://github.com/${repository}/releases/download/${tag}`;
  const isBeta = channel === "beta";
  const npxCmd = isBeta ? "npx --yes --ignore-scripts ramulus-ai@beta" : "npx --yes --ignore-scripts ramulus-ai";
  const ps1Url = isBeta
    ? "https://releases.ramulus.dev/install.ps1?channel=beta"
    : "https://releases.ramulus.dev/install.ps1";
  const updaterPrefix = isBeta ? "beta" : "latest";

  const sections = [];
  if (isBeta) {
    sections.push(
      `> **Beta pre-release (\`${tag}\`)** — ${signing.mac ? "macOS apps are formally signed with Apple Developer ID and notarized by Apple." : "Preview build."}`,
      "",
    );
  }

  sections.push("## Downloads", "");
  if (scope === "host-npm") {
    sections.push(
      `This patch updates the **Host + CLI + SDK**. For a new installation, [download Ramulus Desktop](https://ramulus.dev/download/${isBeta ? "beta/" : ""}).`,
      "",
      "| Target | Install / Download |",
      "| --- | --- |",
      `| **CLI & Local Host (Node 24+)** | \`${npxCmd}\` |`,
      `| **Portable Linux Server (x64, bundled Node 24)** | [\`ramulus-ai-host-linux-x64-gnu-${version}.tar.gz\`](${baseUrl}/ramulus-ai-host-linux-x64-gnu-${version}.tar.gz) |`,
      `| **Portable Linux Server (arm64, bundled Node 24)** | [\`ramulus-ai-host-linux-arm64-gnu-${version}.tar.gz\`](${baseUrl}/ramulus-ai-host-linux-arm64-gnu-${version}.tar.gz) |`,
      `| **Checksums** | [\`SHA256SUMS\`](${baseUrl}/SHA256SUMS) · [\`channels.json\`](${baseUrl}/channels.json) |`,
    );
  } else {
    sections.push(
      "| Platform | Recommended Download / Command | Notes |",
      "| --- | --- | --- |",
      `| **macOS (Apple Silicon)** | [\`Ramulus-${version}-mac-arm64.dmg\`](${baseUrl}/Ramulus-${version}-mac-arm64.dmg) | ${signing.mac ? "Signed & notarized" : "Unsigned"} |`,
      `| **macOS (Intel)** | [\`Ramulus-${version}-mac-x64.dmg\`](${baseUrl}/Ramulus-${version}-mac-x64.dmg) | ${signing.mac ? "Signed & notarized" : "Unsigned"} |`,
      `| **Windows (x64)** | [\`Ramulus-${version}-win-x64.exe\`](${baseUrl}/Ramulus-${version}-win-x64.exe) | ${signing.win ? "Authenticode signed" : "Per-user installer (no UAC); see below"} |`,
      `| **Linux (x64 AppImage)** | [\`Ramulus-${version}-linux-x86_64.AppImage\`](${baseUrl}/Ramulus-${version}-linux-x86_64.AppImage) | Universal portable desktop |`,
      `| **Linux (Debian / Ubuntu)** | [\`Ramulus-${version}-linux-amd64.deb\`](${baseUrl}/Ramulus-${version}-linux-amd64.deb) | \`sudo apt install ./...\` |`,
      `| **Linux (Fedora / RHEL)** | [\`Ramulus-${version}-linux-x86_64.rpm\`](${baseUrl}/Ramulus-${version}-linux-x86_64.rpm) | \`sudo dnf install ./...\` |`,
      `| **CLI & Browser Workbench** | \`${npxCmd}\` | Requires Node 24.22.2+ |`,
      `| **Headless Linux Server** | [x64 \`.tar.gz\`](${baseUrl}/ramulus-ai-host-linux-x64-gnu-${version}.tar.gz) · [arm64 \`.tar.gz\`](${baseUrl}/ramulus-ai-host-linux-arm64-gnu-${version}.tar.gz) | Self-contained (bundled Node 24) |`,
    );
  }

  sections.push("", "## Code signing & first launch", "");
  if (scope === "host-npm") {
    sections.push(
      "- All 5 npm packages (`ramulus-ai`, `@ramulus-ai/sdk`, `@ramulus-ai/relay`, `@ramulus-ai/plugin-sdk`, `@ramulus-ai/create-plugin`) are published via GitHub Actions OIDC with npm provenance.",
      `- Native Host bundles are verified against pinned SHA-256 digests in [\`SHA256SUMS\`](${baseUrl}/SHA256SUMS) and GitHub SLSA build provenance attestations.`,
    );
  } else {
    sections.push(
      `- **macOS (${isBeta ? "beta" : "stable"}):** ${
        signing.mac
          ? "Formally signed with Apple Developer ID and notarized + stapled by Apple (both `.dmg` and `.app`). Opens cleanly without Gatekeeper warnings."
          : "Unsigned build."
      }`,
      signing.win
        ? "- **Windows:** Authenticode signed installer and application binary."
        : [
            "- **Windows (unsigned by design):** The Windows `.exe` installer does not yet carry a paid Authenticode certificate, so browser downloads may trigger a one-time Microsoft SmartScreen notice:",
            `  - **Recommended (verified, no browser SmartScreen prompt):** Run in PowerShell — downloads \`Ramulus-${version}-win-x64.exe\`, verifies its exact SHA-256 hash against \`channels.json\`, and launches the per-user installer (no administrator UAC required):`,
            "    ```powershell",
            `    irm '${ps1Url}' | iex`,
            "    ```",
            `  - **Or via Node 24 CLI:** \`${npxCmd} app\` (downloads with SHA-256 verification) or \`${npxCmd}\` (runs the browser Workbench directly with no \`.exe\` installer).`,
            "  - **Direct browser `.exe` download:** Click **More info → Run anyway** on the one-time SmartScreen dialog (optionally verify with `Get-FileHash` against [`SHA256SUMS`](" +
              `${baseUrl}/SHA256SUMS` +
              ")). Installs per-user into `%LOCALAPPDATA%\\Programs\\Ramulus` (no admin UAC), and all future in-app auto-updates install silently.",
          ].join("\n"),
    );
  }

  const notesBody = changes ?? changeNotes({ revision, previous, summary });
  sections.push("", notesBody);

  sections.push(
    "",
    "<details>",
    "<summary>Why are there <code>.zip</code>, <code>.blockmap</code>, <code>.tgz</code>, and <code>.yml</code> files in Assets?</summary>",
    "",
    "GitHub lists every release file together under **Assets**. Most users only need the direct installer in the table above; the remaining files are machine-consumed internals:",
    "",
    "| File pattern | Consumer & purpose |",
    "| --- | --- |",
    ...(scope !== "host-npm"
      ? [
          `| \`Ramulus-${version}-mac-*.zip\` + \`.zip.blockmap\` | Required by Squirrel.Mac (\`electron-updater\`) for macOS in-app delta auto-updates (macOS cannot auto-update from \`.dmg\`). |`,
          `| \`Ramulus-${version}-win-x64.exe.blockmap\` | Differential blockmap for small Windows delta auto-updates. |`,
          `| \`${updaterPrefix}.yml\`, \`${updaterPrefix}-mac.yml\`, \`${updaterPrefix}-linux.yml\` | Desktop auto-updater metadata manifests. |`,
          "| `Ramulus-computer-source.tar.gz` | Corresponding LGPL source archive for the Linux Plasma Wayland dependency. |",
        ]
      : [
          "| Earlier Desktop `.zip`, `.exe`, `.AppImage`, `.blockmap` and `.yml` files | Older Desktop clients look for updates on this tag. These files come unchanged from the last full release on this channel. |",
          "| `Ramulus-computer-source.tar.gz` | Matching Linux driver source for the included AppImage. |",
        ]),
    `| \`ramulus-ai-host-<platform>-${version}.tgz\` | Native Host runtime bundles downloaded on demand by \`npx ramulus-ai\` and Desktop Host hot-updates. |`,
    `| \`ramulus-ai-${version}.tgz\` | Launcher package archive carrying verified \`assets.json\` for offline \`ramulus-ai update --install\`. |`,
    "| `channels.json` & `SHA256SUMS` | Unified channel manifest and consolidated SHA-256 checksums for all release artifacts (verified with GitHub SLSA attestations). |",
    "",
    "</details>",
  );

  return sections.join("\n");
}

export function plan(input, summary = "", options = {}) {
  const dispatch = typeof options === "boolean" ? options : Boolean(options.dispatch);
  const scope = (typeof options === "object" && options.scope) || "full";
  if (!["full", "host-npm", "rehearsal"].includes(scope)) throw new Error("Scope must be full, host-npm or rehearsal");
  const revision = git("rev-parse", "HEAD");
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  if (!isReleaseBranch(branch)) throw new Error("Switch to main or a release/* branch before planning a release");
  const urls = git("remote", "get-url", "--push", "--all", "origin").split("\n");
  if (
    urls.length !== 1 ||
    !["https://github.com/", "git@github.com:"].some((prefix) => urls[0].replace(/\.git$/, "") === prefix + repository)
  )
    throw new Error(`Expected one origin push URL for ${repository}`);
  if (git("status", "--porcelain")) throw new Error("Commit or isolate pending changes first");
  const refs = git("ls-remote", "--refs", urls[0], `refs/heads/${branch}`, "refs/tags/v*").split("\n");
  const tags = refs.flatMap((line) => line.split("\trefs/tags/").slice(1));
  const auto = ["beta", "stable"].includes(input);
  const channel = auto ? input : releaseVersion(input).includes("-beta.") ? "beta" : "stable";
  const selected = candidate(tags, channel, auto ? "" : input, summary, revision);
  if (git("tag", "--list", selected.tag)) throw new Error("Tag already exists locally");
  const ci = verifySource(revision, branch);
  console.log(`${selected.tag} · ${channel} · ${scope} · ${branch} · ${ci}\n${changeNotes(selected)}`);
  if (!dispatch) return;
  execFileSync(
    "gh",
    [
      "workflow",
      "run",
      "release.yml",
      "--repo",
      repository,
      "--ref",
      branch,
      "-f",
      `scope=${scope}`,
      "-f",
      `channel=${channel}`,
      "-f",
      `version=${selected.version}`,
      "-f",
      `summary=${selected.summary}`,
    ],
    { stdio: "inherit", timeout: 60_000 },
  );
}

if (import.meta.main) {
  const {
    GITHUB_SHA,
    GITHUB_REF_NAME,
    GITHUB_REPOSITORY,
    GITHUB_OUTPUT,
    GITHUB_STEP_SUMMARY,
    INPUT_CHANNEL,
    INPUT_SCOPE,
    INPUT_VERSION,
    INPUT_SUMMARY,
  } = process.env;
  const branch = (GITHUB_REF_NAME || "").replace(/^refs\/heads\//, "");
  if (GITHUB_REPOSITORY !== repository || !isReleaseBranch(branch) || git("rev-parse", "HEAD") !== GITHUB_SHA)
    throw new Error(`Expected a clean checkout on main or release/* (got ${branch})`);
  const ci = verifySource(GITHUB_SHA, branch);
  const requestedTag = INPUT_VERSION ? (INPUT_VERSION.startsWith("v") ? INPUT_VERSION : `v${INPUT_VERSION}`) : "";
  const selected = candidate(
    git("tag", "--list", "v*").split("\n"),
    INPUT_CHANNEL,
    requestedTag,
    INPUT_SUMMARY,
    GITHUB_SHA,
  );
  const { tag, version, previous, summary } = selected;
  appendFileSync(
    GITHUB_OUTPUT,
    `tag=${tag}\nversion=${version}\nprevious=${previous}\nsummary=${summary}\nbranch=${branch}\n`,
  );
  appendFileSync(
    GITHUB_STEP_SUMMARY,
    `## ${tag} · ${INPUT_CHANNEL} · ${INPUT_SCOPE || "full"} (${branch})\n\n[Verified CI](${ci})\n\n${changeNotes(selected)}\n`,
  );
}
