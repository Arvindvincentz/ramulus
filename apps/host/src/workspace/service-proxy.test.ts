import { createServer } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  buildServiceProxyHostname,
  buildServiceProxyLabel,
  ServiceProxyError,
  WorkspaceServiceProxy,
} from "./service-proxy.ts";

describe("WorkspaceServiceProxy", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("builds RFC-valid single-label hostnames, omits main/master, and hashes labels over 63 chars", () => {
    expect(buildServiceProxyHostname("dev", "main", "ramulus")).toBe("dev--ramulus.localhost");
    expect(buildServiceProxyHostname("dev", "master", "ramulus")).toBe("dev--ramulus.localhost");
    expect(buildServiceProxyHostname("web", "feat/Auth_Flow", "My App")).toBe("web--feat-auth-flow--my-app.localhost");

    const longBranch = "feat/super-long-worktree-branch-name-that-definitely-exceeds-sixty-three-dns-characters";
    const labelA = buildServiceProxyLabel("frontend-dev", `${longBranch}-a`, "monorepo");
    const labelB = buildServiceProxyLabel("frontend-dev", `${longBranch}-b`, "monorepo");
    expect(labelA.length).toBeLessThanOrEqual(63);
    expect(labelB.length).toBeLessThanOrEqual(63);
    expect(labelA).not.toBe(labelB);
  });

  it("proxies real HTTP requests and WebSocket upgrades to registered loopback services with forwarded headers", async () => {
    // 1. Start a mock local dev server supporting both HTTP and WebSocket echo.
    const devWss = new WebSocketServer({ noServer: true });
    devWss.on("connection", (ws) => {
      ws.on("message", (msg) => ws.send(`echo:${msg.toString()}`));
    });
    const devServer = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          url: req.url,
          xForwardedHost: req.headers["x-forwarded-host"],
          xForwardedProto: req.headers["x-forwarded-proto"],
          xForwardedFor: req.headers["x-forwarded-for"],
        }),
      );
    });
    devServer.on("upgrade", (req, socket, head) => {
      devWss.handleUpgrade(req, socket, head, (ws) => devWss.emit("connection", ws, req));
    });
    await new Promise<void>((resolve) => devServer.listen(0, "127.0.0.1", resolve));
    const devPort = (devServer.address() as AddressInfo).port;
    cleanups.push(async () => {
      devWss.close();
      await new Promise<void>((resolve) => devServer.close(() => resolve()));
    });

    const proxy = new WorkspaceServiceProxy();
    const route = proxy.register({
      workspaceId: "ws-1",
      service: "web",
      branch: "feat/proxy",
      project: "ramulus",
      port: devPort,
    });
    expect(route.hostname).toBe("web--feat-proxy--ramulus.localhost");

    // 2. Unregistered hostnames are ignored (returns null, zero SSRF).
    const ignored = await proxy.handleFetch(new Request("http://unknown.localhost/hello"));
    expect(ignored).toBeNull();

    // 3. Registered hostname proxies HTTP cleanly with X-Forwarded-* headers.
    const resp = await proxy.handleFetch(
      new Request("http://127.0.0.1:4317/hello?x=1", {
        headers: { host: `${route.hostname}:4317` },
      }),
      "127.0.0.1",
    );
    expect(resp).not.toBeNull();
    expect(resp!.status).toBe(200);
    const body = (await resp!.json()) as Record<string, string>;
    expect(body.url).toBe("/hello?x=1");
    expect(body.xForwardedHost).toBe(`${route.hostname}:4317`);
    expect(body.xForwardedProto).toBe("http");
    expect(body.xForwardedFor).toBe("127.0.0.1");

    // 4. WebSocket upgrade proxies end-to-end through `handleUpgrade`.
    const proxyServer = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    proxyServer.on("upgrade", (req, socket, head) => {
      if (!proxy.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const proxyPort = (proxyServer.address() as AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    });

    const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/hmr`, {
      headers: { host: `${route.hostname}:${proxyPort}` },
    });
    const echoed = await new Promise<string>((resolve, reject) => {
      ws.once("error", reject);
      ws.once("open", () => ws.send("ping-hmr"));
      ws.once("message", (data) => resolve(data.toString()));
    });
    expect(echoed).toBe("echo:ping-hmr");
    ws.close();
  });

  it("enforces loopback-only access, reserved-port & cross-workspace guards, alias cleanup, and upgrade validation", async () => {
    const proxy = new WorkspaceServiceProxy({
      publicBaseDomain: "apps.example.com",
      isReservedPort: (p) => p === 4317,
    });

    // Rejects Host's own reserved port (prevents self-proxy infinite loops).
    expect(() =>
      proxy.register({ workspaceId: "ws-1", service: "web", branch: "main", project: "demo", port: 4317 }),
    ).toThrow(ServiceProxyError);

    const route = proxy.register({
      workspaceId: "ws-1",
      service: "web",
      branch: "main",
      project: "demo",
      port: 3001,
    });
    expect(proxy.matchHost("web--demo.apps.example.com")).not.toBeNull();

    // Cross-workspace hijack fails closed with 409 conflict.
    expect(() =>
      proxy.register({ workspaceId: "ws-2", service: "web", branch: "main", project: "demo", port: 3002 }),
    ).toThrow(ServiceProxyError);

    // Non-loopback caller is ALWAYS refused (returns null, zero LAN exposure).
    const lanResp = await proxy.handleFetch(
      new Request("http://192.168.1.5:4317/secret", { headers: { host: `${route.hostname}:4317` } }),
      "192.168.1.50",
    );
    expect(lanResp).toBeNull();

    // Non-WebSocket upgrade smuggling returns 400 Bad Request on loopback.
    const srv = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    srv.on("upgrade", (req, socket, head) => {
      if (!proxy.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    const smuggleReply = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(
          `POST /smuggle HTTP/1.1\r\nHost: ${route.hostname}:${port}\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n`,
        );
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c: Buffer) => chunks.push(c));
      sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      sock.on("error", reject);
    });
    expect(smuggleReply).toContain("400 Bad Request");

    // Unregistering primary hostname also removes its publicBaseDomain alias.
    expect(proxy.unregister(route.hostname)).toBe(true);
    expect(proxy.matchHost("web--demo.apps.example.com")).toBeNull();
  });
});
