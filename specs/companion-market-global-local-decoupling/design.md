# Design

## 总体架构

```mermaid
flowchart TD
  H["Host Library"] -->|显式导入| I["Companion Market Import Adapter"]
  R["Marketplace or local source"] -->|安装或导入| I
  I --> P["Host-scoped Companion Market Packages"]
  C["Companion Market Catalog"] --> P
  P --> G["Global Default Assignments"]
  P --> L["Per-Companion Assignments"]
  G --> E["Effective Capability Resolver"]
  L --> E
  B["Built-in Baseline Capabilities"] --> E
  E --> M["Companion Runtime Mount"]
  E --> V["Workbench Capability Projection"]
```

产品边界和数据边界保持一致。

- Host Library 提供资源来源和 Host 级资源管理
- Companion Market 保存自己的能力目录和能力包
- Global Default Assignments 保存对全部 Companion 的默认选择
- Per-Companion Assignments 保存单个 Companion 的局部覆盖
- Effective Capability Resolver 生成唯一的运行时真相
- Workbench 只读取 Companion Market projection，不直接读取 Host Library 作为 Companion 页面数据源

## 三层产品边界

### Host Library

Host Library 保留现有职责。

- 管理 Host 级 Skill、MCP、Connector、Instruction 和插件资源
- 管理来源、安装、版本、暂停和 Host 级凭证
- 为 Workspace、Agent 和 Companion Market 提供资源导入
- 保留通用 Library Market 的用户界面

Host Library 不再负责解释某个 Companion 当前使用了哪些能力。

### 全局 Companion Market

全局市场在当前 Host 内只有一份。用户可以从 Companion 目录顶部、全局能力入口或右侧能力入口的市场菜单进入。

它提供以下区域。

- 推荐
- 全部目录
- 已安装能力包
- 全局默认能力
- 待更新和异常能力
- 从 Host Library 导入

全局页面的主语是“这个 Host 可以给 Companion 提供哪些能力”。页面不能要求用户先选择一个 Companion。

全局市场的主要操作如下。

- 安装能力包
- 从 Host Library 导入
- 更新能力包
- 设置为所有 Companion 默认能力
- 取消全局默认挂载
- 查看哪些 Companion 额外使用了该能力
- 管理 Host 共享账号

### 单 Companion Market

单 Companion 页面在右侧边栏第四个大 Tab“能力”中打开，也可以从 Companion 设置的“能力”Tab进入。

它提供以下区域。

- 当前已启用
- 推荐给当前 Companion
- 当前 Host 已安装但尚未添加
- 当前 Companion 的异常能力
- 从 Host Library 导入

页面的主语是“这个 Companion 会使用哪些能力”。它不展示 Host Library 的内部安装目标、Workspace 绑定或旧的 `libraryBindings` 名称。

单 Companion 的主要操作如下。

- 添加到当前 Companion
- 移除当前 Companion
- 恢复全局默认
- 为当前 Companion 选择版本
- 使用 Host 已连接账号
- 为当前 Companion 连接账号
- 查看健康状态和恢复操作

## 全局与局部的继承规则

有效能力按照以下顺序计算。

```text
基础能力
  + 全局默认挂载的能力包
  + 当前 Companion 的局部启用
  - 当前 Companion 的局部停用
  = 当前 Companion 有效能力集合
```

优先级规则如下。

1. 基础能力始终启用。它们不受市场移除操作影响。
2. 局部停用覆盖全局默认挂载。
3. 局部启用可以添加未设置为全局默认的能力包。
4. 没有局部记录时继承全局默认状态。
5. 局部恢复继承会删除局部记录。
6. 未安装、被暂停、校验失败或缺少凭证的能力不能进入运行时挂载。
7. 归档 Companion 不参与全局默认挂载，但保留自己的局部记录以便恢复。

为了保留当前产品的完整持续挂载行为，迁移时所有当前处于有效状态的 Host Library Skill 和 MCP 都会生成全局默认挂载记录。用户可以在全局市场中取消某个能力的全局默认，也可以在单 Companion 页面中局部停用。

## 数据模型

### 能力目录项

