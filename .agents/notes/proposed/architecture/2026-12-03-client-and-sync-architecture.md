# Agent Note: 共享客户端与增量同步架构

Status: proposed

## Problem

产品需要覆盖 Windows、Android、HarmonyOS、Linux、macOS 和 Web，同时提供 Markdown 实时编辑、可靠同步、多人协作、MCP 与第三方插件。编辑器与同步协议如果在后期接入，会迫使正文存储、历史和外部写入接口重新设计。移动系统的后台限制与鸿蒙原生能力也需要在架构中明确表达。

## Proposal

采用 React、TypeScript、Vite 和 CodeMirror 6 构建共享编辑界面。Windows、Android、Linux 和 macOS 使用 Tauri 2，Rust 核心统一负责这些平台的 Vault 文件、SQLite、附件、历史、同步和密钥相关的数据处理。HarmonyOS 使用 ArkTS 与 ArkUI，当前原生界面和独立 Markdown 工作区见[鸿蒙原生 ArkTS 界面与双主题](../../implemented/architecture/2026-12-12-harmonyos-native-arkts-themes.md)。

阶段一即使用 Yjs 文档会话、`y-codemirror.next`、本地持久化发送队列和文档修订号。Rust 核心使用 `yrs` 应用更新并物化 Markdown 文件。阶段二增加基于 HTTPS 与 WebSocket 的增量传输、Rust 私有同步服务器和附件分块传输。Yjs 与 `yrs` 的版本必须固定，升级必须通过跨语言二进制兼容测试。

同步服务器面向个人与小团队的单个实例，使用 SQLite WAL 与附件目录。WebDAV 承担个人文件级周期同步与备份，不承担实时协作。个人 Vault 与团队 Vault 分别建立连接、发送队列和状态向量，任一 Vault 故障不得阻塞其他 Vault。具体适配器与插件契约见[同步适配器、个人 WebDAV 与提供者设置](../../implemented/architecture/2026-12-09-sync-adapters-and-provider-settings.md)。

React 不保存正文，也不接收逐字状态更新。文件、网络、索引和加密运行在 Rust 后台线程；目录与列表虚拟化；主题使用预编译设计令牌；插件逻辑运行在 Web Worker，插件视图运行在沙箱 iframe。

完整功能与验收分别记录在[单机客户端 PRD](../../../../docs/prds/003-local-client.md)、[本地仓库与统一交互 PRD](../../../../docs/prds/007-local-vault-context-menu-and-shortcuts.md)、[同步与鸿蒙 PRD](../../../../docs/prds/004-sync-and-harmonyos.md)和[扩展与性能 PRD](../../../../docs/prds/006-extensibility-and-performance.md)。

## 关键时序

每次正文修改必须先进入本地持久化发送队列，随后提交本地事务并原子更新 Markdown。服务器只有在自身 SQLite 事务提交成功后才能发送确认。客户端收到确认后才能清理对应队列记录。断线重连使用状态向量补齐缺失更新，`operationId` 保证重试幂等。

数据校验失败、修订号不匹配和存储失败必须中止提交并保留现场。禁止静默覆盖、跳过失败记录或改用整文件最后修改时间覆盖。

## Alternatives considered

### Flutter 统一全部客户端

Flutter 提供一致的渲染管线和较强的动画能力，适合高度定制的移动界面。HarmonyOS 需要独立适配线；CodeMirror 级 Markdown 编辑生态、Web 发布和 JavaScript 插件宿主还需要额外建设。共享 Web 编辑界面能够覆盖这些直接需求，因此采用 React 与原生外壳。

### WebDAV 作为主要同步协议

WebDAV 部署普遍，文件备份与迁移工具丰富，适合用户已有存储。文件级协议难以表达 CRDT 状态向量、增量确认、协作文档身份和结构冲突，因此个人同步使用强 ETag、同步基线与冲突副本，实时协作采用自有增量协议。

### 富文本 HTML 作为正文格式

富文本 HTML 可以直接表达复杂交互块和富文本样式。HTML 与 Markdown 反复序列化会改变转义、列表嵌套、空行和 Frontmatter，也会降低外部编辑器兼容性，因此正文保留 Markdown，交互块通过资源 UUID 关联。

## Acceptance criteria

- Windows 与 Android 完成[阶段一功能](../../../../docs/prds/003-local-client.md)验收。
- 阶段二只增加网络与服务器组件，文档会话和外部写入接口保持兼容。
- 真实断网、重复、乱序和进程退出测试后，多个设备正文收敛且本地历史完整。
- 鸿蒙原生界面完成双主题、文件保存、系统导入导出与多设备布局验收，API 26 真机完成系统光感材质验收。
- 同步故障不会阻塞 React 主线程，个人与团队 Vault 的同步互不影响。
- 真实命令行客户端、MCP 和插件通过同一个文档 API 写入，并受到修订号与权限约束。

## Risks

系统 WebView 的版本差异会影响编辑器、输入法、WASM 和动画性能，需要固定最低版本并保留真实设备测试。鸿蒙原生界面的系统材质依赖 API 与设备能力，需要保留真实设备测试。双 CRDT 实现存在协议兼容风险，需要限制已验证能力并固定依赖版本。独立原生外壳增加平台适配代码，同时保留系统后台任务、文件授权与低延迟绘制能力。

阶段一引入文档会话和持久化队列会增加本地实现复杂度；该成本用于消除阶段二改造正文模型的风险。
