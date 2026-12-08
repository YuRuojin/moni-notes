# Agent Note: 完整动效覆盖系统的减少动态效果偏好

Status: implemented

## Problem

外观设置里的「动态效果」有跟随系统、完整动效、减少动态效果三个取值。应用内选择「完整动效」时只把根元素的 `data-motion` 标记删掉，样式表里 `@media (prefers-reduced-motion: reduce)` 这一路仍然把全部动画时长压到 0、过渡压到 0.01 毫秒，motion 组件却按应用设置照常播放。

实测：系统要求减少动态效果时选「完整动效」，加载图标的动画时长为 0 秒、循环 1 次。系统开启减少动态效果后，界面里 CSS 动画与 motion 组件表现不一致，开屏动画与对话框的退出动画也被系统偏好压掉。

## Decision

根元素的动效标记扩展为三态：`data-motion='reduced'`（应用设置或系统偏好要求减弱）、`data-motion='full'`（应用内明确选择完整动效）、无标记（跟随系统且系统未要求减弱）。标记优先于系统偏好。

`src/styles.css` 的 `@media (prefers-reduced-motion: reduce)` 选择器改为 `html:not([data-motion='full'])` 及其后代与伪元素；`html[data-motion='reduced']` 一路不变。

`src/App.tsx` 在动效级别为「从不减弱」时写 `data-motion='full'`。`index.html` 的内联启动脚本按启动配置写 `full` 或 `reduced`，`reducedMotion()` 先看标记再看系统偏好；开屏的 `@media (prefers-reduced-motion: reduce)` 规则同样排除 `data-motion='full'`。`src/components/AppDialog.tsx` 的退出卸载计时同样先看标记。

低负载模式与「减少动态效果」始终压过系统偏好与「完整动效」。启动脚本正文变化后，`src-tauri/tauri.conf.json` 的 `script-src` 登记新的 SHA-256 哈希。

## Alternatives considered

### 删除系统偏好这一路，只保留 `html[data-motion='reduced']`

应用设置读取完成之前根元素没有标记，脚本加载失败或应用尚未启动时系统偏好无法生效，开屏阶段会播放动画。

### 在脚本里监听系统偏好变化并改写标记

启动脚本与应用各需要一份监听，与应用已有的 `matchMedia` 监听重复；标记三态已经能表达全部情况，样式表与脚本都只需要读标记。

### 让「完整动效」只影响 motion 组件

CSS 动画与过渡仍然被系统偏好压掉，同一个界面里两类动画表现不一致。

## Consequences

应用内明确选择「完整动效」后，CSS 动画、过渡、motion 组件与开屏动画一致播放，不再受系统偏好影响。

读取系统偏好的判断分散在样式表、启动脚本与对话框卸载计时三处，新增判断必须遵守同一优先级：标记优先于系统偏好。启动脚本的正文与 `script-src` 的哈希绑定，改动脚本必须同步更新 `tauri.conf.json`。

## Testing

- `node .scratch/e2e/appearance-check.mjs release`：系统要求减少动态效果时选「完整动效」，根元素标记为 `full`，加载图标时长 0.8 秒、循环无限，列表条目过渡 0.12 秒；选「减少动态效果」与「跟随系统」时标记为 `reduced`，时长 0 秒、过渡 0.01 毫秒。
- `node .scratch/e2e/run-all.mjs release`：10 个场景、242 项全部通过。

减弱动态效果的时长规则见[减弱动态效果时入场动画不产生起始状态](./2026-12-08-reduced-motion-entrance-frame.md)。
