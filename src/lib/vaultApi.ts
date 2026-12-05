import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { AppSettings } from '../settings/model';
import type {
  DocumentSnapshot,
  NodeOperationResult,
  Vault,
  VaultChangeEvent,
  VaultInspection,
  VaultType,
  WorkspaceData,
} from '../types';
import type { WorkspacePreferences } from './workspace';

export const isNativeClient = '__TAURI_INTERNALS__' in window;

export interface NativeWorkspaceSnapshot {
  workspace: WorkspaceData;
  preferences: WorkspacePreferences;
}

export const vaultApi = {
  loadWorkspace: () => invoke<NativeWorkspaceSnapshot>('workspace_load'),
  savePreferences: (preferences: WorkspacePreferences) => invoke<void>('workspace_save_preferences', { preferences }),
  loadSettings: (legacy: string | null) => invoke<AppSettings | null>('settings_load', { legacy }),
  saveSettings: (settings: AppSettings) => invoke<void>('settings_save', { settings }),
  inspectVault: (rootPath: string) => invoke<VaultInspection>('vault_inspect', { rootPath }),
  openVault: (rootPath: string, vaultType: VaultType | null, confirmInitialize: boolean) => invoke<Vault>('vault_open', { rootPath, vaultType, confirmInitialize }),
  createVault: (parentPath: string, name: string, vaultType: VaultType) => invoke<Vault>('vault_create', { parentPath, name, vaultType }),
  setTeam: (vaultId: string) => invoke<Vault>('vault_set_team', { vaultId }),
  closeVault: (vaultId: string) => invoke<void>('vault_close', { vaultId }),
  removeMount: (vaultId: string) => invoke<void>('vault_remove_mount', { vaultId }),
  relocateVault: (vaultId: string, rootPath: string) => invoke<Vault>('vault_relocate', { vaultId, rootPath }),
  rescanVault: (vaultId: string) => invoke<Vault>('vault_rescan', { vaultId }),
  createNote: (vaultId: string, parentId: string | null, name: string, initialContent: string, baseTreeRevision: number, operationId: string) => invoke<NodeOperationResult>('note_create', { request: { vaultId, parentId, name, initialContent, baseTreeRevision, operationId } }),
  createFolder: (vaultId: string, parentId: string | null, name: string, baseTreeRevision: number, operationId: string) => invoke<NodeOperationResult>('folder_create', { vaultId, parentId, name, baseTreeRevision, operationId }),
  renameNode: (vaultId: string, nodeId: string, name: string, baseTreeRevision: number, operationId: string) => invoke<NodeOperationResult>('node_rename', { vaultId, nodeId, name, baseTreeRevision, operationId }),
  moveNode: (vaultId: string, nodeId: string, targetFolderId: string | null, baseTreeRevision: number, operationId: string) => invoke<NodeOperationResult>('node_move', { vaultId, nodeId, targetFolderId, baseTreeRevision, operationId }),
  duplicateNode: (vaultId: string, nodeId: string, baseTreeRevision: number, operationId: string) => invoke<NodeOperationResult>('node_duplicate', { vaultId, nodeId, baseTreeRevision, operationId }),
  deleteNode: (vaultId: string, nodeId: string, baseTreeRevision: number, operationId: string) => invoke<NodeOperationResult>('node_delete', { vaultId, nodeId, baseTreeRevision, operationId }),
  restoreTrash: (vaultId: string, trashEntryId: string, targetFolderId: string | null, baseTreeRevision: number, operationId: string) => invoke<NodeOperationResult>('trash_restore', { vaultId, trashEntryId, targetFolderId, baseTreeRevision, operationId }),
  importAsset: (vaultId: string, noteId: string, originalName: string, data: number[], baseTreeRevision: number, operationId: string) => invoke<NodeOperationResult>('asset_import', { request: { vaultId, noteId, originalName, data, baseTreeRevision, operationId } }),
  readDocument: (vaultId: string, documentId: string) => invoke<DocumentSnapshot>('document_read', { vaultId, documentId }),
  saveDocument: (vaultId: string, documentId: string, content: string, baseRevision: number, operationId: string) => invoke<DocumentSnapshot>('document_save', { vaultId, documentId, content, baseRevision, operationId }),
  migrateLegacyVault: (parentPath: string, legacy: { id: string; name: string; type: VaultType; documents: { id: string; name: string; path: string[]; content: string }[] }) => invoke<Vault>('legacy_vault_migrate', { parentPath, legacy }),
};

export function onVaultChange(listener: (event: VaultChangeEvent) => void) {
  return listen<VaultChangeEvent>('vault-tree-changed', (event) => listener(event.payload));
}

export function onVaultError(listener: (vaultId: string, message: string) => void) {
  return listen<{ vaultId: string; message: string }>('vault-error', (event) => listener(event.payload.vaultId, event.payload.message));
}
