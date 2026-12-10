# Agent Note: 主题令牌与插件 SDK

Status: implemented

## Problem

主题需要同时覆盖浅色、深色、组件状态和第三方扩展，设置菜单需要识别运行时注册的主题。提示气泡还需要在每个主题组合中保持可读，第三方主题不能获得文档读取能力。插件后续还需要命令、视图和独立存储，并且不能把主页面能力直接暴露给外部代码。

## Decision

本地插件通过 `manifest.json` 声明主题，由 `src/plugins/host.ts` 校验运行状态后调用 `src/themes/registry.ts`。插件主题标识使用 `<pluginId>:<themeId>`，设置菜单与内置主题共用列表。全局 `window.moniNotesPluginSdk` 只提供只读主题查询，写入入口保留在插件宿主内部。

`@moni-notes/theme-sdk` 定义主题契约，`src/themes/types.ts` 从包里重导出类型。每个主题提供稳定标识、显示名称以及完整的浅色、深色令牌组。令牌名称限制在 `--animal-*` 和 `--moni-*` 命名空间，可以覆盖颜色、字体、圆角、间距、密度和动效参数。标识重复、版本不支持、缺少任一模式、令牌名称为空或令牌值无效时，注册立即抛出错误。第二版主题在令牌之外可以按语义部件声明造型并申请运行时光效，部件契约、盒尺寸开关、光效开关与校验规则见[主题部件造型契约](2026-12-10-theme-slot-contract.md)。

`src/themes/builtins.ts` 保存预编译的核心令牌和五套内置主题（清爽薄荷、温暖珊瑚、森林新绿、简约玻璃、粉黛玻璃）。注册表合并核心令牌与插件覆盖项，把结果以 `important` 优先级写入根元素的内联 CSS 变量，压过组件库在 `:root` 里带 `!important` 的声明。切换主题时移除上一个插件独有且新主题未声明的变量，禁用或卸载插件时注销对应主题。

核心令牌同时给出外壳与控件的外观参数：外壳的点阵纹理 `--moni-shell-texture` 与壁纸 `--moni-shell-wallpaper` 分层，面板的填充 `--moni-panel-fill`、边缘高光与投影 `--moni-panel-edge`、描边宽度 `--moni-panel-border-width` 与背景滤镜 `--moni-panel-backdrop`，顶栏的背景滤镜 `--moni-header-backdrop`，指针光效的颜色 `--moni-light-color` 与半径 `--moni-light-radius`，控件立体厚度系数 `--moni-depth`，叠加在厚度之上的 `--moni-btn-primary-shadow`、`--moni-field-ring`、`--moni-field-error-ring`、`--moni-field-warning-ring`，以及对话框的圆角、描边、外阴影、关闭按钮位置与标题预留。叠加阴影的默认值使用零尺寸透明阴影，`none` 与阴影列表写在同一条 `box-shadow` 声明里会让整条声明失效。`--moni-dialog-shape` 不属于核心令牌，只有声明它的主题才会改变对话框外形。

玻璃材质由三组核心令牌表达：控件与浮层的填充 `--moni-glass-fill*`，边缘高光与投影 `--moni-glass-layers*`，背后的模糊 `--moni-glass-backdrop*`；核心默认值与原有不透明外观一致。选中与悬停的文字、描边与指示条取 `--moni-selected-text`、`--moni-selected-border`、`--moni-selected-bar`、`--moni-active-border`、`--moni-btn-border-hover`、`--moni-btn-text-hover`，通知浮层投影取 `--moni-notification-shadow`，它们的默认值都等于原有的硬编码取值。

共享规则对所有主题同时生效。为单个主题新增的视觉效果必须挂在核心默认为零尺寸阴影或透明的项目令牌上，规则里不得直接引用组件库的 `--animal-*` 令牌：组件库令牌在每个主题下都有非空取值，核心层无法把它清零。两套玻璃主题的取值与这条约束的具体做法见[简约玻璃主题](../feature/2026-12-11-minimal-glass-theme.md)与[粉黛玻璃主题](../feature/2026-12-11-light-glass-theme.md)，玻璃表面的分层见[玻璃表面的两层结构](2026-12-11-glass-surface-layers.md)。

提示气泡使用 `--moni-tooltip-bg` 和 `--moni-tooltip-text`，组件内容强制继承前景色。注册时按照 WCAG 相对亮度公式检查两种模式，文字与背景对比度必须达到 `4.5:1`。覆盖这两个令牌时必须使用十六进制颜色，以便在注册阶段完成检查。气泡通过 AppTooltip 的 Portal 脱离裁剪容器，布局处理见[悬浮气泡裁剪与弹窗退出布局](../bug-fix/2026-12-05-overlay-layout-and-dialog-exit.md)。

主题插件不声明文档权限。插件 Worker 只能通过宿主权限代理访问当前仓库，主题令牌由宿主直接读取，不需要 Worker。本地插件的完整生命周期见[稳定核心与本地插件宿主](2026-12-09-local-plugin-host-and-core-boundaries.md)。

## 注册契约

```json
{
  "apiVersion": 1,
  "id": "ocean",
  "label": "宁静海洋",
  "tokens": {
    "light": {
      "--animal-primary-color": "#187f8c",
      "--animal-primary-color-active": "#07515a"
    },
    "dark": {
      "--animal-primary-color": "#55c6d3",
      "--animal-primary-color-active": "#a0e5ec"
    }
  }
}
```

主题是插件清单 `themes` 数组中的一项。注册成功后，外观设置中的主题菜单包含新主题。未注册的主题标识在应用时立即抛出错误。

## Alternatives considered

### 静态 CSS 主题组合

静态 CSS 可以直接表达内置主题，选择器也能覆盖组件库。运行时插件无法自动进入设置菜单，主题组合会持续增加选择器，公共契约和令牌清理规则也难以统一，因此内置主题与第三方主题共用注册表。

### 插件直接注入样式表

直接注入样式表能表达任意 CSS，实现门槛较低。插件会影响权限提示、同步错误和其他全局节点，宿主也无法检查颜色对比度或清理插件独有令牌，因此公共入口只接受命名空间受限的设计令牌。第二版主题的部件造型同样走受限声明，公共入口仍然不接受原始样式表。

### 主页面直接注册插件脚本

主页面注册可以复用现有函数，但外部代码会获得宿主 DOM、全部已登录窗口能力和同步凭据。插件无法被可靠禁用或隔离，因此导入、主题注册与启停统一由本地插件宿主管理。

## Consequences

内置主题和第三方主题使用相同的注册、校验、订阅与应用路径，主题设置不需要为新增插件修改代码。主题应用仅在设置、系统颜色模式或注册表变化时执行，正文输入不会触发令牌计算。

主题插件必须同时维护两种颜色模式。提示颜色的十六进制约束让自动对比度检查保持确定性，需要使用其他颜色格式的插件必须先计算对应颜色。主题声明与文档权限分离，禁用插件会移除其主题、命令和视图。

## Testing

`npm run build` 通过。真实注册表检查覆盖薄荷、珊瑚、森林的浅色和深色组合，浅色提示对比度均为 `12.06:1`，深色均为 `13.15:1`；粉黛玻璃的提示对比度为浅色 `16.54:1`、深色 `14.19:1`，简约玻璃为浅色 `17.93:1`、深色 `15.55:1`。本地插件验收使用真实目录和 ZIP 导入，覆盖主题注册、禁用后注销、重新启用和卸载。第二版主题的验收见[主题部件造型契约](2026-12-10-theme-slot-contract.md)。
