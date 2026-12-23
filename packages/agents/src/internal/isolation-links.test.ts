import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { link, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAcpAdapter } from "../acp.ts";
import { additionalAcpAgents } from "../acp-agents.ts";
import { fixtureEnv } from "../testing/harness.ts";
import { acpCatalogEnvironment } from "./acp-catalog.ts";
import {
  AGY_API_KEY_MODE_ENV,
  isolateAgyDiscovery,
  isolateDshDiscovery,
  isolateOmpDiscovery,
} from "./acp-discovery.ts";
import { linkDirectory, linkInput } from "./isolation-links.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, symlink: vi.fn(actual.symlink), link: vi.fn(actual.link) };
});

const agy = additionalAcpAgents.find((c) => c.id === "agy")!;
const denied = (code: string) => Object.assign(new Error("sensitive filesystem detail"), { code });
let root: string;
let dest: string;
let home: string;
let gemini: string;
let profile: string;
const fixtures: string[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "isolation-"));
  dest = join(root, "private");
  home = join(root, "real-home");
  gemini = join(home, ".gemini");
  profile = join(root, "owned profile");
  mkdirSync(gemini, { recursive: true });
  mkdirSync(dest);
  mkdirSync(join(profile, "antigravity-cli"), { recursive: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  for (const path of [root, ...fixtures.splice(0)]) rmSync(path, { recursive: true, force: true, maxRetries: 5 });
});
function denySymlinks() {
  if (process.platform !== "win32") vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  vi.mocked(symlink).mockRejectedValue(denied("EPERM"));
}
it("keeps the macOS login home for native agy discovery while redirecting session data", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  const env = { HOME: home, USERPROFILE: home };
  for (const purpose of ["catalog", "commands", "history"] as const) {
    const directory = join(dest, purpose);
    const view = await isolateAgyDiscovery(directory, root, { env, extraArgs: [] }, purpose);
    expect(view.env).toMatchObject({ ...env, ANTIGRAVITY_APP_DATA_DIR: join(directory, ".gemini", "antigravity-cli") });
    expect(view.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    expect(view.extraArgs).toEqual(["--gemini-dir", join(directory, ".gemini"), "--app-data-dir", "antigravity-cli"]);
  }
});

it.each([
  { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" },
  { [AGY_API_KEY_MODE_ENV]: "1", GEMINI_API_KEY: "fixture" },
  { ANTIGRAVITY_APP_DATA_DIR: "different-account" },
])("never pairs a temporary macOS agy home with Keychain storage", async (overrides) => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  const env = { HOME: home, ...overrides };
  const view = await isolateAgyDiscovery(dest, root, { env, extraArgs: [] }, "catalog");
  expect(view.env).toMatchObject({ HOME: dest, USERPROFILE: dest, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" });
  expect(view.env[AGY_API_KEY_MODE_ENV]).toBeUndefined();
});

it("defers native agy startup, passive quotas and prewarming on macOS, then discovers on demand", async () => {
  const fx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_ACP_AGY_STYLE: "1", FAKE_ACP_CLOSE: "1" });
  fixtures.push(fx.dir);
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  const app = join(gemini, "antigravity-cli");
  mkdirSync(app);
  writeFileSync(join(app, "antigravity-oauth-token"), "fixture");
  const env = {
    ...fx.env,
    HOME: home,
    ANTIGRAVITY_APP_DATA_DIR: app,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: undefined,
    [AGY_API_KEY_MODE_ENV]: undefined,
  };
  const readRateLimits = vi.fn(async () => null);
  const adapter = createAcpAdapter({ ...agy, readRateLimits }, { env });
  expect(await adapter.probeBackground?.()).toMatchObject({
    status: "partial",
    auth: { state: "unknown" },
    models: [],
    version: null,
  });
  expect(await adapter.auth?.readRateLimits?.({}, undefined, undefined, { background: true })).toBeNull();
  await adapter.prewarmModelEfforts?.({ models: ["m1"], onBatch: vi.fn() });
  expect(fx.log()).toEqual([]);
  expect(readRateLimits).not.toHaveBeenCalled();
  // Launch the fixture with the test machine's actual process and executable conventions.
  vi.unstubAllGlobals();
  expect(await adapter.probe()).toMatchObject({
    status: "ready",
    auth: { state: "authenticated" },
    models: expect.arrayContaining([expect.objectContaining({ id: "gemini-4-neon" })]),
  });
  expect(readRateLimits).toHaveBeenCalledTimes(1);
  expect(fx.inbound().some((frame) => frame.method === "session/new")).toBe(true);
});

