import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { BootStage } from './boot';
import type { InstalledPlugin } from '../plugins/types';
import type {
  ActiveVault,
  Backlink,
  BootSnapshot,
  DeviceSession,
  DocumentSnapshot,
  LegacyAttachment,
  LegacyMigrationReport,
  LegacyMigrationVault,
  McpConfig,
  McpConfigInput,
  NativeInfo,
  NodeOperationResult,
  OpenedVault,
  PluginSyncRequest,
  PluginSyncResult,
  PresenceEvent,
  ScanStateEvent,
  SearchResults,
  SyncProfile,
  SyncProfileView,
  SyncState,
  TrashEntry,
  Vault,
  VaultChangeEvent,
  VaultInspection,
  VaultRecord,
  VaultType,
  VaultUiSession,
} from '../types';

export const isNativeClient = '__TAURI_INTERNALS__' in window;

/** Rust 命令返回的结构化错误。`code` 决定界面提供的恢复操作。 */
export class CommandFailure extends Error {
  readonly code: string;
  readonly details: unknown;

  constructor(code: string, message: string, details: unknown) {
    super(message);
    this.name = 'CommandFailure';
    this.code = code;
    this.details = details as Record<string, unknown> | undefined;
  }
}

export function failureCode(error: unknown) {
  return error instanceof CommandFailure ? error.code : '';
}

export function failureMessage(error: unknown) {
  if (error instanceof CommandFailure) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    const value = error as { code?: unknown; message?: unknown; details?: unknown } | null;
    if (value && typeof value === 'object' && typeof value.code === 'string' && typeof value.message === 'string') {
      throw new CommandFailure(value.code, value.message, value.details);
    }
    throw error;
  }
}

