import type { AppSettings } from '../settings/model';

export type CommandScope = 'global' | 'launcher' | 'editor' | 'tree' | 'input' | 'menu' | 'dialog';

export interface CommandContext {
  scope: CommandScope;
  vaultId?: string;
  nodeId?: string;
  noteId?: string;
  targetFolderId?: string | null;
  position?: number;
  text?: string;
  linkTarget?: string;
  linkKind?: 'wiki' | 'external' | 'asset';
  markdown?: string;
  rootPath?: string;
  commandId?: string;
  input?: HTMLInputElement | HTMLTextAreaElement;
  element?: HTMLElement;
}

export interface CommandRuntime {
  execute: (commandId: CommandId, context: CommandContext) => Promise<void>;
  canExecute: (commandId: CommandId, context: CommandContext) => boolean;
  isVisible: (commandId: CommandId, context: CommandContext) => boolean;
  activateTarget: (context: CommandContext) => void;
  reportError: (error: unknown) => void;
}

type CoreCommandId =
  | 'workspace.switchVault'
  | 'workspace.openVault'
  | 'workspace.openNewWindow'
  | 'vault.switcher'
  | 'vault.create'
  | 'vault.close'
  | 'vault.open'
  | 'vault.rescan'
  | 'vault.reveal'
  | 'vault.relocate'
  | 'vault.copy'
  | 'vault.removeRecent'
  | 'vault.settings'
  | 'legacy.migrate'
  | 'note.create'
  | 'folder.create'
  | 'note.save'
  | 'search.focus'
  | 'settings.open'
  | 'sidebar.files.toggle'
  | 'tab.close'
  | 'editor.undo'
  | 'editor.redo'
  | 'editor.cut'
  | 'editor.copy'
  | 'editor.paste'
  | 'editor.selectAll'
  | 'editor.bold'
  | 'editor.italic'
  | 'editor.link'
  | 'node.open'
  | 'node.rename'
  | 'node.duplicate'
  | 'node.delete'
  | 'node.move'
  | 'node.reveal'
  | 'node.copyPath'
  | 'tree.open'
  | 'tree.expandAll'
  | 'tree.collapseAll'
  | 'contextMenu.open'
  | 'outline.jump'
  | 'outline.copyText'
  | 'outline.copyLink'
  | 'link.open'
  | 'link.copyTarget'
  | 'link.copyMarkdown'
  | 'link.reveal'
  | 'input.cut'
  | 'input.copy'
  | 'input.paste'
  | 'input.selectAll'
  | 'shortcut.cancel'
  | 'shortcut.clear'
  | 'shortcut.reset';

export type CommandId = CoreCommandId | `plugin:${string}`;

export interface CommandDefinition {
  id: CommandId;
  label: string;
  description: string;
  scopes: CommandScope[];
  defaults: string[];
  editable: boolean;
}

const definition = (id: CommandId, label: string, scopes: CommandScope[], defaults: string[] = [], description = label, editable = true): CommandDefinition => ({ id, label, description, scopes, defaults, editable });

