import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { candidate, formatReleaseNotes, verifySource } from "../release-candidate.mjs";
import { signingPlan } from "../release-signing.mjs";
import { selectVersion } from "../release-version.mjs";

const sha = "a".repeat(40);
const winSha = "ab".repeat(32);

test("version planner selects the next unified beta or stable release without colliding with legacy tags", () => {
  const tags = ["npm-v2.0.0", "host-v3.0.0", "mobile-v2.0.0", "v1.2.0-beta.10", "v1.2.0-beta.9", "v1.1.9"];
  assert.deepEqual(selectVersion(tags, "beta"), {
    tag: "v1.2.0-beta.11",
    version: "1.2.0-beta.11",
    channel: "beta",
    previous: "v1.2.0-beta.10",
  });
  assert.deepEqual(selectVersion(tags, "stable"), {
    tag: "v1.2.0",
    version: "1.2.0",
    channel: "stable",
    previous: "v1.1.9",
  });
  assert.equal(selectVersion(["v1.2.0"], "beta").tag, "v1.2.1-beta.1");
  assert.equal(selectVersion(["v1.2.0"], "stable").tag, "v1.2.1");
  assert.equal(selectVersion(["v1.2.0"], "beta", "v1.3.0-beta.1").tag, "v1.3.0-beta.1");
  assert.throws(() => selectVersion(["v1.2.0"], "stable", "v1.2.0"));
  assert.throws(() => selectVersion(["v1.2.0"], "beta", "v1.3.0"));
  assert.equal(candidate(["v1.2.0"], "stable", "", "", sha).summary, "Ramulus v1.2.1");
});

test("signing plan requires Mac signing on BOTH stable and beta full releases, skips on host-npm, and blocks partial Windows config", () => {
  assert.deepEqual(signingPlan({ SCOPE: "rehearsal" }), { mac: false, win: false });
  assert.deepEqual(signingPlan({ SCOPE: "host-npm" }), { mac: false, win: false });
  assert.deepEqual(signingPlan({ SCOPE: "full", CHANNEL: "stable", MAC_CONFIGURED: "true" }), {
    mac: true,
    win: false,
  });
  assert.deepEqual(signingPlan({ SCOPE: "full", CHANNEL: "beta", MAC_CONFIGURED: "true" }), { mac: true, win: false });
  assert.throws(() => signingPlan({ SCOPE: "full", CHANNEL: "beta" }), /APPLE_TEAM_ID/);
  assert.throws(() => signingPlan({ SCOPE: "full" }), /APPLE_TEAM_ID/);
  assert.throws(
    () => signingPlan({ SCOPE: "full", MAC_CONFIGURED: "true", WIN_CERT_CONFIGURED: "true" }),
    /WIN_SIGNER_SHA256/,
  );
  assert.throws(
    () => signingPlan({ SCOPE: "full", MAC_CONFIGURED: "true", WIN_SIGNER_SHA256: "short" }),
    /WIN_SIGNER_SHA256/,
  );
  assert.deepEqual(
    signingPlan({
      SCOPE: "full",
      MAC_CONFIGURED: "true",
      WIN_CERT_CONFIGURED: "true",
      WIN_PASSWORD_CONFIGURED: "true",
      WIN_SIGNER_SHA256: winSha,
    }),
    { mac: true, win: true },
  );
  assert.deepEqual(signingPlan({ SCOPE: "rehearsal", SIGN_MACOS: "true", MAC_CONFIGURED: "true" }), {
    mac: true,
    win: false,
  });
});

test("verifySource accepts CI-verified commits on main and release/* hotfix branches without freezing main", () => {
  const mkApi = (branch) => (path) => {
    if (path.startsWith("actions/workflows/ci.yml/runs")) {
      return {
        workflow_runs: [
          {
            id: 77,
            head_sha: sha,
            head_branch: branch,
            path: ".github/workflows/ci.yml",
            event: "push",
            status: "completed",
            conclusion: "success",
            html_url: `https://github.com/ramulus-ai/ramulus/actions/runs/77`,
          },
        ],
      };
    }
    return { jobs: [{ name: "CI gate", conclusion: "success", head_sha: sha }] };
  };
  assert.match(verifySource(sha, "main", mkApi("main")), /actions\/runs\/77/);
  assert.match(verifySource(sha, "release/0.2", mkApi("release/0.2")), /actions\/runs\/77/);
  assert.throws(() => verifySource(sha, "feat/random", mkApi("feat/random")), /Unsupported release branch/);
});

