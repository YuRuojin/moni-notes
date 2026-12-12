# Agent Note: 稳定核心与本地插件宿主

Status: implemented

## Problem

正文、仓库身份、文件事务、同步与界面编排需要在后续扩展中保持稳定。旧主题注册入口运行在主页面，命令与界面使用静态清单，本地插件缺少持久化、权限和生命周期契约。直接让 Agent 或插件修改宿主代码会把数据一致性与界面安全扩散到每次扩展。

用户选择通过设置导入本地插件并管理启停，外部 Agent 通过 MCP 复用插件和文档能力，具体接入与创作契约见[外部 Agent MCP 与插件创作接口](2026-12-09-external-agent-mcp-and-plugin-authoring.md)。相关产品边界见[扩展能力、主题与性能](../../../../docs/prds/006-extensibility-and-performance.md)，仓库授权边界见[仓库、设备会话与访问控制](../../../../docs/prds/002-workspace-vault-and-access.md)。窗口继续遵守[单仓库窗口与启动器](2026-12-05-single-vault-launcher-and-startup.md)。

## Decision

宿主固定拥有文档 UUID、修订号、CRDT 正文、文件事务、历史、同步队列、仓库授权、凭据与插件生命周期。插件包使用目录或 ZIP 导入，包含 `manifest.json`、可选 Worker 逻辑、主题令牌与部件造型和视图定义。导入先校验完整包与目标身份，再写入应用配置下的插件目录；启用状态独立保存，禁用和卸载不修改 Vault 正文。

插件清单声明稳定 `pluginId`、`apiVersion`、最低应用版本、权限、命令、主题、视图、网络域名和事件范围。`plugin_manifest_schema` 返回由 Rust 类型生成的 JSON Schema，Agent 与 MCP 可以读取同一契约。主题贡献可以携带部件造型与盒尺寸开关，契约见[主题部件造型契约](2026-12-10-theme-slot-contract.md)。主题不需要文档权限。文档读取、文档写入和插件独立存储分别授权；插件不能直接访问 SQLite、任意文件、宿主 DOM 或其他插件内存。

插件逻辑运行在独立 Web Worker，宿主通过带请求标识、插件标识和权限上下文的 JSON 消息调用。文档能力只访问当前窗口的活动仓库。`networkDomains` 为空时 Worker 的 fetch、WebSocket、EventSource 与 XMLHttpRequest 不能访问外部域名。命令执行返回明确错误并设置超时，插件异常不会中止正文保存。

插件视图运行在不允许同源访问的 sandbox iframe，宿主只接受文本、标题、按钮、输入和排列等结构化节点。iframe 不执行插件提供的原始 HTML。主题令牌由宿主发送给视图，插件不能改写宿主权限提示与同步错误。`AppContext.accent` 提供当前实际应用的主题标识，设置下拉框与插件视图都使用它；保存的插件主题注销时回退到内置默认主题，重新注册后恢复。低负载模式下的有效令牌同样发送到 iframe。

命令使用 `plugin:<pluginId>:<commandId>` 命名空间，复用统一命令注册表、快捷键和错误提示。设置页提供目录与 ZIP 导入、启停、命令执行和卸载。禁用或卸载会注销主题、命令和视图，插件独立存储按插件标识隔离。远程市场不在当前交付范围内。

`src/app/useVaultLifecycle.ts` 统一管理正文与界面会话的保存、窗口关闭和切换资源释放，`src/app/useVaultPresence.ts` 管理 Awareness，React 工作区负责状态展示与命令装配。重命名与链接更新由 Rust 使用 Comrak AST 和事务日志完成，代码块与行内代码不参与替换。

正文核心使用 Yjs 与 `yrs` 的 UTF-16 兼容 `Y.Text` 更新。`src-tauri/src/documents.rs` 负责状态恢复、增量应用、外部正文转换和 Markdown 物化。首次同步基线携带完整 CRDT 状态，后续正文操作携带增量更新。服务器和客户端共享这一状态来源，正文并发更新可以合并；目录结构与删除仍检查基础修订。

