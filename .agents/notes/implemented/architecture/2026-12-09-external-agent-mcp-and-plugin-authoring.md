# Agent Note: 外部 Agent MCP 与插件创作接口

Status: implemented

## Problem

应用需要向外部 Agent 开放笔记与扩展能力，使 Agent 可以搜索、读取和修改笔记，也可以根据用户需求撰写、校验、安装、启停和卸载插件。应用自身不加载模型、不保存模型凭据，也不运行 Agent 对话循环。旧 Tauri 命令依赖窗口活动仓库，命令行只提供验收入口，外部进程无法调用核心。插件导入已有本地目录与 ZIP 入口，还缺少可供 MCP 直接提交插件包的能力。产品约束见[扩展能力、主题与性能](../../../../docs/prds/006-extensibility-and-performance.md)，本地插件边界见[稳定核心与本地插件宿主](2026-12-09-local-plugin-host-and-core-boundaries.md)。

## Decision

使用官方 TypeScript SDK v2 提供独立 `@moni-notes/mcp` 可执行包。外部 Agent 通过 `stdio` 启动 MCP Server，Server 使用本机回环 HTTP 与应用内 Rust 核心通信。连接文件位于应用配置目录，包含随机令牌和实际监听地址；npm 可执行程序自动发现该文件，因此接入命令不需要参数。远程 Streamable HTTP 继续复用同一 MCP 工具层，远程认证与公网部署不属于本地接入契约。

本地核心服务只监听回环地址。每个请求必须携带 Bearer 令牌，配置包含独立启用状态、按 Vault 划分的读写授权和插件管理授权。未授权 Vault、未授权写入及未授权插件操作立即拒绝。插件管理授权代表用户允许持有该连接的 Agent 安装、更新、启停和卸载插件，一句话安装不需要在每次调用时再次确认。撤销插件管理授权后立即停止这些能力。

MCP 工具覆盖 `search_documents`、`read_document`、`list_backlinks`、`create_document`、`apply_document_patch`、`get_revision`、`list_changes`，并增加 `list_vaults`、`get_vault`、`get_plugin_manifest_schema`、`get_plugin_authoring_guide`、`list_plugins`、`install_plugin`、`set_plugin_enabled`、`remove_plugin`、`get_theme_schema`、`validate_theme`。`get_vault` 提供创建文档所需的目录修订号。`install_plugin` 同时接受本地目录/ZIP 路径和由文本文件组成的完整插件包。插件包只写入应用插件暂存目录，沿用现有清单、路径、大小、版本与资源校验；安装成功后默认启用，可通过参数明确控制。主题清单由应用与 MCP 共用的校验器检查，契约见[主题部件造型契约](2026-12-10-theme-slot-contract.md)。

文档写入通过带 `vaultId`、预期修订号和 `operationId` 的核心入口提交。历史记录增加来源字段，MCP 写入使用 `mcp`，界面与既有内部调用使用 `app`，外部文件扫描使用 `external`，同步保留原始操作来源。MCP 的 Markdown 补丁入口采用整篇目标正文加基础修订号，由 Rust 转换为 CRDT 增量；过期修订在提交前拒绝，相同 `operationId` 的已提交重试优先返回当前文档结果。`list_changes` 从持久化历史读取，支持按文档和数量限制筛选。仓库数据库结构版本 4 增加历史来源字段，旧版本升级前创建并校验 SQLite 备份。

设置页提供外部 Agent 开关、各 Vault 读写授权、插件管理授权、连接状态和可复制的一条接入命令。插件继续在 Worker 与 sandbox iframe 中运行；高权限指获得显式授权的文档和插件管理能力，不包含直接读取 SQLite、修改宿主源码、读取同步凭据或写任意文件。

## Alternatives considered

### 在应用内嵌入 Agent

这样可以减少外部进程配置，并直接复用界面状态，但需要模型提供方、凭据、对话和工具循环，也会把模型可用性带入核心客户端。需求明确由外部 Agent 驱动，因此应用只提供接口。

### MCP Server 直接访问 SQLite 和插件目录

省去核心适配层即可快速实现读写，但会绕过仓库授权、修订号、CRDT、历史、文件事务和插件校验。所有能力必须复用 Rust 核心。

### 每次 MCP 调用启动一个 Rust 命令行进程

无需常驻本地服务，但会与正在运行的应用分别维护会话、文件监视和事件分发，插件安装也无法及时通知界面。常驻应用内的回环服务可以共享同一 `AppState` 与事件总线。

### 允许 Agent 提交宿主 TypeScript 或 Rust 源码

这能提供最大的扩展范围，也会使每次扩展改变核心权限与数据一致性规则。Agent 只生成符合公开清单的插件包，宿主核心保持固定。

## Consequences

外部 Agent 可以通过一个 MCP 连接完成笔记操作与个性化插件创作，应用核心与模型提供方保持独立。插件变化通过既有事件总线立即进入运行界面，禁用接口或撤销权限不需要重启应用。

插件管理令牌具有较高权限，令牌泄露允许持有者在授权范围内修改笔记和安装扩展。连接仅绑定回环地址，设置页明确展示权限，撤销开关立即生效。直接提交插件包只接受文本文件；需要二进制资源的插件使用目录或 ZIP 导入，并继续接受现有包大小与路径校验。公开 `npx -y @moni-notes/mcp` 接入需要先发布这个 npm 包，仓库内的可执行入口和打包内容已经完成验证。

## Testing

- `npm run build` 验证前端生产构建、CSP 启动脚本哈希和 MCP TypeScript 构建。
- `npm run test:mcp` 使用官方 MCP v2 Client 通过真实 `stdio` 完成初始化、工具发现和插件创作指南读取，工具发现包含主题 Schema 与主题校验工具。
- `cargo test --manifest-path src-tauri/Cargo.toml` 的 13 项测试覆盖真实文档与插件工作流、错误令牌、权限撤销、幂等重试、过期修订、历史来源及旧结构备份升级。
- `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` 与 `cargo fmt --check --manifest-path src-tauri/Cargo.toml` 通过。
- `npm run test:desktop` 在隔离配置的真实 Tauri 客户端中，使用官方 MCP Client 完成 Vault 授权、目录修订查询、笔记创建、读取、搜索、反向链接、修改、历史查询、插件包提交、Worker 视图运行、启停、卸载与权限撤销。
- `npm pack --workspace @moni-notes/mcp --dry-run` 确认发布包包含可执行入口、运行代码和类型声明。
