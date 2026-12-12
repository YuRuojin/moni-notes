# Agent Note: 跨平台 monorepo 与移动端存储

Status: implemented

## Problem

共享 React 与 Rust 核心需要服务 Windows、Linux、Android 和 iOS。移动端外部目录授权对象与真实路径遵循不同的访问规则，仓库内部还包含 SQLite、WAL、事务日志与隐藏目录。桌面窗口插件、目录选择器和多窗口能力也有明确的平台边界。鸿蒙原生界面与独立 Markdown 工作区由[鸿蒙原生 ArkTS 界面与双主题](2026-12-12-harmonyos-native-arkts-themes.md)记录。

## Decision

根目录保存共享 React、MCP 与主题 SDK，`src-tauri` 保存共享 Rust 核心。`apps/windows`、`apps/linux`、`apps/android` 和 `apps/ios` 提供平台构建入口。Linux 复用桌面界面，使用单独的 Debian 与 AppImage 打包配置；移动端共用单窗口、响应式抽屉和文件操作流程。

Android 默认仓库位于应用 `files/workspaces`，iOS 默认仓库位于应用数据目录的 `workspaces`。私有目录通过 Tauri 官方文件系统接口访问真实路径。外部目录通过 Vnidrop FS 访问：Android 在目录选择器返回时立即持久化 SAF 读写授权，iOS 使用安全作用域书签。URI 对象不会交给 Rust 的 `Path` 接口。

`src/lib/mobileVaults.ts` 在私有工作区与外部目录之间递归同步。仓库关联记录外部授权对象、私有路径以及首次导出状态。首次初始化的目录先接收私有元数据，后续打开才导入；重复选择同一个外部仓库会复用原关联与私有工作区。切换仓库前先保存当前正文和界面状态，再导入目标目录。

目录镜像遵循这些顺序：

- 导入前停止目录监视并清除私有数据库的旧 WAL 与 SHM，镜像完成后恢复监视并统一扫描。
- 导出前使用 `VACUUM INTO` 创建一致的 SQLite 快照，`core.sqlite-wal` 与 `core.sqlite-shm` 不参与复制。
- 仓库事件、切换、进入后台与关闭时串行写回；写回失败直接显示错误。
- Unix 点号目录规则显式覆盖 `.moninote`，权限只开放应用数据范围与外部授权对象。

移动端隐藏多窗口和桌面窗口按钮。手机宽度的搜索位于文件抽屉中，图片使用系统选择器导入并读取文件元数据，附件通过系统保存选择器导出。桌面插件与窗口能力按目标系统注册。鸿蒙使用 `apps/harmonyos` 的 ArkTS 原生界面和独立 Markdown 私有工作区，不加载这套 React 与 Rust 运行时。

## Alternatives considered

### 每个平台复制完整应用

独立实现便于平台定制，但正文事务、主题与设置会分别演化。平台包只提供构建入口，业务实现继续共享。

### 把移动端 URI 强行转换成 Path

URI 的授权周期和读写方式与真实路径不同，转换会在系统选择器、重启和文档提供方处失败，因此保留私有路径与外部授权对象的边界。

### 直接复制正在使用的数据库

数据库与 WAL 在写入期间不能形成可靠目录快照。使用 SQLite 快照保证外部数据库的一致性。

### 移动端只允许私有仓库

私有仓库已经足够编辑，但无法打开用户已有目录。外部目录导入与写回保留现有文件工作流。

## Consequences

移动端需要维护目录关联与同步顺序，外部文档提供方也必须支持目录枚举、创建和删除。应用进入后台后，系统仍可能终止尚未完成的写回，失败会在下一次界面操作中显示。

Linux 原生构建需要 Linux 与 WebKitGTK 等系统库，iOS 原生工程创建和构建需要 macOS 与 Xcode。当前 Windows 主机只能完成这两个平台的入口和共享代码检查，原生设备验收需要在对应环境执行。

## Testing

- 共享 TypeScript、Vite 与 MCP 构建通过，MCP 与主题 SDK 测试通过。
- 17 项 Rust 核心测试通过，包含 SQLite 快照保留 WAL 已提交修改的真实测试；Rust 格式检查通过。
- Windows 正式安装包生成成功，真实 Tauri 端到端测试覆盖仓库创建恢复、编辑保存、搜索、主题设置、本地插件、MCP 权限与同步插件。
- Android 15 x86_64 模拟器安装真实调试包，私有仓库创建、编辑、正文搜索、左右抽屉、磁盘保存、关闭与恢复通过。
- Android SAF 首次初始化、重复打开、外部正文写回、SQLite `integrity_check`、强制停止后的授权恢复通过。
- 系统图片选择器导入成功，私有与外部附件目录一致；系统保存选择器导出的文件与原始图片字节一致。
