# Agent Note: 同步适配器、个人 WebDAV 与提供者设置

Status: implemented

## Problem

现有 Rust WebSocket 同步已经真实运行，但服务器缺少便于单服务器部署的交付物。用户已有 WebDAV 服务时需要低成本的个人同步选择，文件级协议又不能承担实时 CRDT 协作。同步方式未来还会由插件扩展，旧 `SyncProfile`、调度器与设置页只认识固定模式，新增方式容易造成独立界面与独立状态语义。既有总体约束见[共享客户端与增量同步架构](../../proposed/architecture/2026-12-03-client-and-sync-architecture.md)，插件边界见[稳定核心与本地插件宿主](2026-12-09-local-plugin-host-and-core-boundaries.md)。

## Decision

### 同步方式与设置信息架构

设置导航保留“同步”，不新增“团队”分类。每个 Vault 独立选择同步方式，选择后立即切换下方字段，保存后才提交配置：

- `仅这台设备`：关闭网络同步，仅显示本地状态。
- `个人服务器`：用于同一用户的多设备，显示服务器地址、配对码、设备名称。
- `团队服务器`：用于多人协作，额外显示团队标识；多用户身份与邀请按[邀请制单服务器协作](../../proposed/architecture/2026-12-09-invite-based-team-collaboration.md)扩展。
- `WebDAV`：显示 WebDAV 地址、用户名、密码或应用令牌。
- 插件提供者：显示插件声明的名称与对应的 `syncSettings` 结构化视图。

状态卡、同步时机、暂停、连接测试、立即同步和保存操作保持在所有网络方式中一致。界面只显示当前方式需要的字段，不增加重复说明。密码和令牌留空保存时沿用已有凭据，读取时不回传。

### 核心适配器与插件契约

`SyncProfile` 版本 2 增加用户名和 `providerId`，旧配置在打开时校验并升级。内建模式为 `personalServer`、`teamServer`、`webDav`，外部提供者使用 `mode=plugin` 与稳定的 `plugin:<pluginId>:<providerId>`。每个 Vault 的配置、暂停、策略、状态和错误独立。只有个人服务器与团队服务器写入实时协议 outbox，文件与插件适配器使用各自的状态记录。

插件清单声明 `syncProviders` 和独立的 `sync:manage` 权限。Worker 使用 `moni.syncProvider(id, { test, sync })` 注册处理函数。提供者设置使用 `syncSettings` 插槽的结构化节点，禁止向宿主注入 HTML。调度器通过带请求标识的事件调用提供者，同一 Vault 同时最多执行一次。宿主把提供者的成功、离线、冲突和失败结果写回统一 `SyncState`。监听注册后读取待执行请求，请求标识防止事件与恢复扫描重复执行；超时和插件停用也会结束对应状态。

同步提供者的文档与附件调用使用独立 Rust 命令。核心权限校验同时检查插件启用状态、`sync:manage`、Vault 配置和提供者身份；后台同步不受窗口当前活动 Vault 限制。插件不能直接读取 SQLite、其他 Vault、同步凭据或任意文件。正文写入继续检查修订号与幂等标识，附件通过核心路径边界处理。MCP 插件创作指南包含同一提供者契约。

### WebDAV 文件同步

WebDAV 适配器使用 Reqwest 与 roxmltree 实现 `PROPFIND`、`GET`、`PUT`、`DELETE` 和 `MKCOL`。同步范围包含 Vault 中的 Markdown 与附件，排除 `.moninote`、嵌套 Vault 和原子写入临时目录。每次执行先摄取外部文件变化，再比较本地哈希、远端强 ETag 和 `.moninote/webdav.json` 中的持久化同步基线。

新增资源使用 `If-None-Match: *`，更新和删除使用基线强 ETag 的 `If-Match`。远端缺少可靠 ETag 时明确拒绝写入。单边新增、修改和删除直接同步；双边修改先为本地正文或附件保留带设备标识的冲突副本，再写入远端版本，禁止按最后修改时间覆盖。远端删除通过现有回收站事务处理，本地删除在确认远端未变化后执行。状态文件包含路径、内容哈希、远端 ETag 与冲突信息，每个成功步骤都持久化。

活动 Vault 在本地修改后触发同步，并按调度间隔检查远端；非活动 Vault 遵守原有后台策略。WebDAV 不建立常驻连接，不改变正文 CRDT 与历史模型。一个 Vault 只有一个当前同步方式，避免多个写入方循环摄取。

### 服务器交付

`moni-sync-server` 保持单进程和 SQLite WAL。`deploy/Dockerfile` 定义多阶段构建，Compose 包含同步服务、Caddy、持久化卷与健康检查。域名和初始化配对码通过环境变量提供，Caddy 终止 HTTPS/WSS。命令行提供数据库备份、恢复与监听健康检查；备份使用 SQLite 在线快照并校验记录数量，恢复先校验快照并保留原数据库现场。操作说明见[单服务器同步部署](../../../../docs/deployment/sync-server.md)。

## Alternatives considered

### 为团队增加独立设置分类

独立分类便于集中展示成员与邀请，但个人服务器也有设备身份，团队同步配置又依赖当前 Vault。两处维护同一连接会分散状态，因此团队能力进入当前 Vault 的同步页面。

### WebDAV 复用实时 CRDT 协议

这样可以共享更多传输代码，但通用 WebDAV 服务无法理解 Yjs 状态向量、操作确认和实时通知。WebDAV 使用独立的文件级适配器与冲突副本，实时服务器继续使用增量协议。

### 插件直接读取 Vault 目录

文件同步插件会更容易编写，但会绕过文档 UUID、CRDT、历史、回收站和路径权限。所有提供者通过受控核心能力访问文档和附件。

### 为每种插件同步方式编写固定 React 表单

固定表单对宿主更直接，但新增提供方式必须修改宿主源码。复用结构化插件视图可以让插件声明自己的设置，同时维持宿主布局、主题和交互约束。

## Consequences

个人多设备、团队协作、WebDAV 和第三方提供者共用当前 Vault 的设置结构与状态语义。新增同步插件不需要修改宿主界面，核心仍能独立执行权限与路径检查。WebDAV 的强 ETag 要求会限制少数服务，但避免在无法判断远端版本时覆盖用户内容。冲突副本会增加文件数量，名称包含原文件、设备与唯一标识。

服务器程序、健康检查和备份恢复已经通过真实运行或测试。当前验收机器没有 Docker CLI，容器构建与 Compose 实际启动尚未验证；部署文件需要在具备 Docker 的环境执行对应验收。

## Testing

- `npm run build` 与 `npm run test:desktop` 验证生产构建、WebDAV 字段切换、插件设置视图、真实 Worker 连接测试、Vault 读取、同步次数记录、状态回传、插件启停与卸载。
- `cargo test --manifest-path src-tauri/Cargo.toml` 的 16 项测试覆盖 WebDAV 真实服务中的新增、双向修改、嵌套目录、二进制附件、冲突副本、冲突恢复、双向删除、回收站和过期 ETag 拒绝，也覆盖提供者作用域、请求完成、服务器备份恢复和既有 WebSocket 行为。
- `cargo run --manifest-path src-tauri/Cargo.toml -- --verify-local-vault .scratch/sync-final-audit` 使用真实目录、SQLite 与 WebSocket 验证既有同步回归。
- `moni-sync-server --health-check` 对真实监听端口完成健康检查。
- `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings`、`cargo fmt --check --manifest-path src-tauri/Cargo.toml` 与 `npm run test:mcp` 通过。
