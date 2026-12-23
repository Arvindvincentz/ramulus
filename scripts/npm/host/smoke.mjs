// Native release check. Run on the target platform against exactly one packed Host.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveBuildSha, standaloneIdentity, target } from "./start.mjs";

const packed = resolve(process.argv[2]);
const platform = target();
const portable = process.argv[3] === "--portable";
const suffix = portable ? ".tar.gz" : ".tgz";
const prefix = `${platform.name.replace("@ramulus-ai/", "ramulus-ai-")}-`;
const files = readdirSync(packed).filter((name) => name.startsWith(prefix) && name.endsWith(suffix));
assert.equal(files.length, 1, "Expected one matching Host package");
const version = files[0].slice(prefix.length, -suffix.length);
const cwd = mkdtempSync(join(tmpdir(), portable ? "ramulus portable " : "ramulus-smoke-"));
const home = join(cwd, "user");
const linux = process.platform === "linux";
const windows = process.platform === "win32";
const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const identity = standaloneIdentity(version);
const profile = join(home, identity.profile, String(port));
const env = {
  PATH: portable ? "/usr/bin:/bin" : process.env.PATH,
  HOME: home,
  CFFIXED_USER_HOME: home,
  USERPROFILE: home,
  USER: "ramulus-smoke",
  ...(windows
    ? {
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        LOCALAPPDATA: join(home, "local"),
        APPDATA: join(home, "roaming"),
        PATHEXT: process.env.PATHEXT,
      }
    : {}),
  TMPDIR: cwd,
  TEMP: cwd,
  TMP: cwd,
  LANG: "en_US.UTF-8",
  RAMULUS_NPM_PORT: String(port),
  RAMULUS_HOST_LISTEN: "0.0.0.0",
  RAMULUS_HOST_URL: "http://127.0.0.1:9",
  npm_config_cache: join(cwd, "cache"),
  npm_config_update_notifier: "false",
  npm_config_registry: "http://127.0.0.1:9/",
};
const pkg = portable ? join(cwd, identity.bin) : join(cwd, "node_modules", platform.name);
const bin = portable ? join(pkg, identity.bin) : process.execPath;
const entry = portable ? [] : [join(pkg, "start.mjs")];
const options = { cwd, env, windowsHide: true };
let child;
let buildSha;

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  socket.close();
  await once(socket, "close");
  return [4317, 24784].includes(port) ? freePort() : port;
}

function run(bin, args, directory = cwd) {
  const res = spawnSync(bin, args, {
    ...options,
    cwd: directory,
    encoding: "utf8",
    timeout: 60_000,
    shell: windows && bin === "npm",
  });
  if (res.status !== 0) throw new Error(`Host smoke failed at ${args[0]} (${res.error?.code ?? res.status})`);
  return res.stdout;
}

function checkPortableTools(project) {
  const npmDir = join(pkg, "lib/node_modules/npm");
  const npm = JSON.parse(readFileSync(join(npmDir, "package.json"), "utf8"));
  assert.deepEqual(readFileSync(join(pkg, "legal/npm-LICENSE.txt")), readFileSync(join(npmDir, "LICENSE")));
  assert.ok(readFileSync(join(pkg, "legal/npm-dependencies.txt"), "utf8").includes(`npm ${npm.version}`));
  for (const command of ["npm", "npx"]) assert.equal(run(join(pkg, "bin", command), ["--version"]).trim(), npm.version);
  for (const tool of ["uv", "uvx", "rg"]) run(join(pkg, "bin", tool), ["--version"]);

  // Exercise an offline tool exactly as a project-local CLI would be installed and invoked.
  const tool = join(project, "fixture");
  mkdirSync(tool);
  writeFileSync(join(project, "package.json"), '{"private":true}');
  writeFileSync(
    join(tool, "package.json"),
    JSON.stringify({ name: "ramulus-local-tool", version: "1.0.0", bin: "run.js" }),
  );
  writeFileSync(join(tool, "run.js"), "#!/usr/bin/env node\nconsole.log(process.execPath, process.argv[2]);\n", {
    mode: 0o755,
  });
  run(
    join(pkg, "bin/npm"),
    ["install", "--offline", "--ignore-scripts", "--no-fund", "--no-audit", "./fixture"],
    project,
  );
  const output = run(join(pkg, "bin/npx"), ["--offline", "--no", "ramulus-local-tool", "two words"], project);
  assert.equal(output.trim(), `${join(pkg, "bin/node")} two words`);
}
function cli(...args) {
  const result = JSON.parse(run(bin, [...entry, "cli", ...args, "--json"]));
  assert.ok(result.ok, "Host CLI command failed");
  return result.data;
}

