import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { buildDeveloper } from "./build.mjs";

const root = resolve(import.meta.dirname, "../../..");
const staging = mkdtempSync(join(tmpdir(), "npm-developer-"));
const dir = join(staging, "node_modules", "@ramulus-ai");
const version = "0.1.0-beta.2";
const env = { HOME: staging, PATH: process.env.PATH, LANG: "en_US.UTF-8" };
const options = { cwd: staging, env, timeout: 10000, encoding: "utf8" };
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const entry = (id) => join(dir, id, "index.mjs");
const run = (pkg, ...args) => spawnSync(process.execPath, [entry(pkg), ...args], options);
const resolveFrom = (workspace, name) =>
  import(pathToFileURL(createRequire(join(root, workspace, "package.json")).resolve(name)).href);

before(() => buildDeveloper({ root, dir, version }));
after(() => rmSync(staging, { recursive: true, force: true }));

test("public artifacts include only distributable files, types, bilingual guides and notices", () => {
  for (const id of ["sdk", "plugin-sdk", "relay", "create-plugin"]) {
    const path = join(dir, id);
    const pkg = json(join(path, "package.json"));
    assert.equal(pkg.name, `@ramulus-ai/${id}`);
    assert.equal(pkg.version, version);
    assert.equal(pkg.publishConfig.access, "public");
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.scripts, undefined);
    if (!pkg.bin) assert.equal(pkg.exports["."].types, "./index.d.mts");
    for (const file of pkg.files) assert.ok(existsSync(join(path, file)), file);
    assert.ok(existsSync(join(path, "legal/dependencies.txt")));
    assert.ok(!readFileSync(entry(id), "utf8").includes(root));
  }
});

