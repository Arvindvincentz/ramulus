[English](README.md)

# @ramulus-ai/sdk

供可信的 Node.js 程序连接已运行的本机 Ramulus Host。需要 Node 24.22.2 或更高版本。此包不会安装桌面端、Host 或模型服务。

```sh
npm install --save-exact --ignore-scripts @ramulus-ai/sdk@beta
```

请显式指定自己的 Host 回环地址，且只提供一种凭据。可以使用现有 Agent 会话的受限令牌，或在可信的本地程序中使用对应的操作员令牌。操作员令牌拥有完整本地权限，禁止将它传到浏览器、插件、日志或源码仓库。

```js
import { connect } from "@ramulus-ai/sdk";

const client = connect({
  baseUrl: process.env.RAMULUS_HOST_URL,
  agentToken: process.env.RAMULUS_AGENT_TOKEN,
});
const view = await client.snapshot();
console.log(view.projects.length, view.workspaces.length);
for await (const change of client.events(view.seq, AbortSignal.timeout(30_000))) {
  console.log(change.type);
  break;
}
```

操作员程序将 `agentToken` 替换为 `token`。直连仅支持 HTTP(S) 回环地址。仅允许 Unix 套接字的会话以及已配对远端 Host 请使用 Ramulus 命令行。

- `snapshot()` 返回 Host、游标和可见项目、工作区、Agent 摘要。`events(seq, signal)` 逐条返回持久事件类型和游标。同一 Host 且数据代次未变时可以从最后一个游标续接。游标过期或身份变化后重新获取快照。
- `createProject(name, id)`、`addWorkspace({ projectId, path }, id)` 和 `send(agentId, text, id)` 提交命令。省略项目 ID 会创建项目。请使用可信目录的绝对路径。发送会将对话加入队列，可能产生模型调用费用。使用 `conversation(agentId)` 可获取最近至多 20 轮对话的状态、用户消息和 Agent 回复。
- 写入前保存 `newCommandId()` 和原始输入，写入后检查回执状态。遇到 `CommandOutcomeUnknownError` 时使用 `receipt(error.commandId)`。查不到回执时结果仍未知，重试仅使用原命令 ID 和原始内容。

此预览版与同版 Host 契约配套。自动化任务建议固定版本。
