# Specification

## 产品要求

### R1 市场分层

系统必须提供两个 Companion Market 作用域。

- 全局作用域属于当前 Host，面向所有 Companion 管理能力目录、能力包、版本和全局默认挂载。
- 局部作用域属于一个 Companion，面向当前 Companion 管理有效能力、局部添加、局部移除和版本选择。

Host Library 作为独立的第三方资源中心保留。Companion Market 可以从 Host Library 导入，但不能把 Host Library 页面作为 Companion Market 的默认页面。

### R2 作用域切换

用户从全局入口进入市场时，不需要先选择 Companion。页面必须明确显示当前 Host 范围。

用户从右侧边栏的能力 Tab或 Companion 设置进入市场时，页面必须明确显示当前 Companion。所有主要操作都必须带有当前 Companion 语义。

页面切换不得通过复用 `library:sec`、`library:marketKind` 或通用 Library destination 状态实现。

### R3 全局目录与安装

全局市场必须支持以下状态。

- 可发现
- 已安装
- 全局默认
- 可更新
- 需要登录
- 健康检查失败
- 已暂停

安装能力包和设置为全局默认必须是两个可以独立表达的状态。全局安装不会隐式改变单 Companion 的局部覆盖记录。

### R4 局部能力管理

单 Companion 市场必须支持以下操作。

- 添加已安装能力
- 从 Host Library 导入并添加
- 移除当前 Companion
- 恢复全局默认
- 选择当前 Companion 固定版本
- 跟随全局版本
- 连接 Host 共享账号
- 连接 Companion 专属账号
- 对需要授权的能力进行重试

移除局部能力时，系统应保存局部停用覆盖，以便阻止全局默认重新挂载。用户选择恢复全局默认时，系统应删除局部覆盖。

### R5 基础能力

Computer、完整工作区上下文、原生执行器注入和 Companion 私有文件上下文属于系统基础能力。

- 新建 Companion 默认开启
- 持续挂载
- 不出现在普通 Skill、MCP 或 Connector 安装列表
- 不提供普通市场移除按钮
- 仍然通过 Host 的安全策略和权限边界执行

### R6 导入语义

从 Host Library 导入必须创建 Companion Market 自己的能力包快照。

- 导入携带 `expectedRevision`
- 同一来源版本和 digest 重复导入返回已有结果
- Host Library 后续修改不会静默修改 Companion Market package
- 产生新版本时显示可更新状态
- 导入失败必须保留清晰的可恢复状态
- 导入操作可以在全局作用域或局部作用域发起

全局导入默认提供设为所有 Companion 默认能力的选项。局部导入默认只添加到当前 Companion。

### R7 版本与更新

系统必须保存不可变的能力包版本。全局默认和局部 assignment 只能引用已成功安装和校验的 package。

- 全局跟随模式使用全局当前 package
- 局部固定模式使用指定 package
- 全局更新不能覆盖局部固定模式
- 健康检查失败时保留旧版本
- 正在运行的 session 不得被半安装状态覆盖
- 删除 package 前必须检查引用和运行中的 session

### R8 运行时一致性

运行时必须从 Effective Capability Resolver 获取 Companion 的有效能力集合。

有效能力集合变化后，系统必须更新 runtime digest，并按照现有 Companion runtimeRevision 规则处理 native session。

凭证恢复可以只刷新健康状态和 mount。只有能力内容、工具集合或执行配置变化时才触发需要重启的 runtimeRevision 变化。

### R9 数据归属

权威数据归属如下。

| 数据 | 权威所有者 |
| --- | --- |
| Host Library entry 和 Host Library revision | Host Library |
| Companion Market catalog item | 全局 Companion Market |
| Companion Market package | 全局 Companion Market |
| 全局默认挂载 | 全局 Companion Market |
| 局部 Companion assignment | 单 Companion Market |
| 有效能力 projection | Host Resolver 派生数据 |
| mount ledger | Host 可重建缓存 |
| secret 值 | Host Secret Vault |
| Companion 私有文件和 Memory | Companion 目录 |

