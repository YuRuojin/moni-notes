export type VaultType = 'personal' | 'team';

interface BaseNode {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface NoteNode extends BaseNode {
  kind: 'note';
  initialContent?: string;
}

export interface AssetNode extends BaseNode {
  kind: 'asset';
  mediaType: string;
  size: number;
}

export interface FolderNode extends BaseNode {
  kind: 'folder';
  children: TreeNode[];
}

export type TreeNode = NoteNode | AssetNode | FolderNode;

export interface Vault {
  id: string;
  name: string;
  type: VaultType;
  description: string;
  nodes: TreeNode[];
}

export interface TrashEntry {
  id: string;
  vaultId: string;
  originalPath: string;
  deletedAt: string;
  node: TreeNode;
}

export interface WorkspaceData {
  version: 1;
  vaults: Vault[];
  trash: TrashEntry[];
}

export interface NodeLocation {
  vault: Vault;
  node: TreeNode;
  parent: FolderNode | null;
  path: string[];
}

export interface SearchResult {
  note: NoteNode;
  vault: Vault;
  path: string;
  snippet: string;
}

export type SaveStatus = 'saved' | 'saving';
