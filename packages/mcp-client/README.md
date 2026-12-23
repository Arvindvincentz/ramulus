# @ramulus/mcp-client

[简体中文](README.zh-CN.md)

Lightweight MCP client pool (`McpClientPool`) and server health prober (`probeMcpServer`) with JSON-RPC 2.0 transports for stdio (`src/stdio.ts`), Streamable HTTP (`src/http.ts`), and legacy SSE (`src/sse.ts`), including `nextCursor` tool pagination, `McpHttpError` status surfacing (such as `401` OAuth detection), `disabledTools` filtering, and `serverInfo` extraction.

On Windows, stdio servers use the effective PATH after applying server environment overrides. The [shared launcher](../agents/README.md#windows-launch-and-isolation) resolves native programs, Node entry points, npm launchers and managed runtime shims before starting the server. For arguments that require shell metacharacters, use a native executable or Node entry point.

For Streamable HTTP, callers can supply `McpConnectionOptions.httpFetch` to route requests and session cleanup through the same transport. It defaults to the runtime’s `fetch`.

Used by `@ramulus/engine` and `@ramulus/host` (MCP Health, MCP Router, and built-in engine) to connect adopted Workspace Library MCP servers, discover tool schemas (`tools/list`), invoke tools (`tools/call`), and reap child process groups on session close.

- Entry: `src/index.ts`
- Workspace dependencies: `@ramulus/core`, `@ramulus/agents`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
