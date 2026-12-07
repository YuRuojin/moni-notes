import type { FolderNode, NodeLocation, NoteNode, TreeNode, Vault, VaultChangeEvent, VaultUiSession } from '../types';

export function emptyUiSession(): VaultUiSession {
  return {
    expandedIds: [],
    selectedId: null,
    openTabs: [],
    openDocumentId: null,
    scrollTop: 0,
    sidebarVisible: true,
    infoTab: 'outline',
    view: 'tree',
    searchQuery: '',
    sortMode: 'manual',
    autoReveal: true,
  };
}

export function collectExpandedIds(nodes: TreeNode[], includeFolders: boolean) {
  const ids: string[] = [];
  function visit(items: TreeNode[]) {
    for (const node of items) {
      if (node.kind === 'folder') {
        if (includeFolders) ids.push(node.id);
        visit(node.children);
      }
    }
  }
  visit(nodes);
  return ids;
}

export function listFolders(nodes: TreeNode[]): { id: string; path: string }[] {
  return nodes.flatMap((node): { id: string; path: string }[] => {
    if (node.kind !== 'folder') return [];
    return [{ id: node.id, path: node.path }, ...listFolders(node.children)];
  });
}

export function listNotes(nodes: TreeNode[]): NoteNode[] {
  return nodes.flatMap((node) => {
    if (node.kind === 'note') return [node];
    if (node.kind === 'folder') return listNotes(node.children);
    return [];
  });
}

export function getNodeLocation(vault: Vault, nodeId: string): NodeLocation | null {
  function visit(nodes: TreeNode[], parent: FolderNode | null, path: string[]): NodeLocation | null {
    for (const node of nodes) {
      const nodePath = [...path, node.name];
      if (node.id === nodeId) return { node, parent, path: nodePath };
      if (node.kind === 'folder') {
        const result = visit(node.children, node, nodePath);
        if (result) return result;
      }
    }
    return null;
  }
  return visit(vault.nodes, null, []);
}

export function findNote(nodes: TreeNode[], noteId: string): NoteNode | null {
  return listNotes(nodes).find((note) => note.id === noteId) ?? null;
}

