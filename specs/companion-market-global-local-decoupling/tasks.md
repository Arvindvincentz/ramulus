# Tasks

## 设计与契约

- [ ] [#T1] 确认全局 Companion Market 的 Host 作用域，以及单 Companion Market 的局部作用域
- [ ] [#T2] 在 Core 中定义 catalog item、package、global assignment、local assignment、effective projection 和 mount status contracts
- [ ] [#T3] 定义全局继承、局部覆盖、版本跟随、版本固定和基础能力的纯函数规则
- [ ] [#T4] 定义 Companion Market routes、commands、receipts、SSE events 和 revision 语义

## Host 存储与服务

- [ ] [#T5] 新增 Companion Market SQLite 表、索引和 schema migration
- [ ] [#T6] 实现 Host Library 到 Companion Market 的 import adapter 和 revision 校验
- [ ] [#T7] 实现能力包内容寻址存储、manifest、去重和回收规则
- [ ] [#T8] 实现 Global Default Assignment service
- [ ] [#T9] 实现 Per-Companion Assignment service
- [ ] [#T10] 实现 Effective Capability Resolver 和可重建 mount projection
- [ ] [#T11] 接入 Secret Vault 的 Host shared 与 Companion credential scope
- [ ] [#T12] 接入安装、导入、更新、健康检查和 mount 的 receipt 与审计事件

## 运行时与迁移

- [ ] [#T13] 让 workspace-sync 通过 CompanionCapabilityService 解析 Skill 和 Instruction
- [ ] [#T14] 让 MCP runtime 通过 Effective Capability Resolver 生成当前 Companion 配置
- [ ] [#T15] 将 effective capability digest 接入 runtimeRevision 计算
- [ ] [#T16] 将旧 libraryBindings 和 Connector grant 迁移到新模型
- [ ] [#T17] 为无法映射的 pinnedRevision 和不完整来源提供恢复状态
- [ ] [#T18] 实现旧客户端读取兼容 projection，禁止旧写入覆盖新模型

## Client 与 Workbench

- [ ] [#T19] 新增全局 Companion Market client projection 和 destination route
- [ ] [#T20] 新增单 Companion Market client projection 和 capability mutations
- [ ] [#T21] 重做右侧能力 Tab，使其只读取 Companion projection
- [ ] [#T22] 重做 CompanionMarketView，移除 Host Library 直接读取和通用 Library 导航依赖
- [ ] [#T23] 实现全局导入流程和单 Companion 导入流程
- [ ] [#T24] 实现全局默认、局部添加、局部移除、恢复继承和版本选择交互
- [ ] [#T25] 移除 Companion 页面中的 Host defaults、libraryBindings、Workspace access 和旧权限文案
- [ ] [#T26] 为 Computer、Skill、MCP、Connector 使用真实图标和统一状态卡片

## 测试与验收

- [ ] [#T27] 添加 Core 规则、schema 和 migration tests
- [ ] [#T28] 添加 Host service、receipt、concurrency、credential isolation 和 runtime mount tests
- [ ] [#T29] 添加 Client projection、SSE 更新和断线恢复 tests
- [ ] [#T30] 添加全局与局部市场的 Workbench fixture
- [ ] [#T31] 在桌面、平板和手机视口验证入口、导入、版本更新和错误恢复
- [ ] [#T32] 运行 acceptance skill，记录测试 revision、视口、主题和未覆盖边界
- [ ] [#T33] 在实现完成后更新英文和简体中文架构及产品文档
