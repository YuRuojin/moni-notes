# Agent Note: 减弱动态效果时入场动画不产生起始状态

Status: implemented

## Problem

减弱动态效果与低负载模式生效时，设置对话框以 0.92 缩放、下移 14 像素的状态存在一到数帧，下拉菜单以 0.92 缩放的状态出现。元素在这段时间里的位置与最终位置不同：对话框打开后立即按测量坐标发出的点击会落到相邻元素上，设置分类因此偶尔点不中。原因是时长大于 0 的 CSS 动画在第一帧停在起始关键帧。

## Decision

`src/styles.css` 的两条减弱路径（`@media (prefers-reduced-motion: reduce)` 与 `html[data-motion='reduced']`）把 `animation-duration` 设为 `0s`，`animation-iteration-count` 设为 `1`，`animation-delay` 设为 `0s`。时长为 0 的动画直接进入结束阶段：填充方式为 `both` 或 `forwards` 的入场动画呈现最终关键帧，其余动画呈现基态。过渡继续压到 0.01 毫秒并清零延迟，过渡从旧值开始，不存在界面从未出现过的状态。系统偏好这一路在根元素标记为 `data-motion='full'` 时不生效，见[完整动效覆盖系统的减少动态效果偏好](./2026-12-08-full-motion-overrides-system.md)。

`src/app/motion.ts` 的 `motionTransition` 与 `motionInitial` 让 motion 组件以最终状态挂载，与 CSS 规则保持同一语义。AppDialog 的关闭卸载时机沿用[悬浮气泡裁剪与弹窗退出布局](./2026-12-05-overlay-layout-and-dialog-exit.md)里的快照与计时器。

## Alternatives considered

### 把动画时长压到 0.01 毫秒

极短时长可以保留 `animationend` 事件，Radix 的 Presence 依赖这个事件卸载已经关闭的浮层。代价是动画在第一帧仍然停在起始关键帧，对话框与下拉菜单会先以缩小、偏移的状态出现。零时长同样触发 `animationend`，这一条不再需要用极短时长换取。

### 全局取消动画

`animation: none !important` 能彻底去掉动画。组件库 `animal-island-ui` 里有元素基态为 `opacity: 0`、依靠 `forwards` 填充才可见（例如下拉面板），取消动画会让这些元素永久不可见。

### 负的动画延迟

`animation-delay: -1ms` 让动画在创建时就进入结束阶段，同样能去掉起始状态。零时长是更直接的表达，不需要依赖「延迟绝对值大于时长」这个隐含条件。

### 逐个选择器改写填充方式

把项目自己的入场动画改成 `animation-fill-mode: forwards` 能去掉起始状态，组件库带 `both` 填充的动画仍然停在起始关键帧，每个新增的入场动画都要登记到减弱规则里。

## Consequences

对话框与下拉菜单在减弱动态效果下从出现那一刻起就是最终尺寸与位置，动画结束事件照常触发，Radix 的卸载逻辑不受影响。旋转图标与骨架屏脉冲变为静止。后续新增入场动画不需要单独登记减弱规则。

## Testing

- `node .scratch/e2e/lowpower-check.mjs release` 17 项通过。其中三项在入场动画开始生效的那一刻读取计算样式：默认状态下透明度为 0、变换为起始关键帧；低负载模式与系统减少动态效果下透明度为 1、变换为单位矩阵、时长为 0。
- `node .scratch/e2e/settings-reduced-check.mjs release`：减少动态效果下重新打开设置，对话框框架从第一次采样起就是最终尺寸，真实鼠标点击可以切换分类。
