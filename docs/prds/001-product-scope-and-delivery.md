# PRD-001：产品范围与交付阶段

Status: accepted
Updated: 2026-12-09

## 产品目标

产品是一款本地优先的 Markdown 笔记软件。本地优先表示断网时可以完整读取和编辑已获得授权的本地内容，网络恢复后自动同步。

产品必须同时满足以下要求：

- `BASE-001` 正文以可访问的 Markdown 文件保存，用户可以直接使用其他编辑器读取和修改。
- `BASE-002` 编辑过程中直接呈现 Markdown 渲染效果，无需打开独立预览页面。
- `BASE-003` 个人文档与团队文档使用独立 Vault，同步、权限、附件和历史记录相互隔离。
- `BASE-004` 每个窗口只加载并显示一个 Vault，设备通过启动器与最近列表完成首次初始化、快速切换和多窗口打开。
- `BASE-005` 每篇文档独立控制内部访问与公开发布，隐藏左侧栏不影响权限和同步。
- `BASE-006` 同步必须明确区分本地已保存、服务器已接收、离线等待和冲突状态。
- `BASE-007` 主题、动效、MCP、插件、PDF 和手写扩展不得侵入正文与文件存储核心。
- `BASE-008` 启动、切换、输入、滚动、动画和搜索具有可测量的性能验收标准，任何启动路径都不得出现无样式白屏。

## 平台顺序

| 顺序 | 平台 | 交付要求 |
| --- | --- | --- |
| 1 | Windows、Android | 阶段一完成单机客户端验收 |
| 2 | HarmonyOS | 阶段二完成全部已有功能与同步验收 |
| 3 | Linux、macOS | 阶段三完成客户端与团队协作验收 |
| 扩展 | Web | 阶段四完成远程 Vault、公开发布与 Wiki |

Windows、Android、Linux 和 macOS 使用 Tauri 2 外壳。HarmonyOS 使用 ArkTS、ArkUI、ArkWeb 与 Rust C ABI。React 编辑界面和 Rust 本地核心跨平台复用。

阶段一必须完成 ArkWeb、CodeMirror 中文输入、Rust C ABI 和文件权限的技术验证。该验证只交付验证结果，不作为鸿蒙客户端完成标准。

## 技术选型

| 层次 | 选型 | 职责 |
| --- | --- | --- |
| 共享界面 | React、TypeScript、Vite | Vault、目录树、设置、搜索和内容面板 |
| 编辑器 | CodeMirror 6、Lezer | 增量解析、实时装饰、输入和选区 |
| 文档会话 | Yjs、`y-codemirror.next` | 本地文档状态、修订、撤销和网络更新 |
| 本地核心 | Rust、SQLite、`yrs` | 文件、索引、历史、附件和同步 |
| 同步服务 | Rust、Tokio、WebSocket、SQLite WAL | 更新入库、设备配对、附件和权限 |
| 发布渲染 | `unified`、`remark-gfm`、`rehype` | Web、Wiki、导出和 MCP 内容处理 |
| 动效与主题 | Motion、CSS Variables、作用域样式 | 界面动画、设计令牌和主题隔离 |
| 插件 | Web Worker、沙箱 iframe、JSON-RPC | 逻辑、视图和权限隔离 |
| MCP | 官方 TypeScript SDK v2 | `stdio` 与 Streamable HTTP |

正文不得经过 React 状态逐字更新。CodeMirror 管理编辑器状态，Yjs 管理文档会话，Rust 管理持久化与 Vault。

## 交付阶段

| 阶段 | 交付范围 | 完成入口 |
| --- | --- | --- |
| 阶段一 | Windows、Android 单机客户端；Vault 启动器、单仓库会话、本地文件夹打开、实时编辑、全局菜单、快捷键、搜索、双向链接、附件、历史、内部 API | [PRD-003](003-local-client.md)、[PRD-007](007-local-vault-context-menu-and-shortcuts.md)、[PRD-009](009-vault-launcher-and-single-vault-session.md) |
| 阶段二 | 个人多设备同步、团队创建者私有同步、冲突处理、完整鸿蒙客户端 | [PRD-004](004-sync-and-harmonyos.md) |
| 阶段三 | 团队成员、角色、多人编辑、评论、建议修改；Linux、macOS 客户端验收 | [PRD-005](005-team-collaboration-and-publishing.md) |
| 阶段四 | Web 客户端、逐篇公开发布、自定义域名与 Wiki | [PRD-005](005-team-collaboration-and-publishing.md) |
| 扩展阶段 | 公开插件、完整 MCP、PDF、手写和自定义交互块 | [PRD-006](006-extensibility-and-performance.md) |

Vault 与设备会话的详细规则见 [PRD-002](002-workspace-vault-and-access.md)。本地文件夹打开、全局上下文菜单与快捷键规则见 [PRD-007](007-local-vault-context-menu-and-shortcuts.md)。仓库身份、悬停气泡与弹窗约束见 [PRD-008](008-workspace-identity-and-overlay-contracts.md)。首次启动、仓库切换、嵌套防护与迁移见 [PRD-009](009-vault-launcher-and-single-vault-session.md)。

## 跨阶段不变量

- `INV-001` 文档 UUID 不依赖文件路径，重命名保持文档身份。
- `INV-002` 阶段一即使用 Yjs 文档会话、本地持久化更新队列和修订号，阶段二直接增加传输与服务器。
- `INV-003` SQLite 搜索与链接索引可以从 Vault 重建；CRDT 状态、历史和权限元数据必须进入备份。
- `INV-004` 每个 Vault 只有一个主要同步目标，备份适配器使用独立任务。
- `INV-005` 外部文档内容修改携带 `vaultId`、`documentId`、`baseRevision` 和 `operationId`；目录结构修改携带 `vaultId`、`targetId`、`baseTreeRevision` 和 `operationId`。
- `INV-006` 目录结构修订不匹配、数据校验失败和存储失败必须中止提交并报告错误，禁止静默覆盖或跳过。正文 CRDT 增量更新可以在并发修订上合并，`baseRevision` 记录更新来源，服务器为合并结果分配单调递增的修订号。
- `INV-007` 任意两个 Vault 根目录禁止互相嵌套。
- `INV-008` 公开页面读取指定发布修订，禁止直接公开实时草稿。

## 部署边界

同步服务面向个人与小团队的单个服务器实例。服务器使用内嵌 SQLite WAL 和附件目录，提供单个 Rust 可执行程序与 Docker 镜像。该阶段不引入多服务器写入、Redis、消息队列或 PostgreSQL 集群。

## 完成判定

每个阶段必须同时通过：

- 对应 PRD 的功能验收。
- 真实文件目录、真实 SQLite 和真实网络连接的端到端测试。
- 对应平台的真机或真实桌面系统测试。
- [PRD-006](006-extensibility-and-performance.md) 中的性能测试。
- 数据备份、恢复和旧版本数据迁移测试。
