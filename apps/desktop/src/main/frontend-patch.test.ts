import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { digest } from "./frontend-archive.ts";
import { frontendPatches } from "./frontend-patch.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { force: true, recursive: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "renderer-"));
  homes.push(home);
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const now = Date.now();
  const identity = { target: "desktop" as const, channel: "stable" as const, shell: "1.2.3" };
  const entry = join(home, "index.html");
  const body = Buffer.from("patched");
  const index = Buffer.from(JSON.stringify([["index.html", body.length, digest(body), false]]));
  const n = Buffer.alloc(4);
  n.writeUInt32BE(index.length);
  const archive = gzipSync(Buffer.concat([n, index, body]));
  const pointer = {
    protocol: 1,
    ...identity,
    issued: now - 500,
    expires: now + 120000,
    sequence: 1,
    percent: 100,
    commit: "a".repeat(40),
    digest: digest(archive),
    bytes: archive.length,
    index: digest(index),
  };
  const make = (patch: Record<string, unknown> = {}) => {
    const payload = JSON.stringify({ ...pointer, ...patch });
    return { payload, signature: sign("sha256", Buffer.from(payload), keys.privateKey).toString("base64") };
  };
  let response = make();
  let data = archive;
  let enabled = true;
  const request = vi.fn(async (url: Parameters<typeof fetch>[0]) => {
    if (String(url).endsWith("/index.json")) return Response.json(response);
    return new Response(new Uint8Array(data));
  });
  const start = () => frontendPatches({ ...identity, home, key, entry, enabled: () => enabled, request });
  return {
    start,
    req: new Request(pathToFileURL(entry)),
    request,
    make,
    offer: (p: Record<string, unknown>) => {
      response = make(p);
    },
    corrupt: () => {
      data = Buffer.alloc(data.length);
    },
    disable: () => {
      enabled = false;
    },
    file: join(home, "frontend-v1", "stable", "1.2.3", `${pointer.digest}.gz`),
  };
}

it("activates only at launch, keeps the renderer origin, and retains the signed bytes offline", async () => {
  const { start, req, request, file } = fixture();
  const one = start();
  expect(one.boot()).toBeUndefined();
  await one.check();
  const two = start();
  const serve = two.boot()!;
  expect(await serve(req)?.text()).toBe("patched");
  expect(serve(req)?.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect(serve(new Request("file:///other/index.html"))).toBeNull();
  expect(serve(new Request(new URL("./missing.js", req.url)))?.status).toBe(404);
  expect(two.testing()).toBe(true);
  two.finish(true);
  expect(start().boot()).toBeDefined();
  expect(request).toHaveBeenCalledTimes(3);
  writeFileSync(file, "damaged");
  expect(() => start().boot()).toThrow();
  expect(start().boot()).toBeUndefined();
  expect(await serve(req)?.text()).toBe("patched");
});

it.each([false, true])("quarantines failed boots without retrying the same release (crash=%s)", async (crash) => {
  const { start, offer, request } = fixture();
  await start().check();
  const trial = start();
  expect(trial.boot()).toBeDefined();
  if (!crash) trial.finish(false);
  expect(start().boot()).toBeUndefined();
  await start().check();
  expect(request).toHaveBeenCalledTimes(4);
  expect(start().boot()).toBeUndefined();
  offer({ sequence: 2 });
  await start().check();
  expect(start().boot()).toBeDefined();
});

it("honors a signed restore and rejects a replay or a cross-channel packet", async () => {
  const { start, offer } = fixture();
  await start().check();
  const trial = start();
  trial.boot();
  trial.finish(true);
  offer({ sequence: 2, digest: null, index: null, bytes: 0 });
  await trial.check();
  expect(start().boot()).toBeUndefined();
  offer({ sequence: 1 });
  await start().check();
  expect(start().boot()).toBeUndefined();
  offer({ sequence: 3, channel: "nightly" });
  await expect(start().check()).rejects.toThrow();
});

it("keeps the built-in entry on opt-out, expiry, bad bytes or withdrawal while downloading", async () => {
  const { start, request, make, offer, disable, corrupt } = fixture();
  offer({ expires: Date.now() - 1 });
  await expect(start().check()).rejects.toThrow();
  request.mockResolvedValueOnce(Response.json(make())).mockImplementationOnce(async () => {
    offer({ sequence: 2, percent: 0 });
    return request("https://example.invalid/archive");
  });
  await start().check();
  expect(start().boot()).toBeUndefined();
  offer({ sequence: 3 });
  corrupt();
  await expect(start().check()).rejects.toThrow(/digest/);
  expect(start().boot()).toBeUndefined();
  disable();
  request.mockClear();
  await start().check();
  expect(request).not.toHaveBeenCalled();
});