export function getNameError(name: string, siblings: TreeNode[], excludedId?: string) {
  const trimmed = name.trim();
  if (!trimmed) return '请输入名称。';
  if (trimmed === '.' || trimmed === '..') return '名称不能使用单个点或两个点。';
  if (/[\\/:*?"<>|]/.test(trimmed)) return '名称不能包含斜杠、冒号、星号、问号或尖括号。';
  if (/[ .]$/.test(trimmed)) return '名称不能以空格或点结束。';
  if (siblings.some((node) => node.id !== excludedId && node.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase())) {
    return '同一目录中已经存在同名内容。';
  }
  return null;
}

export function getAncestorIds(vault: Vault, nodeId: string) {
  function visit(nodes: TreeNode[], ancestors: string[]): string[] | null {
    for (const node of nodes) {
      if (node.id === nodeId) return ancestors;
      if (node.kind === 'folder') {
        const result = visit(node.children, [...ancestors, node.id]);
        if (result) return result;
      }
    }
    return null;
  }
  return visit(vault.nodes, []) ?? [];
}

export function updateNode(nodes: TreeNode[], nodeId: string, update: (node: TreeNode) => TreeNode): TreeNode[] {
  let found = false;
  function visit(items: TreeNode[]): TreeNode[] {
    return items.map((node) => {
      if (node.id === nodeId) {
        found = true;
        return update(node);
      }
      if (node.kind === 'folder') {
        return { ...node, children: visit(node.children) };
      }
      return node;
    });
  }
  const result = visit(nodes);
  if (!found) throw new Error('找不到要操作的文件或目录。');
  return result;
}

export function removeNode(nodes: TreeNode[], nodeId: string): { nodes: TreeNode[]; removed: TreeNode } {
  let removed: TreeNode | undefined;
  function remove(items: TreeNode[]): TreeNode[] {
    const result: TreeNode[] = [];
    for (const item of items) {
      if (item.id === nodeId) {
        removed = item;
        continue;
      }
      if (item.kind === 'folder') {
        result.push({ ...item, children: remove(item.children) });
      } else {
        result.push(item);
      }
    }
    return result;
  }
  const result = remove(nodes);
  if (!removed) throw new Error('找不到要移除的文件或目录。');
  return { nodes: result, removed };
}

export function insertNode(nodes: TreeNode[], parentId: string | null, node: TreeNode): TreeNode[] {
  if (!parentId) return [...nodes, node];
  return updateNode(nodes, parentId, (parent) => {
    if (parent.kind !== 'folder') throw new Error('只能向目录中添加内容。');
    return { ...parent, children: [...parent.children, node] };
  });
}

export function containsNode(node: TreeNode, targetId: string): boolean {
  if (node.id === targetId) return true;
  return node.kind === 'folder' && node.children.some((child) => containsNode(child, targetId));
}

function removeIfPresent(nodes: TreeNode[], nodeId: string): TreeNode[] {
  return nodes.flatMap((node): TreeNode[] => {
    if (node.id === nodeId) return [];
    if (node.kind === 'folder') return [{ ...node, children: removeIfPresent(node.children, nodeId) }];
    return [node];
  });
}

function findParentId(nodes: TreeNode[], nodeId: string): { found: boolean; parentId: string | null } {
  for (const node of nodes) {
    if (node.id === nodeId) return { found: true, parentId: null };
    if (node.kind === 'folder') {
      if (node.children.some((child) => child.id === nodeId)) return { found: true, parentId: node.id };
      const nested = findParentId(node.children, nodeId);
      if (nested.found) return nested;
    }
  }
  return { found: false, parentId: null };
}

function applyChange(nodes: TreeNode[], change: VaultChangeEvent['changes'][number]): TreeNode[] {
  if (change.kind === 'remove') {
    return change.nodeId ? removeIfPresent(nodes, change.nodeId) : nodes;
  }
  const node = change.node;
  if (!node) throw new Error('目录增量事件缺少节点。');
  const existing = findParentId(nodes, node.id);
  const currentParent = existing.parentId;
  const nextParent = change.parentId === undefined ? currentParent : change.parentId;
  if (existing.found && currentParent === nextParent) {
    return updateNode(nodes, node.id, () => node);
  }
  const without = removeIfPresent(nodes, node.id);
  return insertNode(without, nextParent ?? null, node);
}

/** 把 Rust 发布的目录增量应用到当前仓库的目录树；修订号没有推进的事件不改变界面。 */
export function applyVaultEvent(vault: Vault, event: VaultChangeEvent): Vault {
  if (event.vaultId !== vault.id || event.treeRevision < vault.treeRevision) return vault;
  if (event.treeRevision === vault.treeRevision && event.changes.length === 0) return vault;
  let nodes = vault.nodes;
  for (const change of event.changes) nodes = applyChange(nodes, change);
  return { ...vault, nodes, treeRevision: event.treeRevision };
}

export function absolutePath(vault: Vault, node?: TreeNode) {
  if (!node) return vault.rootPath;
  return `${vault.rootPath.replace(/[\\/]+$/, '')}/${node.path}`;
}

export function resolveAsset(vault: Vault, note: NoteNode, source: string) {
  const noteDirectory = note.path.split('/').slice(0, -1);
  const segments = source.startsWith('/') ? [] : noteDirectory;
  for (const segment of decodeURIComponent(source).split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  const path = segments.join('/');
  function find(nodes: TreeNode[]): TreeNode | null {
    for (const node of nodes) {
      if (node.path === path) return node;
      if (node.kind === 'folder') {
        const found = find(node.children);
        if (found) return found;
      }
    }
    return null;
  }
  return find(vault.nodes);
}
