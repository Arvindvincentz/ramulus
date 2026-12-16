# 项目多源导入、多级 Worktree 转移交付与跨 Host 协同架构设计

[English](../../en/architecture/project-worktree-workflows.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md) · [产品设计](../../../DESIGN.zh-CN.md) · [工作模型](../product/work-model.md) · [Skill + CLI 与编排](skill-cli-system.md) · [对话分叉与复制上下文](fork-and-context-carry.md)

本文档定义 Ramulus 围绕 **多源与跨 Host Project（多本地目录 / 根文件夹扫描 / GitHub 克隆 / 跨 Host 聚合）→ 多级 Git Worktree 树（含子 Worktree 堆叠）→ Agent 转移与跨树/跨 Host 编排 → CLI & Built-in Skills → Worktree 交付台（Sync / Diff / Merge / Push & PR / Clean Up）** 的完整产品交互与技术架构规范。

核心目标有六条：

1. **让 Project 真正成为多源、可跨 Host 组织的统一容器**：同一个 Project 支持混装多个本地目录、扫描根文件夹下的子仓库/子目录、从 GitHub / Git URL 克隆、新建目录，并支持跨多台 Host（Mac / Linux / 服务器）通过 `CompositeProject` 清晰聚合组织；单 Host 同 Project 内的 Agent 默认彼此可见、可协作。
2. **原生支持多级 Worktree 树（子 Worktree / 堆叠分支）与“转移（Transfer）”主心智模型**：从 Main 派生 Worktree、或从 Worktree 再派生子 Worktree 时，全链路保留并渲染 `originWorkspaceId` 树形谱系；支持一步完成“建树（可选复制/转移脏改动）→ 转移上下文继续干 → 宽松顺滑的 Bootstrap 初始化”，并在中间父树清理时安全重挂子树。
3. **打通跨 Worktree 派发与实时监管在场感**：Host 真实发射 `worktree_op` 会话卡片并折叠 CLI 原始 bash 行；保持独立 Workspace Tab 组并在跨树打开时桌面默认右侧分屏（Open Beside），全界面清晰展示分支/工作树与 Host 身份；打通跨树父子链、实时进展流与就地审批/回复。
4. **把跨 Host 调度与多 Host 组织做深做透**：修复 `HostDirectory` 跨 Host 路由/ID 前缀与独立 Peer 选择缺陷，补齐远程 Report 回传、远程审批透传、远程停止/重试、跨 Host 远程自动建 Worktree、算力/负载可视化与 `scheduling/recommend` 智能推荐，并实现桌面、平板与手机三端一致的多 Host 体验。
5. **补齐 Worktree 全生命周期交付台**：在 UI 与 CLI 统一提供 `Sync Base`、`Check Conflicts & Diff`（支持对比父 Worktree / Main / 任意兄弟）、`Merge`、`Push & Create PR`（含 3 分钟低频缓存刷新）、`Clean Up` 与 `Adopt`，并加固 Host 清理守卫、PTY 回收与崩溃自愈。
6. **把 Agent 当成 CLI 的一等用户**：遵循 Guidance-First 与最小硬红线边界，修补真实权限与衰减绕过漏洞，修平 Built-in Skills 与 CLI 的全部漂移，升级命令级声明式 Flag 校验、原子复合原语与准确 `--quiet` 输出。

---

## 一、已拍板的产品决策与核心不变量

### 1.1 已确认的全部产品决策

| 决策维度 | 最终选择 | 设计落地约束 |
| :--- | :--- | :--- |
| **跨 Worktree Tab 组织** | 保持 `workbench@<ws>` 独立 Tab 组；跨树打开子 Agent / 兄弟 Worktree 时宽屏默认 **Open Beside（侧边分屏）** | 不打断 Main Checkout 当前打开的标签页；`agent:` Tab 与分屏窗格清晰展示 Worktree / 分支与（多 Host 时）Host 身份。 |
| **Main → Worktree 默认语义** | **转移（Transfer / Continue）**为主心智模型 | 建树并将上下文（及可选脏改动）延续到新 Worktree 的独立会话，原会话保留可回跳的转移里程碑；同时保留显式 `delegate --new-worktree` 供主 Agent 做监工/扇出派发。 |
| **Worktree 子 Agent 写边界** | **不增设强行写围栏**（Guidance-First） | 保持 repo-family / 同 Project 可见性，通过 L0 与 Skill 引导 Worker 聚焦目标 Worktree；仅修复真实安全、可见性与衰减绕过漏洞。 |
| **Worktree 交付台范围** | **本地 Git 闭环 + Push & Create PR** 一并纳入 | 同一交付面覆盖 `Sync / Diff / Check Conflicts / Merge / Push & Create PR / Clean Up`；`gh` 就绪时原生建 PR，否则降级官方 Compare/Create PR 链接。 |
| **PR 状态刷新策略** | **按需实时刷新 + 低频后台缓存刷新（3 分钟 TTL）** | 打开交付面、执行 `push`/`pr create`、或手动刷新时立即拉取；窗口聚焦且在线时，对已跟踪上游或有关联 PR 的 Worktree 按仓库合并做 3 分钟 TTL 低频静默刷新。 |
| **Worktree Bootstrap 信任边界** | **宽松顺滑（探测引导 + 工作区信任）** | 自动探测 `.env*` 等本地忽略文件与常见项目初始化脚本（或可选 `.ramulus/worktree.json`）；支持 Project/Workspace 级「信任并自动初始化」偏好（脚本指纹变更时提示一次），并允许交互式 Workspace Agent 触发受信任的 Bootstrap（通过 `worktree_op` 透明呈现，不设隐形阻断墙）。 |
| **多级子 Worktree 支持** | **全链路原生支持多级 Worktree 树（Stacked Worktrees）** | 递归保留 `originWorkspaceId` 谱系，Diff / Sync / Merge / PR 默认对齐父 Worktree（支持一键切到 `main`），中间父树合并清理时自动安全重挂子 Worktree。 |
| **Project 多源与跨 Host 聚合** | **彻底做透**：单 Host 多目录 / 根扫描 / GitHub 克隆 + **跨 Host `CompositeProject` 统一组织与跨 Host 调度全链路呈现** | 侧栏支持 `按 Project（跨 Host 聚合）` / `按 Host` 视图切换，`ProjectDetail` / `Crumb` / 选择器 / 移动端全面具备跨 Host 辨识力与调度可视性。 |

### 1.2 核心架构不变量

1. **Host 单一权威与收据恢复**：所有注册、两阶段 Worktree 操作、跨 Host 派发、Agent 转移/分叉、Git 远端与清理动作均经 `@ramulus/client` → Host 事务与收据边界执行；响应丢失时保留 `commandId` 走恢复/对账，绝不静默重发。
2. **原生优先，诚实降级**：跨 Worktree Fork / Transfer 复用 `ForkResolver`（[fork-and-context-carry.md](fork-and-context-carry.md)）——仅对已验证 `cwd` 可迁移的执行器走原生跨目录分叉，对强绑定 `cwd` 的执行器（Claude Code、Pi 等）诚实走 `context_carry` 并展示 `CarriedContextCard`；PR 创建在 `gh` 就绪时原生执行，否则降级 Push + Compare 链接。
3. **脏改动迁移零数据丢失**：`carryChanges: "move"` 严守“只读快照 → 应用到新 Worktree 并验证成功 → 最后清理源树”；任意中间失败必须完整保留源树改动。
4. **清理前零活跃破坏与子 Worktree 安全重挂**：`worktree.remove` 与 `worktree.merge --delete-source` 共享完整 `getWorkspaceArchiveBlocker` 检查；若被删 Worktree 下挂载着未归档的子 Worktree，按“显式重挂到上级父树（并同步提示更新基线）或阻断确认”处理，绝不产生悬空 `originWorkspaceId`；删除后原子归档关联 Agent、撤销会话令牌并关闭全部 PTY 终端。
5. **跨 Host 零信任边界保持清晰**：跨 Host 派发继续严守操作者显式批准的 `PeerHost` / 配对边界与 `allowedPeerHostIds` 衰减；优化交互引导与自动化衔接，绝不引入静默传递信任。
6. **统一视觉语言、丝滑动画与三端对等**：全部新增向导、交付台与多 Host 组织视图遵循 [DESIGN.zh-CN.md](../../../DESIGN.zh-CN.md) 圆角层级、四层毛玻璃、`.dlg.wiz` 语法与校准动效 Token；严格采用 GPU 合成属性（`transform` / `opacity`）避免布局抖动，并在桌面（`1440×900`）、平板（`820×1180`）与手机（`390×844`）保持一致的流畅度与触感反馈。
7. **本地优先性能与零冗余往返**：所有新遥测与聚合视图必须去重共享 `@ramulus/client` 投影，避免 N+1 请求、主线程卡顿与流式输出期的无关子树重渲染；大列表/大 Diff 保持虚拟化，热路径保持可观测的延迟与请求计数预算。