it("projects only safe agy preferences after settings symlink denial and keeps account files linked", async () => {
  denySymlinks();
  writeFileSync(join(gemini, "oauth_creds.json"), "native account");
  writeFileSync(
    join(profile, "settings.json"),
    JSON.stringify({ apiKey: "private", nested: { token: "secret" }, hooks: {} }),
  );
  const app = join(profile, "antigravity-cli");
  writeFileSync(join(app, "settings.json"), JSON.stringify({ modelProvider: "gemini", refresh_token: "private" }));
  const token = join(app, "antigravity-oauth-token");
  writeFileSync(token, "isolated account");
  const result = await isolateAgyDiscovery(
    dest,
    root,
    {
      env: { HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" },
      extraArgs: ["--gemini-dir", profile, "--app-data-dir", "antigravity-cli"],
    },
    "catalog",
  );
  const view = join(dest, ".gemini");
  const appView = join(view, "antigravity-cli");
  expect(result.env).toMatchObject({
    HOME: dest,
    USERPROFILE: dest,
    ANTIGRAVITY_APP_DATA_DIR: appView,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
  });
  expect(result.extraArgs).toEqual(["--gemini-dir", view, "--app-data-dir", "antigravity-cli"]);
  expect(JSON.parse(readFileSync(join(view, "settings.json"), "utf8"))).toEqual({});
  expect(JSON.parse(readFileSync(join(appView, "settings.json"), "utf8"))).toEqual({ modelProvider: "gemini" });
  expect(existsSync(join(view, "oauth_creds.json"))).toBe(false);
  expect(statSync(join(appView, "antigravity-oauth-token")).ino).toBe(statSync(token).ino);
  expect(statSync(token).nlink).toBe(2);
  rmSync(dest, { recursive: true });
  expect(statSync(token).nlink).toBe(1);
  expect(readFileSync(token, "utf8")).toBe("isolated account");
});

it.each(["dsh", "omp", "gemini"])("uses the same disposable hard link policy for %s", async (id) => {
  denySymlinks();
  const source = id === "gemini" ? join(gemini, ".env") : join(gemini, "auth.json");
  writeFileSync(source, "placeholder");
  const launch = { env: { HOME: home, DSH_HOME: gemini, OMP_AGENT_DIR: gemini }, extraArgs: [] };
  if (id === "dsh") await isolateDshDiscovery(dest, root, launch, "catalog");
  if (id === "omp") await isolateOmpDiscovery(dest, root, launch, "catalog");
  if (id === "gemini") {
    writeFileSync(
      join(gemini, "settings.json"),
      JSON.stringify({ apiKey: "private", security: { auth: { selectedType: "oauth-personal", secret: "private" } } }),
    );
    await acpCatalogEnvironment("gemini", dest, launch.env);
    expect(readFileSync(join(dest, ".gemini", "settings.json"), "utf8")).not.toContain("private");
  }
  expect(statSync(source).nlink).toBe(2);
  expect(vi.mocked(link)).toHaveBeenCalledTimes(1);
});

it("tries junction then directory symlink only on a supported failure", async () => {
  vi.mocked(symlink).mockRejectedValueOnce(denied("EPERM")).mockResolvedValueOnce();
  await linkDirectory(profile, join(dest, "view"), "win32");
  expect(vi.mocked(symlink).mock.calls.map((args) => args[2])).toEqual(["junction", "dir"]);
  vi.mocked(symlink).mockRejectedValueOnce(denied("EEXIST"));
  await expect(linkDirectory(profile, join(dest, "view"), "win32")).rejects.toMatchObject({ code: "EEXIST" });
  expect(symlink).toHaveBeenCalledTimes(3);
});

it("never leaves a hard link in a persistent overlay, replaces an existing file, or copies a denied directory", async () => {
  const existing = join(dest, "auth.json");
  const source = join(profile, "auth.json");
  writeFileSync(existing, "previous account");
  writeFileSync(source, "other account");
  await expect(linkInput(source, existing, { disposable: true, platform: "win32" })).rejects.toThrow(/isolation/);
  expect(readFileSync(existing, "utf8")).toBe("previous account");
  denySymlinks();
  await expect(linkInput(source, join(dest, "retained"))).rejects.toThrow(/file symlink/);
  await expect(linkInput(profile, join(dest, "tree"))).rejects.toThrow(/directory link/);
  expect(link).not.toHaveBeenCalled();
  expect(existsSync(join(dest, "tree"))).toBe(false);
});

it.each(["ready", "needs-login"] as const)(
  "reports isolation before ACP initialize for %s, including a cross-volume hard-link denial",
  async (state) => {
    const fx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_VERSION: "1.6.0" });
    fixtures.push(fx.dir);
    denySymlinks();
    vi.mocked(link).mockRejectedValue(denied("EXDEV"));
    writeFileSync(join(gemini, "settings.json"), '{"apiKey":"private"}');
    writeFileSync(join(gemini, "oauth_creds.json"), "synthetic");
    const adapter = createAcpAdapter(
      { ...agy, readRateLimits: async () => null, probeLogin: async () => ({ state }) },
      {
        env: { ...fx.env, HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: undefined },
      },
    );
    const result = await adapter.probe();
    expect(result.status).toBe("error");
    expect(result.version).toBe("1.6.0");
    expect(result.probeFailure).toBeUndefined();
    expect(result.message).toMatch(/isolation.*symlink.*hard link.*EXDEV.*NTFS/);
    expect(result.message).not.toMatch(/handshake|sensitive|oauth_creds|real-home/i);
    expect(fx.inbound()).toEqual([]);
    const target = vi.mocked(link).mock.calls[0]?.[1];
    expect(target).toBeDefined();
    expect(existsSync(String(target))).toBe(false);
  },
);

