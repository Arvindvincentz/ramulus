import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHostClient,
  createRemoteHostConnection,
  defaultRouteFetch,
  inspectHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "@ramulus/client";
import { HOST_MAINTENANCE_PATH } from "@ramulus/core";
import { createLocalHostControl } from "@ramulus/host-service/client";
import { expect, it } from "vitest";

it("executes a reviewed operation on its own supervisor, with opt-in and revocation checked at dispatch", {
  timeout: 75_000,
}, async () => {
  const work = mkdtempSync(join(tmpdir(), "ramulus-maintenance-"));
  const home = join(work, "profile");
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  listener.close();
  await once(listener, "close");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const control = createLocalHostControl(fileURLToPath(new URL("./main.ts", import.meta.url)), {
    HOME: work,
    CFFIXED_USER_HOME: work,
    USERPROFILE: work,
    TMPDIR: work,
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    npm_node_execpath: process.execPath,
    RAMULUS_HOME: home,
    RAMULUS_HOST_URL: baseUrl,
    RAMULUS_HOST_DEFER_POLL_MS: "350",
    RAMULUS_HOST_DEFER_IDLE_TICKS: "4",
    RAMULUS_COMPUTER_AUTOSTART: "0",
    RAMULUS_SUPERVISOR_WATCH_PARENT_PID: String(process.pid),
    RAMULUS_SKIP_SHELL_ENV: "1",
  });
  const discovery = join(home, "host-service/control.json");
  let remote: ReturnType<typeof createRemoteHostConnection> | undefined;
  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 25_000 }).toBe("complete");
    const initial = await control.status();
    const token = readFileSync(join(home, "host/token"), "utf8").trim();
    const operator = createHostClient({ baseUrl, token, retryDelaysMs: [] });
    const access = operator.deviceAccess;
    if (!access?.update || !operator.maintenance) throw new Error("Missing operator");
    const endpoint = baseUrl + HOST_MAINTENANCE_PATH;
    const pair = await operator.createPairCode();
    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ code: pair.code }),
    });
    const cookie = paired.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Missing browser session");
    const browser = await fetch(endpoint, { headers: { cookie, origin: baseUrl } });
    expect(browser.status).toBe(200);
    expect(browser.headers.get("cache-control")).toBe("no-store");
    expect(
      (
        await fetch(endpoint, {
          method: "POST",
          headers: { cookie, origin: "https://other.invalid", "content-type": "application/json" },
          body: JSON.stringify({ type: "check" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (await fetch(endpoint, { headers: { cookie, origin: baseUrl, "x-forwarded-for": "192.0.2.3" } })).status,
    ).toBe(403);
    const invite = await access.invite({ scope: "full", capabilities: ["read", "admin"], lanOrigin: baseUrl });
    const review = await inspectHostInvitation(invite, defaultRouteFetch);
    const device = await prepareDeviceRedemption(review, "Web maintenance");
    const binding = await redeemHostInvitation(invite, device, defaultRouteFetch);
    remote = createRemoteHostConnection(binding, defaultRouteFetch);
    const request = remote.client.maintenance;
    if (!request) throw new Error("Missing remote service");
    await expect(request({ type: "status" })).rejects.toMatchObject({ status: 403, code: "maintenance_forbidden" });
    const { id, capabilities } = binding.grant;
    await expect(access.update(id, { capabilities: ["read"], hostMaintenance: true })).rejects.toMatchObject({
      status: 400,
    });
    await access.update(id, { capabilities, hostMaintenance: true });
    const status = await request({ type: "check" });
    expect(status).toMatchObject({ state: "running", source: "development", protocol: 1 });
    expect(JSON.stringify(status)).not.toContain(home);
    expect(JSON.stringify(status)).not.toContain(token);
    const headers = {
      authorization: `Ramulus-Device ${binding.token}`,
      "content-type": "application/json",
      "x-ramulus-host": binding.hostId,
      "x-ramulus-epoch": binding.dataEpoch,
    };
    expect((await fetch(endpoint, { headers: { ...headers, "x-ramulus-epoch": "wrong" } })).status).toBe(409);
    expect((await fetch(endpoint, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    expect((await fetch(endpoint, { headers: { authorization: "Ramulus-Agent invalid" } })).status).toBe(403);
    expect(
      (await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ type: "check", url: baseUrl }) }))
        .status,
    ).toBe(400);
    const preview = async (mode: "idle" | "now") => {
      const result = await request({ type: "review", mode, action: "restart", version: status.version });
      if (!result.review) throw new Error("Missing review");
      return result.review.id;
    };
    const stale = await preview("now");
    await access.update(id, { capabilities, hostMaintenance: false });
    await access.update(id, { capabilities, hostMaintenance: true });
    await expect(request({ type: "apply", id: stale })).rejects.toMatchObject({ status: 409 });
    const waiting = await preview("idle");
    await expect(operator.maintenance({ type: "apply", id: waiting })).rejects.toMatchObject({ status: 409 });
    await request({ type: "apply", id: waiting });
    await expect.poll(async () => (await request({ type: "status" })).operation?.phase).toBe("waiting");
    await expect(request({ type: "cancel", id })).rejects.toMatchObject({ status: 409 });
    expect((await request({ type: "cancel", id: waiting })).operation?.phase).toBe("cancelled");
    expect((await request({ type: "apply", id: waiting })).operation?.phase).toBe("cancelled");
    const revoked = await preview("idle");
    await request({ type: "apply", id: revoked });
    await expect.poll(async () => (await request({ type: "status" })).operation?.phase).toBe("waiting");
    await access.update(id, { capabilities, hostMaintenance: false });
    await expect(request({ type: "status" })).rejects.toMatchObject({ status: 403 });
    await expect
      .poll(async () => (await operator.maintenance?.({ type: "status" }))?.operation?.failure, { timeout: 12_000 })
      .toBe("authorization");
    expect((await control.status()).instance?.id).toBe(initial.instance?.id);
    await access.update(id, { capabilities, hostMaintenance: true });
    const reenabled = await preview("idle");
    await request({ type: "apply", id: reenabled });
    await access.update(id, { capabilities, hostMaintenance: false });
    await access.update(id, { capabilities, hostMaintenance: true });
    await expect
      .poll(async () => (await request({ type: "status", id: reenabled })).operation?.failure, { timeout: 10_000 })
      .toBe("authorization");
    const restart = await preview("now");
    await request({ type: "apply", id: restart });
    remote.stop();
    await expect.poll(async () => (await control.operation(restart))?.outcome, { timeout: 25_000 }).toBe("complete");
    const replacement = await control.status();
    expect(replacement.instance?.id).not.toBe(initial.instance?.id);
    expect(replacement.instance?.hostId).toBe(initial.instance?.hostId);
    remote = createRemoteHostConnection(binding, defaultRouteFetch);
    const original = await remote.client.maintenance?.({ type: "status", id: restart });
    expect(original?.operation).toMatchObject({ id: restart, phase: "complete" });
    expect((await remote.client.maintenance?.({ type: "apply", id: restart }))?.operation).toEqual(original?.operation);
    expect((await control.status()).instance?.id).toBe(replacement.instance?.id);
    await access.update(id, { capabilities: ["read"] });
    expect((await access.update(id, { capabilities })).hostMaintenance).toBe(false);
    await access.revoke(id);
  } finally {
    remote?.stop();
    if (existsSync(discovery)) {
      const { pid } = JSON.parse(readFileSync(discovery, "utf8"));
      process.kill(pid, "SIGTERM");
      await expect
        .poll(
          () => {
            try {
              process.kill(pid, 0);
              return false;
            } catch {
              return true;
            }
          },
          { timeout: 20_000 },
        )
        .toBe(true);
    }
    rmSync(work, { recursive: true, force: true });
  }
});