`CompanionMarketCatalogItem` 表示稳定的能力身份，不等于某个已安装版本。

```ts
{
  catalogItemId: string,
  hostId: string,
  kind: "skill" | "mcp" | "connector" | "pack",
  slug: string,
  name: string,
  description: string,
  iconRef: string | null,
  sourceKind: "builtin" | "market" | "host_library" | "local" | "github",
  sourceRef: string | null,
  latestVersion: string | null,
  latestDigest: string | null,
  status: "available" | "installed" | "update_available" | "unavailable",
  metadata: Record<string, unknown>,
  revision: number,
  createdAt: number,
  updatedAt: number
}
```

`catalogItemId` 在同一个 Host 内稳定。来源变化时保留身份，内容变化通过版本和 digest 表达。

### 能力包

`CompanionMarketPackage` 表示一个可安装、可验证和可挂载的具体版本。

```ts
{
  packageId: string,
  catalogItemId: string,
  hostId: string,
  version: string,
  contentDigest: string,
  sourceKind: "builtin" | "market" | "host_library" | "local" | "github",
  sourceEntryId: string | null,
  sourceRevision: number | null,
  installState: "installing" | "ready" | "needs_auth" | "error" | "removed",
  contentRef: string,
  config: Record<string, unknown>,
  credentialPolicy: "host_shared" | "companion_optional" | "companion_required" | "none",
  installedAt: number,
  updatedAt: number,
  lastHealthAt: number | null,
  error: string | null
}
```

能力包内容使用 Host 私有目录中的内容寻址存储。不同来源产生相同 digest 时可以复用底层对象，但能力包记录和来源记录保持独立。

### 全局默认挂载

```ts
{
  assignmentId: string,
  hostId: string,
  catalogItemId: string,
  packageId: string,
  mode: "enabled" | "disabled",
  pinnedPackageId: string | null,
  revision: number,
  updatedAt: number
}
```

全局记录只表达对所有活动 Companion 的默认选择。它不保存单 Companion 的局部状态。

### 单 Companion 局部覆盖

```ts
{
  assignmentId: string,
  hostId: string,
  companionId: string,
  catalogItemId: string,
  packageId: string | null,
  mode: "enabled" | "disabled" | "inherit",
  credentialScope: "host_shared" | "companion",
  credentialId: string | null,
  revision: number,
  updatedAt: number
}
```

`inherit` 是 API 输入语义。持久化时优先删除局部记录，避免保存大量无意义的继承行。局部记录只保存相对于全局默认的差异。

### 有效能力投影

```ts
{
  companionId: string,
  catalogItemId: string,
  packageId: string,
  kind: "skill" | "mcp" | "connector" | "pack",
  source: "builtin" | "global_default" | "companion_override",
  enabled: boolean,
  status: "ready" | "needs_auth" | "error" | "unavailable",
  credentialScope: "host_shared" | "companion" | "none",
  tools: string[],
  runtimeDigest: string,
  updatedAt: number
}
```

它是只读 projection。运行时、右侧能力页和 Companion Market 都从这一投影读取有效状态。

## SQLite 存储

建议新增以下表。表中的 `data` 字段保存经过 Core schema 校验的扩展对象，稳定查询字段单独列出并建立索引。

```sql
CREATE TABLE companion_market_catalog (
  catalog_item_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  slug TEXT NOT NULL,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(host_id, slug)
);

CREATE TABLE companion_market_packages (
  package_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  catalog_item_id TEXT NOT NULL REFERENCES companion_market_catalog(catalog_item_id),
  version TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  install_state TEXT NOT NULL,
  data TEXT NOT NULL,
  installed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(host_id, catalog_item_id, version, content_digest)
);

CREATE TABLE companion_market_global_assignments (
  host_id TEXT NOT NULL,
  catalog_item_id TEXT NOT NULL REFERENCES companion_market_catalog(catalog_item_id),
  package_id TEXT NOT NULL REFERENCES companion_market_packages(package_id),
  mode TEXT NOT NULL,
  pinned_package_id TEXT,
  revision INTEGER NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(host_id, catalog_item_id)
);

CREATE TABLE companion_capability_assignments (
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  catalog_item_id TEXT NOT NULL REFERENCES companion_market_catalog(catalog_item_id),
  package_id TEXT,
  mode TEXT NOT NULL,
  credential_scope TEXT NOT NULL,
  credential_id TEXT,
  revision INTEGER NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(companion_id, catalog_item_id)
);

CREATE TABLE companion_capability_mounts (
  companion_id TEXT NOT NULL REFERENCES companions(companion_id) ON DELETE CASCADE,
  catalog_item_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  runtime_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(companion_id, catalog_item_id)
);
```

