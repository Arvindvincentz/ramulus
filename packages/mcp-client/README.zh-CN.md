# @ramulus/mcp-client

[English](README.md)

轻量级 MCP 客户端池（`McpClientPool`）与服务器健康探测器（`probeMcpServer`），内置基于 JSON-RPC 2.0 的 stdio（`src/stdio.ts`）、Streamable HTTP（`src/http.ts`）与旧版 SSE（`src/sse.ts`）传输实现，支持 `nextCursor` 工具分页、`McpHttpError` 状态透传（例如 `401` OAuth 识别）、`disabledTools` 过滤以及 `serverInfo` 提取。

使用流式 HTTP 时，调用方可通过 `McpConnectionOptions.httpFetch` 指定请求和会话清理共用的传输方式。默认使用运行环境的 `fetch`。

供 `@ramulus/engine` 与 `@ramulus/host`（MCP Health、MCP Router 与内置执行器）使用，用于连接已采纳的 Workspace Library MCP 服务器、发现工具 Schema（`tools/list`）、调用工具（`tools/call`），并在会话关闭时回收子进程组。

- 入口：`src/index.ts`
- Workspace 依赖：`@ramulus/core`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