test("SDK rejects untrusted origins, conflicting credentials and invalid reads without network access", () => {
  const script = `
    import assert from "node:assert/strict";
    import { connect } from "@ramulus-ai/sdk";
    const baseUrl = "http://127.0.0.1:1";
    for (const origin of ["https://example.org", baseUrl+"/path", "http://user@localhost", "file://localhost/"]) {
      assert.throws(() => connect({ baseUrl: origin, token: "t" }));
    }
    assert.throws(() => connect({ baseUrl }));
    assert.throws(() => connect({ baseUrl, token: "t", agentToken: "a" }));
    const client = connect({ baseUrl, token: "t" });
    await assert.rejects(client.receipt("../invalid"), /commandId/);
    await assert.rejects(client.addWorkspace({ path: "relative" }), /absolute/);
    await assert.rejects(client.events(-1, new AbortController().signal).next(), /cursor/);
    process.env.RAMULUS_AGENT_TOKEN = "pinned";
    assert.throws(() => connect({ baseUrl, token: "t" }), /Pinned/);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], options);
  assert.equal(result.status, 0, result.stderr);
});

test("scaffold refuses traversal and existing folders, and serves ACP prompts over stdio", {
  timeout: 15000,
}, async (t) => {
  for (const name of ["../outside", "con", "bad name"]) assert.equal(run("create-plugin", name).status, 1);
  const result = run("create-plugin", "test-agent");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`--offline ../ramulus-ai-plugin-sdk-${version}.tgz`));
  const path = join(staging, "test-agent");
  const pkg = json(join(path, "package.json"));
  assert.equal(pkg.private, true);
  assert.equal(pkg.dependencies["@ramulus-ai/plugin-sdk"], version);
  assert.equal(run("create-plugin", "test-agent").status, 1);
  const { client, ndJsonStream, PROTOCOL_VERSION } = await resolveFrom("packages/agents", "@agentclientprotocol/sdk");
  const child = spawn(process.execPath, [join(path, "agent.mjs")], options);
  t.after(() => child.kill());
  const updates = [];
  const conn = client()
    .onNotification("session/update", ({ params }) => updates.push(params.update))
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  t.after(() => conn.close());
  const init = await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
  assert.equal(init.agentInfo.name, "test-agent");
  const { sessionId } = await conn.agent.request("session/new", { cwd: path, mcpServers: [] });
  const resultTurn = await conn.agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Hi 🌱" }],
  });
  assert.equal(resultTurn.stopReason, "end_turn");
  assert.deepEqual(JSON.parse(updates[0].content.text), { codePoints: 4, links: 0 });
  await conn.agent.request("session/close", { sessionId });
  await assert.rejects(conn.agent.request("session/prompt", { sessionId, prompt: [] }));
});

test("Relay fails closed on unsafe configuration and checks enrollment on loopback", { timeout: 20000 }, async (t) => {
  const relayEnv = {
    ...env,
    RAMULUS_RELAY_MASTER_SECRET: randomBytes(32).toString("base64url"),
    RAMULUS_RELAY_ENROLLMENT_KEY: randomBytes(32).toString("base64url"),
    RAMULUS_RELAY_PORT: "0",
  };
  assert.equal(run("relay", "--help").status, 0);
  for (const invalid of [{ RAMULUS_RELAY_HOST: "0.0.0.0" }, { RAMULUS_RELAY_ENROLLMENT_KEY: "" }]) {
    const bad = spawnSync(process.execPath, [entry("relay")], { ...options, env: { ...relayEnv, ...invalid } });
    assert.equal(bad.status, 1);
    assert.ok(!bad.stderr.includes(relayEnv.RAMULUS_RELAY_MASTER_SECRET));
  }
  const child = spawn(process.execPath, [entry("relay")], { ...options, env: relayEnv });
  t.after(() => child.kill());
  const [output] = await once(child.stdout, "data", { signal: AbortSignal.timeout(7000) });
  const port = String(output).match(/port: (\d+)/)?.[1];
  assert.ok(port);
  const baseUrl = `http://127.0.0.1:${port}`;
  const info = await (await fetch(`${baseUrl}/v1/info`)).json();
  assert.equal(info.enrollmentKeyRequired, true);
  assert.equal(info.webAppAvailable, false);
  const { generateRelayKey, signRelayProvisionRequest, startRelayHost, createRelayFetch, closeRelayFetch } =
    await resolveFrom("apps/relay", "@ramulus/relay-transport");
  const key = await generateRelayKey();
  const body = JSON.stringify(await signRelayProvisionRequest(key.privateKey, "host-npm"));
  const provision = (authorization) =>
    fetch(`${baseUrl}/v1/provision`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", authorization },
    });
  assert.equal((await provision("Bearer invalid")).status, 401);
  const response = await provision(`Bearer ${relayEnv.RAMULUS_RELAY_ENROLLMENT_KEY}`);
  assert.equal(response.status, 200);
  const { hostPublicKey, registrationToken, accessToken } = await response.json();
  assert.equal(hostPublicKey, key.publicKey);
  const endpoint = { relayUrl: `ws://127.0.0.1:${port}`, hostId: "host-npm" };
  const connector = startRelayHost({
    ...endpoint,
    privateKey: key.privateKey,
    registrationToken,
    fetch: () => Response.json({ connected: true }),
  });
  try {
    for (let i = 0; i < 100 && !connector.connected; i++) await delay(30);
    assert.ok(connector.connected);
    const request = createRelayFetch({ ...endpoint, hostPublicKey, accessToken });
    try {
      const answer = await request("https://ramulus.invalid/api/ping", { signal: AbortSignal.timeout(5000) });
      assert.deepEqual(await answer.json(), { connected: true });
    } finally {
      closeRelayFetch(request);
    }
  } finally {
    await connector.close();
  }
});

test("consumer TypeScript resolves both SDK entry points without workspace packages", () => {
  const file = join(staging, "consumer.mts");
  writeFileSync(
    file,
    `
    import { connect, newCommandId, type Receipt } from "@ramulus-ai/sdk";
    import { runTextAgent } from "@ramulus-ai/plugin-sdk";
    const host = connect({ baseUrl: "http://127.0.0.1:14317", token: "test-only" });
    const item: Receipt = await host.createProject("test", newCommandId());
    const text: string | undefined = (await host.conversation("a")).messages[0]?.text;
    for await (const change of host.events((await host.snapshot()).seq, new AbortController().signal)) {
      const seq: number = change.seq;
    }
    await runTextAgent({ name: "test", version: "1.0.0", respond: async ({ text }) => text });
    // @ts-expect-error Credentials are mutually exclusive.
    connect({ baseUrl: "http://127.0.0.1", token: "t", agentToken: "a" });
  `,
  );
  const tsc = join(root, "node_modules/typescript/bin/tsc");
  const result = spawnSync(
    process.execPath,
    [tsc, "--strict", "--noEmit", "--module", "NodeNext", "--target", "es2023", file],
    { ...options, timeout: 30000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