test("unified release workflows enforce Draft -> Publish OIDC flow, SLSA attestations, and retire legacy pipelines", () => {
  const read = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const release = read("release");
  const packageWorkflow = read("package");
  const post = read("post-release");
  const mobile = read("release-mobile");

  // Retired split workflows must not reappear.
  for (const legacy of ["release-desktop", "npm-platforms", "npm-stage", "release-handoff", "require-ci"]) {
    assert.equal(
      existsSync(new URL(`../../.github/workflows/${legacy}.yml`, import.meta.url)),
      false,
      `Legacy workflow ${legacy}.yml should remain retired`,
    );
  }
  for (const legacyScript of ["promote.mjs", "release-assets.mjs", "release-handoff.mjs", "release-environments.mjs"]) {
    assert.equal(
      existsSync(new URL(`../${legacyScript}`, import.meta.url)),
      false,
      `Legacy script ${legacyScript} should remain retired`,
    );
  }

  // release.yml retains official preflight and the Draft -> Publish gate; package.yml owns the reusable target builds.
  assert.match(release, /options: \[rehearsal, full, host-npm\]/);
  assert.match(release, /uses: \.\/\.github\/workflows\/package\.yml/);
  assert.match(release, /sha: \$\{\{ github\.sha \}\}/);
  assert.match(release, /built_at: \$\{\{ needs\.preflight\.outputs\.built_at \}\}/);
  assert.match(release, /ramulusSummary: \$\{\{ needs\.preflight\.outputs\.summary \}\}/);
  assert.match(packageWorkflow, /workflow_call:/);
  assert.match(packageWorkflow, /ramulusSummary:/);
  assert.doesNotMatch(packageWorkflow, /inputs\.summary/);
  assert.match(packageWorkflow, /name: desktop-clients-\$\{\{ github\.run_id \}\}[\s\S]*?overwrite: true/);
  assert.match(packageWorkflow, /name: host-web-\$\{\{ github\.run_id \}\}[\s\S]*?overwrite: true/);
  assert.match(packageWorkflow, /ref: \$\{\{ inputs\.sha \}\}/);
  // Windows defaults to PowerShell. The shared test command uses Bash syntax.
  assert.equal((packageWorkflow.match(/- name: Verify pinned source revision\s+shell: bash/g) ?? []).length, 4);
  assert.match(packageWorkflow, /RUNTIME_TARGET:/);
  assert.match(packageWorkflow, /continue-on-error: true\s+uses: actions\/download-artifact@v8/);
  assert.match(packageWorkflow, /if: matrix\.target == 'darwin-arm64'\s+uses: dtolnay\/rust-toolchain@stable/);
  assert.match(
    packageWorkflow,
    /name: Build Linux Computer driver\s+if: runner\.os == 'Linux'[\s\S]*?cargo build --locked --release --manifest-path native\/computer\/Cargo\.toml --bin ramulus-computer/,
  );
  assert.match(
    packageWorkflow,
    /RAMULUS_COMPUTER_BINARY: \$\{\{ runner\.os == 'Linux' && format\('\{0\}\/native\/computer\/target\/release\/ramulus-computer', github\.workspace\) \|\| '' \}\}/,
  );
  assert.match(
    packageWorkflow,
    /MACOSX_DEPLOYMENT_TARGET: \$\{\{ matrix\.target == 'darwin-arm64' && '13\.0' \|\| '' \}\}/,
  );
  assert.match(
    packageWorkflow,
    /environment: \$\{\{ fromJSON\(inputs\.signing\)\[matrix\.platform\] && \(inputs\.scope == 'nightly' && matrix\.platform != 'mac' && 'nightly-signing'/,
  );
  assert.match(
    packageWorkflow,
    /name: ramulus-desktop-\$\{\{ matrix\.platform \}\}-\$\{\{ matrix\.arch \}\}-\$\{\{ env\.CHANNEL \}\}/,
  );
  assert.match(packageWorkflow, /name: ramulus-host-\$\{\{ matrix\.target \}\}/);
  assert.match(packageWorkflow, /Generate Host SHA-256 sidecars[\s\S]*?checksums "\$RUNNER_TEMP\/packed"/);
  assert.match(packageWorkflow, /RAMULUS_BUILD_SHA: \$\{\{ inputs\.sha \}\}/);
  assert.match(packageWorkflow, /RAMULUS_BUILD_DATE: \$\{\{ inputs\.built_at \}\}/);
  assert.match(packageWorkflow, /RAMULUS_RELEASE_SUMMARY: \$\{\{ inputs\.ramulusSummary \}\}/);
  assert.match(packageWorkflow, /normalize-linux apps\/desktop\/dist/);
  assert.match(packageWorkflow, /node apps\/desktop\/scripts\/release-metadata\.mjs checksums apps\/desktop\/dist/);
  assert.match(packageWorkflow, /overwrite: true/);
  assert.match(packageWorkflow, /--publish never/);
  assert.doesNotMatch(packageWorkflow, /gh release create|npm publish|attest-build-provenance/);
  const nightlyPackaging = readFileSync(
    new URL("../../apps/desktop/electron-builder-nightly.yml", import.meta.url),
    "utf8",
  );
  assert.match(nightlyPackaging, /appId: dev\.ramulus\.desktop\.nightly/);
  assert.match(nightlyPackaging, /productName: Ramulus Nightly/);
  assert.match(nightlyPackaging, /ramulus-nightly/);
  assert.match(nightlyPackaging, /ramulus-desktop-nightly/);
  assert.match(nightlyPackaging, /packageName: ramulus-nightly/);
  assert.match(nightlyPackaging, /provider: generic/);
  assert.match(nightlyPackaging, /url: https:\/\/releases\.ramulus\.dev\/nightly/);
  assert.match(release, /actions\/attest-build-provenance@v4/);
  assert.match(release, /subject-path: \$\{\{ steps\.assemble\.outputs\.subjects \}\}/);
  assert.match(release, /--draft/);
  assert.match(
    release,
    /draft_review_url="\$\{draft_url\/\\\/releases\\\/tag\\\/untagged-\/\/releases\/edit\/untagged-\}"/,
  );
  assert.match(release, /-name '\*\.sha256' -delete/);
  assert.doesNotMatch(release, /ramulus-developer-npm/);
  assert.doesNotMatch(release, /npm publish/);
  assert.match(release, /formatReleaseNotes/);

  // post-release.yml checks out the immutable release tag, avoids setup-node registry-url OIDC trap, packs developer SDKs cleanly, uses environment: release + OIDC id-token: write, and verifies attestations (with async polling) + Cloudflare.
  const publishScript = readFileSync(new URL("../release-publish-npm.mjs", import.meta.url), "utf8");
  assert.match(post, /release:\s+types: \[published\]/);
  assert.match(post, /ref: \$\{\{ env\.RELEASE_TAG \}\}/);
  assert.match(post, /environment: release/);
  assert.match(post, /id-token: write/);
  assert.doesNotMatch(post, /^\s*registry-url:/m);
  assert.match(post, /release-publish-npm\.mjs --verify "\$RELEASE_TAG"/);
  assert.match(publishScript, /dist\?\.attestations\?\.url/);
  assert.match(post, /release-publish-npm\.mjs/);
  assert.match(post, /release-cloudflare\.mjs/);
  assert.doesNotMatch(post, /^\s*(?:NPM_TOKEN|NODE_AUTH_TOKEN):/m);

  // release-mobile.yml aligns with unified v* versions (no mobile-v* tag trigger), uses mobile-store env, versioned artifact names, overwrite-safe uploads, and optional Draft attachment.
  assert.doesNotMatch(mobile, /mobile-v\*/);
  assert.doesNotMatch(mobile, /github\.event_name != 'workflow_dispatch'/);
  assert.match(mobile, /environment: mobile-store/);
  assert.match(mobile, /ramulus-mobile-android-\$\{\{ needs\.web-bundle\.outputs\.version \}\}/);
  assert.match(mobile, /overwrite: true/);
  assert.match(mobile, /MARKETING_VERSION=/);
  assert.match(mobile, /attach_to_draft:/);
  assert.match(mobile, /scripts\/release-channels\.mjs update-mobile/);
  assert.doesNotMatch(mobile, /<<'JS'\n[ \t]+[\s\S]*?\n[ \t]+JS\b/);
});

test("post-release waits for both independent checks and reports skipped or failed channels", {
  skip: process.platform === "win32",
}, (t) => {
  const { parse } = createRequire(new URL("../../apps/desktop/package.json", import.meta.url))("yaml");
  const workflow = parse(readFileSync(new URL("../../.github/workflows/post-release.yml", import.meta.url), "utf8"));
  const verify = workflow.jobs.distribute.steps.find((step) => step.run?.includes("release-publish-npm.mjs --verify"));
  // Each simulated check needs the other one to start. Serial execution would time out.
  const stubs = `
    curl() { printf '{"version":"%s"}' "\${RELEASE_TAG#v}"; }
    await_start() {
      until [[ -f "$1" ]]; do
        if (( SECONDS >= 4 )); then return 12; fi
        sleep 0.02
      done
    }
    node() {
      case "$1" in
        -e) command node "$@" ;;
        scripts/release-publish-npm.mjs)
          [[ "$2" == --verify && "$3" == "$RELEASE_TAG" && "$#" == 8 ]] || return 10
          touch npm
          if [[ "$CLOUDFLARE_CONFIGURED" == true ]]; then
            await_start channel || return 12
          fi
          return "$NPM_STATUS" ;;
        distribution-tools/scripts/release-probe.mjs)
          touch channel
          await_start npm || return 12
          return "$CHANNEL_STATUS" ;;
        *) return 11 ;;
      esac
    }
  `;
  function check(npm, channel) {
    const cwd = mkdtempSync(join(tmpdir(), "post-release-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const summary = join(cwd, "summary");
    const result = spawnSync("bash", ["-c", stubs + verify.run], {
      cwd,
      timeout: 5000,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GITHUB_STEP_SUMMARY: summary,
        RELEASE_TAG: channel === null ? "v1.0.0" : "v1.0.0-beta.1",
        CLOUDFLARE_CONFIGURED: String(channel !== null),
        NPM_STATUS: String(npm),
        CHANNEL_STATUS: String(channel),
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, npm || channel ? 1 : 0, result.stderr);
    assert.equal(existsSync(join(cwd, "channel")), channel !== null);
    return readFileSync(summary, "utf8");
  }
  assert.match(check(0, 0), /@beta[\s\S]*beta\.json/);
  assert.match(check(0, null), /@latest[\s\S]*Skipped channel/);
  assert.match(check(0, 1), /Channel verification failed/);
  assert.match(check(1, 0), /npm verification failed[\s\S]*beta\.json/);
  assert.match(check(1, 1), /npm verification failed[\s\S]*Channel verification failed/);
});

test("every bash run step in release workflows passes bash -n syntax check", {
  skip: process.platform === "win32",
}, () => {
  for (const wfName of ["package.yml", "release.yml", "post-release.yml", "release-mobile.yml", "frontend-patch.yml"]) {
    const raw = readFileSync(new URL(`../../.github/workflows/${wfName}`, import.meta.url), "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)run:\s*\|\s*$/.exec(lines[i]);
      if (!m) continue;
      // Skip non-bash steps (e.g. pwsh) declared in the same step block.
      const stepHeader = lines.slice(Math.max(0, i - 6), i).join("\n");
      if (/shell:\s*(pwsh|powershell|cmd|python)/.test(stepHeader)) continue;
      const baseIndent = m[1].length;
      const block = [];
      let blockIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() === "") {
          block.push("");
          continue;
        }
        const indent = line.match(/^ */)[0].length;
        if (indent <= baseIndent) break;
        if (blockIndent === null) blockIndent = indent;
        block.push(line.slice(blockIndent));
      }
      const sanitized = block.join("\n").replace(/\$\{\{[\s\S]*?\}\}/g, "GH_EXPR");
      const res = spawnSync("bash", ["-n"], { input: sanitized, encoding: "utf8" });
      assert.equal(res.status, 0, `${wfName}:${i + 1} failed bash -n:\n${res.stderr}`);
    }
  }
});

test("formatReleaseNotes renders direct download tables, beta Mac signing notice, Windows verified PowerShell path, and asset guide", () => {
  const betaFull = formatReleaseNotes({
    version: "0.2.0-beta.1",
    tag: "v0.2.0-beta.1",
    channel: "beta",
    scope: "full",
    revision: sha,
    summary: "Unified release",
    signing: { mac: true, win: false },
    changes: "## Changes\n\n    abc1234 Test",
  });
  assert.match(betaFull, /Beta pre-release \(`v0\.2\.0-beta\.1`\)/);
  assert.match(betaFull, /formally signed with Apple Developer ID and notarized by Apple/i);
  assert.match(betaFull, /Ramulus-0\.2\.0-beta\.1-mac-arm64\.dmg/);
  assert.match(betaFull, /irm 'https:\/\/releases\.ramulus\.dev\/install\.ps1\?channel=beta' \| iex/);
  assert.match(betaFull, /ramulus-ai@beta/);
  assert.match(betaFull, /beta\.yml/);
  assert.match(betaFull, /<details>/);

  const stablePatch = formatReleaseNotes({
    version: "0.2.1",
    tag: "v0.2.1",
    channel: "stable",
    scope: "host-npm",
    revision: sha,
    summary: "Fast patch",
    signing: { mac: false, win: false },
    changes: "## Changes\n\n    def5678 Patch",
  });
  assert.match(stablePatch, /Host \+ CLI \+ SDK/);
  assert.ok(stablePatch.includes("(https://ramulus.dev/download/)"));
  assert.ok(stablePatch.includes("Ramulus-computer-source.tar.gz"));
  const betaPatch = formatReleaseNotes({
    version: "0.2.1-beta.1",
    tag: "v0.2.1-beta.1",
    channel: "beta",
    scope: "host-npm",
    revision: sha,
    summary: "Beta patch",
    signing: { mac: false, win: false },
    changes: "Patch",
  });
  assert.ok(betaPatch.includes("(https://ramulus.dev/download/beta/)"));
  assert.match(stablePatch, /ramulus-ai-host-linux-x64-gnu-0\.2\.1\.tar\.gz/);
  assert.doesNotMatch(stablePatch, /Ramulus-0\.2\.1-mac-arm64\.dmg/);
});

test("Nightly replaces platform identities without inheriting official handlers or GitHub provider options", async () => {
  const { nightlyBuilderConfig } = await import("../../apps/desktop/electron-builder-nightly.mjs");
  const config = nightlyBuilderConfig("0.1.2-nightly.100000");
  assert.equal(config.extends, undefined);
  assert.equal(config.buildVersion, "0.1.34464");
  assert.deepEqual(config.publish, {
    provider: "generic",
    url: "https://releases.ramulus.dev/nightly",
    channel: "nightly",
  });
  assert.deepEqual(config.protocols, [{ name: "Ramulus Nightly", schemes: ["ramulus-nightly"] }]);
  assert.deepEqual(config.linux.mimeTypes, ["x-scheme-handler/ramulus-nightly"]);
  assert.deepEqual(config.mac.extendInfo.NSBonjourServices, ["_ramulus-nightly._tcp"]);
  assert.equal(config.mac.hardenedRuntime, true);
  assert.deepEqual(config.mac.target, ["dmg", "zip"]);
  assert.deepEqual(config.linux.target, ["AppImage", "deb", "rpm"]);
  assert.equal(config.nsis.oneClick, false);
  assert.equal(config.nsis.shortcutName, "Ramulus Nightly");
  assert.equal(config.extraMetadata.name, "ramulus-desktop-nightly");
  assert.throws(() => nightlyBuilderConfig("0.1.2-beta.3"));
  assert.match(
    readFileSync(new URL("../../.github/workflows/package.yml", import.meta.url), "utf8"),
    /electron-builder-nightly\.mjs/,
  );
});
