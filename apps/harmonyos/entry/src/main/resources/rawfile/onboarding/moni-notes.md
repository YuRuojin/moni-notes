# Moni Notes 产品手记

> [!NOTE] 设计原则
> 本地内容始终可以读取，编辑体验保持轻盈，复杂能力留在独立模块。

## 第一阶段

- [x] 工作区与 Vault 数据模型
- [x] 虚拟化目录树
- [x] CodeMirror 与 Yjs 文档会话
- [ ] 更丰富的附件体验

## 编辑器约定

正文由 **Y.Text** 保存，React 只管理当前文档和界面状态。

```ts
const session = await openDocument(note);
const text = session.text.toString();
```

相关说明见 [[Markdown 小指南]]。
