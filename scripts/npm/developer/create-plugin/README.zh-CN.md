[English](README.md)

# @ramulus-ai/create-plugin

生成使用 ACP 的本地文本计数示例，创建的 Node 项目默认禁止发布。请使用 Node 24.22.2 或更高版本，在自己控制的目录中运行已安装的命令。

```sh
create-ramulus-plugin local-count
cd local-count
npm install --ignore-scripts
```

离线环境可直接安装同版的 `@ramulus-ai/plugin-sdk` 压缩包。生成器只创建新目录，不覆盖文件、安装依赖或自动注册 Agent。

检查 `agent.mjs`。在运行 Host 的电脑上用 `ramulus-ai executors custom-test --command node --arg "/absolute/path/to/agent.mjs"` 测试握手。请替换为真实绝对路径。用相同命令和参数将其保存为自定义 ACP Agent，关闭模型发现，然后按需修改回复函数。外部进程能够访问系统资源，请仅运行可信代码。