export const vaultApi = {
  nativeInfo: () => call<NativeInfo>('get_native_info'),
  mobileWorkspaceHome: () => call<string>('mobile_workspace_home'),
  mobileImportTarget: () => call<string>('mobile_import_target'),
  mobilePrepareImport: (vaultId: string) => call<void>('mobile_prepare_import', { vaultId }),
  mobileCompleteImport: (vaultId: string) => call<void>('mobile_complete_import', { vaultId }),
  mobileExportSnapshot: (vaultId: string) => call<string>('mobile_export_snapshot', { vaultId }),
  startupStage: (stage: BootStage, detail?: Record<string, unknown>) => call<void>('startup_stage', { stage, atMs: Date.now(), origin: 'webview', detail: detail ?? null }),
  sessionBoot: (requestedVault: string | null) => call<BootSnapshot>('session_boot', { requestedVault }),
  sessionList: () => call<DeviceSession>('session_list'),
  retryBoot: () => call<void>('session_retry_boot'),
  sessionSaveUi: (vaultId: string, ui: VaultUiSession) => call<void>('session_save_ui', { vaultId, ui }),
  sessionResetAfterBackup: () => call<string>('session_reset_after_backup'),
  saveSettings: (settings: unknown) => call<void>('settings_save', { settings }),
  resetSettingsAfterBackup: (settings: unknown) => call<string>('settings_reset_after_backup', { settings }),
  inspectVault: (rootPath: string) => call<VaultInspection>('vault_inspect', { rootPath }),
  precheckVault: (vaultId: string) => call<VaultRecord>('vault_precheck', { vaultId }),
  refreshAvailability: () => call<void>('vault_refresh_availability'),
  checkCreate: (parentPath: string, name: string) => call<string>('vault_check_create', { parentPath, name }),
  switchVault: (vaultId: string) => call<ActiveVault>('vault_switch', { vaultId }),
  openVault: (rootPath: string, vaultType: VaultType | null, confirmInitialize: boolean) => call<OpenedVault>('vault_open', { rootPath, vaultType, confirmInitialize }),
  createVault: (parentPath: string, name: string, vaultType: VaultType, createGuide: boolean) => call<ActiveVault>('vault_create', { parentPath, name, vaultType, createGuide }),
  closeVault: (vaultId: string) => call<void>('vault_close', { vaultId }),
  removeRecent: (vaultId: string) => call<void>('vault_remove_recent', { vaultId }),
  relocateVault: (vaultId: string, rootPath: string) => call<ActiveVault>('vault_relocate', { vaultId, rootPath }),
  copyVault: (parentPath: string, name: string, sourceVaultId: string) => call<VaultRecord>('vault_copy', { parentPath, name, sourceVaultId }),
  rescanVault: (vaultId: string) => call<Vault>('vault_rescan', { vaultId }),
  startScan: (vaultId: string, startup: boolean) => call<void>('vault_start_scan', { vaultId, startup }),
  search: (vaultId: string, query: string) => call<SearchResults>('vault_search', { vaultId, query }),
  backlinks: (vaultId: string, noteId: string) => call<Backlink[]>('vault_backlinks', { vaultId, noteId }),
  openWindow: (vaultId: string | null) => call<string>('window_open_vault', { vaultId }),
  migrateLegacyVault: (parentPath: string, legacy: LegacyMigrationVault, attachments: LegacyAttachment[]) => call<LegacyMigrationReport>('legacy_migrate', { parentPath, legacy, attachments }),
  forgetLegacy: (vaultIds: string[]) => call<void>('legacy_forget', { vaultIds }),
  syncProfile: (vaultId: string) => call<SyncProfileView>('sync_profile_get', { vaultId }),
  syncOverview: () => call<SyncState[]>('sync_overview'),
  saveSyncProfile: (vaultId: string, profile: SyncProfile) => call<SyncState>('sync_profile_save', { vaultId, profile }),
  startSyncScheduler: () => call<void>('sync_scheduler_start'),
  syncNow: (vaultId: string) => call<SyncState>('sync_run_now', { vaultId }),
  testSyncConnection: (vaultId: string, profile: SyncProfile) => call<void>('sync_test_connection', { vaultId, profile }),
  pluginSyncVault: (pluginId: string, vaultId: string) => call<Vault>('plugin_sync_vault', { pluginId, vaultId }),
  pluginSyncDocumentRead: (pluginId: string, vaultId: string, documentId: string) => call<DocumentSnapshot>('plugin_sync_document_read', { pluginId, vaultId, documentId }),
  pluginSyncDocumentSave: (pluginId: string, vaultId: string, documentId: string, content: string, baseRevision: number, operationId: string) => call<DocumentSnapshot>('plugin_sync_document_save', { pluginId, vaultId, documentId, content, baseRevision, operationId }),
  pluginSyncAssetRead: (pluginId: string, vaultId: string, assetId: string) => call<number[]>('plugin_sync_asset_read', { pluginId, vaultId, assetId }),
  pluginSyncAssetImport: (pluginId: string, vaultId: string, noteId: string, originalName: string, data: number[], baseTreeRevision: number, operationId: string) => call<NodeOperationResult>('plugin_sync_asset_import', { pluginId, request: { vaultId, noteId, originalName, data, baseTreeRevision, operationId } }),
  pluginSyncComplete: (pluginId: string, vaultId: string, result: PluginSyncResult) => call<void>('plugin_sync_complete', { pluginId, vaultId, result }),
  pluginSyncPending: () => call<PluginSyncRequest[]>('plugin_sync_pending'),
  publishPresence: (vaultId: string, update: number[]) => call<void>('presence_publish', { vaultId, update }),
  createNote: (vaultId: string, parentId: string | null, name: string, initialContent: string, baseTreeRevision: number, operationId: string) => call<NodeOperationResult>('note_create', { request: { vaultId, parentId, name, initialContent, baseTreeRevision, operationId } }),
  createFolder: (vaultId: string, parentId: string | null, name: string, baseTreeRevision: number, operationId: string) => call<NodeOperationResult>('folder_create', { vaultId, parentId, name, baseTreeRevision, operationId }),
  renameNode: (vaultId: string, nodeId: string, name: string, baseTreeRevision: number, operationId: string, updateLinks = false) => call<NodeOperationResult>('node_rename', { request: { vaultId, nodeId, name, baseTreeRevision, operationId, updateLinks } }),
  moveNode: (vaultId: string, nodeId: string, targetFolderId: string | null, baseTreeRevision: number, operationId: string) => call<NodeOperationResult>('node_move', { vaultId, nodeId, targetFolderId, baseTreeRevision, operationId }),
  duplicateNode: (vaultId: string, nodeId: string, baseTreeRevision: number, operationId: string) => call<NodeOperationResult>('node_duplicate', { vaultId, nodeId, baseTreeRevision, operationId }),
  deleteNode: (vaultId: string, nodeId: string, baseTreeRevision: number, operationId: string) => call<NodeOperationResult>('node_delete', { vaultId, nodeId, baseTreeRevision, operationId }),
  restoreTrash: (vaultId: string, trashEntryId: string, targetFolderId: string | null, baseTreeRevision: number, operationId: string) => call<NodeOperationResult>('trash_restore', { vaultId, trashEntryId, targetFolderId, baseTreeRevision, operationId }),
  importAsset: (vaultId: string, noteId: string, originalName: string, data: number[], baseTreeRevision: number, operationId: string) => call<NodeOperationResult>('asset_import', { request: { vaultId, noteId, originalName, data, baseTreeRevision, operationId } }),
  readDocument: (vaultId: string, documentId: string) => call<DocumentSnapshot>('document_read', { vaultId, documentId }),
  applyDocument: (vaultId: string, documentId: string, updates: number[][], baseRevision: number, operationId: string) => call<DocumentSnapshot>('document_apply', { vaultId, documentId, updates, baseRevision, operationId }),
  saveDocument: (vaultId: string, documentId: string, content: string, baseRevision: number, operationId: string) => call<DocumentSnapshot>('document_save', { vaultId, documentId, content, baseRevision, operationId }),
  trashList: (vaultId: string) => call<TrashEntry[]>('trash_list', { vaultId }),
  mcpConfig: () => call<McpConfig>('mcp_config_get'),
  saveMcpConfig: (request: McpConfigInput) => call<McpConfig>('mcp_config_save', { request }),
  pluginManifestSchema: () => call<Record<string, unknown>>('plugin_manifest_schema'),
  pluginImport: (source: string) => call<InstalledPlugin>('plugin_import', { source }),
  pluginList: () => call<InstalledPlugin[]>('plugin_list'),
  pluginSetEnabled: (pluginId: string, enabled: boolean) => call<InstalledPlugin>('plugin_set_enabled', { pluginId, enabled }),
  pluginRemove: (pluginId: string) => call<void>('plugin_remove', { pluginId }),
  pluginReadResource: (pluginId: string, path: string) => call<number[]>('plugin_read_resource', { pluginId, path }),
  pluginStorageGet: (pluginId: string, key: string) => call<unknown>('plugin_storage_get', { pluginId, key }),
  pluginStorageSet: (pluginId: string, key: string, value: unknown) => call<void>('plugin_storage_set', { pluginId, key, value }),
};