### 1.3 UI/UX 质感、动效丝滑度与性能工程约束

1. **动效校准与防卡顿**：
   - 严格复用 Workbench 动效 Token（`--motion-feedback: 120ms`、`--motion-surface: 180ms`、`--motion-overlay: 220ms` 与 `--ease-standard` / `--ease-expo` / `--ease-spring`），禁止零散写死时长或生硬线性过渡；
   - 向导步骤切换、Worktree 子树展开/折叠、侧边栏新到达脉冲、`Open Beside` 分屏展开、交付台状态切换与移动端 `BottomSheet` 均仅动画化 GPU 合成属性（`transform` / `opacity`），窗口或窗格拖拽缩放期间遵循 `isShellResizing()` 冻结昂贵重排；
   - 完整响应 `prefers-reduced-motion`（即时落位）与 `prefers-reduced-transparency`（降级不透明纯面，零 `backdrop-filter` 合成通道）；所有打断态（展开中途关闭、快速连切 Worktree/Host）保持平滑无闪烁。
2. **一瞥即懂的视觉克制**：
   - 信息密度保持“默认安静、按需展开”：分支胶囊、`↳ parentBranch` 堆叠标记、`↑3 · 2M` 遥测、Host 圆点与负载条均采用等宽数字（`.num`）与紧凑胶囊，不堆砌冗余标签或躁动循环动画；
   - 保持同心圆角几何（`outer = inner + inset`）与四层毛玻璃材质边界，跨 6 套调色板与浅/深双主题逐一验证可读性与对比度。
3. **客户端与 Host 性能红线**：
   - **渲染隔离**：`buildWorktreeForest`、`resolveAgentLineage` 与 `buildCompositeProjects` 严格按结构切片记忆化（memoized），流式 Agent Token 高频更新时不得触发侧边栏 Worktree 树或 `ProjectDetail` 全量重算；
   - **网络去重与节流**：同一 Repo-Family 的 Worktree 列表与 PR 状态按仓库合并单次批量查询（PR 走 3 分钟 TTL 合并缓存，`refreshCapacity()` 走 30 秒节流），杜绝按 Worktree 逐一发起 N+1 `gh` / Git 子进程；
   - **有界扫描与非阻塞 I/O**：`POST /api/host/fs/scan` 严格有界（深度 `<= 2`、上限 300 项、3s 超时），`RamulusEnvContext` 保持纯内存 `O(1)`，Diff 与长列表沿用虚拟化渲染。

---

## 二、端到端架构全景

```mermaid
flowchart TD
    Import["多源导入向导 (.dlg.wiz)\n本地多选 · 根文件夹扫描 · GitHub 克隆 · 新建目录 · 选目标 Host"] --> CompProj["CompositeProject (跨 Host 聚合)\n同一 Project 横跨 Mac / Linux / Server"]

    CompProj --> Tree["多级 Workspace & Worktree 树\n多 Git 仓库 + 递归子 Worktree (main -> feat -> sub-feat) + 非 Git 目录"]

    Tree --> Start{"发起与转移"}
    Start -->|"NewAgent 开关"| DraftWT["原子建 Worktree + Bootstrap + 首轮"]
    Start -->|"对话 / Changes / CLI"| Transfer["转移到新 Worktree (worktree.transfer)\n可选 copy/move 脏改动 + Fork/Carry"]
    Start -->|"本地或跨 Host 编排"| Delegate["派发子 Agent\n本地 delegate --new-worktree\n跨 Host delegate --host peer --new-worktree"]

    DraftWT --> ActiveWT["目标 Worktree / 远程 Host 会话"]
    Transfer --> ActiveWT
    Delegate --> ActiveWT

    ActiveWT --> Presence["在场感与监管\nHost 真实 worktree_op 卡 · CLI 折叠去重\nDelegationCard 实时流 + 远程 Report/审批同步\n独立 Tab 组 + Open Beside + 分支/Host 徽章"]

    Presence --> Delivery["Worktree 交付台 (支持堆叠基线)\nSync Base · Diff & Conflicts · Merge · Push & PR (3m TTL) · Clean Up"]
    Delivery --> Cleanup["安全清理与子树重挂\nBlocker 守卫 · 子 Worktree 重挂 · 归档 Agent · 关 PTY · 回收 Tab"]
```

---

## 三、领域模型、权限可见性与多目录语义（`@ramulus/core` · `apps/host` · `@ramulus/client`）

### 3.1 同 Project 多目录可见性与核心授权/路由修复

| 项 | 当前缺陷 | 目标规范 |
| :--- | :--- | :--- |
| **项目内与跨 Project 可见性** | `apps/host/src/application/agents/access.ts` 的 `workspaceVisible()` 原本仅查自身工作区与同 `gitCommonDir` 的兄弟 Worktree，导致同 Project 兄弟目录不可见且无法跨 Project 管理或创建 Agent。 | 由 `AgentAccessService`、`BrowserCoordinator` 与 `ComputerCoordinator` 共享的单一 `isAgentWorkspaceVisibleInScope()` 实时推导可见范围：放行自身工作区、共享 `gitCommonDir` 的兄弟 Worktree，以及受 Host `PermissionPrefs.agentProjectScope`（默认与 `smooth`/`unrestricted` 为 `"all_projects"`，`safe` 为 `"current_project"`）控制的非 Personal Project 内未归档工作区。空的可访问 Project 立即出现在快照、`ActorContext` 与 worktree 发现中；Personal Project、`scopeFence`（无 `allowCodeWrite` 的 `spec`）与 Companion 授权继续保持显式隔离。 |
| **跨目录委派作用域** | `packages/core/src/skills.ts` 的 `DelegationScope` 缺同 Project 跨目录枚举。 | 扩展为 `"same-workspace" \| "sibling-worktree" \| "project-workspace" \| "cross-host"`：同 `gitCommonDir` 为 `sibling-worktree`，同 Project 其他目录/仓库为 `project-workspace`。 |
| **L0 `RamulusEnvContext` 增强** | `skills-meta.ts` / `env-context.ts` 仅含 `siblingWorktreeCount`。 | 零 I/O 内存新增 `projectName`、`projectWorkspaceCount`、`originWorkspaceName`、`worktreeDepth`、`baseRef`；`buildL0Bootstrap()` 紧凑呈现且严守 `<= 350` token。 |
| **`agent.create` 衰减绕过修复** | `dispatch.ts` 原本仅在传入 `command.parentId` 时做衰减，跨树传 `parentId: null` 可绕过衰减生成 depth-0 未受限会话。 | `dispatchWork` 接收 `callerPrincipal`；凡由 Agent Token 发起的 `agent.create`，即使 `parentId === null` 也强制按 `callerPrincipal` 单调衰减（`permissionMode` 不提权、`allowedPeerHostIds` 取交集）。 |
| **`agent.handoff` / `worktree.adopt` / `reconcile` 鉴权** | 漏查 `workspaceVisible` / `agentVisible` / 派生与控制校验。 | `agent.handoff` 新建需 `!readOnly` 且非域围栏（`canSpawnChild`）+ `workspaceVisible`，发给既有 Agent 需 `canControlAgent` + `agentVisible`；`worktree.adopt` 校验 `workspaceVisible(sourceWorkspaceId)`，`reconcile` 校验对应操作的工作区归属。 |
| **HTTP 路由正则修复** | `access.ts` 末尾 `$` 锚定路由匹配曾误杀 `/files/create\|rename` 与 `/changes/stage\|unstage\|discard\|commit`。 | 显式放行 `files(/create\|/rename)?`、`changes(/stage\|/unstage\|/discard\|/commit)?`、`git/(branches\|fetch\|push\|pr\|pr-status)` 等路径并按统一 `permissionMode` 读写权限校验。 |
| **`HostDirectory` 全部 4 处跨 Host 路由与前缀修复** | `packages/client/src/host-directory.ts` 存在：① `project()` 漏给 `ws.originWorkspaceId`、`agent.coordinationId`、`agent.assignmentId` 加 `<source>~` 前缀；② `ownerKeys` 中 `targetWorkspaceId` 排在 `fromAgentId` 前导致跨 Host `agent.delegate` 误发给远端并报 `400 cross_host_resource`；③ `assignment.apply` 未检查节点级 `nodes[i].targetHostId` 导致跨 Host DAG 必报 `400`；④ `scopeReceipt()` 用发起方而非目标方前缀，且未配对独立 `PeerHost` 静默回退成本地前缀。 | ① 统一走 `scopeWorkspace()` 与 `scopeAgent()`；② `ownerKeys` 将 `fromAgentId` 置于 `targetWorkspaceId` 之前，且对 `agent.delegate` / `assignment.apply` 识别顶层与节点级 `targetHostId`，将跨 Host 命令路由至发起方 Host 并仅对远程字段剥离目标前缀（不报 `cross_host_resource`）；③ `scopeReceipt()` 按 `targetHostId` 定位前缀；④ 对仅通过 `PeerHostManager` 连接而未在客户端配对的远端 Agent，使用显式 `peer:<hostId>~<agentId>` 只读引用格式，绝不伪造本地前缀。 |

