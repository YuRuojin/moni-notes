# Agent Note: 左右侧栏展开动画

Status: implemented

> 外框与中间编辑区域的连续布局动画由[侧栏与工作区布局动画](./2026-12-04-sidebar-workspace-layout-motion.md)补充，固定内容宽度与动态效果设置沿用本文。嵌套表面的透明度动画已经取消，见[侧栏可见性与有效主题](../bug-fix/2026-12-11-sidebar-visibility-and-effective-theme.md)。

## Problem

文件面板和笔记信息栏需要在展开、收起时提供连续的空间方向反馈，并遵守应用已有的动态效果设置。目录树、搜索结果和链接列表不能为了动画逐帧重新计算宽度。

## Decision

文件面板在 `src/app/VaultWorkspace.tsx` 中使用 `AnimatePresence` 和 `motion.aside`，进入时从左侧 `18px` 处移入，退出时向左侧 `12px` 处移出。笔记信息栏在 `src/components/WorkspaceDocument.tsx` 中管理存在状态，在 `src/components/RightPanel.tsx` 中使用对称的右侧位移动画。

两处 `AnimatePresence` 均设置 `initial={false}`，应用首次挂载不播放侧栏进入动画，后续显隐切换播放进入与退出动画。面板保持固定宽度，外框动画宽度与间距，内部面板只使用 `transform`。

侧栏继承 `src/App.tsx` 中现有的 `MotionConfig`。完整动效对应 `never`，减少动态效果和低负载模式对应 `always`，跟随系统对应 `user`。Motion 在减少动态效果时停用位移动画，外框时长也压到零，显隐立即完成。

列表性能约束继续遵循[扩展与性能 PRD](../../../../docs/prds/006-extensibility-and-performance.md)。

## Alternatives considered

### 动画面板宽度

宽度动画能同时移动编辑器区域，视觉上具有连续的布局变化。目录树、搜索结果和链接列表会在每一帧重新排版，违反大型列表的布局动画约束，因此面板使用固定宽度和位移动画。

### 为侧栏单独创建动态效果设置

独立设置可以提供更细的控制，但用户需要在多个位置维护同一偏好。侧栏属于应用界面动效，直接继承现有动态效果和低负载模式。

## Consequences

左右侧栏获得明确的进入与退出方向反馈，动态效果设置覆盖这两处行为。面板退出期间 `AnimatePresence` 会暂时保留退出元素，动画结束后再释放布局空间。

固定宽度避免列表逐帧排版。快速连续切换时，Motion 会接管当前动画状态并转向新的目标状态。

## Testing

`npm run build` 通过。浏览器中完成文件面板收起与展开、笔记信息栏收起与展开，退出节点均能完成清理，重新进入后面板内容正常显示。