设备认证同时校验 `deviceId`、令牌和所属 `vaultId`。同步批次使用同一结算消息返回成功与拒绝。后台同步仓库保留监视器，并在每轮后台同步前执行补偿扫描。同步配置损坏时发布错误并排除该配置，不构造仅本地配置替代现场。已保存同步令牌不回传页面，空令牌字段保存时沿用仓库已有值。

## Alternatives considered

### 整个软件插件化

核心与界面都可以被替换时，个性化范围最大。当前正文、同步和权限契约仍在建设，开放核心修改会让每个扩展都可能改变数据格式和提交规则，难以提供稳定的升级与权限保证，因此固定核心边界。

### 远程插件市场

远程市场方便发现与分发公共插件，但需要签名、发布、审核、更新渠道和账号体系。当前需求是用户导入本地插件以及 Agent 生成个性化扩展，本地目录与 ZIP 已能承载这些场景，因此不提供远程市场。

### 插件脚本直接运行在主页面

主页面脚本可以直接使用现有 React 组件和 Tauri 命令，接入路径较短。这样会向插件暴露其他仓库、同步凭据和宿主 DOM，也无法在插件故障时隔离执行，因此逻辑与视图分别运行在 Worker 和 sandbox iframe。

### 只开放主题与静态展示

声明式主题和静态视图容易校验，但无法实现 Agent 根据需求增加命令与交互功能。保留受限 Worker 逻辑和结构化能力调用，使功能扩展与核心修改分离。

### 继续同步整篇 Markdown 快照

整篇快照可以直接复用文件内容，但不同设备各自建立的 CRDT 基线无法接收彼此的删除与插入，正文并发修改也只能进入冲突。首次同步完整状态、后续传输增量更新，才能让身份、历史与多设备收敛共用同一模型。

## Consequences

核心数据与权限规则集中在宿主，插件可以扩展主题、命令和视图，不需要修改宿主源码。用户可以直接禁用或卸载本地插件，正文与仓库配置保持独立。外部 Agent 可以通过 JSON Schema、插件创作指南和 MCP 插件管理工具生成并安装插件包。

Worker、iframe 和权限代理增加了消息协议与诊断成本。视图插槽由宿主显式提供，右侧栏与同步设置共用结构化节点。同步提供者使用独立 `sync:manage` 权限和按 Vault 配置的核心授权，具体见[同步适配器、个人 WebDAV 与提供者设置](2026-12-09-sync-adapters-and-provider-settings.md)。公开发布和权限扩大仍需要各自独立的权限契约，不能通过现有文档权限推断。

CRDT 状态进入 Vault 备份范围，首次同步需要传输完整状态。Markdown 仍供外部编辑器直接读取和修改，扫描把外部变化转换为同一文档的增量更新。结构冲突与正文合并分别处理。

本次没有生成 PRD-006 所要求的大语料分位数性能报告，功能验收不能替代该项性能验收。

## Testing

- `npm run build` 与 `npm run build:desktop` 验证生产前端和 Windows 发布包。
- `cargo test --manifest-path src-tauri/Cargo.toml` 覆盖空正文、CRDT 基线与并发合并、Markdown AST、跨仓库认证、混合批次、目录与 ZIP 插件导入、启停、存储和卸载。
- `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` 与 `cargo fmt --check --manifest-path src-tauri/Cargo.toml` 通过。
- `cargo run --manifest-path src-tauri/Cargo.toml -- --verify-local-vault .scratch/refactor-final-complete` 使用真实目录、SQLite 和 WebSocket 验证启动、迁移、文件事务、外部修改、搜索、并发收敛、后台补偿与同步隔离。
- 真实 Tauri 客户端使用隔离配置和 `scripts/desktop-e2e.mjs`（`npm run test:desktop`）验证启动器、仓库恢复、编辑保存、搜索、快速切换、低负载、本地插件导入、JSON Schema、Worker 命令、权限拒绝、sandbox 视图、主题、启停、重启恢复和卸载。