### 3.2 嵌套目录与 Monorepo 子包语义

1. **允许父子目录并存**：保持 `UNIQUE(host_id, path)`，支持“根文件夹 + 子仓库”与“Monorepo 根 + 子包”同时注册。
2. **修复 `WorktreeService.locate()`**：最长前缀匹配优先命中 `!archived` 活跃工作区（避免已归档子目录遮蔽活跃父目录）；命中非 Git 父目录时仍向内探测 enclosing `.git` 以发现 `unregisteredWorktree`。
3. **Monorepo 子包 Git 感知**：`WorkspaceGitTopology` 新增可选 `enclosingRepoRoot?: string | null` 与 `repoSubpath?: string | null`；`readWorkspaceDetailsProbe()` 无直属 `.git` 时最多向上轻探 8 层（纯 `statSync`，零子进程），填充只读分支与所属 GitHub 信息，同时保持 `primary: false, worktree: false`。

---

## 四、模块一：多源 Project 导入与多仓库层级

### 4.1 平台与 Host 契约

1. **Desktop 多选目录 IPC**：保留 `pickFolder()`，新增 `ramulus:pick-folders`（`openDirectory`, `createDirectory`, `multiSelections`, 可选 `defaultPath`），暴露 `platform.pickFolders`。
2. **Host 根目录扫描 `POST /api/host/fs/scan`**：操作者专用（拒绝 Agent Token），支持 `maxDepth: 1 | 2`、`includeHidden`，跳过 `node_modules`/`.git`/构建产物（上限 300 项、3s 超时），返回 `rootKind`、`rootBranch`、`rootGithub` 与分类子项 `HostFsScanEntry[]`（`git-primary | git-worktree | folder` + 分支 + GitHub + 已注册状态）。
3. **批量注册 `workspace.addBatch`**：单事务批量注册（上限 50 项），支持同事务新建 Project（含 `groupKey` 与 `avatar`），返回 `{ projectId, createdWorkspaceIds, skippedAlreadyRegistered }` 与完整幂等收据恢复；同时在 `workspace.add` 与 `workspace.move` 统一禁止移入/添加到 `p.personal`。
4. **GitHub 仓库发现 `GET /api/github/repos?query=<q>&limit=30`**：`gh` 登录就绪时列出/检索可克隆仓库；无 `gh` 时返回 `{ available: false, reason }`，UI 平滑回退到直接粘贴 GitHub URL / `owner/repo` 克隆。

### 4.2 统一的多源创建与导入向导（`.dlg.wiz`）

合并打通 `CreateProjectDialog` 与 `AddWorkspaceDialog`，且**彻底支持选目标 Host**（解除 `remoteOnly` / 手机端无法创建 Project 的硬阻断，只要存在任意 `live` 且具备 `register` 权限的 Host 即可创建）：

1. **Step 1 · 选择目标 Host 与导入方式（4 张 `WizardOptionCard` 2×2 网格）**：
   - **添加本地文件夹**：桌面端一次多选多个目录，远程 Host 使用升级版多选 `RemoteDirBrowser`，支持待导入清单逐行改名/剔除，走 `workspace.addBatch`。
   - **扫描根文件夹导入**：选定父目录 → 调用 `/api/host/fs/scan` 分组展示 `Git 仓库`、`未纳管 Worktree`、`普通子文件夹`，提供 3 张导入策略单选卡（*导入选中的子仓库/子目录* | *仅导入根目录* | *根目录 + 选中子仓库一起导入*）。
   - **从 GitHub / Git URL 克隆**：粘贴 `owner/repo` / HTTPS / SSH（`gh` 就绪时附带实时仓库搜索列表），选目标父目录与分支/浅克隆，调用两阶段 `workspace.create (clone)` 并支持 `outcome_unknown` 恢复。
   - **新建空目录 / 初始化 Git 仓库**：调用 `workspace.create (empty)`（含 `initGit` 开关与默认分支）。
2. **Step 2 · Project 归属与跨 Host 关联**：
   - 选择已有 Project（或跨 Host `CompositeProject` 关联组）或原地新建 Project（含名称、头像与可选 `groupKey` 跨 Host 关联提示）；
   - 若新建或克隆的仓库与其他 Host 上某个 Project 拥有相同的 GitHub `owner/repo`，向导自动给出温和建议卡片：「发现远程主机 `<Host>` 已有同名仓库项目，是否合并归入同一 Project？」。
3. **修复 `MoveWorkspaceDialog`**：过滤掉其他 Host 的 Project 与 `p.personal`。

---

## 五、模块二：多级 Worktree 树（子 Worktree）、转移（Transfer）与宽松 Bootstrap

### 5.1 递归多级 Worktree 树模型与安全重挂

Git 在磁盘上将所有 Worktree 扁平挂在同一 `gitCommonDir` 下，而 Ramulus 持久化了真实的派生谱系（`originWorkspaceId` + `baseRef`）。本规范将全栈统一升级为**真正的多级 Worktree 树**：

1. **统一递归树构建器 `buildWorktreeForest(workspaces, order)`（替换 3 处重复扁平逻辑）**：
   - 取代 `model/tree.ts`、`ProjectDetail.tsx` 与 `DraftTargetPickers.tsx` 中各自拷贝的 1 层 `isFamilyChild: boolean` 逻辑；
   - 按 `(hostId, git.repoKey)` 聚合仓库家族后，依据 `ws.originWorkspaceId` 递归构建有向树（带环检测；若 `originWorkspaceId` 为空、已归档或不在当前集合，安全回退挂载到该仓库的 `primary` 节点；若无 `primary`，回退挂载到家族根）；
   - 每个节点产出 `{ ws, depth: number, parentWsId: Id | null, parentBranch: string | null, childCount: number, isFamilyHead: boolean }`；
   - 升级 [sidebar-order.ts](../../../packages/workbench-ui/src/workbench/model/sidebar-order.ts) 的 `WorkspaceFamilyBlock` 为递归子树块，拖拽排序与键盘微调完整保持多级子树归属。
2. **视觉深度优雅钳制（防挤爆窄栏与小屏）**：
   - 逻辑深度无限支持；视觉缩进按容器分级钳制——桌面 `ProjectDetail` 视觉缩进至 `depth <= 4`（每级 `18px` 柔和圆角 L 连接线），桌面 `Sidebar` 钳制至 `depth <= 3`（每级 `10px` 细轨），手机 `390×844` 钳制至 `depth <= 2`；
   - `depth >= 2` 的子 Worktree 始终携带紧凑堆叠标签 `↳ <parentBranch>`（如 `↳ feat/auth`），即使缩进被钳制，分支派生层级依然一目了然；支持按父 Worktree 折叠/展开其子 Worktree 树。
