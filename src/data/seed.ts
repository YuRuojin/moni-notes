import type { NoteNode, TreeNode, WorkspaceData } from '../types';

const createdAt = '2026-12-03T08:00:00.000Z';

function note(id: string, name: string, initialContent: string): NoteNode {
  return { id, vaultId: '', name, path: `${name}.md`, kind: 'note', initialContent, revision: 0, createdAt, updatedAt: createdAt };
}

function folder(id: string, name: string, children: TreeNode[]) {
  return { id, vaultId: '', name, path: name, kind: 'folder' as const, children, revision: 0, createdAt, updatedAt: createdAt };
}

const welcome = `---
tags: [指南, 开始]
---

# 欢迎来到 Moni Notes

这里是一片安放想法的田野。选中左侧笔记开始编辑，**输入时就会看到排版效果**。

> 把光标放进一段文字，Markdown 标记会悄悄出现；移开光标，内容恢复整洁。

## 今天，记录一点什么？

- [x] 创建自己的第一座笔记苗圃
- [ ] 写一篇带着 ==高光时刻== 的日记
- [ ] 试试链接到 [[Markdown 小指南]]

### 让文字有不同表情

**重要的事**可以说得响亮，*小小的灵感*也值得收藏，~~拖延~~ 删除线也很有趣。

行内代码使用 \`const field = "moni"\`，代码块会保留语法颜色：

\`\`\`ts
type Note = {
  title: string;
  mood: "sunny" | "rainy";
};

export const today: Note = {
  title: "苗圃日常",
  mood: "sunny",
};
\`\`\`

> [!TIP] 苗圃提示
> 使用 [[双向链接]] 把相关联的想法连在一起。点击 WikiLink 即可打开目标笔记。

| 功能 | 操作 | 状态 |
| --- | --- | --- |
| 实时渲染 | 直接输入 Markdown | 已就绪 |
| 新建笔记 | 点击上方按钮 | 已就绪 |
| 整理目录 | 拖拽笔记到目录 | 已就绪 |
`;

const markdownGuide = `---
tags: [指南, Markdown]
---

# Markdown 小指南

## 文字样式

普通正文保持自然，**粗体**用于强调，*斜体*用于轻微提示，~~删除线~~表示已经移除，==高亮==留给值得回看的句子。

## 列表与引用

1. 记录一个想法
2. 添加一点细节
3. 链接到相关笔记

- 无序列表
- 第二项

- [ ] 待办事项
- [x] 已完成事项

> 引用一段喜欢的话。
> 它可以跨越两行。

## 链接

访问 [Animal Island UI](https://github.com/guokaigdg/animal-island-ui)，或者打开 [[欢迎来到苗圃]]。

## 代码

\`inline code\` 适合短命令。

\`\`\`css
.note {
  color: var(--animal-text-color);
  border-radius: 20px;
}
\`\`\`
`;

const reading = `# 阅读清单

> 阅读不是为了记住所有内容，而是与新的想法相遇。

## 正在阅读

- [x] 《山茶文具店》
- [ ] 《献给阿尔吉侬的花束》
- [ ] 《草木春秋》

## 摘抄

*我们读书，因为我们孤单；我们读书，然后就不孤单。*

把读后的感受链接到 [[每日一页]]。
`;

const daily = `---
mood: sunny
tags: [日记]
---

# 每日一页

## 今天的三件小事

- [x] 给窗边的薄荷浇水
- [x] 午后散步二十分钟
- [ ] 写下今天最值得记住的一刻

==傍晚的云像一片温柔的橘子海。==

回到 [[欢迎来到苗圃]] 看看还能做什么。
`;

const project = `# Moni Notes 产品手记

> [!NOTE] 设计原则
> 本地内容始终可以读取，编辑体验保持轻盈，复杂能力留在独立模块。

## 第一阶段

- [x] 工作区与 Vault 数据模型
- [x] 虚拟化目录树
- [x] CodeMirror 与 Yjs 文档会话
- [ ] 更丰富的附件体验

## 编辑器约定

正文由 **Y.Text** 保存，React 只管理当前文档和界面状态。

\`\`\`ts
const session = await openDocument(note);
const text = session.text.toString();
\`\`\`

相关说明见 [[Markdown 小指南]]。
`;

const weekly = `# 每周同步

## 本周完成

- 完成编辑器的实时 Markdown 装饰
- 完成目录的新建、重命名、复制和移动
- 保留每篇文档独立的撤销记录

## 下周关注

- [ ] 中文输入法细节
- [ ] 长文档滚动体验
- [ ] 移动端软键盘工具条

> 有问题就记录，有灵感就链接到 [[产品灵感]]。
`;

const ideas = `# 产品灵感

## 像整理苗圃一样整理知识

每座 Vault 都是一块独立的土地，个人生活与团队协作拥有清楚的边界。

### 灵感清单

- 用温和的动效回应每一次操作
- 让保存状态清楚而安静
- 让双向链接成为想法之间的小路

相关记录：[[每周同步]]。
`;

export const initialWorkspace: WorkspaceData = {
  version: 2,
  vaults: [
    {
      id: '4a294dca-91e4-4e2e-b75e-66ed699a68b1',
      name: '我的苗圃',
      type: 'personal',
      description: '记录生活、阅读与灵感',
      rootPath: '',
      mounted: true,
      availability: 'available',
      treeRevision: 0,
      scanErrors: [],
      nodes: [
        note('e6b53c18-e7ee-4a23-9a8d-e5241dd698a1', '欢迎来到苗圃', welcome),
        folder('30c008a7-72dc-4f3a-a77c-3314e270a001', '阅读角落', [
          note('df20fae0-5d62-4d53-b18f-54eb77f05001', '阅读清单', reading),
          note('8673954e-f66a-4e59-bca5-32af98b4c001', '每日一页', daily),
        ]),
        folder('d52f37b3-4c75-4e82-b4e6-6608d9f20001', '项目手记', [
          note('ba5f05ea-f7fb-4e4d-8a8d-5a8fa0f70001', 'Moni Notes', project),
          note('12576aaf-bf72-4f37-9de5-46f973720001', 'Markdown 小指南', markdownGuide),
        ]),
      ],
    },
    {
      id: 'a8c2ce63-8f1b-4f5a-95af-fb9d51515002',
      name: '产品小队',
      type: 'team',
      description: '和伙伴一起积累团队知识',
      rootPath: '',
      mounted: true,
      availability: 'available',
      treeRevision: 0,
      scanErrors: [],
      nodes: [
        note('df96a2f5-ea5f-44a4-a8d5-6a2a32c00002', '每周同步', weekly),
        note('2f0e48bd-90b7-40a2-8af0-b65c57880002', '产品灵感', ideas),
      ],
    },
  ],
  trash: [],
};
