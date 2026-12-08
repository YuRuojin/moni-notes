# Agent Note: 对话框遮罩闪烁与退出阶段的点击

Status: implemented

## Problem

设置打开或窗口打开时，窗口后面的灰色半透遮罩有时闪一下。实测有三处缺陷：

1. `.app-dialog-overlay[data-state='closed']` 没有基础不透明度。淡出动画 0.18 秒、没有填充方式，动画结束后不透明度跳回 1，节点再停留约 6 毫秒才被卸载，这段时间里遮罩完全不透明。
2. 组件库的 `DialogOverlayImpl` 给遮罩写死内联 `style: { pointerEvents: "auto", ... }`，覆盖了样式表里的 `pointer-events: none`。关闭后 40 毫秒内 `elementFromPoint` 在设置按钮位置返回遮罩，点击被吞掉。
3. 组件库的 `DialogContentImpl` 传入 `deferPointerDownOutside: true`，把外部按下的关闭动作推迟到随后的点击事件（`setTimeout(0)`）处理。关闭过程中点击「重新打开」按钮时，延迟到达的关闭动作会把刚打开的对话框关掉，实测打开后 4 毫秒又关闭。

## Decision

`src/components/AppDialog.css` 的关闭态遮罩基础不透明度为 `0`，不依赖淡出动画的填充方式；`pointer-events` 不再由样式表控制，改由组件内联传入。退出阶段里重新打开时，遮罩与面板加 `data-instant="true"`，不重播入场动画。

`src/components/AppDialog.tsx` 的遮罩带内联 `style={{ pointerEvents: open ? 'auto' : 'none' }}`。组件用 `openRef` 与 `openAtPointerDown` 两个 ref 加一个 document 级 `pointerdown` 捕获监听，记录指针按下那一刻对话框是否已经打开；`Dialog.Content` 的 `onPointerDownOutside` 在按下那一刻对话框尚未打开时 `preventDefault()`，这一次按下的延迟关闭动作被丢弃。`seenOpen` 与 `reopened` 两个状态在渲染期间调整，标记同一个实例的重新打开。

跨对话框实例的交叉淡变不处理：关闭一个后立即打开另一个时遮罩会平滑变浅约 20%，这不是闪烁，处理它需要跨实例共享状态。点击遮罩暗区当前不关闭对话框，规格只要求 Escape 与关闭按钮。

## Alternatives considered

### 用 `onInteractOutside` 判断当前是否已关闭

组件库用 `useCallbackRef` 在渲染之后更新回调，延迟动作到达时 `open` 已经是真值，判断失效。记录按下那一刻的状态不依赖回调何时更新。

### 只用样式表让关闭态遮罩不拦截点击

组件库的内联样式优先级高于样式表规则，写 `pointer-events: none` 无效。在组件上直接传内联 `style` 与组件库的内联样式同层，按打开状态取值。

### 给淡出动画加 `forwards` 填充

填充方式也能让动画结束后保持透明。减弱动态效果下动画时长为 0、动画被取消时仍然依赖填充方式；关闭态基础不透明度为 0 不依赖动画是否运行。

## Consequences

遮罩不透明度在打开与关闭过程中单调变化，卸载时为 0。关闭后 40 毫秒内的重开点击能打开对话框并保持打开，关闭设置后立即打开「新建仓库」也正常。

AppDialog 与组件库的 `deferPointerDownOutside` 行为耦合：更换对话框组件库时需要重新核对「按下那一刻」的记录。`data-instant` 只在同一个对话框实例的退出阶段生效。

## Testing

- `node .scratch/e2e/mask-flicker-probe.mjs release` 与 `node .scratch/e2e/mask-check.mjs release`：4 个遮罩、打开 5 次、关闭 4 次，其中重新打开 1 次；每个遮罩的不透明度单调变化，重新打开时没有回落，卸载时为 0；关闭后 40 毫秒内的重开点击能打开并保持打开。
- `node .scratch/e2e/run-all.mjs release`：10 个场景、242 项全部通过。

退出阶段的快照与卸载时机见[悬浮气泡裁剪与弹窗退出布局](./2026-12-05-overlay-layout-and-dialog-exit.md)，减弱动态效果下的入场状态见[减弱动态效果时入场动画不产生起始状态](./2026-12-08-reduced-motion-entrance-frame.md)。
