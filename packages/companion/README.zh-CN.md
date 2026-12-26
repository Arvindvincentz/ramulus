# @ramulus/companion

[English](README.md)

由 Host 与 Workbench UI 共享的纯 Companion 领域目录与辅助工具。

工作区的 `AGENTS.md` 托管区块提示主会话直接处理日常工作，耗时不明时先核实工作量，只把确认耗时较长的任务交给 Worker。仅在启用 GenUI 时提示主会话使用可视化。Host 仅在当前轮次的私有目录中提供相应角色的指南。

- **目录（`src/catalog.ts`）**：17 种纯头像小动物预设（萌宠日常 / 林间伙伴 / 水岸极地三大分组）、每个物种 6–7 套多区域配色、14 种适配纯头像的多槽位叠加饰品（头饰 / 耳饰 / 眼颊 / 光饰）、多区自定义毛色/点缀色/瞳色推导、人设预设、分层抚摸反馈以及 Host 管理域描述符。
- **分享码（`src/share-code.ts`）**：紧凑型 `ramulus-companion:v1:...` 参数化捏脸外观编解码器。
- **头像呈现（`src/avatar-framing.ts`）** 将圆形、圆角方形、柔边融合和默认的角色抠图映射到第一版边框与可选蒙版。切换到主体时会重置场景缩放并保留归一化轮廓。分享码保留预设形象的呈现方式。
- **自定义形象包（`src/avatar-pack.ts`）**：`.rmcompanion` 角色包清单辅助函数、严格 SVG 净化器、姿态回退解析、旧版 `8×11` 精灵表预设以及 Agent 共创提示词构建器。
- **工作区文件（`src/workspace-files.ts`）**：非破坏性的 `AGENTS.md` 托管区块辅助函数（`<!-- RAMULUS COMPANION MANAGED BEGIN/END -->`）、`SOUL.md` 序列化与解析（更新 `# Name`、`Tone`、`Greeting`、`Rules` 同时原样保留用户自写章节）、`MATTER.md` frontmatter 与正文序列化、目录冲突与包含边界检查，以及指令字节预算统计。
- **触发器（`src/triggers.ts`）**：纯 `triggers/<slug>.yaml` 解析/序列化器、明文密钥防护、结构化过滤谓词以及白名单字段提取。
- **公开进度（`src/messages.ts`）** 供 Host 投递和工作台显示共同判定普通进度。所有已发布的消息都留在对话里。发布普通进度后，仍需给出最终答复。
- **失败分类（`src/failure.ts`）**：纯函数 `classifyCompanionFailure()`，将原始执行器与运行时错误映射为结构化 `CompanionFailureCode` 及解析出的重试延迟。
- **记忆（`src/memory.ts`）**：**严格单 Companion 私有的三层 Markdown 记忆**纯规则模块（`MEMORY.md` `<= 4 KiB`、`memory/<topic>.md` `<= 16 KiB`、`memory/.archive/YYYY-MM.md`）：YAML frontmatter 解析与序列化（`title`、`updated`、`pinned`、`expires`）、安全相对路径与符号链接越界校验、密钥扫描及字节预算约束。记忆严格归属单个 Companion 实例私有——绝不跨 Companion 或与 Workbench Agent 共享，也不写入内联 HTML 注释或后端子串索引（由 L0 `MEMORY.md` 注入 + 原生 Agentic Search 自主检索）。伙伴结合对话上下文理解[私有记忆](../../docs/zh-CN/product/companion-memory.md)里的偏好。规则库检查凭据、置顶内容修改和大幅删除，不再用词语重叠推断矛盾。
- **入口**：`src/index.ts`
- **Workspace 依赖**：`@ramulus/core`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