export const commandDefinitions: CommandDefinition[] = [
  definition('workspace.switchVault', '打开最近仓库', ['global'], ['Ctrl+R'], '打开快速切换面板，从最近列表中选择仓库'),
  definition('workspace.openVault', '打开本地仓库', ['global'], ['Ctrl+O'], '选择本地文件夹并打开为仓库'),
  definition('workspace.openNewWindow', '在新窗口中打开', ['launcher']),
  definition('vault.switcher', '切换仓库', ['global']),
  definition('vault.create', '新建仓库', ['global', 'launcher']),
  definition('vault.close', '返回启动器', ['global'], [], '关闭当前仓库并回到仓库启动器'),
  definition('vault.open', '打开仓库', ['launcher']),
  definition('vault.rescan', '重新扫描', ['tree']),
  definition('vault.reveal', '在系统文件管理器中显示', ['tree', 'launcher']),
  definition('vault.relocate', '重新定位', ['launcher']),
  definition('vault.copy', '复制仓库', ['launcher']),
  definition('vault.removeRecent', '从最近列表移除', ['launcher']),
  definition('vault.settings', '仓库设置', ['tree', 'launcher']),
  definition('legacy.migrate', '迁移原型数据', ['global', 'launcher']),
  definition('note.create', '新建笔记', ['global', 'tree'], ['Ctrl+N']),
  definition('folder.create', '新建目录', ['global', 'tree'], ['Ctrl+Shift+N']),
  definition('note.save', '立即保存', ['global', 'editor'], ['Ctrl+S']),
  definition('search.focus', '搜索全部笔记', ['global'], ['Ctrl+Shift+F']),
  definition('settings.open', '打开设置', ['global'], ['Ctrl+,']),
  definition('sidebar.files.toggle', '显示或隐藏文件面板', ['global'], ['Ctrl+Shift+E']),
  definition('tab.close', '关闭标签页', ['global'], ['Ctrl+W'], '关闭当前标签页，正文保存后保留在磁盘上'),
  definition('editor.undo', '撤销', ['editor'], ['Ctrl+Z']),
  definition('editor.redo', '重做', ['editor'], ['Ctrl+Y', 'Ctrl+Shift+Z']),
  definition('editor.cut', '剪切', ['editor'], ['Ctrl+X'], '剪切当前选区', false),
  definition('editor.copy', '复制', ['editor'], ['Ctrl+C'], '复制当前选区', false),
  definition('editor.paste', '粘贴', ['editor'], ['Ctrl+V'], '粘贴到当前选区', false),
  definition('editor.selectAll', '全选', ['editor'], ['Ctrl+A'], '选择全部正文', false),
  definition('editor.bold', '粗体', ['editor'], ['Ctrl+B']),
  definition('editor.italic', '斜体', ['editor'], ['Ctrl+I']),
  definition('editor.link', '插入链接', ['editor'], ['Ctrl+K']),
  definition('node.open', '打开', ['tree']),
  definition('node.rename', '重命名', ['tree'], ['F2']),
  definition('node.duplicate', '创建副本', ['tree'], ['Ctrl+D']),
  definition('node.delete', '移入回收站', ['tree'], ['Delete']),
  definition('node.move', '移动到', ['tree']),
  definition('node.reveal', '在系统文件管理器中显示', ['tree']),
  definition('node.copyPath', '复制路径', ['tree']),
  definition('tree.open', '打开或折叠当前节点', ['tree'], ['Enter']),
  definition('tree.expandAll', '展开全部目录', ['tree']),
  definition('tree.collapseAll', '折叠全部目录', ['tree']),
  definition('contextMenu.open', '打开上下文菜单', ['global', 'editor', 'tree', 'input'], ['Shift+F10', 'ContextMenu']),
  definition('outline.jump', '跳转到标题', ['global']),
  definition('outline.copyText', '复制标题文本', ['global']),
  definition('outline.copyLink', '复制标题链接', ['global']),
  definition('link.open', '打开链接', ['global', 'editor']),
  definition('link.copyTarget', '复制链接目标', ['global', 'editor']),
  definition('link.copyMarkdown', '复制 Markdown 链接', ['global', 'editor']),
  definition('link.reveal', '在目录树中显示目标', ['global', 'editor']),
  definition('input.cut', '剪切', ['input'], ['Ctrl+X'], '剪切输入框选区', false),
  definition('input.copy', '复制', ['input'], ['Ctrl+C'], '复制输入框选区', false),
  definition('input.paste', '粘贴', ['input'], ['Ctrl+V'], '粘贴到输入框', false),
  definition('input.selectAll', '全选', ['input'], ['Ctrl+A'], '选择输入框全部文本', false),
  definition('shortcut.cancel', '取消录制', ['global']),
  definition('shortcut.clear', '清除当前绑定', ['global']),
  definition('shortcut.reset', '恢复当前命令默认绑定', ['global']),
];

const definitionMap = new Map<CommandId, CommandDefinition>(commandDefinitions.map((definition) => [definition.id, definition]));
const commandListeners = new Set<() => void>();
let commandsVersion = 0;
let runtime: CommandRuntime | null = null;

export function listCommandDefinitions() {
  return [...definitionMap.values()];
}

export function registerPluginCommands(pluginId: string, definitions: CommandDefinition[]) {
  const registered: CommandId[] = [];
  for (const definition of definitions) {
    if (!definition.id.startsWith(`plugin:${pluginId}:`)) throw new Error('插件命令没有使用所属插件的命名空间。');
    if (definitionMap.has(definition.id)) {
      for (const id of registered) definitionMap.delete(id);
      throw new Error(`命令已经注册：${definition.id}`);
    }
    definitionMap.set(definition.id, definition);
    registered.push(definition.id);
  }
  commandsVersion += 1;
  commandListeners.forEach((listener) => listener());
  return () => {
    for (const id of registered) definitionMap.delete(id);
    commandsVersion += 1;
    commandListeners.forEach((listener) => listener());
  };
}

export function subscribeCommands(listener: () => void) {
  commandListeners.add(listener);
  return () => { commandListeners.delete(listener); };
}

export function getCommandsVersion() {
  return commandsVersion;
}

export const commandBus = {
  setRuntime(next: CommandRuntime) {
    runtime = next;
  },
  getDefinition(id: CommandId) {
    const found = definitionMap.get(id);
    if (!found) throw new Error(`未注册的命令：${id}`);
    return found;
  },
  canExecute(id: CommandId, context: CommandContext) {
    return runtime?.canExecute(id, context) ?? false;
  },
  isVisible(id: CommandId, context: CommandContext) {
    return runtime?.isVisible(id, context) ?? true;
  },
  activateTarget(context: CommandContext) {
    runtime?.activateTarget(context);
  },
  async execute(id: CommandId, context: CommandContext) {
    if (!runtime) throw new Error('命令运行环境尚未初始化。');
    if (!runtime.canExecute(id, context)) return;
    try {
      await runtime.execute(id, context);
    } catch (error) {
      runtime.reportError(error);
    }
  },
};

export function bindingsFor(settings: AppSettings, id: CommandId): string[] {
  const overrides = settings.shortcuts.bindings;
  return Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : commandBus.getDefinition(id).defaults;
}

export function primaryBinding(settings: AppSettings, id: CommandId): string {
  return bindingsFor(settings, id)[0] ?? '';
}

export const fixedTextShortcuts = [
  { label: '全选', keys: 'Ctrl+A' },
  { label: '复制', keys: 'Ctrl+C' },
  { label: '剪切', keys: 'Ctrl+X' },
  { label: '粘贴', keys: 'Ctrl+V' },
];
