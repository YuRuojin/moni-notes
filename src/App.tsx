import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Cursor, Input, NoData, notificationOpen } from 'animal-island-ui';
import { AppTooltip as Tooltip } from './components/AppTooltip';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import { FileText, Folder, FolderOpen, FolderPlus, Leaf, PanelRight, Plus, Search, Settings, Trash2 } from 'lucide-react';
import dayjs from 'dayjs';
import { open as selectDirectory } from '@tauri-apps/plugin-dialog';
import { openPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { readImage as readNativeImage, readText as readNativeClipboard, writeText as writeNativeClipboard } from '@tauri-apps/plugin-clipboard-manager';
import { AnimatedSelect } from './components/AnimatedSelect';
import { AppDialog } from './components/AppDialog';
import { ContextMenuProvider } from './components/ContextMenu';
import { FileTree, type TreeAction } from './components/FileTree';
import { QuickRail } from './components/QuickRail';
import { SearchResults } from './components/SearchResults';
import { SettingsView } from './components/SettingsView';
import { WorkspaceDocument } from './components/WorkspaceDocument';
import { WindowControls } from './components/WindowControls';
import { commandBus, primaryBinding, type CommandContext, type CommandId } from './commands/registry';
import { installShortcutDispatcher } from './commands/shortcuts';
import { flushDocument, flushVaultDocuments, openDocument, readDocument, readLegacyDocument, refreshDocumentFromNative } from './lib/documentStore';
import { markdownWorker } from './lib/markdownWorker';
import { isNativeClient, onVaultChange, onVaultError, vaultApi } from './lib/vaultApi';
import { defaultSettings, loadSettings, normalizeSettings, saveSettings, SETTINGS_KEY, type AppSettings } from './settings/model';
import { applyTheme, getThemeRegistryVersion, subscribeThemeRegistry } from './themes';
import {
  applyVaultEvent,
  containsNode,
  createFolder,
  createNote,
  createVault,
  defaultPreferences,
  findLocation,
  getAncestorIds,
  getNameError,
  getNodeLocation,
  insertNode,
  listNotes,
  loadPreferences,
  loadWorkspace,
  normalizePreferences,
  PREFERENCES_KEY,
  removeNode,
  replaceVault,
  savePreferences,
  saveWorkspace,
  updateNode,
  WORKSPACE_KEY,
  type WorkspacePreferences,
} from './lib/workspace';
import type { NodeLocation, NodeOperationResult, NoteNode, SearchResult, TreeNode, Vault, VaultInspection, WorkspaceData } from './types';
import type { MarkdownEditorHandle } from './editor/MarkdownEditor';

interface DialogState {
  type: 'create-note' | 'create-folder' | 'rename' | 'delete' | 'create-vault' | 'trash' | 'open-vault' | 'move';
  vaultId?: string;
  nodeId?: string;
}

const dialogTitles: Record<DialogState['type'], string> = {
  'create-note': '新建笔记',
  'create-folder': '新建目录',
  rename: '重命名',
  delete: '移入回收站',
  'create-vault': '新建仓库',
  trash: '回收站',
  'open-vault': '打开本地文件夹',
  move: '移动到目录',
};

const emptyWorkspace: WorkspaceData = { version: 2, vaults: [], trash: [] };

function targetParentId(location: NodeLocation | null) {
  if (!location) return null;
  return location.node.kind === 'folder' ? location.node.id : location.parent?.id ?? null;
}

function uniqueCopyName(siblings: TreeNode[], sourceName: string) {
  const base = `${sourceName} 副本`;
  if (!getNameError(base, siblings)) return base;
  let index = 2;
  while (getNameError(`${base} ${index}`, siblings)) index += 1;
  return `${base} ${index}`;
}

async function cloneNode(node: TreeNode): Promise<TreeNode> {
  const now = new Date().toISOString();
  if (node.kind === 'note') {
    return { ...node, id: crypto.randomUUID(), path: '', initialContent: await readDocument(node), revision: 0, createdAt: now, updatedAt: now };
  }
  if (node.kind === 'asset') return { ...node, id: crypto.randomUUID(), path: '', revision: 0, createdAt: now, updatedAt: now };
  const children: TreeNode[] = [];
  for (const child of node.children) children.push(await cloneNode(child));
  return { ...node, id: crypto.randomUUID(), path: '', children, revision: 0, createdAt: now, updatedAt: now };
}

function setClonePath(node: TreeNode, parentPath: string) {
  const fileName = node.kind === 'note' ? `${node.name}.md` : node.name;
  node.path = parentPath ? `${parentPath}/${fileName}` : fileName;
  if (node.kind === 'folder') node.children.forEach((child) => setClonePath(child, node.path));
}

function showNotice(message: string) {
  notificationOpen({ message, type: 'info', position: 'bottomRight', duration: 4 });
}

function showError(error: unknown) {
  notificationOpen({ message: error instanceof Error ? error.message : String(error), type: 'error', position: 'bottomRight', duration: 7 });
}

function collectExpandedIds(workspace: WorkspaceData, includeFolders: boolean) {
  const ids: string[] = [];
  function visit(nodes: TreeNode[]) {
    for (const node of nodes) {
      if (node.kind === 'folder') {
        if (includeFolders) ids.push(node.id);
        visit(node.children);
      }
    }
  }
  workspace.vaults.forEach((vault) => {
    ids.push(`vault:${vault.id}`);
    visit(vault.nodes);
  });
  return ids;
}

function listFolders(nodes: TreeNode[]): { id: string; path: string; excluded: boolean }[] {
  return nodes.flatMap((node): { id: string; path: string; excluded: boolean }[] => {
    if (node.kind !== 'folder') return [];
    return [{ id: node.id, path: node.path, excluded: false }, ...listFolders(node.children)];
  });
}

function absolutePath(vault: Vault, node?: TreeNode) {
  if (!node) return vault.rootPath;
  return `${vault.rootPath.replace(/[\\/]+$/, '')}/${node.path}`;
}

function resolveAsset(vault: Vault, note: NoteNode, source: string) {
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

async function copyText(text: string) {
  if (isNativeClient) await writeNativeClipboard(text);
  else await navigator.clipboard.writeText(text);
}

async function clipboardText() {
  return isNativeClient ? readNativeClipboard() : navigator.clipboard.readText();
}

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceData>(() => isNativeClient ? structuredClone(emptyWorkspace) : loadWorkspace());
  const [preferences, setPreferences] = useState<WorkspacePreferences>(() => isNativeClient ? defaultPreferences(emptyWorkspace) : loadPreferences(workspace));
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [workspaceReady, setWorkspaceReady] = useState(!isNativeClient);
  const [settingsReady, setSettingsReady] = useState(!isNativeClient);
  const [lastVaultId, setLastVaultId] = useState('');
  const [query, setQuery] = useState('');
  const [searchScope, setSearchScope] = useState('current');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogName, setDialogName] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [dialogBusy, setDialogBusy] = useState(false);
  const [vaultParentPath, setVaultParentPath] = useState('');
  const [pendingInspection, setPendingInspection] = useState<VaultInspection | null>(null);
  const [moveTargetFolderId, setMoveTargetFolderId] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [legacyWorkspace, setLegacyWorkspace] = useState<WorkspaceData | null>(null);
  const [migratedLegacyIds, setMigratedLegacyIds] = useState<string[]>([]);
  const [legacyBusy, setLegacyBusy] = useState('');
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const editorRef = useRef<MarkdownEditorHandle>(null);
  const workspaceRef = useRef(workspace);
  const preferencesRef = useRef(preferences);
  const deletingOperations = useRef(new Set<string>());
  const themeRegistryVersion = useSyncExternalStore(subscribeThemeRegistry, getThemeRegistryVersion);
  workspaceRef.current = workspace;
  preferencesRef.current = preferences;

  const expandedIds = useMemo(() => new Set(preferences.expandedIds), [preferences.expandedIds]);
  const selectedLocation = findLocation(workspace, preferences.selectedId);
  const openLocation = findLocation(workspace, preferences.openDocumentId);
  const selectedNote = openLocation?.node.kind === 'note' ? openLocation.node : null;
  const currentVault = workspace.vaults.find((vault) => vault.id === preferences.selectedVaultId)
    ?? openLocation?.vault
    ?? workspace.vaults.find((vault) => vault.id === lastVaultId)
    ?? workspace.vaults[0]
    ?? null;
  const dark = settings.appearance.theme === 'dark' || (settings.appearance.theme === 'system' && systemDark);
  const reducedMotion = settings.appearance.lowPowerMode || settings.appearance.motion === 'reduced'
    ? 'always'
    : settings.appearance.motion === 'full' ? 'never' : 'user';
  const systemReducedMotion = useReducedMotion();
  const panelMotionDisabled = reducedMotion === 'always' || (reducedMotion === 'user' && systemReducedMotion === true);

  useEffect(() => {
    if (!isNativeClient) return;
    let active = true;
    void Promise.all([vaultApi.loadWorkspace(), vaultApi.loadSettings(localStorage.getItem(SETTINGS_KEY))]).then(([snapshot, storedSettings]) => {
      if (!active) return;
      setWorkspace(snapshot.workspace);
      setPreferences(normalizePreferences(snapshot.preferences, snapshot.workspace));
      setSettings(storedSettings ? normalizeSettings(storedSettings) : structuredClone(defaultSettings));
      setWorkspaceReady(true);
      setSettingsReady(true);
      if (localStorage.getItem(WORKSPACE_KEY)) {
        setLegacyWorkspace(loadWorkspace());
      }
    }).catch(showError);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!isNativeClient) saveWorkspace(workspace);
  }, [workspace]);
  useEffect(() => {
    if (!workspaceReady) return;
    if (isNativeClient) void vaultApi.savePreferences(preferences).catch(showError);
    else savePreferences(preferences);
  }, [preferences, workspaceReady]);
  useEffect(() => {
    if (!settingsReady) return;
    if (isNativeClient) void vaultApi.saveSettings(settings).catch(showError);
    else saveSettings(settings);
  }, [settings, settingsReady]);
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystemDark(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    applyTheme(settings.appearance.accent, dark ? 'dark' : 'light');
  }, [dark, settings.appearance.accent, themeRegistryVersion]);
  useEffect(() => {
    document.documentElement.dataset.density = settings.appearance.density;
    document.documentElement.dataset.pattern = settings.appearance.backgroundPattern && !settings.appearance.lowPowerMode ? 'on' : 'off';
  }, [settings.appearance.density, settings.appearance.backgroundPattern, settings.appearance.lowPowerMode]);
  useEffect(() => installShortcutDispatcher(settings), [settings]);

  useEffect(() => {
    if (!isNativeClient) return;
    let active = true;
    let removeChange: (() => void) | undefined;
    let removeError: (() => void) | undefined;
    void onVaultChange((event) => {
      setWorkspace((current) => applyVaultEvent(current, event));
      const openId = preferencesRef.current.openDocumentId;
      for (const change of event.changes) {
        if (change.node?.id === openId && change.node.kind === 'note') void refreshDocumentFromNative(change.node, event.operationId);
        if (change.kind === 'remove' && change.nodeId === openId && !deletingOperations.current.has(event.operationId)) {
          setPreferences((current) => ({ ...current, openDocumentId: null }));
          showError('当前笔记已被外部删除或移动。未保存状态仍保留在本地文档会话存储中。');
        }
      }
    }).then((unlisten) => {
      if (active) removeChange = unlisten;
      else unlisten();
    });
    void onVaultError((_vaultId, message) => showError(message)).then((unlisten) => {
      if (active) removeError = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      removeChange?.();
      removeError?.();
    };
  }, []);

  useEffect(() => {
    commandBus.setRuntime({
      execute: executeCommand,
      canExecute,
      isVisible,
      activateTarget,
      reportError: showError,
    });
  });

  useEffect(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    let active = true;
    setSearching(true);
    const vaults = searchScope === 'all' ? workspace.vaults.filter((vault) => vault.mounted) : workspace.vaults.filter((vault) => vault.id === currentVault?.id && vault.mounted);
    void Promise.all(vaults.flatMap((vault) => listNotes(vault.nodes).map(async (note): Promise<SearchResult | null> => {
      const content = await readDocument(note);
      const location = getNodeLocation(vault, note.id);
      const path = location?.path.join(' / ') ?? note.name;
      const contentIndex = content.toLocaleLowerCase().indexOf(normalized);
      if (contentIndex < 0 && !path.toLocaleLowerCase().includes(normalized)) return null;
      const snippet = contentIndex >= 0
        ? content.slice(Math.max(0, contentIndex - 32), contentIndex + normalized.length + 72).replace(/\s+/g, ' ').trim()
        : '标题或路径包含当前关键词。';
      return { note, vault, path, snippet };
    }))).then((results) => {
      if (!active) return;
      setSearchResults(results.filter((result): result is SearchResult => result !== null));
      setSearching(false);
    }).catch(showError);
    return () => { active = false; };
  }, [query, searchScope, workspace, currentVault?.id]);

  const selectNode = useCallback((vaultId: string, nodeId: string) => {
    const vault = workspaceRef.current.vaults.find((item) => item.id === vaultId);
    if (!vault) throw new Error('找不到目标 Vault。');
    const location = getNodeLocation(vault, nodeId);
    if (!location) throw new Error('找不到目标文件。');
    const ancestors = getAncestorIds(vault, nodeId);
    setLastVaultId(vaultId);
    setPreferences((current) => ({
      ...current,
      selectedId: nodeId,
      selectedVaultId: vaultId,
      openDocumentId: location.node.kind === 'note' ? nodeId : location.node.kind === 'asset' ? null : current.openDocumentId,
      expandedIds: [...new Set([...current.expandedIds, `vault:${vault.id}`, ...ancestors])],
    }));
  }, []);

  function activateRow(vaultId: string | null, rowId: string) {
    setPreferences((current) => ({ ...current, selectedId: rowId, selectedVaultId: vaultId }));
    if (vaultId) setLastVaultId(vaultId);
  }

  function activateTarget(context: CommandContext) {
    if (!context.vaultId) return;
    activateRow(context.vaultId, context.nodeId ?? `vault:${context.vaultId}`);
  }

  function openWikiLink(target: string) {
    const vault = openLocation?.vault ?? currentVault;
    if (!vault) return;
    const note = listNotes(vault.nodes).find((item) => item.name === target);
    if (note) selectNode(vault.id, note.id);
    else {
      setDialog({ type: 'create-note', vaultId: vault.id });
      setDialogName(target);
      setDialogError('');
    }
  }

  function toggleExpanded(id: string) {
    setPreferences((current) => ({
      ...current,
      expandedIds: current.expandedIds.includes(id) ? current.expandedIds.filter((item) => item !== id) : [...current.expandedIds, id],
    }));
  }

  function openDialog(type: DialogState['type'], vaultId?: string, nodeId?: string, initialName = '') {
    const vault = workspace.vaults.find((item) => item.id === vaultId);
    const node = vault && nodeId ? getNodeLocation(vault, nodeId)?.node : null;
    setDialog({ type, vaultId, nodeId });
    setDialogName(type === 'rename' && node ? node.name : initialName);
    setDialogError('');
    setMoveTargetFolderId(vault?.nodes[0]?.kind === 'folder' ? vault.nodes[0].id : '');
    if (vaultId) setLastVaultId(vaultId);
  }

  function mountVault(vault: Vault) {
    setWorkspace((current) => ({
      ...current,
      vaults: [...current.vaults.filter((item) => item.id !== vault.id), vault],
    }));
    setPreferences((current) => ({
      ...current,
      selectedId: `vault:${vault.id}`,
      selectedVaultId: vault.id,
      openDocumentId: null,
      expandedIds: [...new Set([...current.expandedIds, `vault:${vault.id}`])],
    }));
    setLastVaultId(vault.id);
    setDialog(null);
    setPendingInspection(null);
    showNotice(`已打开「${vault.name}」。`);
  }

  async function openLocalVault() {
    const selected = await selectDirectory({ directory: true, multiple: false, title: '选择包含笔记的文件夹' });
    if (!selected || typeof selected !== 'string') return;
    const inspection = await vaultApi.inspectVault(selected);
    if (inspection.state === 'invalid') throw new Error(inspection.message ?? 'Vault 元数据无效。');
    if (inspection.state === 'new') {
      setPendingInspection(inspection);
      setDialog({ type: 'open-vault' });
      setDialogError('');
      return;
    }
    mountVault(await vaultApi.openVault(inspection.rootPath, inspection.type, false));
  }

  function applyResult(result: NodeOperationResult, restoreTrashId?: string) {
    setWorkspace((current) => {
      let next = applyVaultEvent(current, result);
      if (result.trashEntry && !next.trash.some((entry) => entry.id === result.trashEntry?.id)) next = { ...next, trash: [...next.trash, result.trashEntry] };
      if (restoreTrashId) next = { ...next, trash: next.trash.filter((entry) => entry.id !== restoreTrashId) };
      return next;
    });
  }

  async function copyNode(vaultId: string, nodeId: string) {
    const vault = workspace.vaults.find((item) => item.id === vaultId);
    const location = vault ? getNodeLocation(vault, nodeId) : null;
    if (!vault || !location) throw new Error('找不到要复制的内容。');
    if (isNativeClient) {
      if (location.node.kind === 'note') await flushDocument(nodeId);
      if (location.node.kind === 'folder') await flushVaultDocuments(vaultId);
      const result = await vaultApi.duplicateNode(vaultId, nodeId, vault.treeRevision, crypto.randomUUID());
      applyResult(result);
      if (result.selectedId) {
        setPreferences((current) => ({ ...current, selectedId: result.selectedId, selectedVaultId: vaultId, openDocumentId: location.node.kind === 'note' ? result.selectedId : current.openDocumentId }));
      }
      showNotice(`已创建「${location.node.name}」的副本。`);
      return;
    }
    const clone = await cloneNode(location.node);
    const latestLocation = getNodeLocation(vault, nodeId);
    const siblings = latestLocation?.parent?.children ?? vault.nodes;
    clone.name = uniqueCopyName(siblings, clone.name);
    setClonePath(clone, latestLocation?.parent?.path ?? '');
    setWorkspace((current) => replaceVault(current, vaultId, insertNode(vault.nodes, latestLocation?.parent?.id ?? null, clone)));
    if (clone.kind !== 'folder') {
      setPreferences((current) => ({ ...current, selectedId: clone.id, selectedVaultId: vaultId, openDocumentId: clone.kind === 'note' ? clone.id : null }));
    }
    showNotice(`已创建「${clone.name}」。`);
  }

  async function deleteNode(vault: Vault, node: TreeNode, location: NodeLocation) {
    if (isNativeClient) {
      if (node.kind === 'note') await flushDocument(node.id);
      if (node.kind === 'folder') await flushVaultDocuments(vault.id);
      const operationId = crypto.randomUUID();
      deletingOperations.current.add(operationId);
      try {
        const result = await vaultApi.deleteNode(vault.id, node.id, vault.treeRevision, operationId);
        applyResult(result);
      } finally {
        deletingOperations.current.delete(operationId);
      }
    } else {
      const result = removeNode(vault.nodes, node.id);
      setWorkspace((current) => ({
        ...current,
        vaults: current.vaults.map((item) => item.id === vault.id ? { ...item, nodes: result.nodes } : item),
        trash: [...current.trash, {
          id: crypto.randomUUID(), vaultId: vault.id, originalPath: location.path.join(' / '), deletedAt: new Date().toISOString(), node: result.removed, storagePath: '',
        }],
      }));
    }
    if (preferences.openDocumentId && containsNode(node, preferences.openDocumentId)) {
      setPreferences((current) => ({ ...current, openDocumentId: null }));
    }
    setDialog(null);
    showNotice(`「${node.name}」已移入回收站。`);
  }

  async function updateLinksAfterRename(vault: Vault, oldName: string, newName: string) {
    const notes = listNotes(vault.nodes);
    const documents = await Promise.all(notes.map(async (note) => {
      const session = await openDocument(note);
      return { note, noteId: note.id, source: session.text.toString() };
    }));
    const results = await markdownWorker.renameWikiLinks(documents, oldName, newName);
    let updated = 0;
    for (const result of results) {
      if (result.edits.length === 0) continue;
      const document = documents.find((item) => item.noteId === result.noteId);
      if (!document) throw new Error('链接更新找不到目标文档。');
      await flushDocument(document.noteId);
      const session = await openDocument(document.note);
      if (session.text.toString() !== document.source) throw new Error(`「${document.note.name}」在重命名期间发生变化，链接更新已中止。`);
      session.doc.transact(() => {
        [...result.edits].sort((left, right) => right.from - left.from).forEach((edit) => {
          session.text.delete(edit.from, edit.to - edit.from);
          session.text.insert(edit.from, edit.insert);
        });
      });
      await flushDocument(document.noteId);
      updated += result.edits.length;
    }
    if (updated > 0) showNotice(`名称已更新，同时修改了 ${updated} 处内部链接。`);
  }

  async function submitDialog() {
    if (!dialog || ['trash', 'delete'].includes(dialog.type)) return;
    const name = dialogName.trim();
    setDialogBusy(true);
    setDialogError('');
    try {
      if (dialog.type === 'open-vault') {
        if (!pendingInspection) throw new Error('缺少待打开目录。');
        mountVault(await vaultApi.openVault(pendingInspection.rootPath, 'personal', true));
        return;
      }
      if (dialog.type === 'create-vault') {
        if (!name) throw new Error('请输入仓库名称。');
        if (isNativeClient) {
          if (!vaultParentPath) throw new Error('请选择仓库的父目录。');
          mountVault(await vaultApi.createVault(vaultParentPath, name, 'personal'));
        } else {
          const vault = createVault(name, 'personal');
          setWorkspace({ ...workspace, vaults: [...workspace.vaults, vault] });
          setPreferences((current) => ({ ...current, selectedId: `vault:${vault.id}`, selectedVaultId: vault.id, openDocumentId: null, expandedIds: [...current.expandedIds, `vault:${vault.id}`] }));
          setDialog(null);
        }
        return;
      }
      const vault = workspace.vaults.find((item) => item.id === dialog.vaultId);
      if (!vault) throw new Error('找不到目标 Vault。');
      if (dialog.type === 'move' && dialog.nodeId) {
        const result = isNativeClient
          ? await vaultApi.moveNode(vault.id, dialog.nodeId, moveTargetFolderId || null, vault.treeRevision, crypto.randomUUID())
          : null;
        if (result) applyResult(result);
        else {
          const source = getNodeLocation(vault, dialog.nodeId);
          if (!source) throw new Error('找不到要移动的内容。');
          const removed = removeNode(vault.nodes, dialog.nodeId);
          setWorkspace(replaceVault(workspace, vault.id, insertNode(removed.nodes, moveTargetFolderId || null, source.node)));
        }
        setDialog(null);
        return;
      }
      const selected = getNodeLocation(vault, preferences.selectedId ?? '');
      const defaultParent = dialog.type === 'create-note' && settings.files.newNoteLocation === 'root' ? null : selected?.vault.id === vault.id ? targetParentId(selected) : null;
      const parentId = dialog.nodeId ?? defaultParent;
      const parent = parentId ? getNodeLocation(vault, parentId)?.node : null;
      const siblings = parent?.kind === 'folder' ? parent.children : vault.nodes;
      if (dialog.type !== 'rename') {
        const error = getNameError(name, siblings);
        if (error) throw new Error(error);
      }
      if (dialog.type === 'rename' && dialog.nodeId) {
        const location = getNodeLocation(vault, dialog.nodeId);
        if (!location) throw new Error('找不到要重命名的内容。');
        const error = getNameError(name, siblings, location.node.id);
        if (error) throw new Error(error);
        const oldName = location.node.name;
        if (isNativeClient) {
          applyResult(await vaultApi.renameNode(vault.id, location.node.id, name, vault.treeRevision, crypto.randomUUID()));
        } else {
          setWorkspace(replaceVault(workspace, vault.id, updateNode(vault.nodes, location.node.id, (node) => ({ ...node, name, updatedAt: new Date().toISOString() }))));
        }
        setDialog(null);
        if (location.node.kind === 'note' && settings.files.updateLinksOnRename && oldName !== name) await updateLinksAfterRename(vault, oldName, name);
        return;
      }
      if (dialog.type === 'create-note') {
        if (isNativeClient) {
          const result = await vaultApi.createNote(vault.id, parentId, name, `# ${name}\n\n开始记录这一刻的想法……\n`, vault.treeRevision, crypto.randomUUID());
          applyResult(result);
          if (result.selectedId) setPreferences((current) => ({ ...current, selectedId: result.selectedId, selectedVaultId: vault.id, openDocumentId: result.selectedId }));
        } else {
          const note = createNote(name, `# ${name}\n\n开始记录这一刻的想法……\n`, vault.id, parent?.path ?? '');
          setWorkspace(replaceVault(workspace, vault.id, insertNode(vault.nodes, parentId, note)));
          setPreferences((current) => ({ ...current, selectedId: note.id, selectedVaultId: vault.id, openDocumentId: note.id }));
        }
      } else if (dialog.type === 'create-folder') {
        if (isNativeClient) {
          const result = await vaultApi.createFolder(vault.id, parentId, name, vault.treeRevision, crypto.randomUUID());
          applyResult(result);
          if (result.selectedId) setPreferences((current) => ({ ...current, selectedId: result.selectedId, selectedVaultId: vault.id, expandedIds: [...new Set([...current.expandedIds, result.selectedId as string])] }));
        } else {
          const folder = createFolder(name, vault.id, parent?.path ?? '');
          setWorkspace(replaceVault(workspace, vault.id, insertNode(vault.nodes, parentId, folder)));
          setPreferences((current) => ({ ...current, expandedIds: [...new Set([...current.expandedIds, folder.id])] }));
        }
      }
      setDialog(null);
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : String(error));
    } finally {
      setDialogBusy(false);
    }
  }

  async function restoreTrash(entryId: string) {
    const entry = workspace.trash.find((item) => item.id === entryId);
    const vault = workspace.vaults.find((item) => item.id === entry?.vaultId);
    if (!entry || !vault) throw new Error('找不到要恢复的内容。');
    if (isNativeClient) {
      const result = await vaultApi.restoreTrash(vault.id, entryId, null, vault.treeRevision, crypto.randomUUID());
      applyResult(result, entryId);
    } else {
      const error = getNameError(entry.node.name, vault.nodes);
      if (error) throw new Error(error);
      setWorkspace({
        ...workspace,
        vaults: workspace.vaults.map((item) => item.id === vault.id ? { ...item, nodes: insertNode(item.nodes, null, entry.node) } : item),
        trash: workspace.trash.filter((item) => item.id !== entryId),
      });
    }
    if (entry.node.kind === 'note') setPreferences((current) => ({ ...current, selectedId: entry.node.id, selectedVaultId: vault.id, openDocumentId: entry.node.id }));
    showNotice(`已恢复「${entry.node.name}」。`);
  }

  function revealInTree(vaultId: string, noteId: string) {
    setQuery('');
    selectNode(vaultId, noteId);
    setPreferences((current) => ({ ...current, sidebarVisible: true }));
  }

  function targetLocation(context: CommandContext) {
    const vaultId = context.vaultId ?? preferences.selectedVaultId;
    const nodeId = context.nodeId ?? context.noteId ?? preferences.selectedId;
    const vault = workspace.vaults.find((item) => item.id === vaultId);
    return vault && nodeId ? getNodeLocation(vault, nodeId) : null;
  }

  function contextVault(context: CommandContext) {
    return workspace.vaults.find((vault) => vault.id === (context.vaultId ?? preferences.selectedVaultId)) ?? null;
  }

  function canExecute(commandId: CommandId, context: CommandContext): boolean {
    if (commandId === 'workspace.openVault') return isNativeClient;
    if (commandId === 'vault.create') return true;
    if (commandId === 'settings.open' || commandId === 'sidebar.files.toggle' || commandId === 'search.focus' || commandId === 'contextMenu.open' || commandId === 'tree.expandAll' || commandId === 'tree.collapseAll') return true;
    if (commandId.startsWith('shortcut.')) return true;
    if (commandId === 'note.save') return Boolean(preferences.openDocumentId);
    if (commandId === 'note.create' || commandId === 'folder.create') return Boolean(contextVault(context)?.mounted);
    if (commandId.startsWith('editor.')) {
      const editor = editorRef.current;
      if (!editor) return false;
      if (commandId === 'editor.undo') return editor.canUndo();
      if (commandId === 'editor.redo') return editor.canRedo();
      if (commandId === 'editor.cut' || commandId === 'editor.copy') return editor.hasSelection();
      return true;
    }
    if (commandId.startsWith('input.')) {
      if (!context.input) return false;
      if (commandId === 'input.cut' || commandId === 'input.copy') return (context.input.selectionEnd ?? 0) > (context.input.selectionStart ?? 0);
      return true;
    }
    if (commandId === 'outline.jump') return context.position !== undefined && Boolean(editorRef.current);
    if (commandId === 'outline.copyText') return Boolean(context.text);
    if (commandId === 'outline.copyLink') return Boolean(context.text && selectedNote);
    if (commandId === 'link.open' || commandId === 'link.copyTarget') return Boolean(context.linkTarget);
    if (commandId === 'link.copyMarkdown') return Boolean(context.markdown || context.linkTarget);
    if (commandId === 'link.reveal') return Boolean(context.noteId || context.linkTarget);
    const vault = contextVault(context);
    if (commandId === 'vault.close') return Boolean(vault?.mounted);
    if (commandId === 'vault.reopen') return Boolean(vault && !vault.mounted);
    if (commandId === 'vault.rescan') return Boolean(vault?.mounted);
    if (commandId === 'vault.reveal') return Boolean(vault && isNativeClient);
    if (commandId === 'vault.relocate') return Boolean(vault && isNativeClient);
    if (commandId === 'vault.removeMount') return Boolean(vault && !vault.mounted);
    if (commandId === 'vault.settings') return Boolean(vault);
    if (commandId === 'tree.open') return Boolean(preferences.selectedId);
    const location = targetLocation(context);
    if (!location || !location.vault.mounted) return false;
    if (commandId === 'node.reveal') return isNativeClient;
    return ['node.open', 'node.rename', 'node.duplicate', 'node.delete', 'node.move', 'node.copyPath'].includes(commandId);
  }

  function isVisible(commandId: CommandId, context: CommandContext): boolean {
    if (commandId === 'workspace.openVault' || commandId === 'node.reveal' || commandId === 'vault.reveal') return isNativeClient;
    if (commandId === 'vault.reopen') return Boolean(contextVault(context) && !contextVault(context)?.mounted);
    if (commandId === 'vault.relocate') return contextVault(context)?.availability === 'missing';
    if (commandId === 'vault.removeMount') return Boolean(contextVault(context) && !contextVault(context)?.mounted);
    if (commandId === 'link.reveal') return Boolean(context.noteId || context.linkKind === 'wiki');
    return true;
  }

  async function executeCommand(commandId: CommandId, context: CommandContext) {
    if (commandId === 'workspace.openVault') return openLocalVault();
    if (commandId === 'vault.create') return openDialog('create-vault');
    if (commandId === 'settings.open') return setSettingsOpen(true);
    if (commandId === 'search.focus') {
      setPreferences((current) => ({ ...current, sidebarVisible: true }));
      requestAnimationFrame(() => document.getElementById('global-note-search')?.focus());
      return;
    }
    if (commandId === 'sidebar.files.toggle') return setPreferences((current) => ({ ...current, sidebarVisible: !current.sidebarVisible }));
    if (commandId === 'note.save') {
      if (preferences.openDocumentId) await flushDocument(preferences.openDocumentId);
      return;
    }
    if (commandId === 'note.create' || commandId === 'folder.create') {
      const vault = contextVault(context);
      if (!vault) throw new Error('请先选择仓库。');
      const location = targetLocation(context);
      const parentId = location?.node.kind === 'folder' ? location.node.id : location?.parent?.id ?? undefined;
      return openDialog(commandId === 'note.create' ? 'create-note' : 'create-folder', vault.id, parentId);
    }
    if (commandId.startsWith('editor.')) {
      const editor = editorRef.current;
      if (!editor) throw new Error('编辑器尚未准备好。');
      if (commandId === 'editor.undo') return editor.undo();
      if (commandId === 'editor.redo') return editor.redo();
      if (commandId === 'editor.bold') return editor.execute('bold');
      if (commandId === 'editor.italic') return editor.execute('italic');
      if (commandId === 'editor.link') return editor.execute('link');
      if (commandId === 'editor.copy') return copyText(editor.selectedText());
      if (commandId === 'editor.cut') {
        await copyText(editor.selectedText());
        return editor.deleteSelection();
      }
      if (commandId === 'editor.paste') {
        let text = '';
        try {
          text = await clipboardText();
        } catch (error) {
          if (!isNativeClient) throw error;
        }
        if (text) return editor.replaceSelection(text);
        if (isNativeClient) return pasteClipboardImage();
        return;
      }
      if (commandId === 'editor.selectAll') return editor.selectAll();
    }
    if (commandId.startsWith('input.')) {
      const input = context.input;
      if (!input) throw new Error('输入框目标不存在。');
      const start = input.selectionStart ?? 0;
      const end = input.selectionEnd ?? start;
      if (commandId === 'input.copy') return copyText(input.value.slice(start, end));
      if (commandId === 'input.cut') {
        await copyText(input.value.slice(start, end));
        input.setRangeText('', start, end, 'end');
      } else if (commandId === 'input.paste') {
        input.setRangeText(await clipboardText(), start, end, 'end');
      } else if (commandId === 'input.selectAll') {
        input.select();
        input.focus();
        return;
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      return;
    }
    if (commandId === 'contextMenu.open') {
      window.dispatchEvent(new CustomEvent('moni:context-menu', { detail: { ...context, element: context.element ?? document.activeElement } }));
      return;
    }
    if (commandId.startsWith('shortcut.')) {
      window.dispatchEvent(new CustomEvent('moni:shortcut-command', { detail: { commandId, targetCommandId: context.commandId } }));
      return;
    }
    if (commandId === 'outline.jump') {
      if (context.position !== undefined) editorRef.current?.reveal(context.position);
      return;
    }
    if (commandId === 'outline.copyText') return copyText(context.text ?? '');
    if (commandId === 'outline.copyLink') return copyText(`[[${selectedNote?.name}#${context.text ?? ''}]]`);
    if (commandId === 'link.copyTarget') return copyText(context.linkTarget ?? '');
    if (commandId === 'link.copyMarkdown') return copyText(context.markdown ?? `[${context.text ?? context.linkTarget}](${context.linkTarget})`);
    if (commandId === 'link.open') {
      if (context.linkKind === 'wiki') return openWikiLink(context.linkTarget ?? '');
      if (context.linkKind === 'asset') {
        const currentVault = openLocation?.vault;
        const currentNote = selectedNote;
        const asset = currentVault && currentNote ? resolveAsset(currentVault, currentNote, context.linkTarget ?? '') : null;
        if (!currentVault || !currentNote || !asset) throw new Error('附件目标不存在。');
        return openPath(absolutePath(currentVault, asset));
      }
      if (isNativeClient) await openUrl(context.linkTarget ?? '');
      else window.open(context.linkTarget, '_blank', 'noopener,noreferrer');
      return;
    }
    if (commandId === 'link.reveal') {
      const vault = contextVault(context) ?? openLocation?.vault;
      let targetId = context.noteId;
      if (context.linkKind === 'asset' && vault && selectedNote) targetId = resolveAsset(vault, selectedNote, context.linkTarget ?? '')?.id;
      else if (!targetId && vault && context.linkTarget) targetId = listNotes(vault.nodes).find((note) => note.name === context.linkTarget)?.id;
      if (vault && targetId) return revealInTree(vault.id, targetId);
      throw new Error('链接目标不存在或当前不可见。');
    }
    const vault = contextVault(context);
    if (commandId === 'vault.reopen' && vault) return mountVault(await vaultApi.openVault(vault.rootPath, vault.type, false));
    if (commandId === 'vault.rescan' && vault) {
      const scanned = await vaultApi.rescanVault(vault.id);
      setWorkspace((current) => ({ ...current, vaults: current.vaults.map((item) => item.id === scanned.id ? scanned : item) }));
      showNotice(`已重新扫描「${scanned.name}」。`);
      return;
    }
    if (commandId === 'vault.reveal' && vault) return revealItemInDir(vault.rootPath);
    if (commandId === 'vault.settings') return setSettingsOpen(true);
    if (commandId === 'vault.close' && vault) {
      await flushVaultDocuments(vault.id);
      await vaultApi.closeVault(vault.id);
      setWorkspace((current) => ({ ...current, vaults: current.vaults.map((item) => item.id === vault.id ? { ...item, mounted: false } : item) }));
      if (openLocation?.vault.id === vault.id) setPreferences((current) => ({ ...current, openDocumentId: null }));
      return;
    }
    if (commandId === 'vault.removeMount' && vault) {
      await vaultApi.removeMount(vault.id);
      setWorkspace((current) => ({ ...current, vaults: current.vaults.filter((item) => item.id !== vault.id), trash: current.trash.filter((entry) => entry.vaultId !== vault.id) }));
      return;
    }
    if (commandId === 'vault.relocate' && vault) {
      const selected = await selectDirectory({ directory: true, multiple: false, title: '选择仓库的新位置' });
      if (selected && typeof selected === 'string') mountVault(await vaultApi.relocateVault(vault.id, selected));
      return;
    }
    const location = targetLocation(context);
    if (commandId === 'node.open' && location) {
      if (location.node.kind === 'note') return selectNode(location.vault.id, location.node.id);
      if (location.node.kind === 'asset' && isNativeClient) return openPath(absolutePath(location.vault, location.node));
      return selectNode(location.vault.id, location.node.id);
    }
    if (commandId === 'node.rename' && location) return openDialog('rename', location.vault.id, location.node.id);
    if (commandId === 'node.duplicate' && location) return copyNode(location.vault.id, location.node.id);
    if (commandId === 'node.move' && location) {
      if (context.targetFolderId !== undefined) {
        if (location.node.kind === 'folder' && context.targetFolderId && (location.node.id === context.targetFolderId || containsNode(location.node, context.targetFolderId))) {
          throw new Error('目录不能移动到自身或自己的子目录中。');
        }
        if (isNativeClient) {
          applyResult(await vaultApi.moveNode(location.vault.id, location.node.id, context.targetFolderId, location.vault.treeRevision, crypto.randomUUID()));
        } else {
          const removed = removeNode(location.vault.nodes, location.node.id);
          setWorkspace(replaceVault(workspace, location.vault.id, insertNode(removed.nodes, context.targetFolderId, location.node)));
        }
        return;
      }
      return openDialog('move', location.vault.id, location.node.id);
    }
    if (commandId === 'node.delete' && location) {
      if (settings.files.confirmDelete) return openDialog('delete', location.vault.id, location.node.id);
      return deleteNode(location.vault, location.node, location);
    }
    if (commandId === 'node.reveal' && location) return revealItemInDir(absolutePath(location.vault, location.node));
    if (commandId === 'node.copyPath' && location) return copyText(absolutePath(location.vault, location.node));
    if (commandId === 'tree.expandAll' || commandId === 'tree.collapseAll') {
      return setPreferences((current) => ({ ...current, expandedIds: collectExpandedIds(workspace, commandId === 'tree.expandAll') }));
    }
    if (commandId === 'tree.open') {
      const selectedId = preferences.selectedId;
      if (!selectedId) return;
      if (selectedId.startsWith('vault:')) return toggleExpanded(selectedId);
      const active = findLocation(workspace, selectedId);
      if (!active) throw new Error('当前目录目标不存在。');
      if (active.node.kind === 'folder') return toggleExpanded(selectedId);
      return executeCommand('node.open', { ...context, vaultId: active.vault.id, nodeId: active.node.id });
    }
    throw new Error(`命令缺少可执行目标：${commandId}`);
  }

  function handleTreeAction(action: TreeAction, vaultId: string, nodeId?: string) {
    const context: CommandContext = { scope: 'tree', vaultId, nodeId };
    const command = action === 'new-note' ? 'note.create' : action === 'new-folder' ? 'folder.create' : action === 'copy' ? 'node.duplicate' : action === 'delete' ? 'node.delete' : 'node.rename';
    void commandBus.execute(command, context);
  }

  function attachTeam(vaultId: string) {
    void vaultApi.setTeam(vaultId).then((vault) => {
      setWorkspace((current) => ({ ...current, vaults: current.vaults.map((item) => item.id === vault.id ? vault : item) }));
    }).catch(showError);
  }

  function toggleRightPanel() {
    setSettings((current) => ({ ...current, appearance: { ...current.appearance, showRightPanel: !current.appearance.showRightPanel } }));
  }

  async function importAssetData(originalName: string, bytes: Uint8Array, baseTreeRevision?: number) {
    const vault = openLocation?.vault;
    const note = selectedNote;
    if (!vault || !note) throw new Error('请先打开一篇笔记。');
    await flushDocument(note.id);
    const result = await vaultApi.importAsset(vault.id, note.id, originalName, Array.from(bytes), baseTreeRevision ?? vault.treeRevision, crypto.randomUUID());
    applyResult(result);
    const asset = result.changes.find((change) => change.node?.id === result.selectedId)?.node;
    if (!asset) throw new Error('附件已经提交，但界面未收到附件节点。');
    editorRef.current?.replaceSelection(`![${originalName}](${note.name}.assets/${asset.name})`);
    showNotice(`附件「${asset.name}」已入库。`);
    return result.treeRevision;
  }

  async function pasteFiles(files: File[]) {
    try {
      let treeRevision = openLocation?.vault.treeRevision;
      for (const file of files) {
        treeRevision = await importAssetData(file.name, new Uint8Array(await file.arrayBuffer()), treeRevision);
      }
    } catch (error) {
      showError(error);
    }
  }

  async function pasteClipboardImage() {
    const image = await readNativeImage();
    const [rgba, size] = await Promise.all([image.rgba(), image.size()]);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法创建图片转换画布。');
    context.putImageData(new ImageData(new Uint8ClampedArray(rgba), size.width, size.height), 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error('图片编码失败。')), 'image/png'));
    await importAssetData('粘贴图片.png', new Uint8Array(await blob.arrayBuffer()));
  }

  async function migrateLegacy(vault: Vault) {
    setLegacyBusy(vault.id);
    try {
      const documents = await Promise.all(listNotes(vault.nodes).map(async (note) => ({
        id: note.id,
        name: note.name,
        path: getNodeLocation(vault, note.id)?.path ?? [note.name],
        content: await readLegacyDocument(note),
      })));
      const parent = await selectDirectory({ directory: true, multiple: false, title: `选择「${vault.name}」的迁移父目录` });
      if (!parent || typeof parent !== 'string') return;
      mountVault(await vaultApi.migrateLegacyVault(parent, { id: vault.id, name: vault.name, type: vault.type, documents }));
      const migrated = [...migratedLegacyIds, vault.id];
      setMigratedLegacyIds(migrated);
      if (legacyWorkspace && migrated.length === legacyWorkspace.vaults.length) {
        localStorage.removeItem(WORKSPACE_KEY);
        localStorage.removeItem(PREFERENCES_KEY);
        setLegacyWorkspace(null);
      }
    } catch (error) {
      showError(error);
    } finally {
      setLegacyBusy('');
    }
  }

  const moveVault = dialog?.type === 'move' ? workspace.vaults.find((vault) => vault.id === dialog.vaultId) : null;
  const moveSource = moveVault && dialog?.nodeId ? getNodeLocation(moveVault, dialog.nodeId)?.node : null;
  const moveOptions = moveVault ? [
    { key: '', label: '仓库根目录' },
    ...listFolders(moveVault.nodes).filter((folder) => folder.id !== moveSource?.id && !(moveSource && moveSource.kind === 'folder' && folder.path.startsWith(`${moveSource.path}/`))).map((folder) => ({ key: folder.id, label: folder.path })),
  ] : [];

  return (
    <ContextMenuProvider settings={settings}>
      <Cursor forceAll={false}>
        <MotionConfig reducedMotion={reducedMotion} transition={{ duration: 0.25, ease: [0.4, 0, 0.2, 1] }}>
          <div className="app-shell">
            <header className="topbar native-titlebar" data-tauri-drag-region="">
              <div className="topbar-brand">
                <Tooltip title={preferences.sidebarVisible ? '收起文件面板' : '展开文件面板'} placement="bottom">
                  <Button type="text" className="brand-button" aria-label={preferences.sidebarVisible ? '收起文件面板' : '展开文件面板'} onClick={() => setPreferences((current) => ({ ...current, sidebarVisible: !current.sidebarVisible }))}>
                    <span className="brand-content">
                      <motion.span className="brand-mark" initial={{ opacity: 0, scale: 0.9, rotate: -10 }} animate={{ opacity: 1, scale: 1, rotate: 0 }} whileHover={{ opacity: 1, scale: 1.05, rotate: 3 }}>
                        <img src="/moni-notes.png" alt="Moni Notes 图标" />
                      </motion.span>
                      <span className="brand-name">moni<span>notes</span></span>
                    </span>
                  </Button>
                </Tooltip>
              </div>
              <div className="global-search">
                <Input id="global-note-search" value={query} onChange={(event) => setQuery(event.target.value)} onClear={() => setQuery('')} prefix={<Search size={18} />} placeholder="搜索笔记、路径与正文" shadow allowClear aria-label="搜索笔记" />
                <AnimatedSelect value={searchScope} onChange={setSearchScope} options={[{ key: 'current', label: '当前仓库' }, { key: 'all', label: '全部仓库' }]} aria-label="搜索范围" />
              </div>
              <div className="topbar-actions">
                <Tooltip title={`设置 ${primaryBinding(settings, 'settings.open')}`} placement="bottom"><Button type="text" size="small" icon={<Settings size={20} />} aria-label="设置" onClick={() => setSettingsOpen(true)} /></Tooltip>
                <Tooltip title={settings.appearance.showRightPanel ? '收起笔记信息' : '显示笔记信息'} placement="bottom"><Button type="text" size="small" icon={<PanelRight size={20} />} aria-label="切换笔记信息栏" aria-pressed={settings.appearance.showRightPanel} onClick={toggleRightPanel} /></Tooltip>
              </div>
              {isNativeClient ? <WindowControls /> : null}
            </header>
            <div className={`workspace-layout${preferences.sidebarVisible ? '' : ' sidebar-hidden'}`}>
              {settings.appearance.showQuickRail ? <QuickRail onFiles={() => { setQuery(''); setPreferences((current) => ({ ...current, sidebarVisible: true })); }} onSearch={() => { setPreferences((current) => ({ ...current, sidebarVisible: true })); requestAnimationFrame(() => document.getElementById('global-note-search')?.focus()); }} onTrash={() => openDialog('trash')} onSettings={() => setSettingsOpen(true)} /> : null}
              <AnimatePresence initial={false}>
                {preferences.sidebarVisible ? (
                  <motion.div key="file-panel" className="left-sidebar-frame" initial={{ width: 0, marginRight: 0, opacity: 0 }} animate={{ width: 280, marginRight: 14, opacity: 1 }} exit={{ width: 0, marginRight: 0, opacity: 0 }} transition={{ duration: panelMotionDisabled ? 0 : 0.25 }}>
                    <motion.aside className="workspace-sidebar" initial={{ opacity: 0, x: -18 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }}>
                      {query.trim() ? (
                        <SearchResults query={query.trim()} results={searchResults} searching={searching} onSelect={(noteId) => { const location = findLocation(workspace, noteId); if (location) selectNode(location.vault.id, noteId); }} />
                      ) : (
                        <FileTree
                          vaults={workspace.vaults}
                          activeVaultId={currentVault?.id ?? ''}
                          expandedIds={expandedIds}
                          selectedId={preferences.selectedId}
                          sortMode={preferences.sortMode}
                          autoReveal={preferences.autoReveal}
                          showAllFiles={settings.files.showAllFiles}
                          compact={settings.appearance.density === 'compact'}
                          onSortModeChange={(sortMode) => setPreferences((current) => ({ ...current, sortMode }))}
                          onToggleAutoReveal={() => { const enabled = !preferences.autoReveal; setPreferences((current) => ({ ...current, autoReveal: enabled })); if (enabled && selectedLocation) selectNode(selectedLocation.vault.id, selectedLocation.node.id); }}
                          onExpandAll={() => setPreferences((current) => ({ ...current, expandedIds: collectExpandedIds(workspace, true) }))}
                          onCollapseAll={() => setPreferences((current) => ({ ...current, expandedIds: collectExpandedIds(workspace, false) }))}
                          onToggle={toggleExpanded}
                          onActivate={activateRow}
                          onSelect={selectNode}
                          onAction={handleTreeAction}
                          onMove={(vaultId, nodeId, targetFolderId) => void commandBus.execute('node.move', { scope: 'tree', vaultId, nodeId, targetFolderId })}
                          onError={showNotice}
                        />
                      )}
                      <div className="sidebar-footer">
                        <Button type="text" size="small" icon={<FolderPlus size={17} />} onClick={() => openDialog('create-vault')}>新建仓库</Button>
                        {isNativeClient ? <Button type="text" size="small" icon={<FolderOpen size={17} />} onClick={() => void openLocalVault().catch(showError)}>打开文件夹</Button> : null}
                      </div>
                    </motion.aside>
                  </motion.div>
                ) : null}
              </AnimatePresence>
              <AnimatePresence mode="wait" initial={false}>
                {selectedNote && openLocation ? (
                  <motion.div className="document-transition" key={selectedNote.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4, transition: { duration: 0.12 } }} transition={{ duration: 0.22 }}>
                    <WorkspaceDocument note={selectedNote} vault={openLocation.vault} path={openLocation.path} settings={settings} onWikiLink={openWikiLink} onOpenNote={(noteId) => { const location = findLocation(workspace, noteId); if (location) selectNode(location.vault.id, noteId); }} onToggleRightPanel={toggleRightPanel} editorRef={editorRef} onPasteFiles={pasteFiles} />
                  </motion.div>
                ) : selectedLocation?.node.kind === 'asset' ? (
                  <motion.div className="document-transition workspace-content" key={selectedLocation.node.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}><NoData icon={<FileText size={46} />} title={selectedLocation.node.name} description={`${selectedLocation.node.mediaType} · ${selectedLocation.node.size} 字节`} /></motion.div>
                ) : (
                  <motion.div className="document-transition workspace-content" key={currentVault ? `empty-${currentVault.id}` : 'empty-workspace'} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}>
                    <NoData icon={<Leaf size={48} />} title={!workspaceReady ? '正在打开工作区' : currentVault ? `${currentVault.name}正在等待新想法` : '打开本地笔记仓库'} description={currentVault ? '新建一篇 Markdown 笔记，直接开始记录。' : '选择已有文件夹，或创建新的本地仓库。'} extra={<Button type="primary" icon={<Plus size={18} />} onClick={() => currentVault ? openDialog('create-note', currentVault.id) : isNativeClient ? void openLocalVault().catch(showError) : openDialog('create-vault')}>{currentVault ? '新建笔记' : '添加仓库'}</Button>} />
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
            <AppDialog open={settingsOpen} size="settings" title="设置" description="管理编辑器、文件、外观、快捷键与同步选项。" footer={null} onClose={() => setSettingsOpen(false)}>
              <SettingsView settings={settings} onChange={setSettings} vaults={workspace.vaults} onAttachTeam={attachTeam} />
            </AppDialog>
            <AppDialog open={legacyWorkspace !== null} title="迁移原型仓库" description="将浏览器原型中的正文导出到真实本地文件夹。" onClose={() => setLegacyWorkspace(null)} footer={<Button onClick={() => setLegacyWorkspace(null)}>稍后迁移</Button>}>
              <div className="trash-list">
                {legacyWorkspace?.vaults.map((vault) => (
                  <div className="trash-entry" key={vault.id}>
                    <span className="trash-entry-icon"><Folder size={19} /></span>
                    <div><strong>{vault.name}</strong><span>{listNotes(vault.nodes).length} 篇笔记{migratedLegacyIds.includes(vault.id) ? ' · 已迁移' : ''}</span></div>
                    <Button size="small" loading={legacyBusy === vault.id} disabled={migratedLegacyIds.includes(vault.id)} onClick={() => void migrateLegacy(vault)}>选择目录并迁移</Button>
                  </div>
                ))}
              </div>
            </AppDialog>
            <AppDialog
              open={dialog !== null}
              title={dialog ? dialogTitles[dialog.type] : ''}
              onClose={() => { if (!dialogBusy) setDialog(null); }}
              footer={dialog?.type === 'trash' ? <Button onClick={() => setDialog(null)}>关闭</Button> : (
                <>
                  <Button disabled={dialogBusy} onClick={() => setDialog(null)}>取消</Button>
                  <Button type="primary" danger={dialog?.type === 'delete'} loading={dialogBusy} onClick={() => {
                    if (dialog?.type === 'delete') {
                      const vault = workspace.vaults.find((item) => item.id === dialog.vaultId);
                      const location = vault && dialog.nodeId ? getNodeLocation(vault, dialog.nodeId) : null;
                      if (!vault || !location) return;
                      setDialogBusy(true);
                      void deleteNode(vault, location.node, location).catch((error) => { setDialogError(error instanceof Error ? error.message : String(error)); }).finally(() => setDialogBusy(false));
                    } else void submitDialog();
                  }}>
                    {dialog?.type === 'delete' ? '移入回收站' : dialog?.type === 'open-vault' ? '初始化并打开' : '确定'}
                  </Button>
                </>
              )}
            >
              {dialog?.type === 'trash' ? (
                <div className="trash-list">
                  {workspace.trash.length === 0 ? <NoData size="small" variant="simple" icon={<Trash2 size={32} />} title="回收站是空的" description="删除的文件和目录会保留在这里。" /> : workspace.trash.map((entry) => (
                    <div className="trash-entry" key={entry.id}>
                      <span className="trash-entry-icon">{entry.node.kind === 'folder' ? <Folder size={19} /> : <FileText size={19} />}</span>
                      <div><strong>{entry.node.name}</strong><span>{entry.originalPath} · {dayjs(entry.deletedAt).format('MM-DD HH:mm')}</span></div>
                      <Button size="small" onClick={() => void restoreTrash(entry.id).catch(showError)}>恢复</Button>
                    </div>
                  ))}
                </div>
              ) : dialog?.type === 'delete' ? (
                <><p className="dialog-description">原路径和删除时间会被记录，内容可以从回收站恢复。</p>{dialogError ? <div className="dialog-error">{dialogError}</div> : null}</>
              ) : dialog?.type === 'move' ? (
                <div className="dialog-form"><label>目标目录</label><AnimatedSelect value={moveTargetFolderId} onChange={setMoveTargetFolderId} options={moveOptions} aria-label="目标目录" />{dialogError ? <div className="dialog-error">{dialogError}</div> : null}</div>
              ) : dialog?.type === 'open-vault' ? (
                <div className="dialog-form">
                  <p className="dialog-description">将在以下文件夹中创建 .moni 内部目录，已有 Markdown 和附件保持原内容：</p>
                  <strong>{pendingInspection?.rootPath}</strong>
                                    {dialogError ? <div className="dialog-error">{dialogError}</div> : null}
                </div>
              ) : dialog ? (
                <div className="dialog-form">
                  <label>{dialog.type === 'create-vault' ? '仓库名称' : dialog.type === 'create-folder' ? '目录名称' : '笔记名称'}</label>
                  <Input autoFocus value={dialogName} onChange={(event) => { setDialogName(event.target.value); setDialogError(''); }} onKeyDown={(event) => { if (event.key === 'Enter' && !dialogBusy) void submitDialog(); }} placeholder={dialog.type === 'create-folder' ? '例如：旅行计划' : '例如：今日灵感'} status={dialogError ? 'error' : undefined} />
                  {dialog.type === 'create-vault' ? (
                    <>
                                            {isNativeClient ? <Button className="vault-path-button" icon={<FolderOpen size={17} />} onClick={() => { void selectDirectory({ directory: true, multiple: false, title: '选择新仓库的父目录' }).then((selected) => { if (selected && typeof selected === 'string') setVaultParentPath(selected); }).catch(showError); }}>{vaultParentPath || '选择父目录'}</Button> : null}
                    </>
                  ) : null}
                  {dialogError ? <div className="dialog-error">{dialogError}</div> : null}
                </div>
              ) : null}
            </AppDialog>
          </div>
        </MotionConfig>
      </Cursor>
    </ContextMenuProvider>
  );
}
