[English](README.md)

# @ramulus-ai/create-plugin

使用 Node.js 24.x（最低 24.22.2）在自己控制的目录下创建本地文本计数示例。项目默认禁止发布，已指定同版插件 SDK。联网时在生成的目录中直接安装依赖即可。

```sh
npx --yes --ignore-scripts @ramulus-ai/create-plugin@beta local-count
cd local-count
npm install --ignore-scripts
```

生成器只创建新目录，不覆盖文件、安装依赖或自动注册 Agent。Beta 2 输出的安装命令适用于离线环境。离线时先将[同一发行版](https://github.com/ramulus-ai/ramulus/releases)的插件 SDK 压缩包放在项目的上级目录，核对 SHA-256，再按生成器提示安装。

检查 `agent.mjs`。在运行 Host 的电脑上用 `ramulus-ai executors custom-test --command node --arg "/absolute/path/to/agent.mjs"` 测试握手。请替换为真实绝对路径。用相同命令和参数将其保存为自定义 ACP Agent，关闭模型发现，然后按需修改回复函数。外部进程能够访问系统资源，请仅运行可信代码。
