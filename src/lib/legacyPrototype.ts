import type { VaultType } from '../types';

/** 浏览器原型留下的工作区数据。只读取本地存储，不参与运行时的仓库管理。 */
export interface LegacyPrototype {
  version: number;
  vaults: LegacyPrototypeVault[];
}

export interface LegacyPrototypeVault {
  id: string;
  name: string;
  type: VaultType;
  nodes: LegacyPrototypeNode[];
}

export interface LegacyPrototypeNode {
  id: string;
  name: string;
  path: string;
  kind: 'note' | 'asset' | 'folder';
  children?: LegacyPrototypeNode[];
}

export const LEGACY_WORKSPACE_KEY = 'moni-notes.workspace.v1';
export const LEGACY_PREFERENCES_KEY = 'moni-notes.preferences.v1';
export const LEGACY_SETTINGS_KEY = 'moni-notes.settings.v1';

export function hasLegacyPrototype() {
  return localStorage.getItem(LEGACY_WORKSPACE_KEY) !== null;
}

export function readLegacyPrototype(): LegacyPrototype {
  const stored = localStorage.getItem(LEGACY_WORKSPACE_KEY);
  if (!stored) throw new Error('没有检测到原型数据。');
  const parsed = JSON.parse(stored) as LegacyPrototype;
  if (![1, 2].includes(parsed.version) || !Array.isArray(parsed.vaults)) {
    throw new Error('原型工作区数据格式无效，无法迁移。');
  }
  return parsed;
}

export function legacyPrototypeNotes(vault: LegacyPrototypeVault) {
  const notes: { id: string; name: string; path: string[] }[] = [];
  function visit(nodes: LegacyPrototypeNode[], path: string[]) {
    for (const node of nodes) {
      if (node.kind === 'note') notes.push({ id: node.id, name: node.name, path: [...path, node.name] });
      else if (node.kind === 'folder') visit(node.children ?? [], [...path, node.name]);
    }
  }
  visit(vault.nodes, []);
  return notes;
}

export function legacyPrototypeNoteIds(prototype: LegacyPrototype) {
  return prototype.vaults.flatMap((vault) => legacyPrototypeNotes(vault).map((note) => note.id));
}

/** 清除原型数据：本地存储中的工作区、偏好与设置，以及全部原型文档存储。 */
export async function clearLegacyPrototype(prototype: LegacyPrototype) {
  const { deleteLegacyDocument } = await import('./legacyDocuments');
  for (const noteId of legacyPrototypeNoteIds(prototype)) await deleteLegacyDocument(noteId);
  localStorage.removeItem(LEGACY_WORKSPACE_KEY);
  localStorage.removeItem(LEGACY_PREFERENCES_KEY);
  localStorage.removeItem(LEGACY_SETTINGS_KEY);
}
