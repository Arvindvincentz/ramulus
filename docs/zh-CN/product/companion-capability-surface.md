# Companion 能力界面

[English](../../en/product/companion-capability-surface.md)

这份文档记录 Companion 设置、能力页、Companion 市场和右侧栏项目浏览器的产品约定。

## 产品模型

Companion 默认使用完整的 Host 上下文。

- 默认使用完整权限模式。
- 默认可以访问 Host 当前以及未来的全部项目、工作区和工作树。
- Host Library 中所有处于启用状态的 MCP、Skill、Instruction 和 Connector 会持续挂载到 Companion。
- Computer 默认开启，使用安全的后台隔离模式并拦截密码字段。
- 历史数据里的显式停用记录继续作为兼容例外，迁移策略确认后再处理。

Host 仍然负责授权、持久化、安装和执行。Companion 界面不再暴露第二套工作区权限系统。

## 设置

Companion 设置按用途分成几个聚焦的 Tab。

| Tab | 作用 |
| --- | --- |
| 身份与气质 | 编辑名字、语气、外观和 `SOUL.md` |
| 对话与执行器 | 编辑模型、执行器、权限模式、会话和 Companion 目录 |
| 能力 | 打开当前 Companion 的能力页和市场 |
| 生命周期管理 | 管理置顶、暂停、恢复、归档和删除 |

项目与工作树已经从设置中移除。设置页不再包含工作区关联操作、工作区权限层级或 Host 工作区策略选择。Companion 自己的目录仍然保留在“对话与执行器”中。

## 能力

独立的能力页按 Companion 展示当前状态。

- 使用真实 Library 图标展示当前活跃的 MCP 和 Skill
- 展示持续挂载状态
- 展示 MCP 健康状态，需要时提供 OAuth 登录恢复
- 展示 Composio 连接状态和已连接应用
- 提供进入 Companion 市场和 Host Library 的入口

能力页不提供逐项开关。Host Library 中新安装或更新的活跃资源会自动对 Companion 生效。历史显式停用记录会显示为不可用，并保留为兼容性出口。

## Companion 市场

Companion 市场是当前 Companion 专属的发现入口。它使用 Host Library 的目录和安装记录，同时提供面向当前 Companion 的聚焦视图。

- 页面标题显示当前 Companion。
- 使用推荐、已挂载、全部筛选目录。
- 每个资源使用真实 Library 图标。
- 资源卡片说明当前是否已挂载，或仍在 Library 中可用。
- 连接应用进入现有 Composio 流程。
- 安装和更新继续由 Host Library 完成。

市场不会创建第二套安装存储，也不会为正常的活跃资源创建逐 Companion 的开关状态。

## 右侧栏项目浏览器

项目与工作树继续保留在右侧栏，作为更接近 Workbench 的浏览和操作区域。这里是工作台入口，不是设置表单。

- 项目下面展示所属工作区。
- Worktree 家族保留父子关系。
- 工作区行可以打开 Agents、Files 和 Changes。
- 用户可以提及工作区、在 Companion 旁侧打开 Agent、新建 Worktree，或在 Workbench 中打开工作区。
- 右侧栏只展示完整的项目层级，不显示只读、可读写、未授权或关联状态标签。
- 右侧栏不再提供关联或取消关联按钮。

文件区域继续保留 Files 和 Artifacts 两个子 Tab。Computer 在能力上下文中处理，不再作为 Files 的子 Tab 出现。

## Computer 默认行为

Computer 是 Companion 的内置能力。

- 新建 Companion 默认开启 Computer。
- 默认隔离模式为 `background_only`。
- 默认拦截密码字段。
- 右侧能力上下文可以展示活动会话和就绪状态。
- 已有持久化数据中 `computerScope: null` 继续兼容，是否迁移由后续明确决策决定。

## 数据归属和边界

| 数据 | 负责方 |
| --- | --- |
| MCP、Skill、Instruction 和 Connector 的安装与版本 | Host Library |
| Companion 能力投影 | Companion 能力页 |
| Host 授权和执行 | Host |
| Companion 私有文件和记忆 | Companion 目录 |
| 工作区浏览和 Workbench 操作 | 右侧栏项目浏览器 |

Ramulus 自身能力继续通过原生入口注入。外部 MCP、Skill、Instruction 和 Connector 继续由 Workspace Library 管理。

## 验证目标

新的隔离 fixture 至少要验证以下路径。

- 设置中没有项目与工作树 Tab，也没有工作区权限区块。
- 设置仍然可以打开当前 Companion 的能力页。
- 能力页显示持续挂载状态，不显示逐项开关。
- Companion 市场使用真实 Library 图标，安装仍然由 Host Library 负责。
- 右侧栏显示完整项目层级，不显示权限标签，也没有关联按钮。
- 新建 Companion 默认开启 Computer。