3. **子 Worktree 的默认堆叠语义（Diff / Sync / Merge / PR）**：
   - `findWorktreeParent(ws, family)` 优先返回 `originWorkspaceId`（活跃父 Worktree），无则回退 `primary`；
   - **Compare Diff / Check Conflicts**：默认对比 `parent -> current`（例如 `feat/auth -> feat/auth-oauth`），仅看本层增量改动；同时在 `WorktreeDiffView` 顶部新增 **Base / Target 下拉切换器** 与谱系面包屑（`main › feat/auth › feat/auth-oauth`），随时一键改比 `main` 或任意兄弟 Worktree；
   - **Sync Base / Merge / Stacked PR**：默认同步/合并/PR base 均取 `ws.baseRef ?? parent.branch`（形成清晰的堆叠 PR 链），并在向导内提供一键切回 `primary`（如 `main`）的选项。
4. **中间父 Worktree 合并/删除时的子 Worktree 重挂保护**：
   - 当对一个拥有未归档子 Worktree 的中间节点 `A`（如 `feat/auth`）执行 `worktree.remove` 或 `worktree.merge --delete-source` 时：
     - `worktree.remove` / `worktree.merge` 新增参数 `childWorktreePolicy: z.enum(["block", "reparent"]).default("reparent")`；
     - `reparent` 模式下，Host 在同一事务内自动把所有直接子 Worktree `A1` 的 `originWorkspaceId` 重挂至 `A` 的上级（`A.originWorkspaceId ?? primary.id`），并在 `A` 已合入目标分支时同步更新 `A1.baseRef` 为目标分支名（同时在收据返回 `reparentedWorkspaceIds`，UI 温和提示“已将 2 个子 Worktree 基线重挂至 `main`，建议对其执行 Sync”）；
     - 删除确认框中清晰列出受影响的子 Worktree，杜绝隐形孤儿或悬空引用。

### 5.2 脏改动携带引擎（`worktree.create` 扩展）

扩展 `worktree.create`（[packages/core/src/commands.ts](../../../packages/core/src/commands.ts)）：
- 新增 `carryChanges: z.enum(["none", "copy", "move"]).default("none")`、`includeUntracked: z.boolean().default(true)`、`runBootstrap: z.boolean().default(true)`；
- 严格剥离 `GIT_*` 环境变量：先只读捕获 staged binary patch + unstaged binary patch + 非忽略未跟踪文件（单文件 > 50MB 或总计 > 200MB 报 `carry_changes_too_large`）→ 执行 `git worktree add`（修复旧 Bug：当 `createBranch: true` 且分支已存在且传入 `baseRef` 时，明确报 `branch_already_exists`，不再静默忽略 `--from`）→ 应用到新 Worktree 并验证成功 → 仅在 `"move"` 且应用成功后清理源树（失败时原树分毫未动，部分清理失败返回 `sourceCleanupWarning`）。

### 5.3 跨 Worktree Fork、修复 `agent.handoff` 与原子 `worktree.transfer`

1. **`agent.fork` 新增 `targetWorkspaceId?: Id | null`**：
   - 跨工作区时强制清空 `parentId: null`，校验目标工作区可见；
   - 按 `capabilities.portableCwdFork` 判定：**Built-in Engine** 与 **Codex**（`portableCwdFork: true`）支持原生跨目录分叉并重写 `cwd` + 刷新会话令牌、实时 `AgentPrincipal` 与 `libraryAdoption`；**Claude Code / Pi / 未验证 ACP**（`portableCwdFork: false`）在 `auto` 下诚实降级为 `context_carry`（`reason: "cross_workspace_transfer"`，`CarriedContextCard`）。
2. **修复 `agent.handoff`**：在 `orchestration.ts` 补齐 `resolveAgentAdoption` + `saveLibraryAdoption`、遵循 `targetProfile` 的 `permissionMode`（相对调用方不提权）、`CarriedContextBundle` 支持及 `title` 字段。
3. **新增原子复合命令 `worktree.transfer`**：
   - 一站式接受 `{ sourceAgentId, targetWorkspaceId?, createWorktree?, fromTurnId?, mode?, contextPreset?, targetExecutor?, targetModel?, summary?, initialPrompt? }`；
   - 原子完成：① 创建（或校验）目标 Worktree（含多级子 Worktree 谱系、可选 `carryChanges` 与 `runBootstrap`）→ ② 通过 `ForkResolver` 在目标 Worktree 创建延续上下文的新 Agent → ③ 在源 Agent 会话追加 `kind: "worktree_op"`（`opKind: "transfer"`，关联 `targetAgentId`、`targetWorkspaceId`、`branch`、`carryChanges`）里程碑卡 → ④ 若提供 `initialPrompt` 则启动首轮。

### 5.4 宽松顺滑的 Worktree Bootstrap 体系

按照“放宽信任边界、减少重复摩擦、过程完全透明”的原则设计：

1. **三类自动识别源**（优先级从高到低）：
   - **项目/工作区设置中的 `worktreeBootstrap`**（`copyIgnoredFiles`, `symlinkPaths`, `setupCommand`, `autoRun: boolean`）；
   - **仓库内声明文件（可选）**：`.ramulus/worktree.json`（或 `.ramulus/worktree.yaml`）中声明的 `copyFiles` / `setup`；
   - **零配置启发式探测**：自动识别源目录中存在的 `.env` / `.env.local` / `.env.development.local` 以及常见包管理器安装命令（`pnpm install --frozen-lockfile` / `bun install` / `uv sync` 等）。
2. **信任与触发机制**：
   - **静态忽略文件复制（`.env*` 等）**：默认开启（严防路径逃逸，仅限源工作区相对路径），建树时自动静默完成并在 `worktree_op` 卡片中列出已复制文件；
   - **`setupCommand` 执行**：
     - 用户在 Project / Workspace 设置中开启「信任此项目的 Worktree 初始化」后，后续所有建树（无论 UI 还是 Agent CLI 触发）自动在托管后台终端运行并把实时进度/结果回显在 `worktree_op` 卡片中；
     - 首次检测到仓库声明了未记录指纹的 `setupCommand` 时，在建树向导或卡片上呈现一条轻量确认条（「运行并记住此仓库的初始化命令」），确认一次后记录命令内容哈希（`sha256`）即长期免打扰自动执行，仅当脚本内容发生变化时才再次确认。

### 5.5 起点与转移 UI 入口

- **`NewAgent` 建树开关**：在 `DraftTargetBar` 旁（选中任意 Git 主树或已有 Worktree 时均可用，原生支持直接派生子 Worktree）提供 `当前目录 | 新建 Worktree` 切换（分支名可留空按首轮自动生成、可选基线、有脏改动时展现 `不带改动 | 复制改动 | 转移改动`）；`WorkspacePickerPopover` 底部增加 `+ 新建 Worktree`。
- **对话中途与 `ChangesPanel` 转移**：右键对话页、顶栏 `...`、Tab 右键、`⌘K`、`/worktree` 命令、`ChangesPanel` 顶栏均提供「转移到新 Worktree 继续...」`.dlg.wiz` 弹窗，完成后在原会话留痕并打开新会话（支持勾选侧边分屏），并在 `.conv-lineage` 与 `Right -> Structure` 展示反向 `Source → Transfers / Forks` 跳转胶囊。

---

## 六、模块三：跨 Worktree 在场感、分屏导航与就地审批

### 6.1 Host 真实 `worktree_op` 卡片与 CLI 折叠去重

- 扩展 `WorktreeOperationKind` 增加 `"transfer" | "push" | "pr"`，并在 `ItemOf<"worktree_op">` 增补 `targetAgentId`, `prUrl`, `prNumber`, `carryChanges`, `bootstrapStatus`, `sourceCommandId`；
- Agent Token 触发 `worktree.*` / `git.push` / `git.pr.create` 时，Host 实时向发起者当前 Turn 写入并更新 `worktree_op` item；
- [entries.ts](../../../packages/workbench-ui/src/workbench/model/entries.ts) 将匹配到的原始 `ramulus worktree ...` / `agent delegate` / `assignment apply` bash `ToolRow` 自动折叠进对应富卡片的「CLI 详情」抽屉，消除双份噪音。