### R10 存储一致性

所有配置写入必须经过 Host 事务边界。SQLite schema 版本升级必须包含顺序 forward migration，并在迁移前创建 WAL 一致备份。

涉及多个表的操作必须保持原子性。

- 导入能力包并创建 assignment
- 切换全局默认 package
- 添加或移除局部能力
- 更新凭证作用域
- 删除 Companion 时清理局部 assignment

### R11 幂等与恢复

所有安装、导入、更新和 assignment 写入必须接受 command ID 和 expected revision。

当客户端丢失响应时，客户端必须可以通过原始 command ID 查询 receipt，不得盲目重复安装或重复导入。

重复提交相同 command ID 和 payload hash 必须返回同一个结果。相同资源的并发更新必须返回冲突并提供重新读取路径。

### R12 缓存与读取

Workbench 页面不得读取完整 Host Library 后再自行计算 Companion 状态。

- 全局页面读取全局 catalog projection
- 单 Companion 页面读取 effective capability projection
- 预览或挂载时按需读取 package body
- secret 永不进入普通列表 projection
- 同一 Host 的重复读取必须共享 in-flight request
- 目录和 effective projection 使用明确的 revision 作为缓存失效依据

### R13 权限与隔离

- 全局市场写入需要 Host Library 管理权限
- 局部市场写入需要当前 Companion 配置权限
- 一个 Companion 不能读取另一个 Companion 的 secret 内容
- package 内容不能写出 Host 私有能力包目录
- 外部来源和 Host Library 来源都必须经过 Core schema 校验
- 已归档 Companion 不得继续触发新的运行时挂载

### R14 旧数据迁移

迁移必须把当前有效的 Host Library Skill 和 MCP 转换为全局默认挂载，以保持当前完整持续挂载行为。

迁移必须正确处理以下旧数据。

- Host `libraryBindings.mode = enable`
- Host `libraryBindings.mode = disable`
- Companion `libraryBindings.mode = enable`
- Companion `libraryBindings.mode = disable`
- `pinnedRevision`
- 旧 Connector grant
- 已禁用或仅当前机器关闭的 Library entry
- 不可读取或缺少历史版本的 entry

无法恢复到精确版本时，必须标记为需要重新导入或需要选择版本，禁止静默升级。

迁移期间旧客户端可以读取派生的兼容 `libraryBindings` projection，但旧客户端的写入不得覆盖新数据模型。

### R15 UI 结构

全局 Companion Market 使用以下结构。

```text
Companion Market
  当前 Host
  推荐 · 全部 · 已安装 · 全局默认 · 待处理

  能力目录
  能力包详情
  从 Host Library 导入
```

单 Companion Market使用以下结构。

```text
Cloud · 能力
  已启用 · 推荐 · 全部

  当前 Companion 的能力
  从 Host Library 导入
  添加能力
```

右侧能力 Tab必须使用真实图标。Computer 显示为系统能力，不单独放进 Computer 分组。

### R16 Host Library 入口

Host Library 在 Companion Market 中只通过明确的次级入口出现。

推荐文案如下。

- 从 Host Library 导入
- 导入已有资源
- 查看 Host Library 中的资源

“打开 Library”不能作为 Companion Market 的主要按钮，也不能作为空状态的唯一解释。

### R17 事件与 projection

Host 必须发布全局和局部变化事件。

- `companionMarket.catalog.updated`
- `companionMarket.package.updated`
- `companionMarket.globalAssignment.updated`
- `companion.capability.updated`
- `companion.capability.mount.updated`
- `companion.capability.health.updated`

事件必须携带 host、companion 或 package 的必要 ID、revision 和状态。事件不得包含 token、API key、header secret 或原始 OAuth 返回值。

### R18 可观测性

Host 必须记录以下事件的结构化审计信息。

- package install
- Host Library import
- global default change
- local assignment change
- credential scope change
- version update
- mount success
- mount failure
- migration result

