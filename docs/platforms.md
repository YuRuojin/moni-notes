# 平台结构与构建

## Monorepo

根目录保存共享 React 前端、MCP 与主题 SDK。`src-tauri` 保存共享 Rust 核心。`apps/` 下的 Tauri 平台包提供构建入口；鸿蒙在 `apps/harmonyos` 使用独立 ArkTS 与 ArkUI 原生实现。

| 平台包 | 开发 | 构建 |
| --- | --- | --- |
| Windows | `npm run dev:windows` | `npm run build:windows` |
| Linux | `npm run dev:linux` | `npm run build:linux` |
| Android | `npm run dev:android` | `npm run build:android` |
| iOS / iPadOS | `npm run dev:ios` | `npm run build:ios` |
| HarmonyOS | `npm run dev:harmonyos` | `npm run build:harmonyos` |

`npm run dev:desktop` 与 `npm run build:desktop` 继续作为 Windows 别名。

## 保存模型

所有平台的索引、事务日志和默认仓库都可以使用真实路径与 SQLite。Android 默认仓库位于应用 `files/workspaces` 下，iOS 默认仓库位于应用数据目录的 `workspaces` 下。

Android 与 iOS 的外部目录先复制到应用私有工作区，再由共享 Rust 核心打开。`src/lib/mobileVaults.ts` 比较目录与文件元数据，处理新增、覆盖、删除和重开应用后的重新导入。私有工作区使用 Tauri 官方文件系统接口的真实路径，外部目录使用 Vnidrop FS 的授权对象。外部目录变更在打开仓库时导入，本地变更在仓库事件、切换、进入后台和关闭时写回。

外部数据库通过 SQLite `VACUUM INTO` 生成一致快照后写回，目录中的 `core.sqlite-wal` 与 `core.sqlite-shm` 不参与复制。首次初始化的外部目录先接收私有元数据，后续挂载才导入。再次导入已有私有副本前会清除旧日志，并暂停目录监视，避免扫描半成品；镜像完成后恢复监视并统一校验，使已提交事务正确恢复且不会混入上一次导入的数据库页。

Android 外部目录使用 SAF 树形 URI，并在系统目录选择器返回时立即取得持久化读取、写入授权。iOS 外部目录使用安全作用域书签。授权对象由 Vnidrop FS 管理，应用只保存仓库与目录的关联。移动端不会把 URI 当作 `Path` 使用。文件系统范围显式包含私有仓库的 `.moninote` 目录，避免 Unix 默认的点号目录匹配规则阻断内部数据库和日志。

## 界面

Linux 与 Windows 使用相同桌面布局、原生窗口控制和真实路径选择器。Android 与 iOS 使用单窗口与响应式抽屉；多窗口、桌面窗口按钮和系统路径展示不可用。图片通过系统选择器导入，附件通过系统保存选择器导出。

## 鸿蒙原生界面与保存

`apps/harmonyos` 是 Stage 模型 ArkTS 工程，使用 Navigation、SideBarContainer、List、TextArea、Search、SymbolGlyph 和系统半模态。600vp 以下使用覆盖式目录抽屉，600vp 起使用 300vp 目录栏与正文双栏。

内置“沉浸光感”和“可爱薄荷”两套主题。沉浸光感在支持 API 26 系统材质的设备上使用 `uiMaterial.ImmersiveMaterial`，内容面板使用原生背景模糊；可爱薄荷使用奶油色表面、薄荷色强调、圆润描边、实体投影和默认开启的点阵。主题、点阵和当前笔记通过 Preferences 恢复。

设置页保留编辑器、文件与链接、外观、快捷键、数据、同步六个分类。插件与智能体接入只在桌面端提供，鸿蒙端不显示这两个入口。