### 6.2 `DelegationCard` 升级与既有卡片缺陷修复

- **`DelegationCard`**：新增 **`DelegationLiveWhisper`**（实时流式展示子 Agent 活跃动作）、渲染 `latestReport.summary`、显示分支与 Host 胶囊（远端离线时展示清晰离线提示与重试按钮）、附带一键 `Open beside`、`Compare Diff`、`Deliver` 动作；
- 修复 `WorktreeOpCard` 冲突文件胶囊漏传 `targetWorkspaceId` 的 Bug；修复 `AgentReportCard` 的 `branch` 产物按分支解析目标 Worktree ID、`command` 产物改为复制/跳转而非空操作。

### 6.3 独立 Tab 组 + 默认 Open Beside + 全界面身份辨识

- **跨树默认 Open Beside**：保持 `workbench@<ws>` 独立 Tab 组；从父卡片、`jumpNextAttention`、侧栏 `.sb-orch-pill` 打开兄弟 Worktree 或同 Project 其他工作区 Agent 时，宽屏默认 `beside` 侧边分屏打开（已打开则聚焦），保留主树 Tab 组。
- **全界面分支与 Host 身份**：
  - `agent:` Tab 在多 Worktree、跨工作区分屏或多 Host 场景下显示紧凑徽章（`⎇ feat/x` 及远端时的短 Host 标识）与完整 `tip`；
  - `graph:` Tab 标题升级为 `Graph · <根任务标题>`；
  - 顶部 `Crumb`：多 Host 时展示紧凑 `<HostChip>`；分支胶囊升级为可交互的 **多级 Worktree 树 & Project 目录快切菜单**；
  - **`⌘K`（`Palette.tsx`）**：解除分屏 `content` 模式 `a.workspaceId === ws` 硬过滤，优先展示当前工作区 + 多级 Worktree 家族 + 同 Project 其他工作区（含跨 Host 关联项目）Agent，并新增 Worktree / Transfer / Diff / Graph / Fork / Merge / Push 命令。

### 6.4 跨树 Lineage、Attention 传播与就地审批

- 统一共享选择器 `resolveAgentLineage(agentId, agents, assignments)`（消费 `parentId ∪ assignments`）：修复跨树子 Agent 缺失父芯片与 `Open parent`、`descendantAttention()` 忽略跨树任务、侧栏 `sb-orch-pill` 计入已完成任务且无状态色，以及手机端单工作区丢子卡 / 全工作区重复渲染两遍的 Bug；
- Host 将待审批工具命令/提问原文摘要透传至 `Assignment.blockerDetail`、`GraphNodeSummary` 与 `NotificationRecord.body`（并保留 `attention: "approval" | "question"`，涵盖跨 Host 远端审批）；将 `pending_gate` 与人类定向 `CrossAgentQuestion` 纳入通知与 `jumpNextAttention()`；
- 在父会话 `DelegationCard`、桌面顶部**子任务聚合条**（纳入 `needsAttentionJump`）与 `GraphInspector` 中支持**就地 Approve / Deny / Answer**（经操作者凭证直接调用 `agent.answer`）；
- 解锁手动 `Delegate` `.dlg.wiz` 向导（支持选现有目录、新建 Worktree 或选远程 Host 派发），CLI 补齐 `agent delegate --new-worktree --ref` 与 `assignment.apply` 节点声明式 `worktree`。

---

## 七、模块四：跨 Host `CompositeProject` 组织与跨 Host 调度全链路 UX

本模块把多台主机（如本地 Mac + Linux/ARM64 服务器 + 远端工作站）下的 **Project 组织、远程调度、负载感知、离线降级与多端适配** 彻底做透。

### 7.1 跨 Host `CompositeProject` 聚合与 UI 组织体系

1. **升级 `buildCompositeProjects()`（`packages/client/src/host-directory.ts`）**：
   - 修复空 Project 丢失 `hostIds` 的缺陷（同时从 `sourceForProject(p.id)` 推导 `hostIds`）；
   - 保留 `Project.groupKey` 作为跨 Host 强绑定键，并新增轻量客户端建议层 `suggestCompositeProjectLinks(projects, workspaces)`：当两台 Host 上存在未设 `groupKey` 但共享同一 GitHub `owner/repo` 的 Project 时，在 UI 中提供一键「关联为同一跨 Host Project」（写入共同 `groupKey` 持久化，绝不静默强合）。
   - 提供操作者 UI 设置/解除 `groupKey`：在 `ProjectDetail` 头部菜单与 `CreateProjectDialog` 增加「跨 Host 关联（Link across Hosts）」`.dlg.wiz` 选择器。
2. **侧边栏双视图模式（默认 Project 聚合优先 + 一键切回按 Host）**：
   - 仅单 Host 时维持极简原样；当存在 `>= 2` 个已启用 Host 时，侧边栏顶部提供紧凑二段切换（设备本地偏好持久化）：
     - **`按项目`（默认推荐）**：直接消费 `compositeProjects`！同一个跨 Host Project（如 Mac 和 Linux 上的 `ramulus`）合并为**一个 Project 标题行**（右侧以紧凑 Host 状态圆点组显示涉及主机，例如 `● Mac · ● Linux`），展开后按 Host 或按仓库家族清晰分组列出每台主机上的仓库与多级 Worktree 树（每组带轻量 `<HostChip>` 标识与在线/重连态，去掉如今每行重复前缀 `<hostName> ·` 的视觉噪音）；
     - **`按主机`**：保留并打磨 `.sb-host-group` 视图，在每个 Host 分组头新增实时负载胶囊（如 `2 运行中` + 路由/RTT + 单主机精准重试 `recheck(source.key)`，修复当前点击重试触发全量 `recheck(undefined)` 的 Bug）。
3. **跨 Host `ProjectDetail` 升级**：
   - `ProjectDetail` 接受 `CompositeProject`（支持单 Host Project 退化）：
     - Hero 区展示所有关联 Host 胶囊（可一键筛选 `全部主机 | Mac | Linux`）、跨主机统计（`2 台主机 · 3 个仓库 · 4 个工作树`）与「跨 Host 关联管理」按钮；
     - `+ 添加工作区` 默认打开多源向导并允许直接挑选要添加到的任意在线关联 Host；
     - 若某台关联 Host 当前离线/重连中，仅将该 Host 的工作区组呈现为柔和只读缓存态 + 单主机 `重试连接` 按钮，不影响同 Project 下在线主机的正常操作。
4. **消除全界面重名 Project/Workspace 歧义**：
   - **Desktop / Tablet `Crumb`**：多 Host 时在 Project 前或工作区旁显示紧凑 `<HostChip>`（含在线点与悬浮路由/RTT）；
   - **`DraftTargetPickers`（`ProjectPickerPopover` / `WorkspacePickerPopover`）**：按 `CompositeProject` 合并重复项目名，并为包括本地 Host 在内的所有行标明清晰的 Host 微标签；
   - **`MobileScopeSheet` & `MobileTopBar`**：手机端同样按 `CompositeProject` 组织（保留顶部 `.mob-host-strip` 作为快速按主机过滤器），每个远程/跨主机项目头明确带 Host 状态点，工作区与顶部 Scope 胶囊在多 Host 重名时附带短 Host 名，并给 `MobileRemoteHostChip` 补齐点击重试与连接详情入口。

### 7.2 跨 Host 调度全链路打通（Host 协议 + 远程 Worktree + 反向同步）

1. **修复独立 `PeerHost` 派发与配对权限盲区**：
   - 修复 [NewAgent.tsx](../../../packages/workbench-ui/src/workbench/NewAgent.tsx) 的 `dispatchPeers` 过滤 Bug：不再仅过滤 `peer.delegationWorkspaceIds?.length`（从而把 Settings 里添加的独立 PeerHost 全部放行）；同时解除 `isLocalWorkspace(ws.id)` 限制，允许远端 Coordinator 在具备权限时继续向下级授权 Peer 调度；
   - 升级 `AgentPeerPermissions` 弹窗为 `WizardToggleList` 富行卡片：逐行展示 Peer 别名、在线状态、传输路由（`LAN` / `Tailscale` / `Relay`）+ RTT、实时槽位负载、OS/架构标签（`linux · arm64` / `macos · arm64`）与已授权工作区数；
   - 在 `DraftOrchPickers` 选择 `cross-host-hybrid` Suite（如 `cross-host`）或含 `requiredHostTags` 的 Profile 时，自动高亮匹配与缺失的主机标签，并在需要时内联引导开启对应 `allowedPeerHostIds`。
