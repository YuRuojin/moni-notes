# Agent Note: 本地仓库与统一命令交互

Status: implemented

> 本地文件与统一命令的规则由本文记录；单仓库窗口、启动器、显式迁移入口与启动资源边界由[单仓库窗口、启动器与启动性能边界](../architecture/2026-12-05-single-vault-launcher-and-startup.md)约束。

## Problem

原型把仓库与目录树保存在 WebView 本地存储中，添加仓库不会连接真实文件夹。目录树具有局部菜单，正文、输入框与右侧信息栏由系统菜单处理。文件操作分布在组件回调中，选中目录与打开正文共用状态，快捷键缺少统一范围和冲突规则。

本地文件夹需要保持文档 UUID、附件、历史、权限和同步边界。菜单与快捷键分别实现会产生目标不一致、重复执行和删除确认不一致。完整产品与验收规则见[本地仓库、全局上下文菜单与快捷键 PRD](../../../../docs/prds/007-local-vault-context-menu-and-shortcuts.md)。

## Decision

本地文件夹通过 `VaultRootRef` 挂载为 Vault。已有 `.moninote` 的目录恢复原身份，旧 `.moni` 在实际打开时原子重命名并迁移内部路径引用，普通目录经用户确认后初始化。Rust 核心负责授权、规范化根目录、扫描、监视、结构修订和真实文件事务；Workspace 只保存挂载记录与界面状态。该方案延续[Vault 数据隔离与工作区聚合](../../proposed/architecture/2026-12-03-vault-workspace-boundaries.md)，平铺展示与团队身份使用[平铺仓库工作区与稳定团队身份](../architecture/2026-12-05-flat-vault-workspace.md)。

目录操作目标与当前打开文档分别维护。`src/components/ContextMenu.tsx` 提供应用级菜单，`src/commands/registry.ts` 统一命令元数据和运行环境，`src/commands/shortcuts.ts` 负责范围解析与冲突检测。菜单、按钮、工具条和快捷键调用同一命令入口，文件操作通过真实 Vault API 与 Document API 提交。

设置版本为 `2`，快捷键按设备保存用户覆盖项。CodeMirror 与 DOM 事件分发共享绑定状态，中文输入组合、模态对话框、菜单与按键录制具有明确优先级。共享客户端边界继续遵循[共享客户端与增量同步架构](../../proposed/architecture/2026-12-03-client-and-sync-architecture.md)。

`src-tauri/src/vault.rs` 保存 `.moninote/vault.json` 和 SQLite 元数据，处理增量扫描、监视、身份校验与重新定位。`src-tauri/src/operations.rs` 通过事务日志连接文件系统与节点身份。`src/lib/documentStore.ts` 使用 IndexedDB 保留 Yjs 会话和待保存标记，并将确认后的正文写入真实 Markdown 文件。`src-tauri/src/cli.rs` 提供 `--verify-local-vault` 真实文件验收入口。

## Alternatives considered

### 本地文件夹与 Vault 使用两套容器

独立文件夹模型可以直接模拟 VSCode 工作区，并减少普通目录打开时的概念展示。后续同步、权限、历史、跨仓库链接和插件授权会需要两套规则，文档身份也容易在文件夹与 Vault 之间转换时变化，因此本地文件夹直接成为 Vault 根目录。

### 每个组件独立处理菜单和快捷键

组件局部处理可以直接使用现有上下文，初期改动集中在各自文件。正文与目录树中的 `Ctrl+D`、删除确认、剪贴板和权限状态会逐渐产生差异，同一事件还可能被多个层级处理，因此交互入口统一调用命令注册表。

### 挂载记录继续保存在 WebView 本地存储

现有存储方式能够保存演示数据，浏览器环境也可以直接复用。桌面文件授权、根目录规范化、原子配置写入和进程恢复需要原生核心参与，WebView 存储清理还会影响挂载恢复，因此桌面挂载记录与设置由 Rust 原子保存，浏览器平台使用独立设置适配器。

## Consequences

本地文件夹中的正文、附件、历史与文档 UUID 由同一个 Vault 管理。全局菜单统一处理文本输入、目录、链接、搜索结果和笔记信息栏，快捷键修改会同步影响菜单与工具提示。扫描与文件监视器忽略根目录的 `.moninote` 和 `.obsidian`，目录界面只应用增量变化，两个目录中的磁盘文件保持原样。

实现需要同时维护路径授权、SQLite 事务、事务日志、Yjs 待保存状态和焦点范围。首次附件入库允许目标父目录尚未存在，路径检查会解析最近的已存在祖先。损坏的 `.moninote` 或缺失 SQLite 会阻止写入，原型数据需要经过真实导出与重新读取校验。

## Testing

- `npm run build` 通过。
- `cargo fmt --check --manifest-path src-tauri/Cargo.toml` 通过。
- `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` 通过。
- `cargo run --manifest-path src-tauri/Cargo.toml -- --verify-local-vault .scratch` 使用真实目录通过新建、保存、外部修改、复制、重命名、移动、删除、恢复、附件、中断恢复、迁移、重新定位、幂等和设置持久化验收，并覆盖旧 `.moni` 目录与回收站路径迁移、`.obsidian` 扫描过滤。
- 真实页面验证了目录菜单、快捷键设置、冲突提示、自定义绑定持久化，以及修改后的 `Ctrl+Shift+D` 创建副本并打开正确文档。
- Tauri 桌面客户端通过 `npm run dev:desktop` 启动并恢复工作区。