鸿蒙笔记保存在应用私有目录 `files/workspaces/本地仓库`，首次启动从 rawfile 写入与桌面端相同的五篇新手 Markdown。正文先写临时文件再原子替换，切换笔记和进入后台前保存。系统 DocumentViewPicker 用于 Markdown 导入与导出，URI 通过文件描述符读取，单个导入文件限制为 16 MB。笔记信息面板列出小标题、链接与反向链接：小标题位置由解析结果与正文逐行对齐得到，点击后光标定位到正文中的标题；普通链接交给系统打开，Wiki 链接打开同名笔记，反向链接打开来源笔记；未创建的 Wiki 链接与空笔记都有明确提示。

同步在“同步”分类中配置 WebDAV 服务器、远程目录、用户名与密码，密码保存在系统关键资产存储。同步当前仓库的 Markdown、目录与附件，规则见 [WebDAV 同步](webdav-sync.md)。这个工作区独立于 Tauri 的 SQLite 与 Yjs 仓库。

## 构建前置条件

- Windows：MSVC、Windows SDK、Rust stable。
- Linux：Rust stable 与 Tauri 所需系统库。Ubuntu 还需要 WebKitGTK、GTK、AppIndicator 等开发包。
- Android：JDK 21、Android SDK、NDK、Rust Android target。`npm run init:android` 创建原生工程。
- iOS / iPadOS：macOS、Xcode、Rust Apple targets。`npm run init:ios` 创建原生工程。
- HarmonyOS：DevEco Studio、`devecocli` 与 HarmonyOS SDK。工程兼容 API 20，目标 API 26。`npm run check:harmonyos` 执行 ArkTS 检查与 Code Linter。同步需要 `ohos.permission.INTERNET`，明文 HTTP 通过 `network_config.json` 允许。

构建脚本会检查宿主平台。Linux 构建需要 Linux，iOS 构建需要 macOS；没有对应原生环境时不能将 TypeScript 或 Rust 静态检查当作设备验收。

Android 正式发布会生成 APK 与 AAB，分发前需要在原生工程中配置签名。

## 当前验证

- Windows 正式安装包与真实桌面端到端测试通过，覆盖仓库恢复、正文保存、搜索、主题、插件权限与同步。
- Android 15 x86_64 模拟器验证私有仓库、SAF 外部目录、首次导出、重复打开、正文写回、SQLite 完整性、重启授权恢复、图片导入与附件导出。
- Rust 核心测试、MCP 测试与主题 SDK 测试通过。
- HarmonyOS 6 API 20 手机模拟器验证目录抽屉、双主题与点阵持久化、搜索、新建、原子保存、跨笔记切换、重启恢复、笔记信息和 Markdown 导入导出。
- HarmonyOS 折叠屏模拟器展开为 2210×2416，验证 600vp 双栏布局。完整系统光感材质需要 API 26 设备，当前模拟器验证的是兼容布局与原生背景模糊。
- 鸿蒙 WebDAV 同步使用项目内的真实 WebDAV 测试服务在 Pura 90 模拟器与 Mate 70 Pro+ 验收：完整上传、全新设备下载（不清扫新手笔记上传）、双向修改、冲突副本、远程目录与中文路径、双向删除、远程重命名、网络中断、错误密码、服务重启与应用重启后的恢复。
- 三端互操作通过同一 WebDAV 远程目录验证：Windows 桌面端创建与修改的笔记被模拟器与真机拉取，模拟器与真机的修改被桌面端拉取。桌面端连接测试在异步上下文丢弃阻塞运行时导致崩溃，已改为在阻塞线程执行。
- 鸿蒙页眉在 Pura 90 模拟器与 Mate 70 Pro+ 上位于状态栏下方；Mate 70 Pro+ 使用系统导航标题栏，系统光感材质生效。平板在本次验收时未连接，平板上的布局与同步需要设备可用后补验。
- 数据页导出通过系统保存选择器写入 Documents 并确认文件存在；导入入口能打开系统文件选择器。界面验证工具未配置多模态模型，选择器内的文件选取未做自动化，导入的写入路径由同步与新建笔记覆盖。
- 鸿蒙 ArkTS 静态检查无错误，Code Linter 无错误；HAP 构建成功。构建产物默认未签名，真机分发前需要配置调试或发布签名。
- 当前 Windows 主机未执行 Linux 与 iOS 原生构建或设备验收。
