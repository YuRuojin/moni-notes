# Agent Note: 鸿蒙原生 ArkTS 界面与双主题

Status: implemented

## Problem

鸿蒙端需要使用 ArkTS 与 ArkUI 原生组件实现笔记界面。界面需要提供 HarmonyOS 沉浸光感主题，并复刻桌面端可爱风格化主题，同时保留真实笔记读写与主题持久化。现有 React 与 Tauri 文件接口依赖浏览器和 Rust 能力，不能直接作为 ArkUI 页面运行。

## Decision

`apps/harmonyos` 保存 Stage 模型原生工程，纳入根目录 npm workspaces 和平台构建命令。界面使用 Navigation、SideBarContainer、List、TextArea、Search、SymbolGlyph 与 bindSheet。600vp 以下使用覆盖式目录抽屉，600vp 起使用 300vp 目录栏和正文双栏；外观与笔记信息分别绑定在外层容器和 Navigation 上，避免同一个组件的多个半模态互相覆盖。

主题配置提供完整颜色、圆角、描边、阴影、材质与点阵参数。工程兼容 API 20，目标 API 26，并在模块配置中开启 UIMaterial。支持系统材质的设备在 Navigation 标题栏使用 `uiMaterial.ImmersiveMaterial`，内容浮层使用 `backgroundBlurStyle`；其他设备使用明确高度的原生工具栏与背景模糊。可爱薄荷使用不透明奶油色表面、薄荷色强调、双层描边、实体投影和默认开启的点阵。主题、点阵和当前笔记通过 Preferences 持久化。

笔记保存为应用私有工作区 `files/workspaces/本地仓库` 中的 Markdown 文件。初始化从 rawfile 复制现有桌面端五篇新手内容；缺少欢迎笔记时会补齐初始化内容。目录递归扫描只处理 `.md` 文件。正文使用异步写入，先写 `.tmp` 再重命名替换；自动保存串行执行，切换笔记时重新读取目录，进入后台前通过 Ability 回调保存。

系统 DocumentViewPicker 负责导入与导出。导入 URI 通过 `fs.open` 和文件描述符分块读取，限制为 16 MB；导出写回系统选择器返回的 URI。这个工作区独立于 Tauri 的 SQLite、Yjs 和桌面插件状态。桌面平台结构见[跨平台 monorepo 与移动端存储](2026-12-12-cross-platform-monorepo-storage.md)。

## Alternatives considered

### 在鸿蒙 Web 组件中加载 React 前端

可以复用现有 DOM 界面，但无法提供 ArkUI 原生导航、系统材质和平台交互，因此鸿蒙界面独立使用 ArkTS 实现。

### 直接复用 Rust 仓库数据库

Tauri 仓库内部包含 SQLite、Yjs 事务日志和桌面插件状态。鸿蒙原生端没有现成 Rust 宿主，直接写入这些内部格式需要重复实现核心协议，因此原生端只拥有独立的 Markdown 私有工作区，导入与导出也限于 Markdown 正文。

### 所有系统共用自定义 Navigation 标题

API 20 模拟器的自定义标题与菜单出现内容缺失和纵向裁切。支持系统材质的设备使用 Navigation 标题栏，其他设备使用明确高度的原生工具栏，保证两个入口和标题完整可见。

## Consequences

鸿蒙端拥有真实本地编辑、搜索、新建、导入、导出和设置恢复能力，界面与数据代码均独立于 React 和 Rust。已有 Tauri 仓库需要通过 Markdown 导入迁移正文，SQLite 元数据、插件与同步状态不会进入鸿蒙私有工作区。

API 26 系统材质依赖设备能力判断。当前 API 20 模拟器验证兼容工具栏、原生背景模糊和全部文件流程，完整光感折射与按压光效仍需要 API 26 真机验收。默认 HAP 未配置签名，分发前需要生成调试或发布签名。

## Testing

- `npm run check:harmonyos`：ArkTS 静态检查无错误，Code Linter 无错误；保留文件接口异常提示和自定义组件性能建议。
- `npm run build:harmonyos` 与 `npm run build` 成功，生成 `entry-default-unsigned.hap`，共享 React、主题 SDK 和 MCP 构建通过。
- Pura 90 HarmonyOS 6 API 20 模拟器验证五篇新手内容初始化、目录抽屉、搜索、新建顺序命名、正文编辑、原子替换、连续切换、重启恢复和笔记信息。
- 两套主题即时切换，可爱薄荷与点阵在重启后恢复；外观与信息半模态分别打开。
- Markdown 通过系统选择器导出到 Documents，读取文件字节确认正文一致；再次通过系统选择器导入，私有目录生成真实文件并恢复正文。
- 折叠屏模拟器展开为 2210×2416，600vp 断点显示固定目录栏与正文双栏；手机保持抽屉布局。