type EventListener<T> = (payload: T) => void;

/**
 * 一个 Rust 事件在这个窗口中的订阅入口。窗口只向 Rust 登记一次监听并且一直保留，界面组件在内存中订阅与退订。
 * 向 Rust 退订与事件派发之间没有先后保证，组件卸载时退订会让正在派发的事件找不到回调，所以窗口存活期间不退订。
 */
class EventSource<T> {
  private readonly listeners = new Set<EventListener<T>>();
  private registration: Promise<unknown> | null = null;
  private readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  subscribe(listener: EventListener<T>): Promise<UnlistenFn> {
    this.listeners.add(listener);
    // 登记失败时错误交给订阅者，下一次订阅重新向 Rust 登记
    const registered = (this.registration ??= listen<T>(this.name, (event) => {
      for (const item of this.listeners) item(event.payload);
    }).catch((error: unknown) => {
      this.registration = null;
      throw error;
    }));
    return registered.then(() => () => {
      this.listeners.delete(listener);
    });
  }
}

const sources = {
  vaultChange: new EventSource<VaultChangeEvent>('vault-tree-changed'),
  vaultError: new EventSource<{ vaultId: string; message: string }>('vault-error'),
  vaultScan: new EventSource<ScanStateEvent>('vault-scan'),
  session: new EventSource<null>('session-changed'),
  sync: new EventSource<SyncState>('vault-sync-changed'),
  presence: new EventSource<PresenceEvent>('vault-presence'),
  plugins: new EventSource<null>('plugins-changed'),
  pluginSync: new EventSource<PluginSyncRequest>('plugin-sync-requested'),
};

export function onVaultChange(listener: (event: VaultChangeEvent) => void): Promise<UnlistenFn> {
  return sources.vaultChange.subscribe(listener);
}

export function onVaultError(listener: (vaultId: string, message: string) => void): Promise<UnlistenFn> {
  return sources.vaultError.subscribe((payload) => listener(payload.vaultId, payload.message));
}

export function onVaultScan(listener: (event: ScanStateEvent) => void): Promise<UnlistenFn> {
  return sources.vaultScan.subscribe(listener);
}

export function onSessionChanged(listener: () => void): Promise<UnlistenFn> {
  return sources.session.subscribe(() => listener());
}

export function onSyncChanged(listener: (state: SyncState) => void): Promise<UnlistenFn> {
  return sources.sync.subscribe(listener);
}

export function onPresence(listener: (event: PresenceEvent) => void): Promise<UnlistenFn> {
  return sources.presence.subscribe(listener);
}

export function onPluginsChanged(listener: () => void): Promise<UnlistenFn> {
  return sources.plugins.subscribe(() => listener());
}

export function onPluginSyncRequested(listener: (request: PluginSyncRequest) => void): Promise<UnlistenFn> {
  return sources.pluginSync.subscribe(listener);
}
