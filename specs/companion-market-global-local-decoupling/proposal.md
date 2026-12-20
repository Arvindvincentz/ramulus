---
title: "Companion Market 全局与单 Companion 解耦改造"
status: active
---

# Proposal

## 问题与动机

当前 Companion Market 直接读取 Host Library，并通过 `libraryBindings` 判断某个 Skill 或 MCP 是否对当前 Companion 生效。市场按钮又会跳转到通用 Library Market。用户因此无法判断资源到底属于 Host、全局 Companion 配置，还是某一个 Companion。

当前实现适合集中安装和复用资源，但它把三个不同层级暴露成了一条交互链路。

- Host Library 管理 Host 资源
- 全局 Companion Market 管理当前 Host 上可供 Companion 使用的能力包
- 单 Companion Market 管理某一个 Companion 的有效能力集合

这次改造需要把这三个层级在产品、数据、API、运行时和迁移上一次性拆清楚。

## 目标

1. 建立独立的全局 Companion Market。它属于当前 Host，面向所有 Companion 做能力发现、安装、版本和全局默认挂载管理。
2. 建立独立的单 Companion Market。它属于某一个 Companion，面向当前 Companion 做能力添加、移除、版本选择和凭证选择。
3. 保留 Host Library 作为一个独立资源中心。它可以向 Companion Market 提供显式导入来源，但不再是 Companion Market 的默认页面或直接数据源。
4. 让全局能力和局部能力具有清晰的继承关系。全局默认能力对所有 Companion 生效，单 Companion 可以添加、移除或恢复继承。
5. 让基础能力保持完整持续挂载。Computer、工作区上下文和原生执行能力属于系统基础能力，默认开启，不参与普通市场安装。
6. 让导入后的能力记录归 Companion Market 管理。Host Library 后续更新不会静默改变已导入的 Companion 能力。
7. 让 Host 继续拥有授权、事务、凭证和运行时组合的最终控制权。

## 术语

| 名称 | 定义 |
| --- | --- |
| Host Library | Host 级资源中心，负责保存和维护用户导入的 Skill、MCP、Connector、Instruction 及其他 Library 资源 |
| 全局 Companion Market | 当前 Host 范围内的 Companion 能力市场，负责目录、能力包安装、版本和对所有 Companion 的默认挂载策略 |
| 单 Companion Market | 某一个 Companion 的能力市场，负责该 Companion 的有效能力集合和局部覆盖 |
| 能力目录项 | 市场中用于发现和展示的稳定能力身份，包含名称、类型、描述、来源和版本摘要 |
| 能力包 | 可被 Host 安装和挂载的某个能力目录项的具体版本 |
| 全局默认挂载 | 能力包对当前 Host 上所有活动 Companion 生效的默认状态 |
| 局部覆盖 | 某一个 Companion 对全局默认状态进行启用、停用或恢复继承的记录 |
| 有效能力集合 | 经过基础能力、全局默认、局部覆盖、版本和凭证状态解析后，某个 Companion 实际可以使用的能力 |
| 导入 | 将 Host Library 或外部来源中的资源复制为 Companion Market 自己管理的能力包，并保留来源记录 |

## 范围

### In scope

- 全局 Companion Market 的页面和交互
- 单 Companion Market 的页面和交互
- Host Library 到 Companion Market 的显式导入
- Skill、MCP、Connector 和能力包的数据模型
- 全局默认挂载与局部覆盖
- Companion 运行时能力解析和持续挂载
- OAuth、Host 共享凭证和 Companion 专属凭证的归属
- SQLite 表、索引、版本迁移和回滚
- 旧 `libraryBindings` 数据迁移
- Client SDK、Host API、SSE 事件和 Workbench projection
- 缓存、批量读取、幂等、乐观更新和性能验证
- 设置、右侧能力 Tab 和市场入口之间的导航关系

### Out of scope

- 重新设计通用 Host Library Market 的第三方注册表
- 重新设计 Workspace、Agent 或项目权限模型
- 把 Companion 能力通过 MCP 暴露给 Companion
- 允许一个 Companion 直接读取另一个 Companion 的私有能力凭证
- 在本次改造中实现跨 Host 自动同步能力包
- 改变 Companion 私有 Memory 的归属和隔离规则

## 核心决策

### 全局范围使用 Host 作为边界

全局 Companion Market 指当前 Host 下的全局市场。它不是跨 Host 的云端账户市场。不同 Host 的安装、版本、凭证和默认挂载状态相互独立。

### 安装和挂载分离

全局市场中的能力包安装到 Host 后，可以选择是否作为所有 Companion 的默认能力。安装状态和挂载状态分别保存。

- 安装表示 Host 已经拥有可用的能力包
- 全局默认挂载表示所有活动 Companion 默认使用它
- 局部添加表示某一个 Companion 单独使用它
- 局部移除表示某一个 Companion 暂时不继承它

### 基础能力自动开启

Computer、完整工作区上下文、原生执行器注入和 Companion 自己的文件上下文属于基础能力。它们默认持续开启，不出现在普通 Skill、MCP、Connector 的安装列表中。

### 导入后由 Companion Market 负责

从 Host Library 导入后，Companion Market 创建自己的能力包和版本快照。Host Library 的后续编辑、暂停或删除不会直接改变已导入能力。市场会显示可更新状态，更新必须由用户确认。

### 凭证使用引用

能力包数据中不保存明文凭证。Host Vault 继续保存秘密值，Companion Market 只保存凭证引用和作用域。用户界面需要明确显示使用 Host 已连接账号，或为当前 Companion 连接专属账号。
