[English](README.md)

# @ramulus-ai/plugin-sdk

使用 Node 24.22.2 或更高版本，通过标准输入输出实现独立的 ACP v1 文本 Agent。Ramulus 以外部自定义 ACP Agent 进程启动它，Host 不加载此模块。请在注册前检查程序与系统权限。

```sh
npm install --save-exact --ignore-scripts @ramulus-ai/plugin-sdk@beta
```

```js
import { runTextAgent } from "@ramulus-ai/plugin-sdk";

await runTextAgent({
  name: "local-count",
  version: "1.0.0",
  respond({ text, signal }) {
    signal.throwIfAborted();
    return String([...text].length);
  },
});
```

保存为 `agent.mjs`。在自定义 ACP 设置里选择 Node 作为命令，把脚本绝对路径作为一个参数，关闭模型发现。保存前先测试握手。离线模板见 `@ramulus-ai/create-plugin`。

标准输出仅用于 ACP 消息。每个会话同一时间执行一个处理函数。请直接或异步返回文本。处理函数接收会话 ID、文本、资源链接和中止信号。请响应取消操作，并将输入和 URI 视为不可信数据。该工具不提供进程沙箱、权限询问、工具、模型凭据或持久会话恢复。