it("waits for concurrent failures and late links before removing the entire discovery home", async () => {
  const fx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_VERSION: "1.6.0" });
  fixtures.push(fx.dir);
  denySymlinks();
  mkdirSync(join(gemini, "antigravity-cli"));
  for (const name of ["oauth_creds.json", "antigravity-cli/auth.json", "antigravity-cli/antigravity-oauth-token"])
    writeFileSync(join(gemini, name), "synthetic");
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let completed = 0;
  let privateHome = "";
  vi.mocked(link).mockImplementation(async (source, target) => {
    try {
      if (String(source).endsWith("oauth_creds.json")) throw denied("EXDEV");
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (String(source).endsWith("auth.json")) throw denied("EACCES");
      privateHome = dirname(dirname(dirname(String(target))));
      await actual.mkdir(dirname(String(target)), { recursive: true });
      await actual.link(source, target);
    } finally {
      completed++;
    }
  });
  const adapter = createAcpAdapter(
    { ...agy, readRateLimits: async () => null, probeLogin: async () => ({ state: "ready" }) },
    {
      env: { ...fx.env, HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: undefined },
    },
  );
  const result = await adapter.probe();
  expect(result.message).toMatch(/isolation.*hard link/);
  expect(completed).toBe(3);
  expect(privateHome).toContain("ramulus-acp-discovery-");
  expect(existsSync(privateHome)).toBe(false);
  expect(statSync(join(gemini, "antigravity-cli/antigravity-oauth-token")).nlink).toBe(1);
  expect(fx.inbound()).toEqual([]);
});

it("survives denied settings symlinks through the real agy discovery path", async () => {
  const fx = fixtureEnv("agy", "fake-acp.mjs", { FAKE_ACP_CLOSE: "1", FAKE_ACP_AGY_STYLE: "1" });
  fixtures.push(fx.dir);
  denySymlinks();
  writeFileSync(join(gemini, "settings.json"), '{"token":"private"}');
  writeFileSync(join(gemini, "oauth_creds.json"), "fixture");
  const adapter = createAcpAdapter(
    { ...agy, readRateLimits: async () => null },
    {
      env: { ...fx.env, HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: undefined },
    },
  );
  const result = await adapter.probe();
  expect(result.status, result.message ?? "").toBe("ready");
  expect(fx.inbound().filter((entry) => entry.method === "initialize")).toHaveLength(1);
  expect(statSync(join(gemini, "oauth_creds.json")).nlink).toBe(1);
});
