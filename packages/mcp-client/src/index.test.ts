import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectMcpServer, McpClientPool } from "./index.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

describe("@ramulus/mcp-client", () => {
  it("launches a Windows npm shim from the effective Path and preserves literal arguments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "MCP 工具 (test) "));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(
      join(dir, "test.cjs"),
      [
        'require("node:readline").createInterface({input:process.stdin}).on("line", line => {',
        "  const { id } = JSON.parse(line);",
        '  if (id !== undefined) console.log(JSON.stringify({jsonrpc:"2.0", id, result:{serverInfo:{name: JSON.stringify(process.argv.slice(2))}}}));',
        "});",
      ].join("\n"),
    );
    const args = ["-y", "@org/files", "C:\\目录 with spaces", "a&b", "%literal%"];
    if (process.platform !== "win32")
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      await expect(
        connectMcpServer("files", { transport: "stdio", command: "npx", args }, { baseEnv: { Path: dir } }),
      ).rejects.toThrow(/ENOENT.*npx/);
      await writeFile(join(dir, "npx.cmd"), '@echo off\r\nnode "%~dp0\\test.cjs" %*\r\n');
      for (const command of ["npx", `.${sep}npx.cmd`, join(dir, "npx.cmd")]) {
        const conn = await connectMcpServer(
          "files",
          {
            transport: "stdio",
            command,
            args,
            env: { Path: `"${dir}"` },
            cwd: dir,
          },
          { baseEnv: { PATH: "" } },
        );
        try {
          expect(conn.serverInfo?.name).toBe(JSON.stringify(args));
        } finally {
          await conn.close();
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("connects to a stdio MCP server, lists and invokes tools, and terminates cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-mcp-stdio-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const script = join(dir, "mock-mcp.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0.0" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ECHO:" + msg.params.arguments.text + ":" + (process.env.TEST_TOKEN || "") }], isError: false } }) + "\\n");
  }
});
`,
    );

    const pool = new McpClientPool();
    cleanups.push(() => pool.closeAll());
    await pool.addServer("demo", {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: { TEST_TOKEN: "ok-123" },
    });

    const tools = pool.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.qualifiedName).toBe("mcp__demo__echo");

    const res = await pool.callTool("mcp__demo__echo", { text: "hello" });
    expect(res.isError).toBe(false);
    expect(res.text).toBe("ECHO:hello:ok-123");
  });

  it("connects to a Streamable HTTP MCP server, preserves Mcp-Session-Id, and supports SSE responses", async () => {
    let deletedSession: string | null = null;
    let seenAuth: string | null = null;
    const server: Server = createServer(async (req, res) => {
      if (req.method === "DELETE") {
        deletedSession = req.headers["mcp-session-id"] as string;
        res.writeHead(204).end();
        return;
      }
      seenAuth = req.headers.authorization ?? null;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (body.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-xyz" });
        res.end(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }),
        );
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": "sess-xyz" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }] },
          })}\n\n`,
        );
        return;
      }
      if (body.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `pong:${req.headers["mcp-session-id"]}` }], isError: false },
          }),
        );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");

    const methods: string[] = [];
    const conn = await connectMcpServer(
      "remote",
      {
        transport: "http",
        url: `http://127.0.0.1:${address.port}/mcp`,
        headers: { Authorization: "Bearer test-secret" },
      },
      {
        httpFetch: (input, init) => {
          methods.push(init?.method ?? "GET");
          return fetch(input, init);
        },
      },
    );
    const tools = await conn.listTools();
    expect(tools.map((t) => t.name)).toEqual(["ping"]);
    const out = await conn.callTool("ping", {});
    expect(out.text).toBe("pong:sess-xyz");
    expect(seenAuth).toBe("Bearer test-secret");
    await conn.close();
    expect(deletedSession).toBe("sess-xyz");
    expect(methods).toEqual(["POST", "POST", "POST", "POST", "DELETE"]);
  });

  it("forwards enriched baseEnv PATH to stdio MCP servers and surfaces helpful ENOENT errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-mcp-env-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const script = join(dir, "mock-env-mcp.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "env", description: "Read env", inputSchema: { type: "object" } }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: process.env.RAMULUS_MANAGED_MARKER || "" }], isError: false } }) + "\\n");
  }
});
`,
    );

    const shimName = process.platform === "win32" ? "demo-mcp-shim.cmd" : "demo-mcp-shim";
    const shimPath = join(dir, shimName);
    if (process.platform === "win32") {
      await writeFile(shimPath, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    } else {
      await writeFile(shimPath, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
      await chmod(shimPath, 0o755);
    }

    const conn = await connectMcpServer(
      "shimmed",
      {
        transport: "stdio",
        command: process.platform === "win32" ? shimPath : "demo-mcp-shim",
        args: [],
      },
      {
        baseEnv: {
          ...process.env,
          PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
          RAMULUS_MANAGED_MARKER: "managed-runtime-ok",
        },
      },
    );
    cleanups.push(() => conn.close());
    const out = await conn.callTool("env", {});
    expect(out.text).toBe("managed-runtime-ok");

    await expect(
      connectMcpServer(
        "missing-uvx",
        { transport: "stdio", command: "uvx", args: ["some-server"] },
        { baseEnv: { PATH: "" }, timeoutMs: 2_000 },
      ),
    ).rejects.toThrow(/ENOENT.*uvx.*managed runtime "uv"/i);

    await expect(
      connectMcpServer(
        "missing-custom",
        { transport: "stdio", command: "definitely-not-a-real-binary-xyz", args: [] },
        { baseEnv: { PATH: "" }, timeoutMs: 2_000 },
      ),
    ).rejects.toThrow(/ENOENT.*definitely-not-a-real-binary-xyz/i);
  });
});
