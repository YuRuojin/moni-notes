import { initialWorkspace } from '../data/seed';
import type {
  FolderNode,
  NodeLocation,
  NoteNode,
  TreeNode,
  Vault,
  VaultChangeEvent,
  VaultType,
  WorkspaceData,
} from '../types';

export const WORKSPACE_KEY = 'moni-notes.workspace.v1';
export const PREFERENCES_KEY = 'moni-notes.preferences.v1';

export interface WorkspacePreferences {
  expandedIds: string[];
  selectedId: string | null;
  selectedVaultId: string | null;
  openDocumentId: string | null;
  sidebarVisible: boolean;
  sortMode: 'manual' | 'name-asc' | 'name-desc' | 'modified' | 'created';
  autoReveal: boolean;
}

function fillNodeMetadata(node: TreeNode, vaultId: string, parentPath = ''): TreeNode {
  const fileName = node.path?.split('/').pop() || (node.kind === 'note' ? `${node.name}.md` : node.name);
  const path = parentPath ? `${parentPath}/${fileName}` : fileName;
  const base = { ...node, vaultId, path, revision: node.revision ?? 0 };
  if (base.kind === 'folder') {
    return { ...base, children: base.children.map((child) => fillNodeMetadata(child, vaultId, path)) };
  }
  return base;
}

export function normalizeWorkspace(workspace: WorkspaceData): WorkspaceData {
  return {
    ...workspace,
    version: 2,
    vaults: workspace.vaults.map((vault) => ({
      ...vault,
      rootPath: vault.rootPath ?? '',
      mounted: vault.mounted ?? true,
      availability: vault.availability ?? 'available',
      treeRevision: vault.treeRevision ?? 0,
      scanErrors: vault.scanErrors ?? [],
      nodes: vault.nodes.map((node) => fillNodeMetadata(node, vault.id)),
    })),
    trash: (workspace.trash ?? []).map((entry) => ({ ...entry, storagePath: entry.storagePath ?? '' })),
  };
}

export function loadWorkspace(): WorkspaceData {
  const stored = localStorage.getItem(WORKSPACE_KEY);
  if (!stored) return normalizeWorkspace(structuredClone(initialWorkspace));
  const workspace = JSON.parse(stored) as WorkspaceData;
  if (![1, 2].includes(workspace.version) || !Array.isArray(workspace.vaults) || !Array.isArray(workspace.trash)) {
    throw new Error('工作区数据格式无效，请检查本地存储。');
  }
  return normalizeWorkspace(workspace);
}

export function saveWorkspace(workspace: WorkspaceData) {
  localStorage.setItem(WORKSPACE_KEY, JSON.stringify(workspace));
}

export function defaultPreferences(workspace: WorkspaceData): WorkspacePreferences {
  const expandedIds: string[] = [];
  for (const vault of workspace.vaults) {
    expandedIds.push(`vault:${vault.id}`);
    collectFolderIds(vault.nodes, expandedIds);
  }
  const first = workspace.vaults.flatMap((vault) => listNotes(vault.nodes))[0] ?? null;
  return {
    expandedIds,
    selectedId: first?.id ?? null,
    selectedVaultId: first?.vaultId ?? null,
    openDocumentId: first?.id ?? null,
    sidebarVisible: true,
    sortMode: 'manual',
    autoReveal: true,
  };
}

export function normalizePreferences(preferences: WorkspacePreferences, workspace: WorkspaceData): WorkspacePreferences {
  const selectedId = preferences.selectedId?.startsWith('group:') ? null : preferences.selectedId;
  return {
    ...preferences,
    expandedIds: preferences.expandedIds.filter((id) => !id.startsWith('group:')),
    selectedId,
    selectedVaultId: preferences.selectedVaultId ?? findLocation(workspace, selectedId)?.vault.id ?? null,
  };
}

export function loadPreferences(workspace: WorkspaceData): WorkspacePreferences {
  const defaults = defaultPreferences(workspace);
  const stored = localStorage.getItem(PREFERENCES_KEY);
  if (!stored) return defaults;
  const preferences = JSON.parse(stored) as Partial<WorkspacePreferences>;
  const sortModes = ['manual', 'name-asc', 'name-desc', 'modified', 'created'];
  const selectedId = typeof preferences.selectedId === 'string' || preferences.selectedId === null ? preferences.selectedId : defaults.selectedId;
  const selectedVaultId = preferences.selectedVaultId ?? findLocation(workspace, selectedId)?.vault.id ?? defaults.selectedVaultId;
  return normalizePreferences({
    expandedIds: Array.isArray(preferences.expandedIds) ? preferences.expandedIds : defaults.expandedIds,
    selectedId,
    selectedVaultId,
    openDocumentId: typeof preferences.openDocumentId === 'string' || preferences.openDocumentId === null ? preferences.openDocumentId : selectedId,
    sidebarVisible: preferences.sidebarVisible ?? true,
    sortMode: sortModes.includes(preferences.sortMode ?? '') ? preferences.sortMode as WorkspacePreferences['sortMode'] : 'manual',
    autoReveal: preferences.autoReveal ?? true,
  }, workspace);
}

export function savePreferences(preferences: WorkspacePreferences) {
  localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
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

export function createNote(name: string, initialContent = '', vaultId = '', parentPath = ''): NoteNode {
  const now = new Date().toISOString();
  const fileName = `${name}.md`;
  return { id: crypto.randomUUID(), vaultId, name, kind: 'note', path: parentPath ? `${parentPath}/${fileName}` : fileName, initialContent, revision: 0, createdAt: now, updatedAt: now };
}

export function createFolder(name: string, vaultId = '', parentPath = ''): FolderNode {
  const now = new Date().toISOString();
  return { id: crypto.randomUUID(), vaultId, name, kind: 'folder', path: parentPath ? `${parentPath}/${name}` : name, children: [], revision: 0, createdAt: now, updatedAt: now };
}

export function createVault(name: string, type: VaultType): Vault {
  return {
    id: crypto.randomUUID(),
    name,
    type,
    description: type === 'personal' ? '个人本地笔记空间' : '团队本地笔记空间',
    rootPath: '',
    mounted: true,
    availability: 'available',
    treeRevision: 0,
    scanErrors: [],
    nodes: [],
  };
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
  return node.id === targetId || node.kind === 'folder' && node.children.some((child) => containsNode(child, targetId));
}

export function replaceVault(workspace: WorkspaceData, vaultId: string, nodes: TreeNode[]): WorkspaceData {
  return {
    ...workspace,
    vaults: workspace.vaults.map((vault) => vault.id === vaultId ? { ...vault, nodes } : vault),
  };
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

export function applyVaultEvent(workspace: WorkspaceData, event: VaultChangeEvent): WorkspaceData {
  const current = workspace.vaults.find((vault) => vault.id === event.vaultId);
  if (!current || event.treeRevision < current.treeRevision) return workspace;
  if (event.treeRevision === current.treeRevision && event.changes.length === 0) return workspace;
  let nodes = current.nodes;
  for (const change of event.changes) nodes = applyChange(nodes, change);
  return {
    ...workspace,
    vaults: workspace.vaults.map((vault) => vault.id === event.vaultId ? { ...vault, nodes, treeRevision: event.treeRevision } : vault),
  };
}
