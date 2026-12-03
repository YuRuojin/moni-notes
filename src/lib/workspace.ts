import { initialWorkspace } from '../data/seed';
import type {
  FolderNode,
  NodeLocation,
  NoteNode,
  TreeNode,
  Vault,
  VaultType,
  WorkspaceData,
} from '../types';

const WORKSPACE_KEY = 'moni-notes.workspace.v1';
const PREFERENCES_KEY = 'moni-notes.preferences.v1';

export interface WorkspacePreferences {
  expandedIds: string[];
  selectedId: string | null;
  sidebarVisible: boolean;
  sortMode: 'manual' | 'name-asc' | 'name-desc' | 'modified' | 'created';
  autoReveal: boolean;
}

export function loadWorkspace(): WorkspaceData {
  const stored = localStorage.getItem(WORKSPACE_KEY);
  if (!stored) return structuredClone(initialWorkspace);
  const workspace = JSON.parse(stored) as WorkspaceData;
  if (workspace.version !== 1 || !Array.isArray(workspace.vaults) || !Array.isArray(workspace.trash)) {
    throw new Error('工作区数据格式无效，请检查本地存储。');
  }
  return workspace;
}

export function saveWorkspace(workspace: WorkspaceData) {
  localStorage.setItem(WORKSPACE_KEY, JSON.stringify(workspace));
}

export function loadPreferences(workspace: WorkspaceData): WorkspacePreferences {
  const defaults = defaultPreferences(workspace);
  const stored = localStorage.getItem(PREFERENCES_KEY);
  if (!stored) return defaults;
  const preferences = JSON.parse(stored) as Partial<WorkspacePreferences>;
  const sortModes = ['manual', 'name-asc', 'name-desc', 'modified', 'created'];
  return {
    expandedIds: Array.isArray(preferences.expandedIds) ? preferences.expandedIds : defaults.expandedIds,
    selectedId: typeof preferences.selectedId === 'string' || preferences.selectedId === null ? preferences.selectedId : defaults.selectedId,
    sidebarVisible: preferences.sidebarVisible ?? true,
    sortMode: sortModes.includes(preferences.sortMode ?? '') ? preferences.sortMode as WorkspacePreferences['sortMode'] : 'manual',
    autoReveal: preferences.autoReveal ?? true,
  };
}

export function savePreferences(preferences: WorkspacePreferences) {
  localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
}

function defaultPreferences(workspace: WorkspaceData): WorkspacePreferences {
  const expandedIds: string[] = ['group:personal', 'group:team'];
  for (const vault of workspace.vaults) {
    expandedIds.push(`vault:${vault.id}`);
    collectFolderIds(vault.nodes, expandedIds);
  }
  return {
    expandedIds,
    selectedId: workspace.vaults.flatMap((vault) => listNotes(vault.nodes))[0]?.id ?? null,
    sidebarVisible: true,
    sortMode: 'manual',
    autoReveal: true,
  };
}

function collectFolderIds(nodes: TreeNode[], ids: string[]) {
  for (const node of nodes) {
    if (node.kind === 'folder') {
      ids.push(node.id);
      collectFolderIds(node.children, ids);
    }
  }
}

export function getNodeLocation(vault: Vault, nodeId: string): NodeLocation | null {
  function visit(nodes: TreeNode[], parent: FolderNode | null, path: string[]): NodeLocation | null {
    for (const node of nodes) {
      const nodePath = [...path, node.name];
      if (node.id === nodeId) return { vault, node, parent, path: nodePath };
      if (node.kind === 'folder') {
        const result = visit(node.children, node, nodePath);
        if (result) return result;
      }
    }
    return null;
  }
  return visit(vault.nodes, null, []);
}

export function findLocation(workspace: WorkspaceData, nodeId: string | null): NodeLocation | null {
  if (!nodeId) return null;
  for (const vault of workspace.vaults) {
    const location = getNodeLocation(vault, nodeId);
    if (location) return location;
  }
  return null;
}

