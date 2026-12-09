export type VaultType = 'personal' | 'team';
export type VaultAvailability = 'available' | 'permissionRequired' | 'missing' | 'invalid';
export type SortMode = 'manual' | 'name-asc' | 'name-desc' | 'modified' | 'created';
export type SidebarView = 'tree' | 'search';
export type InfoTab = 'outline' | 'backlinks' | 'info';

interface BaseNode {
  id: string;
  vaultId: string;
  name: string;
  path: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  initialContent?: string | null;
}

export interface NoteNode extends BaseNode {
  kind: 'note';
  mediaType?: string | null;
  size?: number | null;
  children?: TreeNode[] | null;
}

export interface AssetNode extends BaseNode {
  kind: 'asset';
  mediaType: string;
  size: number;
  children?: TreeNode[] | null;
}

export interface FolderNode extends BaseNode {
  kind: 'folder';
  mediaType?: string | null;
  size?: number | null;
  children: TreeNode[];
}

export type TreeNode = NoteNode | AssetNode | FolderNode;

export interface Vault {
  id: string;
  name: string;
  vaultType: VaultType;
  description: string;
  rootPath: string;
  availability: VaultAvailability;
  treeRevision: number;
  scanErrors: string[];
  nodes: TreeNode[];
}

export interface VaultRecord {
  id: string;
  name: string;
  vaultType: VaultType;
  rootPath: string;
  lastOpenedAt: string;
  availability: VaultAvailability;
  message: string | null;
}

export interface VaultUiSession {
  expandedIds: string[];
  selectedId: string | null;
  openTabs: string[];
  openDocumentId: string | null;
  scrollTop: number;
  sidebarVisible: boolean;
  infoTab: InfoTab;
  view: SidebarView;
  searchQuery: string;
  sortMode: SortMode;
  autoReveal: boolean;
}

export interface LegacyTarget {
  legacyVaultId: string;
  vaultId: string;
  rootPath: string;
  migratedAt: string;
  report: LegacyMigrationSummary | null;
}

export interface DeviceSession {
  version: number;
  recentVaults: VaultRecord[];
  lastActiveVaultId: string | null;
  windowVaults: Record<string, string | null>;
  vaultSessions: Record<string, VaultUiSession>;
  legacyTargets: Record<string, LegacyTarget>;
}

export type SyncMode = 'localOnly' | 'personalServer' | 'teamServer' | 'webDav' | 'plugin';
export type SyncPolicy = 'background' | 'whenOpen';
export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'offlineWaiting' | 'authFailed' | 'protocolMismatch' | 'paused' | 'conflict';

export interface SyncProfile {
  version: number;
  vaultId: string;
  mode: SyncMode;
  serverUrl: string;
  deviceId: string;
  deviceName: string;
  requireTls: boolean;
  teamId: string;
  token: string;
  username: string;
  providerId: string;
  policy: SyncPolicy;
  paused: boolean;
}

export interface SyncState {
  vaultId: string;
  status: SyncStatus;
  policy: SyncPolicy;
  mode: SyncMode;
  paused: boolean;
  pending: number;
  conflicts: number;
  lastSyncedAt: string | null;
  lastError: string | null;
}

export interface SyncProfileView {
  profile: SyncProfile;
  state: SyncState;
}

export interface PluginSyncRequest {
  requestId: string;
  vaultId: string;
  providerId: string;
}

export interface PluginSyncResult {
  requestId: string;
  status: SyncStatus;
  message: string | null;
  pending: number;
  conflicts: number;
}

export interface NativeInfo {
  platform: string;
  appName: string;
  version: string;
}

export interface McpVaultGrant {
  read: boolean;
  write: boolean;
}

export interface McpConfig {
  version: 1;
  enabled: boolean;
  token: string;
  endpoint: string;
  vaults: Record<string, McpVaultGrant>;
  plugins: boolean;
}

export interface McpConfigInput {
  enabled: boolean;
  vaults: Record<string, McpVaultGrant>;
  plugins: boolean;
}

export interface ActiveVault {
  vault: Vault;
  ui: VaultUiSession;
  sync: SyncState;
}

export interface OpenedVault {
  active: ActiveVault;
  fresh: boolean;
}

export interface LauncherNotice {
  vaultId: string | null;
  code: string;
  message: string;
}

export interface BootSnapshot {
  windowLabel: string;
  session: DeviceSession;
  settings: unknown;
  active: ActiveVault | null;
  launcher: LauncherNotice | null;
}

export interface TrashEntry {
  id: string;
  vaultId: string;
  originalPath: string;
  deletedAt: string;
  node: TreeNode;
  storagePath: string;
}

export interface NodeLocation {
  node: TreeNode;
  parent: FolderNode | null;
  path: string[];
}

export interface SearchResult {
  note: NoteNode;
  path: string;
  snippet: string;
}

/** 全文搜索的结果：`hits` 最多包含 200 条，`total` 是匹配的笔记总数。 */
export interface SearchResults {
  hits: SearchResult[];
  total: number;
}

/** 一条反向链接：来源笔记、来源在目录中的位置与链接所在的小标题。 */
export interface Backlink {
  note: NoteNode;
  path: string;
  section: string | null;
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

export interface ScanStateEvent {
  vaultId: string;
  state: string;
  errors: string[];
}

export interface PresenceEvent {
  vaultId: string;
  source: string;
  update: number[];
}

export interface VaultInspection {
  rootPath: string;
  state: 'new' | 'valid' | 'invalid';
  vaultId: string | null;
  name: string | null;
  vaultType: VaultType | null;
  message: string | null;
}

export interface DocumentSnapshot {
  note: NoteNode;
  content: string;
  state: number[];
  stateVector: number[];
  revision: number;
  updatedAt: string;
  operationId: string;
}

export type SaveStatus = 'saved' | 'saving' | 'error';

export interface LegacyMigrationDocument {
  id: string;
  name: string;
  path: string[];
  content: string;
}

export interface LegacyMigrationVault {
  id: string;
  name: string;
  type: VaultType;
  documents: LegacyMigrationDocument[];
}

export interface LegacyAttachment {
  legacyDocumentId: string;
  target: string;
}

export interface LegacyDocumentReport {
  legacyDocumentId: string;
  path: string;
  status: 'written' | 'skipped' | 'failed';
  message: string | null;
}

export interface LegacyAttachmentReference {
  legacyDocumentId: string;
  target: string;
  resolved: boolean;
}

export interface LegacyMigrationSummary {
  written: number;
  skipped: number;
  unresolvedAttachments: LegacyAttachmentReference[];
}

export interface LegacyMigrationReport {
  legacyVaultId: string;
  vaultId: string | null;
  rootPath: string | null;
  status: 'completed' | 'partial';
  message: string | null;
  documents: LegacyDocumentReport[];
  attachmentReferences: LegacyAttachmentReference[];
}