补充索引如下。

- `companion_market_catalog(host_id, kind, status, updated_at)`
- `companion_market_packages(host_id, catalog_item_id, install_state)`
- `companion_market_global_assignments(host_id, mode)`
- `companion_capability_assignments(companion_id, mode, updated_at)`
- `companion_capability_mounts(companion_id, status, updated_at)`

`companion_capability_mounts` 是可重建缓存，不是权威配置。配置变更时可以先提交权威记录，再异步或同步刷新 mount projection。运行时发现 projection 缺失时必须能从权威记录重建。

## 文件存储

能力包文件放在 Host 私有数据目录中，不能放进 Companion 用户可编辑的工作区目录。

```text
<dataDir>/state/companion-market/
  catalog/
  packages/<contentDigest>/
  imports/<packageId>/
  manifests/<packageId>.json
  mounts/<companionId>/
```

- `packages/<contentDigest>` 保存去重后的不可变内容
- `imports/<packageId>` 保存导入时的来源快照和校验信息
- `manifests` 保存能力包的可审计清单
- `mounts/<companionId>` 保存运行时准备结果或软链接清单

Secret Vault 继续保存 OAuth token、API key 和 header secret。文件中只保存 credential ID。

## Host Library 导入

导入采用适配器，不允许 Companion UI 直接复制 `LibraryEntry` 到 Companion 配置。

```mermaid
sequenceDiagram
  participant UI as Companion Market
  participant Host as Host
  participant Lib as Host Library
  participant Vault as Secret Vault
  participant Run as Runtime

  UI->>Host: import from host library(entryId, expectedRevision)
  Host->>Lib: read entry and revision
  Host->>Host: validate supported kind and source
  Host->>Host: copy content and create package snapshot
  Host->>Vault: resolve or reference credential metadata
  Host->>Host: commit catalog, package and assignment transaction
  Host-->>UI: receipt with package and effective state
  Host->>Run: refresh affected Companion mounts
  Run-->>Host: mount health
  Host-->>UI: capability.updated and mount.updated
```

导入规则如下。

- 必须携带 `expectedRevision`，避免导入过期资源
- 重复导入相同 Host entry、revision 和 digest 时返回已有 package
- 导入不会删除或修改 Host Library entry
- 导入完成后默认进入当前操作范围
- 从全局市场导入时默认提供“设为所有 Companion 默认能力”选项
- 从单 Companion 市场导入时默认只添加到当前 Companion
- Host Library 更新后只产生 `update_available`
- 更新操作创建新的不可变 package，再切换全局或局部引用

## 版本策略

- 每个能力包版本不可变
- 全局默认记录引用当前 package
- 单 Companion 可以跟随全局版本，或固定到某个 package
- 全局更新不会覆盖局部固定版本
- 局部跟随全局时删除 `packageId` 固定引用
- 更新前先做 schema 校验、digest 校验和健康检查
- 健康检查失败时保留旧版本和旧 mount
- 清理旧版本前确认没有局部固定引用和运行中的 session

## 凭证策略

能力包配置和秘密值分离。

| 场景 | 存储方式 | UI 表达 |
| --- | --- | --- |
| Host 共享账号 | Host Vault credential | 使用 Host 已连接账号 |
| Companion 专属账号 | Host Vault credential，assignment 指向 | 使用当前 Companion 专属账号 |
| 无需账号 | 不保存 credential ID | 无需登录 |
| 需要账号但未连接 | assignment 保留需求状态 | 需要连接账号 |

