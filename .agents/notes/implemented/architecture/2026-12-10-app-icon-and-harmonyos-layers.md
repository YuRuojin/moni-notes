# Agent Note: 应用图标与鸿蒙分层图标资源

Status: implemented

## Problem

应用内的 Logo 是一张 128×128 的不透明 PNG（`public/moni-notes.png`），打包图标由同一套图生成。新的图标主体是带透明通道的角色插画，需要自己填充背景；同时后续要适配鸿蒙，鸿蒙上架要求图标分成前景图与背景图两层：两层都是 1024×1024，背景图为不透明纯色，前景图保留透明通道，资源里不允许自行裁切圆角或添加内间距，外形由系统统一加遮罩。

## Decision

`src-tauri/icons/harmonyos/` 保存鸿蒙分层资源：`foreground.png`（1024×1024，透明背景，主体占画布 66%）、`background.png`（1024×1024，不透明纯白，没有透明通道）、`layered_image.json`（`{"layered-image": {"background": "$media:background", "foreground": "$media:foreground"}}`）。两层都不画圆角，外形交给系统遮罩。商店上架另有两张两层合成的图标：`app_icon_1024.png`（1024×1024，不透明）与 `app_icon_216.png`（216×216，不透明，AppGallery Connect 对手机应用图标的要求）。

`public/moni-notes.png` 是 256×256 的合成图：纯白底，主体占画布 92%。开屏、启动器与仓库切换标记继续由样式表绘制圆角与描边。Windows 桌面、任务栏、主程序、安装器与卸载器使用透明通道图标，`src-tauri/tauri.conf.json` 的 NSIS `installerIcon` 与 `uninstallerIcon` 都显式指向 `icons/icon.ico`。Windows 图标由透明母版经 `npx tauri icon` 生成，其他平台继续使用各自要求的资源。`src-tauri/build.rs` 声明 `cargo:rerun-if-changed=icons/icon.ico`，图标变化会触发主程序资源重编译；已经运行的开发进程需要重启后读取新资源。

背景统一用纯白：与替换前的图标底色一致，标记外圈的描边颜色与它有区别，描边保持可见。

## Alternatives considered

### 前景图铺满画布

系统遮罩会切掉贴边的主体。主体收进画布中心 66% 之后，圆形、方形与圆角矩形遮罩都不会切到主体。

### 用渐变或带图案的背景层

鸿蒙要求背景图为纯色，渐变与图案会在审核时被退回。

### 把源图与 PSD 一并提交

源图约 1.1 MB，PSD 约 12.6 MB。仓库里只提交生成结果，源图由设计侧保管；需要重新生成时使用 `.scratch/tools/make-icons.ps1`，它用 PowerShell 与 System.Drawing 完成裁切、缩放与合成，不引入新的依赖。

## Consequences

`apps/harmonyos` 已将 `src-tauri/icons/harmonyos/` 下的前景图和背景图复制到 `AppScope/resources/base/media/` 与 `entry/src/main/resources/base/media/`，并在 `app.json5` 与 `module.json5` 里引用 `$media:layered_image`。模块级配置会覆盖应用级配置，两处都指向同一份资源。

开屏界面把 Logo 以 base64 内联在 `index.html` 中。Logo 从 128×128 换成 256×256 之后，`dist/index.html` 由 44 KB 增加到 129 KB。

## Testing

- `.scratch/tools/inspect-image.ps1` 读取像素：前景图的不透明内容包围盒为 676×651（占画布 66%），四角完全透明；背景图整张同色、没有透明通道；合成的 1024×1024 与 216×216 两张都不透明；应用内 Logo 为 256×256，主体包围盒占画布 92%。
- `node .scratch/e2e/settings-review.mjs release` 38 项通过，其中一项确认启动器标记加载 256×256 的新 Logo。
- `node scripts/desktop-e2e.mjs`（开发模式，隔离的配置目录）通过：启动器、仓库恢复、编辑保存、搜索、切换器、低负载、本地插件、外部笔记工具、同步设置与权限撤销均正常。
- Windows 正式主程序、独立编译的调试主程序与安装器通过 `Icon.ExtractAssociatedIcon` 提取 32×32 图标：三者都有 306 个全透明像素，没有不透明白色块；应用内 Logo 保持不透明纯白底。资源管理器仍显示旧图标时使用新文件名绕过同路径图标缓存。
- `node .scratch/e2e/run-all.mjs release`：10 个场景里 9 个通过。`s2-switch-and-windows` 的「第二个窗口收到正文变化」在当前代码上稳定失败，单独重跑同样失败；失败步骤在多窗口正文同步路径上，与图标改动无关。