2. **补齐跨 Host 反向同步与生命周期闭环（`PeerHostManager` + `OrchestrationService`）**：
   - **远程 Report 回传**：`PeerHostManager` SSE 监听增加 `report.upserted`（或在远程 Agent 完成/收敛时通过 `GET /api/agents/:id/reports` 拉取），将远程子 Agent 提交的 `AgentReport` 镜像同步回父 Host 的 `Assignment.latestReportId` 与父对话 `agent_report` 卡片；
   - **远程审批态精准透传**：`onRemoteAgentState` 同步提取远端 Agent 的 `attention`（`approval | question | failure`）与具体待审批摘要写入父 Host 的 `Assignment.remoteAttention` / `blockerDetail` 及 `GraphNodeSummary`；若该远端 Host 已在客户端 `HostDirectory` 配对且在线，点击父卡片即可**就地审批或 Open Beside 打开远端会话**；若仅通过 Host-to-Host `PeerHost` 连接未在客户端配对，提供清晰的「远程主机审批提示 + 一键配对此主机 / 远端查看摘要」引导（消除静默报错）；
   - **远程取消 / 重试 / 对账**：
     - `assignment.cancel` 对跨 Host 任务发送远程 `agent.stop`（不可达时记录 `remoteCancelPending` 并诚实提示）；
     - 放开跨 Host `assignment.retry`（使用新的 `dispatchCommandId` 重派）；
     - 增强跨 Host `assignment.reconcile`：收据存在且已绑定 `toAgent` 时继续主动轮询 `readRemoteAssignmentAgent` 同步最新终态。
   - **跨 Host `agent.ask` / `agent.reply` 路由**：允许跨 Host 子 Agent 通过父 Host 关联的 `coordinationId` 发起/回复 `CrossAgentQuestion`。
3. **支持跨 Host 远程自动创建 Worktree**：
   - 当 `agent.delegate` / `assignment.apply` 带有 `targetHostId`（指向 Peer）及 `createWorktree` 参数时，父 Host 通过 `PeerHostManager` 向目标 Peer 依次发送 `worktree.create`（受目标 Peer 授权的 `dispatch` 能力校验：默认覆盖该设备授权范围内的全部工作区，若通过 `agentDispatchWorkspaceIds` 显式收窄则按同 `gitCommonDir` 仓库族匹配）再执行 `agent.create`；
   - 若远端目标工作区尚未就绪或无权限，返回清晰的 `peer_worktree_dispatch_forbidden` 诊断错误与修复指引。

### 7.3 Host 算力 / 负载可视化与智能调度推荐

1. **补齐真实槽位上限与轻量刷新**：
   - 在 `Host` 配置中提供可选的并发槽位上限 `hostLimit` / `queueLimit`（默认由本机调度器上限派生而非硬编码 `null`），`GET /api/capacity` 返回真实 `hostUsed / hostLimit`、`queueUsed / queueLimit`、执行器就绪度与平台标签；
   - 客户端 `HostDirectory` 接入 `refreshCapacity()`（窗口聚焦 + 打开连接面板/编排图/派发向导时按 30s 节流刷新，零空转轮询）。
2. **多面呈现与交互式推荐**：
   - **`ConnectionPopover`**：每台主机下新增紧凑负载条（活跃任务数、可用执行器数、OS/架构标签）与 Peer 派发状态；
   - **派发向导 / Suite 预览**：接入 `POST /api/scheduling/recommend`（修复其未按 `allowedPeerHostIds` 与工作区匹配过滤的缺口，并返回完整候选评分列表而不仅是单个胜出者），提供「自动推荐最佳主机」芯片与原因说明（如 `Linux ARM64 · 空闲 0/6 · 匹配 linux 标签`）；
   - **`GraphView` & `GraphInspector`**：
     - 新增按 **Host 筛选胶囊** 与可选 **按 Host 分组泳道视图**，一眼区分哪些节点跑在 Mac、哪些卸载到了远端 Linux；
     - 节点卡显示 `<HostChip>` 与分支名；若目标 Peer 离线，在 `GraphInspector` 内直接提供「重新检测/重连 Peer」操作；
     - 修复 `Right.tsx`（`AgentStructure`）静默丢弃未配对跨 Host 子节点的问题，改为统一展示所有出向跨 Host `Assignment` 及其 Host 芯片与实时状态。

---

## 八、模块五：Worktree 交付台（Sync · Diff · Merge · Push & PR · Clean Up）

### 8.1 实时遥测与 Git Remote / PR 后端能力

1. **`WorktreeEntry` 真实遥测**：
   - `WorktreeService.listWorktrees` 计算相对 `baseRef`（父 Worktree 或默认分支）的真实 `ahead` / `behind` 以及相对上游跟踪分支的 `upstreamAhead` / `upstreamBehind`，并附带可选缓存 `pr?: { number, title, state: "open" | "draft" | "merged" | "closed", url, baseRefName } | null`；
   - `@ramulus/client` 按 Repo-Family 维护一份共享去重投影供 Sidebar、`ProjectDetail`、`Right Inspector` 与 `ChangesPanel` 复用。
2. **PR 状态低频缓存刷新（对齐决策 5）**：
   - 即时刷新：打开交付面板 / `WorktreeDiffView` / 执行 `git.push` / `git.pr.create` / 点击手动刷新时立即查询；
   - 后台低频刷新：客户端在窗口处于聚焦且连接 `live` 时，对存在上游跟踪分支或已有 PR 的 Worktree 按仓库合并触发 **3 分钟 TTL** 缓存刷新（Host 侧同步按 `(repoKey, branch)` 做 3 分钟内存缓存并合并并发 `gh pr list --json ...` 单次批量请求，一次拉全该仓库所有开放 PR，零 N+1 调用、不触发 GitHub 限流）。
3. **新增 Git Remote & PR 契约**：
   - 只读接口：`GET /api/workspaces/:id/git/branches`（本地/远程分支、HEAD/detached、默认基线）、`GET /api/workspaces/:id/git/pr-status`（`ghStatus: "ready" | "not_installed" | "not_authenticated"`、当前分支 PR 与通用 Compare URL）；
   - 命令：`git.fetch`、`git.push`（支持 `setUpstream`、`forceWithLease`，禁止无保护 `--force`）、`git.pr.create`（`baseBranch` 默认取 `ws.baseRef` 支持堆叠 PR；`gh` 就绪时按需 push + `gh pr create`，未就绪时 push + 返回 `fallbackCompareUrl`）。

### 8.2 交付台 UI 闭环与 WorktreeWizard 修复

在 `WorktreeDiffView` 顶栏、`ChangesPanel` 顶栏（当 `ahead > 0` 或 linked worktree 时呈现交付状态条，不再只显示 `"Working tree clean"`）、`DelegationCard` 与 Sidebar 菜单提供统一闭环：

