export type VaultType = 'personal' | 'team';
export type VaultAvailability = 'available' | 'permissionRequired' | 'missing' | 'invalid' | 'busy';

interface BaseNode {
  id: string;
  vaultId: string;
  name: string;
  path: string;
  revision: number;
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
  rootPath: string;
  mounted: boolean;
  availability: VaultAvailability;
  treeRevision: number;
  scanErrors: string[];
  nodes: TreeNode[];
}

export interface TrashEntry {
  id: string;
  vaultId: string;
  originalPath: string;
  deletedAt: string;
  node: TreeNode;
  storagePath: string;
}

export interface WorkspaceData {
  version: 2;
  vaults: Vault[];
  trash: TrashEntry[];
}

export interface TreeTarget {
  vaultId: string;
  nodeId: string;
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

export interface TreeChange {
  kind: 'upsert' | 'remove';
  node?: TreeNode;
  parentId?: string | null;
  nodeId?: string;
}

export interface VaultChangeEvent {
  vaultId: string;
  changes: TreeChange[];
  treeRevision: number;
  operationId: string;
}

export interface NodeOperationResult extends VaultChangeEvent {
  selectedId: string | null;
  trashEntry: TrashEntry | null;
}

export interface VaultInspection {
  rootPath: string;
  state: 'new' | 'valid' | 'invalid';
  vaultId: string | null;
  name: string | null;
  type: VaultType | null;
  message: string | null;
}

export interface DocumentSnapshot {
  note: NoteNode;
  content: string;
  revision: number;
  updatedAt: string;
  operationId: string;
}

export type SaveStatus = 'saved' | 'saving' | 'error';