日志中不得写入 secret 明文。失败信息需要包含可定位的 package ID、catalog item ID、companion ID 和 receipt ID。

## API 要求

API 的最终命名可以在实现阶段根据现有 Router 约定调整，但必须覆盖以下语义。

| 作用域 | 读取 | 写入 |
| --- | --- | --- |
| 全局 | catalog、packages、global assignments、pending updates | install、import、update、global enable、global disable |
| 局部 | effective capabilities、local overrides、health | add、remove、reset、pin、follow global、credential select |
| 运行时 | mount status、runtime digest、health | refresh mount、retry health |

所有 mutation 必须具备 receipt、revision、幂等和冲突恢复语义。

## Acceptance Criteria

### 产品验收

- [ ] [#T1] 用户可以从全局入口打开当前 Host 的 Companion Market，不需要先选择 Companion。
- [ ] [#T2] 用户可以从 Cloud 的能力 Tab打开只针对 Cloud 的 Companion Market。
- [ ] [#T3] 全局页面和局部页面的标题、范围标签和主要按钮能清楚表达作用域。
- [ ] [#T4] Companion Market 中不存在直接跳转 Host Library 的主要按钮。
- [ ] [#T5] 从 Host Library 导入后，页面回到发起导入的作用域，并显示来源和状态。
- [ ] [#T6] Computer 以系统基础能力显示，默认开启，不出现在普通能力分组中。

### 数据验收

- [ ] [#T7] 全局默认能力对所有活动 Companion 生效。
- [ ] [#T8] 单 Companion 局部启用可以添加一个未设置为全局默认的能力。
- [ ] [#T9] 单 Companion 局部停用可以覆盖全局默认，恢复继承可以撤销该覆盖。
- [ ] [#T10] 局部固定版本不被全局更新覆盖。
- [ ] [#T11] Host Library 的后续修改不会静默修改已导入的 Companion Market package。
- [ ] [#T12] secret 只存在于 Host Vault，普通 projection 和 SSE 不含 secret。

### 迁移验收

- [ ] [#T13] 现有有效 Library entry 迁移后继续被所有既有 Companion 持续挂载。
- [ ] [#T14] 旧 Host 与 Companion disable binding 迁移后仍然保持停用效果。
- [ ] [#T15] pinnedRevision 可以映射到对应不可变 package，无法映射时显示恢复状态。
- [ ] [#T16] 迁移失败时数据库和能力包目录都可以回滚。
- [ ] [#T17] 旧客户端读取兼容 projection 时不会改变新模型。

### 运行时验收

- [ ] [#T18] Companion runtime 只从 Effective Capability Resolver读取能力。
- [ ] [#T19] 能力内容变化更新 runtime digest，并按照 runtimeRevision 规则处理 session。
- [ ] [#T20] OAuth 恢复只更新健康状态和 mount，不无条件重置 Companion session。
- [ ] [#T21] package mount 失败只影响相关 Companion，并提供可恢复状态。

### 性能验收

- [ ] [#T22] warm cache 打开全局市场只需要一次 catalog projection 请求。
- [ ] [#T23] warm cache 打开单 Companion 能力页只需要一次 effective capability 请求。
- [ ] [#T24] 1000 个目录项首屏不读取 package body。
- [ ] [#T25] 100 个 Companion 的全局默认变更使用批量写入和分批事件，不产生串行 N 次写入。

### 工程验收

- [ ] [#T26] Core contract、Host use case、Client SDK 和 Workbench projection 都有对应测试。
- [ ] [#T27] SQLite schema bump 有顺序 migration、WAL 备份、失败回滚和已有数据库升级测试。
- [ ] [#T28] Companion Market 页面不再直接依赖 `useHostTree().library` 计算当前 Companion 能力。
- [ ] [#T29] Companion Market 页面不再通过 `library:sec` 或 `api.go("library")` 作为主要导航路径。
- [ ] [#T30] 桌面、平板和手机的全局入口、局部入口、导入流程和空状态完成视觉验证。