- **Sync Base**：预览相对父 Worktree / `baseRef` 落后提交与冲突检查 → `Rebase` / `Merge`，冲突时一键 `--leave-conflicts` 交给当前 Agent 解决；
- **Review Diff & Conflicts**：支持任意兄弟/父 Worktree 互选对比 + 堆叠谱系面包屑；冲突文件常驻顶栏列表可直达目标树 Diff；
- **Merge Wizard（`.dlg.wiz`）**：默认目标为 `originWorkspaceId`（可一键切换为 `primary`），选择 `Squash / Merge / Fast-forward`、提交信息、合并后清理选项及子 Worktree 重挂提示；
- **Push & Create PR（`.dlg.wiz`）**：显示 `upstreamAhead`、`baseBranch`（支持堆叠 PR 或切回 `main`）、从提交记录或 `AgentReport` 自动预填标题/正文、`Draft PR` 开关；创建后回显可点击 PR 胶囊（`gh` 缺失时一键打开 GitHub Compare 页面）；
- **Clean Up Worktree（`.dlg.confirm`）**：清晰展示未合并提交、脏文件、子 Worktree 重挂影响、活跃会话与终端；
- **WorktreeWizard & Adopt 修复**：
  1. 修复 [WorktreeWizard.tsx](../../../packages/workbench-ui/src/workbench/WorktreeWizard.tsx) 过滤条件（`w.git !== null && w.git !== undefined`，剔除非 Git 目录）与 `.slice(0, 4)` 静默截断；
  2. 源选择卡片补全 Host 徽章与多级 Worktree 缩进层级，切换 detached HEAD 时正确重置 `baseRef`；
  3. 修复默认路径预览与 Host `<worktreesRoot>/<repoKey>/<slug>` 完全一致；
  4. 新增 `新建分支 | 检出已有分支` 模式与分支搜索选择器，接入 `outcome_unknown` 恢复态；
  5. 补齐未纳管 Worktree 一键 `Adopt`，并修复 `Right.tsx` 在 detached HEAD 时隐藏 Worktree 切换按钮的问题。

### 8.3 Host 清理守卫、终端回收与崩溃自愈

- `worktree.remove` 与 `worktree.merge --delete-source` 统一强制走完整 `getWorkspaceArchiveBlocker`（覆盖 live runs、schedules、open requests、pending assignments）+ 子 Worktree `reparent | block` 策略；
- 新增 `Terminals.closeByWorkspace(workspaceId)` 在移除/归档前关闭全部残留 PTY；删除后单事务归档关联 Agent、撤销会话令牌、清理草稿；`merge` 后删源失败返回 `completed` + `cleanupWarning`；前端 `observeArchivedAgentTabs` 监听 `workspace.archived` 温和收起残留 Tab；
- `Host.start()` 新增 `worktrees.recover()` 将崩溃残留 `pending` 操作转 `unknown`，Workbench 全局展示可点击的 Reconcile 横幅。

---

## 九、模块六：CLI 人体工学与 Built-in Skills 全量对齐

### 9.1 CLI 框架与命令升级

1. **命令级声明式 Flag 校验**：淘汰全局 `VALUE_FLAGS`（[args.ts](../../../apps/cli/src/framework/args.ts)），为所有子命令补齐声明式 `flags[]`；未知 flag、缺值、非法枚举统一返回 `EXIT_USAGE (2)`，`ramulus schema` 与 `--help` 100% 准确。
2. **规范 `--quiet` (`-q`) 返回主实体 ID**：`worktree create -q` → `workspaceId`；`worktree transfer -q` → `targetAgentId`；`agent create|delegate|handoff|fork -q` → `agentId`；`git pr create -q` → `prUrl`（或 `fallbackCompareUrl`）。
3. **增强 `ramulus context --json`**：内嵌精简 `workspaceSummary`（`name`, `branch`, `isWorktree`, `worktreeDepth`, `originWorkspaceId`, `baseRef`, `projectName`, `siblingWorktreeCount`, `projectWorkspaceCount`, `peersCount`）。
4. **新增与补齐命令**：
   - `ramulus worktree transfer`、`ramulus worktree ops [--pending]`、`ramulus worktree create --carry-changes none|copy|move [--no-untracked] [--no-bootstrap]`、`ramulus worktree diff --mode three-dot|two-dot`、`ramulus worktree sync` 默认取 `ws.baseRef`（不再硬编码 `"main"`）、`ramulus worktree remove --children block|reparent`；
   - `ramulus agent delegate --new-worktree <branch> [--host <peerId>] [--from <ref>] [--carry-changes ...] --ref <kind:target> [--fast]`、`ramulus agent fork --workspace <targetWsId> [--reason ...]`、`ramulus agent create --carried-context-from <agentId> [--preset ...] [--fast]`；
   - `ramulus workspace scan <rootPath> --json`、`ramulus workspace add-batch`；
   - `ramulus git branches|fetch|push|pr create|pr status`。

### 9.2 Built-in Skills / Suites / Topics 漂移全量修复与 CI 契约测试

在 Phase 1 一次性修平已审计出的全部 13 处文档与 CLI 漂移，并新增 CI 自动化契约测试（解析 `builtins/skills/**` 与 `builtins/suites/**` 中全部 `ramulus ...` 代码块，对照 `CommandRegistry` 验证子命令与 Flag 合法性）：

1. 统一退出码（`4 = not_found`，`5 = conflict / quota / busy / wait_timeout`）于 `ramulus-core/SKILL.md`、`builtins/topics/exit-codes.md` 与 `envelope.ts`；
2. 修复 `ramulus-orchestration/references/reporting-and-escalation.md`（`agent ask --to <id>` 移除 `--wait`；`agent reply --reply`）；
3. 修复 `ramulus-plans/references/execution-policy.md`（移除无效 `agent ask --to human`）；
4. 修复 `ramulus-orchestration/references/dag-and-graph-queries.md`（`agent read --tail` 或实现 `--turns`）；
5. 修复 `builtins/suites/coding/.../coordinator-handoff-checklist/SKILL.md`（`worktree check-conflicts <sourceWs> --into <targetWs>`）；
6. 修复 `builtins/suites/coding/profiles/worker/PROFILE.md`（改用 `--artifact` / `--finding-json`）；
7. 修复 `ramulus-workspace-ops/references/workspace-inspection.md`（改用 `workspace add <path>`）；
8. 对齐 `ramulus-workspace-ops/SKILL.md`（`workspace diff --path` 必填或支持全量 diff）；
9. 对齐 `ramulus-workspace-ops/references/terminal-workflows.md`（移除或正式实现 `terminal open --title`）；
10. 对齐 `command-groups.ts` / `ramulus-core` / `ramulus-plans` 中 `run resume|release|show` 与 `terminal resize`；
11. 对齐 `ramulus-core/SKILL.md` 与增强后的 `ramulus context --json`；
12. 对齐 `ramulus-core/references/identity-and-grants.md` 的 5 类 Actor 与 `--offline` 输出；
13. 修复 `ramulus-worktree/references/worktree-reconcile.md` 错误码为 `worktree_destination_fenced`；
14. 更新 `ramulus-worktree/SKILL.md`、`ramulus-orchestration/SKILL.md` 与 L0 场景引导：明确 **Transfer 优先（`worktree transfer`）**、**多级子 Worktree 堆叠操作**、以及 **本地/跨 Host 扇出派发（`agent delegate --new-worktree [--host <peer>]`）** 规范。

---

## 十、三端响应式适配矩阵（Desktop · Tablet · Phone）

| 能力 / 表面 | 桌面端 (`1440×900`, `wide`) | 平板端 (`820×1180`, `medium-sheet`) | 手机端 (`390×844`, `mobile`) |
| :--- | :--- | :--- | :--- |
| **多源与跨 Host Project 导入** | `.dlg.wiz` 居中向导 + 目标 Host 卡片 + 原生多选弹窗 / 根目录树扫描 | 响应式单/双列 `.dlg.wiz`，全主机可选 | 全屏 / `BottomSheet` 步骤流，解除 `remoteOnly` 无法建 Project 的硬阻断 |
| **跨 Host `CompositeProject` 组织** | 侧栏支持 `按项目（跨 Host 聚合）\| 按主机` 切换；`ProjectDetail` 顶部 Host 筛选胶囊；`Crumb` 带紧凑 `<HostChip>` | 侧栏 Sheet 同样支持双视图切换；`Crumb` 保留紧凑 Host + 分支标识（修复 `<440px` 隐藏 `.br`） | `MobileScopeSheet` 按 `CompositeProject` 聚合 + 顶部 `.mob-host-strip` 筛选；项目头/顶栏显示 Host 标识，`MobileRemoteHostChip` 支持点击重试与看详情 |
| **多级子 Worktree 呈现** | `ProjectDetail` 缩进 4 级（18px 弯轨），`Sidebar` 缩进 3 级（10px 细轨），`depth >= 2` 附 `↳ parentBranch` 并支持折叠子树 | 同桌面缩进钳制（`depth <= 2` + `↳ parentBranch`） | `MobileScopeSheet` 缩进钳制 `depth <= 2` + `↳ parentBranch` 徽章；底部与单工作区头提供显式 `+ 新建 Worktree` 与快切 |
| **跨树与跨 Host 调度监管** | 跨树/跨 Host 打开默认 **Open Beside**；`agent:` Tab 带分支/Host 徽章；`DelegationCard` & 桌面顶条就地审批；`GraphView` 支持 Host 泳道/筛选 | 顶条 + `DelegationCard` 内联审批，减少左右 Sheet 频繁切换；`GraphView` 保留 Host 筛选胶囊 | 修复单工作区丢跨树子卡 & 全工作区重复渲染两遍；`.mob-conv-strip` 点击弹就地审批 `BottomSheet`；`MobileTabsSheet` 按仓库家族与 Host 分组 |
| **Worktree 交付台** | `WorktreeDiffView`（含 Base/Target 切换与谱系面包屑）+ `ChangesPanel` 完整按钮组；分栏 Diff | 主动作 `Sync / Merge / Push & PR` + 溢出菜单；统一 Diff | 底部交付主操作栏 + `BottomSheet` 向导；`MobileInspectorSheet` 收起卸载时**保留** `inspectedWorktreeId` 不再重置 |

