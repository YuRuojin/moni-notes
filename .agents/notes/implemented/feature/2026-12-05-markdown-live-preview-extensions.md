# Agent Note: Markdown 实时预览扩展

Status: implemented

## Problem

编辑器需要覆盖 Obsidian Markdown 教程中的扩展语法，同时保留 CodeMirror 的源码编辑、选区、协同保存和附件操作。公式、图表、表格、脚注、提示块及 HTML 内联标签都需要准确的源码位置，光标进入语法区域时必须能够恢复源码。

## Decision

`src/editor/syntax.ts` 使用 Lezer 的 GFM、Superscript、Subscript、Emoji 扩展，并保留高亮、双向链接、Obsidian 注释与标签扩展。`src/editor/markdownAst.ts` 使用 micromark 和 mdast 解析数学、GFM 表格、脚注、引用式链接及 HTML，所有装饰都以语法节点的源码偏移为依据。`src/editor/livePreview.ts` 按 `Text` 对象缓存整篇语法树，选区变化不重复解析，只有文档变化才生成新语法树。

`src/editor/markdownWidgets.tsx` 保存块级组件和交互组件。KaTeX 支持行内、块级和 `mhchem` 化学公式；Mermaid 按需加载并使用 `strict` 安全模式生成的 SVG。HTML 表格单元格、音视频和 iframe 使用 DOMPurify 白名单，iframe 另外设置沙箱。普通文本样式继续使用 Lezer 装饰，两个语法树通过排他范围避免公式、图表和表格内部被重复装饰。

表格在常态下渲染行内 Markdown，单元格获得焦点时显示源码，失焦后写回原始位置。提示块支持教程列出的全部类别及 `+`、`-` 折叠标记。遍历 Lezer 节点时必须立即保存节点位置，交互闭包不得保存可变的 `SyntaxNodeRef`。折叠控件通过 `pointerdown` 更新状态，避免正文选区竞争；公式点击后把选区移到公式起点并恢复源码。

## Alternatives considered

### 整篇 HTML 阅读视图

统一渲染 HTML 能复用成熟的 Markdown 输出管线，但光标、协同编辑、单元格写回和块级源码恢复都需要另建映射，现有实时编辑行为也会被拆成两套交互，因此保留 CodeMirror 装饰与组件。

### 使用正则表达式拆解扩展语法

正则表达式实现较短，但难以处理嵌套代码、转义、引用定义和准确的源码位置，因此扩展语法由 Lezer 或 micromark 解析，正则表达式仅用于已经限定范围的提示块标题和单个 HTML 标记。

### 对 Mermaid SVG 再做通用 SVG 清理

额外清理可以收紧输出白名单，但当前通用 SVG 配置会删除 Mermaid 的图形节点。Mermaid 的 `strict` 模式已经负责输出安全处理，因此直接使用该结果；其他 HTML 入口继续使用 DOMPurify。

## Consequences

编辑器支持目录、上下标、Emoji、标签、HTML 内联样式、注释、引用式链接、脚注双向跳转、KaTeX、Mermaid、列表、可编辑表格、全部提示块、媒体、图片尺寸和分割线。文档仍保存原始 Markdown，扩展依赖不会进入文件格式。

Lezer 与 micromark 同时维护两套语法树，新增装饰必须检查排他范围和节点生命周期。Mermaid 的加载与绘制只发生在可见区域，依赖体积不会进入初始图表代码路径。教程中包在四反引号内的 Mermaid 示例继续显示源码，独立 Mermaid 代码块生成图表。

## Testing

`npm run build` 通过。真实 Edge 浏览器端到端验收覆盖目录跳转、文本与 HTML 样式、注释、引用式链接、双向链接别名、脚注双向跳转、KaTeX、Mermaid、列表、任务写回、表格渲染与编辑、提示块反复折叠、媒体、图片、分割线和公式源码恢复，浏览器异常列表为空。

用户提供的《Markdown超级教程 Obsidian版》完整载入后，按文档结构检查到 2 个可见表格、10 个任务项和行内公式，40,231 个字符的文档没有产生浏览器异常。