不同 Companion 不能通过能力记录读取其他 Companion 的 credential ID 以外的信息。运行时由 Host 根据当前 Companion 身份解析凭证。

## 运行时挂载

`workspace-sync` 和 MCP 运行时不再直接解析 `HostCompanionDefaults.libraryBindings` 与 `CompanionInstanceConfig.libraryBindings`。

新增 `CompanionCapabilityService`，提供以下能力。

- `resolveEffectiveCapabilities(companionId)`
- `prepareMount(companionId)`
- `refreshMount(companionId, reason)`
- `health(companionId)`
- `getRuntimeDigest(companionId)`
- `importFromLibrary(entryId, scope)`
- `assignGlobal(catalogItemId, packageId, mode)`
- `assignLocal(companionId, catalogItemId, mode)`

运行时配置指纹必须包含有效能力集合的排序后 digest。能力变化会更新 `runtimeRevision`，并让需要重启的 native session 按现有恢复规则重建。凭证状态变化可以单独触发健康恢复，不应无条件重置整个 Companion session。

## API 与事件

### 全局市场

- `GET /api/companion-market/catalog`
- `GET /api/companion-market/packages`
- `GET /api/companion-market/global-assignments`
- `POST /api/companion-market/import-host-library`
- `POST /api/companion-market/packages/install`
- `POST /api/companion-market/packages/:packageId/update`
- `PATCH /api/companion-market/catalog/:catalogItemId/global`

### 单 Companion 市场

- `GET /api/companions/:companionId/capabilities`
- `GET /api/companions/:companionId/capabilities/catalog`
- `POST /api/companions/:companionId/capabilities/import-host-library`
- `PATCH /api/companions/:companionId/capabilities/:catalogItemId`
- `POST /api/companions/:companionId/capabilities/:catalogItemId/reset`
- `POST /api/companions/:companionId/capabilities/:catalogItemId/update`

所有写操作都要支持 command ID、expected revision、幂等恢复和 receipt 查询。涉及全局与局部同时改变的导入操作必须在一个 Host 事务内提交。

### SSE 事件

- `companionMarket.catalog.updated`
- `companionMarket.package.updated`
- `companionMarket.globalAssignment.updated`
- `companion.capability.updated`
- `companion.capability.mount.updated`
- `companion.capability.health.updated`

事件中只发送必要的 projection 和 revision。敏感凭证信息不进入事件。

## Workbench 交互

### 全局入口

全局市场入口显示当前 Host 名称和 Companion 数量。页面中的范围标签使用“当前 Host”。

主操作为“添加能力”。次级操作为“从 Host Library 导入”。

全局市场不显示具体 Companion 的权限、Workspace 或 Agent 安装目标。需要查看影响范围时，显示“所有 Companion”或列出具体 Companion 名称。

### 单 Companion 入口

右侧边栏第四个大 Tab使用“能力”图标和名称。进入后展示当前 Companion 名称、状态和有效能力集合。

主操作为“添加能力”。次级操作为“从 Host Library 导入”。

能力卡片显示真实图标、用途、类型、健康状态和账号状态。基础 Computer 能力显示为系统能力，不提供安装按钮，也不进入 MCP 或 Skill 分组。

### 设置入口

Companion 设置的“能力”Tab只作为当前 Companion 能力页的入口和摘要。设置中不出现 Host Library 的全局管理卡片，也不出现项目与工作树、工作区权限层级或旧 binding 文案。

## 缓存与性能

- 全局目录按 `hostId + catalogRevision + locale` 缓存
- 单 Companion 有效能力按 `hostId + companionId + effectiveRevision` 缓存
- 页面首次打开只读取摘要 projection，不读取全部 Skill 文本或 MCP secret
- 只有预览、安装或挂载时读取能力包内容
- 全局市场列表和单 Companion effective list使用批量查询
- 同一个 Host 的市场目录请求共享进行中的读取任务
- package 内容按 digest 去重并限制缓存大小
- 导入和更新在 Host 中使用幂等任务，客户端可以通过 receipt 恢复
- 多 Companion 全局默认变更采用批量刷新，并通过 SSE 分批通知
- 运行时 mount 失败只刷新受影响的 Companion，不重载整个 Host Library