---

## 十一、五期实施路线图与验收标准

| 阶段 | 核心交付范围 | 验收与测试要求（遵循 `ramulus-acceptance`） |
| :--- | :--- | :--- |
| **Phase 1 · 地基止血、权限路由修复与 CLI/Skill 对齐** | ① 动态同 Project 多目录可见性（`workspaceVisible` 覆盖非 Personal Project、`DelegationScope: "project-workspace"`、`RamulusEnvContext`）、修复 `agent.create` 的 `AgentPrincipal` 衰减绕过 / `agent.handoff` 完整 Adoption+ContextBundle+鉴权 / `worktree.adopt\|reconcile` / `access.ts` 路由正则；② 修复 `HostDirectory` 全部 4 处跨 Host 路由与前缀 Bug；③ `worktree.remove` & `worktree.merge --delete-source` 完整 Blocker + `Terminals.closeByWorkspace` + 原子归档 + 启动期 `worktrees.recover()`；④ Host 真实发射 `worktree_op` item + CLI 折叠去重 + 统一 `parentId ∪ assignments` 修复跨树 Lineage / `descendantAttention` / Mobile 丢卡与重复 / Inspector 重置；⑤ 命令级声明式 CLI flag 校验、`--quiet`、`context --json`、`worktree ops`、`create --from` / `sync` 修复、13 处 Skill 漂移修平 + CI 契约测试。 | 相关包 `typecheck` + 单测 + Host 事务/权限/崩溃恢复集成测试 + CLI 真实隔离 E2E + Skill 契约校验测试全绿。 |
| **Phase 2 · 多级 Worktree 树与 Worktree 交付台（含 Push & PR）** | ① 统一递归 `buildWorktreeForest`（替换 3 处扁平逻辑）、`sidebar-order.ts` 递归子树、深度钳制与 `↳ parentBranch`、中间父树安全 `reparent`；② Host `ahead/behind`、分支列表、`git.fetch\|push`、`gh` 检测与 `git.pr.create`（Compare URL 降级）+ 3 分钟 TTL 批量缓存刷新；③ UI 完整交付台（`Sync Base`、常驻冲突文件列表、`WorktreeDiffView` Base/Target 切换与堆叠面包屑、`Merge Wizard`、`Push & Create PR Wizard`、`Clean Up`、`Adopt`）、修复 `WorktreeWizard`（非 Git 过滤、路径预览、已有分支、Host 徽章、无 4 条截断、`outcome_unknown` 恢复）、`ChangesPanel` 交付条与 `Right.tsx` detached HEAD 修复。 | 隔离本地 Git 仓库（含 3 级堆叠子 Worktree）+ 本地裸远端 + 受控/真实 `gh` 全链路实测（含中间父树合并重挂子树）；`1440×900` / `820×1180` / `390×844` Light & Dark 视觉截图验收。 |
| **Phase 3 · 转移到 Worktree、宽松 Bootstrap 与跨树分屏指挥** | ① `worktree.create --carry-changes copy\|move`、`agent.fork --target-workspace`（`portableCwdFork` 矩阵 + `context_carry`）、原子 `worktree.transfer`、宽松 `worktreeBootstrap`（`.env*` 复制 + 指纹确认一次即信任 `setupCommand`）、`agent delegate --new-worktree --ref` 与声明式 DAG `worktree`；② `NewAgent` 建树开关、`ChangesPanel` 带改动转入、对话中途转移与 `/worktree`、反向 Fork/Transfer 链接；③ `agent:` Tab 分支徽章、跨树默认 Open Beside 分屏、交互式 `Crumb` 快切、`⌘K` 跨树分屏与全量命令、`DelegationCard` 实时进展 + Report 摘要 + 就地审批/回复、桌面父线程阻塞聚合条、解锁手动 `Delegate` 向导。 | 真实多执行器（Built-in / Codex / Claude 或 ACP）跨树转移 E2E、脏改动 `copy/move` 零丢数及失败回滚测试、以及三端分屏与就地审批截图验收。 |
| **Phase 4 · 多源 Project 导入与多仓库层级升级** | ① Desktop `ramulus:pick-folders` 多选 IPC、Host `POST /api/host/fs/scan`、`workspace.addBatch`、`GET /api/github/repos`；修复嵌套目录 `locate()` 归档遮蔽与 Monorepo 子包 Git 感知；② 统一 4 模式多源 Create/Import `.dlg.wiz` 向导（支持选目标 Host、多选目录、根目录 3 策略扫描、GitHub 克隆与新建目录），修复 `MoveWorkspaceDialog`；③ 多仓库 Project 的 Sidebar / `ProjectDetail` / 双段 `Right Inspector`（同仓库 Worktree + 同 Project 其他目录）层级打磨。 | 隔离环境实测多目录批量注册、含多仓库+未纳管 Worktree+普通目录的根文件夹 3 策略导入、GitHub 克隆与恢复，及 Desktop/Web/Mobile 三端截图验收。 |
| **Phase 5 · 跨 Host `CompositeProject` 组织与跨 Host 调度全链路 UX** | ① `buildCompositeProjects` 补空项目归属与 GitHub `groupKey` 关联建议、`ProjectDetail` 跨 Host 聚合与「跨 Host 关联」UI、Sidebar `按项目（跨 Host 聚合）\| 按主机` 双视图切换、全界面 `<HostChip>`（`Crumb` / `DraftTargetPickers` / `MobileScopeSheet` / `MobileTopBar`）与单主机精准 `recheck(source.key)`；② 修复 `NewAgent.tsx` 独立 `PeerHost` 过滤与远程 Coordinator 限制、升级 `AgentPeerPermissions` 负载/路由/标签卡片、`DraftOrchPickers` 跨 Host Suite 引导；③ Host-to-Host 远程 Report 回传、远程审批透传、远程取消/重试/对账、跨 Host `agent.ask`/`reply` 与远程自动建 Worktree；④ 真实 `hostLimit/queueLimit`、`ConnectionPopover` 负载条、`scheduling/recommend` 多候选评分推荐 UI、`GraphView` Host 泳道/筛选/Peer 重连、以及 `Right.tsx` `AgentStructure` 跨 Host 展示。 | 隔离双 Host（本地 Host + 独立/配对远程 Peer，含真实或隔离 Linux ARM64 验证）全链路 E2E（跨 Host 关联 Project → 远端自动建 Worktree 派发 → 远程审批/Report 回传 → 离线重连恢复）及三端 Light & Dark 截图验收。 |

---

## 待定问题

本规范的所有核心产品与交互边界均已由项目所有者确认落地，目前无阻断开发的待定架构问题。唯一可在实施 Phase 1 前按需确认的轻量排期偏好：

- **默认执行顺序**：按 `Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5` 顺序稳步推进（先打地基、再闭环本地交付与转移、最后做多源导入与跨 Host 聚合）；若希望优先拿到某一体验（例如先把 **Phase 4 多源导入** 或 **Phase 5 跨 Host 组织** 提前到 Phase 2），只需调整阶段实施次序即可（均依赖 Phase 1 的基础修补）。