async function checkVirtualDesktop() {
  for (let attempt = 0; attempt < 12; attempt++) {
    if (cli("computer", "status").ready) {
      const targets = cli("computer", "targets");
      const terminal = targets.find((target) => target.kind === "window" && target.label === "Ramulus");
      if (terminal && targets.some((target) => target.kind === "window" && target.label === "WorkspaceSmoke")) {
        assert.ok(
          targets.some(
            (target) => target.kind === "display" && target.bounds.width === 1440 && target.bounds.height === 900,
          ),
        );
        const session = cli("computer", "session", "open", terminal.id);
        try {
          const frame = cli("computer", "inspect", session.id, "--screenshot", "png");
          assert.equal(readFileSync(frame.screenshotPath).toString("hex", 0, 8), "89504e470d0a1a0a");
        } finally {
          cli("computer", "session", "close", session.id);
        }
        return;
      }
    }
    await delay(250);
  }
  assert.fail("Computer did not expose the virtual desktop and terminal");
}

async function start(...flags) {
  child = spawn(bin, [...entry, "serve", ...flags], { ...options, stdio: "ignore" });
  for (let attempt = 0; attempt < 120; attempt++) {
    assert.equal(child.exitCode, null, "Host exited before startup");
    const response = await fetch(origin, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (response?.ok) {
      assert.ok(
        (await response.text()) === readFileSync(join(pkg, "host/web/index.html"), "utf8"),
        "Unexpected Web assets",
      );
      const status = JSON.parse(run(bin, [...entry, "cli", "host", "status", "--json"]));
      assert.equal(status.home, profile);
      assert.equal(status.baseUrl, origin);
      assert.equal(status.connection, "connected");
      assert.equal(status.instance.version, version);
      return;
    }
    await delay(250);
  }
  throw new Error("Timed out waiting for packaged Host");
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const closed = once(child, "exit");
  // The packaged Host starts detached helpers that can keep the test directory
  // open on Windows. Limit cleanup to this smoke process and its descendants.
  if (windows) {
    const result = spawnSync(
      join(env.SystemRoot, "System32", "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"],
      {
        windowsHide: true,
        timeout: 15_000,
        stdio: "ignore",
      },
    );
    if (result.status !== 0) child.kill();
  } else child.kill();
  const force = setTimeout(() => child.kill("SIGKILL"), 12_000);
  try {
    await closed;
  } finally {
    clearTimeout(force);
  }
}

async function pair() {
  // Keep the one-time link and session cookie in memory only.
  const url = run(bin, [...entry, "pair"]).trim();
  assert.ok(url.startsWith(`${origin}/pair#`));
  const exchange = () =>
    fetch(`${origin}/api/pair`, {
      method: "POST",
      body: JSON.stringify({ code: url.split("#")[1] }),
      headers: { "content-type": "application/json", origin },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  const response = await exchange();
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("set-cookie")?.toLowerCase().includes("httponly"));
  assert.equal((await exchange()).status, 401);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const snapshot = await fetch(`${origin}/api/snapshot`, {
    headers: { origin, cookie },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(snapshot.status, 200);
  const host = (await snapshot.json()).host;
  assert.equal(host.version, version);
  assert.equal(host.buildSha, buildSha);
  return async () => {
    for (const authenticated of [false, true]) {
      const snapshot = await fetch(`${origin}/api/snapshot`, {
        headers: { origin, ...(authenticated ? { cookie } : {}) },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(snapshot.status, authenticated ? 200 : 401);
      if (authenticated) {
        const data = await snapshot.json();
        assert.equal(data.host.version, version);
        assert.equal(data.host.buildSha, buildSha);
      } else {
        await snapshot.body?.cancel();
      }
    }
  };
}

try {
  mkdirSync(home);
  let desktopProtocol;
  if (portable) {
    run("tar", ["-xzf", join(packed, files[0])]);
    assert.ok(existsSync(join(pkg, "legal/node-LICENSE.txt")));
    assert.ok(existsSync(join(pkg, `${identity.bin}.service`)));
    assert.equal(
      run(join(pkg, "bin/node"), ["--version"]).trim(),
      `v${readFileSync(new URL("../../../.node-version", import.meta.url), "utf8").trim()}`,
    );
    assert.match(run(bin, ["--help"]), /ramulus-host/);
  } else {
    copyFileSync(join(packed, files[0]), join(cwd, "host.tgz"));
    writeFileSync(join(cwd, "package.json"), '{"private":true}');
    const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    const args = ["install", "--offline", "--ignore-scripts", "--no-fund", "--no-audit", "./host.tgz"];
    if (windows && existsSync(npm)) run(process.execPath, [npm, ...args]);
    else run("npm", args);
    const manifest = JSON.parse(readFileSync(join(pkg, "host/build-manifest.json"), "utf8"));
    desktopProtocol = manifest.desktopHostProtocol;
    if (desktopProtocol !== undefined) {
      assert.ok(Number.isSafeInteger(desktopProtocol) && desktopProtocol > 0);
      assert.equal(manifest.releaseVersion, version);
      assert.equal(manifest.distribution, "npm");
      const digest = createHash("sha256")
        .update(readFileSync(join(cwd, "host.tgz")))
        .digest("hex");
      assert.equal(
        readFileSync(join(packed, `${files[0]}.desktop-v${desktopProtocol}.sha256`), "utf8"),
        `${digest}  ${files[0]}\n`,
      );
    }
  }
  assert.equal(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version, version);
  const packageManifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  assert.equal(packageManifest.name, platform.name);
  if (linux) {
    for (const file of [
      "LGPL-2.1.txt",
      "plasma-window-management.xml",
      "linux-driver-rebuild.txt",
      "Ramulus-computer-source.tar.gz",
    ]) {
      assert.ok(statSync(join(pkg, "legal", file)).size > 0, file);
    }
    assert.match(readFileSync(join(pkg, "legal/dependencies.txt"), "utf8"), /Cargo wayland-protocols-plasma@/);
    const setup = JSON.parse(run(bin, [...entry, "setup", "--json"]));
    assert.equal(setup.driver, "ready");
    assert.equal(setup.virtualDesktop, true);
    assert.equal(existsSync(profile), false, "setup must not create a profile");
    const computerBin = join(pkg, "bin", "ramulus-computer");
    assert.ok(packageManifest.files.includes("bin"), "Host manifest must include bundled bin/");
    assert.equal(statSync(computerBin).isFile(), true);
    assert.notEqual(statSync(computerBin).mode & 0o111, 0, "ramulus-computer must be executable");
    assert.match(run(computerBin, ["--version"]), /^ramulus-computer \d+\.\d+\.\d+/);
  }
  buildSha = resolveBuildSha(packageManifest.buildSha, packageManifest.version);
  for (const name of ["uv", "rg"]) run(join(pkg, "runtimes/bin", name + (windows ? ".exe" : "")), ["--version"]);
  await start();
  if (linux) assert.equal(cli("computer", "status").ready, false, "Headless startup must stay idle");
  if (process.platform !== "win32") {
    assert.equal(statSync(join(home, identity.profile)).mode & 0o077, 0);
    assert.equal(statSync(profile).mode & 0o077, 0);
  }
  if (desktopProtocol !== undefined) {
    // The direct preflight bypasses start.mjs, so point it at the same live database.
    env.RAMULUS_HOME = profile;
    const check = JSON.parse(run(bin, [join(pkg, "host/main.mjs"), "--preflight-host-db"]));
    assert.equal(check.releaseVersion, version);
    assert.equal(check.maintenanceProtocol, 1);
    assert.equal(check.desktopHostProtocol, desktopProtocol);
    const supervisor = JSON.parse(run(bin, [join(pkg, "host/supervisor.mjs"), "--preflight-desktop-host"]));
    assert.equal(supervisor.releaseVersion, version);
    assert.equal(supervisor.desktopHostProtocol, desktopProtocol);
    delete env.RAMULUS_HOME;
  }
  if (portable) assert.equal(JSON.parse(run(bin, ["status", "--json"])).connection, "connected");
  const checkSession = await pair();
  await checkSession();
  const { projectId } = cli("project", "create", "npm");
  const project = join(cwd, "example");
  mkdirSync(project);
  if (portable) checkPortableTools(project);
  const { workspaceId } = cli("workspace", "add", project, "--project", projectId, "--name", "example");
  const command = portable
    ? "npm --version && uv --version && uvx --version && rg --version && npx --offline --no ramulus-local-tool ramulus-host >proof.tmp && mv proof.tmp proof.txt"
    : "echo ramulus-host>proof.txt";
  const terminal = cli("terminal", "open", workspaceId, "--name", "smoke", "--cmd", command);
  const proof = join(project, "proof.txt");
  for (let i = 0; i < 200 && !existsSync(proof); i++) await delay(100);
  assert.equal(readFileSync(proof, "utf8").trim(), portable ? `${join(pkg, "bin/node")} ramulus-host` : "ramulus-host");
  assert.equal(cli("terminal", "close", terminal.id).closed, true);
  await stop();
  await start(...(linux ? ["--virtual-desktop"] : []));
  await checkSession();
  if (linux) {
    // A new Workbench terminal must see this Host's display and cookie, even
    // when a terminal holder from the previous headless startup is still alive.
    const gui = cli(
      "terminal",
      "open",
      workspaceId,
      "--name",
      "graphic",
      "--cmd",
      "xterm -title WorkspaceSmoke -e sleep 30",
    );
    try {
      await checkVirtualDesktop();
    } finally {
      cli("terminal", "close", gui.id);
    }
  }
  assert.ok(cli("project", "list").projects.some((p) => p.id === projectId));
  assert.equal(existsSync(join(home, ".ramulus")), false);
  assert.equal(existsSync(join(home, ".ramulus-nightly")), false);
  assert.equal(existsSync(join(home, "Ramulus")), false);
  console.log(
    `${platform.name}@${version} verified ${portable ? "portable" : "installed"} Host, Web, CLI, pairing, terminal and restart${linux ? ", virtual desktop and window capture" : ""}${portable ? ", offline npm install and npx" : ""}`,
  );
} finally {
  await stop();
  rmSync(cwd, { force: true, recursive: true, maxRetries: windows ? 15 : 5 });
}