export function listNotes(nodes: TreeNode[]): NoteNode[] {
  return nodes.flatMap((node) => {
    if (node.kind === 'note') return [node];
    if (node.kind === 'folder') return listNotes(node.children);
    return [];
  });
}

export function firstNote(vault: Vault): NoteNode | null {
  return listNotes(vault.nodes)[0] ?? null;
}

export function createNote(name: string, initialContent = ''): NoteNode {
  const now = new Date().toISOString();
  return { id: crypto.randomUUID(), name, kind: 'note', initialContent, createdAt: now, updatedAt: now };
}

export function createFolder(name: string): FolderNode {
  const now = new Date().toISOString();
  return { id: crypto.randomUUID(), name, kind: 'folder', children: [], createdAt: now, updatedAt: now };
}

export function createVault(name: string, type: VaultType): Vault {
  return {
    id: crypto.randomUUID(),
    name,
    type,
    description: type === 'personal' ? '个人本地笔记空间' : '团队本地笔记空间',
    nodes: [],
  };
}

export function getNameError(name: string, siblings: TreeNode[], excludedId?: string) {
  const trimmed = name.trim();
  if (!trimmed) return '请输入名称。';
  if (trimmed === '.' || trimmed === '..') return '名称不能使用单个点或两个点。';
  if (/[\\/:*?"<>|]/.test(trimmed)) return '名称不能包含斜杠、冒号、星号、问号或尖括号。';
  if (siblings.some((node) => node.id !== excludedId && node.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase())) {
    return '同一目录中已经存在同名内容。';
  }
  return null;
}

export function validateName(name: string, siblings: TreeNode[], excludedId?: string) {
  const error = getNameError(name, siblings, excludedId);
  if (error) throw new Error(error);
  return name.trim();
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
  function visit(items: TreeNode[]): { nodes: TreeNode[]; found: boolean } {
    let found = false;
    const result = items.map((node) => {
      if (node.id === nodeId) {
        found = true;
        return update(node);
      }
      if (node.kind === 'folder') {
        const childResult = visit(node.children);
        if (childResult.found) {
          found = true;
          return { ...node, children: childResult.nodes, updatedAt: new Date().toISOString() };
        }
      }
      return node;
    });
    return { nodes: result, found };
  }
  const result = visit(nodes);
  if (!result.found) throw new Error('找不到要操作的文件或目录。');
  return result.nodes;
}

export function removeNode(nodes: TreeNode[], nodeId: string): { nodes: TreeNode[]; removed: TreeNode } {
  let removed: TreeNode | undefined;
  function remove(items: TreeNode[]): TreeNode[] {
    const result: TreeNode[] = [];
    for (const node of items) {
      if (node.id === nodeId) {
        removed = node;
        continue;
      }
      if (node.kind === 'folder') {
        result.push({ ...node, children: remove(node.children) });
      } else {
        result.push(node);
      }
    }
    return result;
  }
  const result = remove(nodes);
  if (!removed) throw new Error('找不到要移除的文件或目录。');
  return { nodes: result, removed };
}

export function insertNode(nodes: TreeNode[], parentId: string | null, node: TreeNode): TreeNode[] {
  if (!parentId) {
    validateName(node.name, nodes);
    return [...nodes, node];
  }
  return updateNode(nodes, parentId, (parent) => {
    if (parent.kind !== 'folder') throw new Error('只能向目录中添加内容。');
    validateName(node.name, parent.children);
    return { ...parent, children: [...parent.children, node], updatedAt: new Date().toISOString() };
  });
}

export function containsNode(node: TreeNode, targetId: string): boolean {
  if (node.id === targetId) return true;
  return node.kind === 'folder' && node.children.some((child) => containsNode(child, targetId));
}

export function replaceVault(workspace: WorkspaceData, vaultId: string, nodes: TreeNode[]): WorkspaceData {
  return {
    ...workspace,
    vaults: workspace.vaults.map((vault) => vault.id === vaultId ? { ...vault, nodes } : vault),
  };
}