目标性能如下。

- warm cache 打开全局市场只需要一次 catalog projection 请求
- warm cache 打开单 Companion 能力页只需要一次 effective capability 请求
- 1000 个全局目录项时列表首屏不读取 package body
- 100 个 Companion 同时继承一个全局能力时，批量变更不产生 N 次串行写入
- 导入重复资源时不产生重复 package 或重复 mount

## 迁移策略

### 迁移前兼容

旧字段继续保留读取能力，直到所有受支持 Host 和 Client 完成协议迁移。

- `library_entries` 保留为 Host Library 数据
- `library_entry_revisions` 保留历史版本
- `companion_defaults.libraryBindings` 进入只读兼容投影
- `companions.data.libraryBindings` 进入只读兼容投影
- 新的 Companion Market 写入不再更新 `libraryBindings`

### 数据回填

1. 为每个符合 Skill、MCP 或 Connector 语义的 `library_entry` 创建或匹配 `catalogItemId`。
2. 为当前有效的 Library entry 创建能力包快照。
3. 当前未被 `disabled` 或 `offHere` 排除的资源生成全局默认挂载记录，以保持现有完整持续挂载行为。
4. Host 级 `enable` binding 迁移为全局默认挂载。
5. Companion 级 `enable` binding 迁移为局部启用。
6. Companion 级 `disable` binding 迁移为局部停用。
7. `pinnedRevision` 映射到对应的不可变 package。找不到历史 revision 时标记为需要重新导入，不静默切换版本。
8. Connector grant 继续映射到能力包 assignment 和 credential scope。
9. 为每个活动 Companion 生成 effective projection 和 mount ledger。
10. 迁移完成后更新 `runtimeRevision`，让 native session 按现有规则安全重建。

### 回滚

迁移前创建 WAL 一致的数据库备份。迁移事务失败时回滚数据库和 Host 私有能力包目录。新表保留 `sourceEntryId` 和 `sourceRevision`，便于重建或撤销回填。

旧客户端继续读取旧 projection 时，Host 可以从新模型生成兼容的 `libraryBindings` 视图。兼容视图是派生数据，不允许旧客户端的写入覆盖新模型。

## 安全与授权

- 所有市场写入都经过 Host authorization
- 全局市场写入要求当前用户具备 Host Library 管理权限
- 单 Companion 写入要求当前用户具备该 Companion 配置权限
- 导入路径必须限制在 Host Library 已授权的资源范围
- package 内容不得通过路径穿越写入 Companion workspace 之外的位置
- MCP 配置中的 secret 只接受 Vault 引用或受验证的环境变量引用
- Companion 运行时只能拿到自己的有效 capability projection
- 归档或删除 Companion 时级联删除局部 assignment 和 mount projection，保留全局 package
- 删除全局 package 前必须检查所有局部固定版本和活动 session

## 与现有代码的主要改动边界

当前实现的关键耦合点包括以下位置。

- `packages/workbench-ui/src/companion/CompanionMarketView.tsx` 直接读取 `useHostTree().library` 并跳转到 `api.go("library")`
- `packages/workbench-ui/src/companion/CompanionCapabilitiesView.tsx` 直接读取 Host Library、Host defaults 和 Companion bindings
- `packages/core/src/companion.ts` 中的 `CompanionLibraryBinding` 目前承担默认挂载和局部例外两种语义
- `apps/host/src/application/companion/workspace-sync.ts` 通过 Library catalog 解析 Companion Skill
- `apps/host/src/application/companion/registry.ts` 中的 `bindLibraryEntry` 直接写入 Host defaults 或 Companion config
- `apps/host/src/storage/db.ts` 现有 `library_entries`、`library_entry_revisions`、`companion_defaults` 和 `companions` 表需要通过顺序迁移接入新表

最终 Workbench Companion 页面只能读取 Companion Market 的 Client SDK projection。Host Library 页面继续读取原有 Library projection。两者可以共享 Host 的底层 vault、下载器、健康探针和内容寻址缓存，但不能共享页面状态或直接复用另一市场的导航语义。
