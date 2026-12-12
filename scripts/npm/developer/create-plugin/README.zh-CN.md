[English](README.md)

# @ramulus-ai/create-plugin

生成使用 ACP 的本地文本计数示例，创建的 Node 项目默认禁止发布。请使用 Node 24.22.2 或更高版本，在自己控制的目录中放入[同一发行版](https://github.com/ramulus-ai/ramulus/releases)的 `ramulus-ai-plugin-sdk-VERSION.tgz`，核对 SHA-256。下方的 `VERSION` 请替换为生成器显示的实际版本。

```sh
create-ramulus-plugin local-count
cd local-count
npm install --ignore-scripts --offline ../ramulus-ai-plugin-sdk-VERSION.tgz
```

生成器只创建新目录，不覆盖文件、安装依赖或自动注册 Agent。使用本地压缩包安装无需连接注册表。

检查 `agent.mjs`。在运行 Host 的电脑上用 `ramulus-ai executors custom-test --command node --arg "/absolute/path/to/agent.mjs"` 测试握手。请替换为真实绝对路径。用相同命令和参数将其保存为自定义 ACP Agent，关闭模型发现，然后按需修改回复函数。外部进程能够访问系统资源，请仅运行可信代码。
