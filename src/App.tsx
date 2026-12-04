import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Button, Cursor, Input, NoData, Tooltip, notificationOpen } from 'animal-island-ui';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import { FileText, Folder, FolderPlus, Leaf, PanelRight, Plus, Search, Settings, Trash2 } from 'lucide-react';
import dayjs from 'dayjs';
import { AnimatedSelect } from './components/AnimatedSelect';
import { AppDialog } from './components/AppDialog';
import { FileTree, type TreeAction } from './components/FileTree';
import { QuickRail } from './components/QuickRail';
import { SearchResults } from './components/SearchResults';
import { SettingsView } from './components/SettingsView';
import { WorkspaceDocument } from './components/WorkspaceDocument';
import { WindowControls } from './components/WindowControls';
import { openDocument, readDocument } from './lib/documentStore';
import { markdownWorker } from './lib/markdownWorker';
import { loadSettings, saveSettings, type AppSettings } from './settings/model';
import { applyTheme, getThemeRegistryVersion, subscribeThemeRegistry } from './themes';
import {
  containsNode,
  createFolder,
  createNote,
  createVault,
  findLocation,
  firstNote,
  getAncestorIds,
  getNameError,
  getNodeLocation,
  insertNode,
  listNotes,
  loadPreferences,
  loadWorkspace,
  removeNode,
  replaceVault,
  savePreferences,
  saveWorkspace,
  updateNode,
} from './lib/workspace';
import type { NodeLocation, SearchResult, TreeNode, Vault, VaultType, WorkspaceData } from './types';

interface DialogState {
  type: 'create-note' | 'create-folder' | 'rename' | 'delete' | 'create-vault' | 'trash';
  vaultId?: string;
  nodeId?: string;
}

const dialogTitles: Record<DialogState['type'], string> = {
  'create-note': '种下一片新笔记',
  'create-folder': '新建一个目录',
  rename: '重新命名',
  delete: '移入回收站',
  'create-vault': '添加一座笔记苗圃',
  trash: '回收站',
};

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
    return { ...node, id: crypto.randomUUID(), initialContent: await readDocument(node), createdAt: now, updatedAt: now };
  }
  if (node.kind === 'asset') return { ...node, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
  const children: TreeNode[] = [];
  for (const child of node.children) children.push(await cloneNode(child));
  return { ...node, id: crypto.randomUUID(), children, createdAt: now, updatedAt: now };
}

function showNotice(message: string) {
  notificationOpen({ message, type: 'info', position: 'bottomRight', duration: 4 });
}

function collectExpandedIds(workspace: WorkspaceData, includeFolders: boolean) {
  const ids = ['group:personal', 'group:team'];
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

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceData>(() => loadWorkspace());
  const [preferences, setPreferences] = useState(() => loadPreferences(workspace));
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [lastVaultId, setLastVaultId] = useState(() => findLocation(workspace, preferences.selectedId)?.vault.id ?? workspace.vaults[0]?.id ?? '');
  const [query, setQuery] = useState('');
  const [searchScope, setSearchScope] = useState('current');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogName, setDialogName] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [vaultType, setVaultType] = useState<VaultType>('personal');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const themeRegistryVersion = useSyncExternalStore(subscribeThemeRegistry, getThemeRegistryVersion);

  const expandedIds = useMemo(() => new Set(preferences.expandedIds), [preferences.expandedIds]);
  const selectedLocation = findLocation(workspace, preferences.selectedId);
  const selectedNote = selectedLocation?.node.kind === 'note' ? selectedLocation.node : null;
  const currentVault = selectedLocation?.vault
    ?? workspace.vaults.find((vault) => vault.id === lastVaultId)
    ?? workspace.vaults[0]
    ?? null;
  const dark = settings.appearance.theme === 'dark' || (settings.appearance.theme === 'system' && systemDark);
  const nativeWindow = '__TAURI_INTERNALS__' in window;
  const reducedMotion = settings.appearance.lowPowerMode || settings.appearance.motion === 'reduced'
    ? 'always'
    : settings.appearance.motion === 'full' ? 'never' : 'user';
  const systemReducedMotion = useReducedMotion();
  const panelMotionDisabled = reducedMotion === 'always' || (reducedMotion === 'user' && systemReducedMotion === true);

  useEffect(() => saveWorkspace(workspace), [workspace]);
  useEffect(() => savePreferences(preferences), [preferences]);
  useEffect(() => saveSettings(settings), [settings]);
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

  useEffect(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    let active = true;
    setSearching(true);
    const vaults = searchScope === 'all' ? workspace.vaults : workspace.vaults.filter((vault) => vault.id === currentVault?.id);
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
    });
    return () => { active = false; };
  }, [query, searchScope, workspace, currentVault?.id]);

  const selectNode = useCallback((vaultId: string, nodeId: string) => {
    const vault = workspace.vaults.find((item) => item.id === vaultId);
    if (!vault) throw new Error('找不到目标 Vault。');
    const ancestors = getAncestorIds(vault, nodeId);
    setLastVaultId(vaultId);
    setPreferences((current) => ({
      ...current,
      selectedId: nodeId,
      expandedIds: [...new Set([...current.expandedIds, `group:${vault.type}`, `vault:${vault.id}`, ...ancestors])],
    }));
  }, [workspace.vaults]);

  const openWikiLink = useCallback((target: string) => {
    if (!currentVault) return;
    const note = listNotes(currentVault.nodes).find((item) => item.name === target);
    if (note) selectNode(currentVault.id, note.id);
    else {
      setDialog({ type: 'create-note', vaultId: currentVault.id });
      setDialogName(target);
      setDialogError('');
    }
  }, [currentVault, selectNode]);

  function toggleExpanded(id: string) {
    setPreferences((current) => ({
      ...current,
      expandedIds: current.expandedIds.includes(id)
        ? current.expandedIds.filter((item) => item !== id)
        : [...current.expandedIds, id],
    }));
  }

  function openDialog(type: DialogState['type'], vaultId?: string, nodeId?: string, initialName = '') {
    const vault = workspace.vaults.find((item) => item.id === vaultId);
    const node = vault && nodeId ? getNodeLocation(vault, nodeId)?.node : null;
    setDialog({ type, vaultId, nodeId });
    setDialogName(type === 'rename' && node ? node.name : initialName);
    setDialogError('');
    if (vaultId) setLastVaultId(vaultId);
  }

  async function copyNode(vaultId: string, nodeId: string) {
    const vault = workspace.vaults.find((item) => item.id === vaultId);
    const location = vault ? getNodeLocation(vault, nodeId) : null;
    if (!vault || !location) throw new Error('找不到要复制的内容。');
    const clone = await cloneNode(location.node);
    setWorkspace((current) => {
      const latestVault = current.vaults.find((item) => item.id === vaultId);
      if (!latestVault) throw new Error('找不到目标 Vault。');
      const latestLocation = getNodeLocation(latestVault, nodeId);
      const siblings = latestLocation?.parent?.children ?? latestVault.nodes;
      clone.name = uniqueCopyName(siblings, clone.name);
      return replaceVault(current, vaultId, insertNode(latestVault.nodes, latestLocation?.parent?.id ?? null, clone));
    });
    if (clone.kind !== 'folder') selectNode(vaultId, clone.id);
    showNotice(`已创建「${clone.name}」。`);
  }

  function handleTreeAction(action: TreeAction, vaultId: string, nodeId?: string) {
    if (action === 'copy') {
      if (!nodeId) throw new Error('Vault 本身不能创建副本。');
      void copyNode(vaultId, nodeId);
      return;
    }
    if (action === 'delete' && !settings.files.confirmDelete) {
      const vault = workspace.vaults.find((item) => item.id === vaultId);
      const location = vault && nodeId ? getNodeLocation(vault, nodeId) : null;
      if (!vault || !location) throw new Error('找不到要删除的内容。');
      deleteNode(vault, location.node, location);
      return;
    }
    const dialogType = action === 'new-note' ? 'create-note' : action === 'new-folder' ? 'create-folder' : action;
    openDialog(dialogType, vaultId, nodeId);
  }

  function moveNode(vaultId: string, nodeId: string, targetFolderId: string | null) {
    const vault = workspace.vaults.find((item) => item.id === vaultId);
    const location = vault ? getNodeLocation(vault, nodeId) : null;
    if (!vault || !location) throw new Error('找不到要移动的内容。');
    const target = targetFolderId ? getNodeLocation(vault, targetFolderId)?.node : null;
    if (targetFolderId && target?.kind !== 'folder') throw new Error('目标位置无效。');
    if (nodeId === targetFolderId || containsNode(location.node, targetFolderId ?? '')) {
      showNotice('目录不能移动到自身或自己的子目录中。');
      return;
    }
    if ((location.parent?.id ?? null) === targetFolderId) return;
    const siblings = target?.kind === 'folder' ? target.children : vault.nodes;
    const nameError = getNameError(location.node.name, siblings, nodeId);
    if (nameError) {
      showNotice(nameError);
      return;
    }
    const removed = removeNode(vault.nodes, nodeId);
    const nodes = insertNode(removed.nodes, targetFolderId, location.node);
    setWorkspace(replaceVault(workspace, vaultId, nodes));
    setPreferences((current) => ({
      ...current,
      expandedIds: targetFolderId ? [...new Set([...current.expandedIds, targetFolderId])] : current.expandedIds,
    }));
    showNotice(`已将「${location.node.name}」移动到新位置。`);
  }

  function deleteNode(vault: Vault, node: TreeNode, location: NodeLocation) {
    const result = removeNode(vault.nodes, node.id);
    const nextWorkspace: WorkspaceData = {
      ...workspace,
      vaults: workspace.vaults.map((item) => item.id === vault.id ? { ...item, nodes: result.nodes } : item),
      trash: [...workspace.trash, {
        id: crypto.randomUUID(),
        vaultId: vault.id,
        originalPath: location.path.join(' / '),
        deletedAt: new Date().toISOString(),
        node: result.removed,
      }],
    };
    setWorkspace(nextWorkspace);
    if (preferences.selectedId && containsNode(node, preferences.selectedId)) {
      const nextNote = firstNote({ ...vault, nodes: result.nodes })
        ?? nextWorkspace.vaults.flatMap((item) => listNotes(item.nodes))[0]
        ?? null;
      setPreferences((current) => ({ ...current, selectedId: nextNote?.id ?? null }));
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
      const session = await openDocument(document.note);
      if (session.text.toString() !== document.source) {
        throw new Error(`「${document.note.name}」在重命名期间发生变化，链接更新已中止。`);
      }
      session.doc.transact(() => {
        [...result.edits].sort((left, right) => right.from - left.from).forEach((edit) => {
          session.text.delete(edit.from, edit.to - edit.from);
          session.text.insert(edit.from, edit.insert);
        });
      });
      updated += result.edits.length;
    }
    if (updated > 0) showNotice(`名称已更新，同时修改了 ${updated} 处内部链接。`);
  }

  function submitDialog() {
    if (!dialog || dialog.type === 'trash' || dialog.type === 'delete') return;
    const name = dialogName.trim();
    if (dialog.type === 'create-vault') {
      if (!name) {
        setDialogError('请输入 Vault 名称。');
        return;
      }
      if (workspace.vaults.some((vault) => vault.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        setDialogError('已经存在同名 Vault。');
        return;
      }
      const vault = createVault(name, vaultType);
      setWorkspace({ ...workspace, vaults: [...workspace.vaults, vault] });
      setPreferences((current) => ({
        ...current,
        selectedId: null,
        expandedIds: [...new Set([...current.expandedIds, `group:${vault.type}`, `vault:${vault.id}`])],
      }));
      setLastVaultId(vault.id);
      setDialog(null);
      showNotice(`已创建「${vault.name}」。`);
      return;
    }
    const vault = workspace.vaults.find((item) => item.id === dialog.vaultId);
    if (!vault) throw new Error('找不到目标 Vault。');
    if (dialog.type === 'rename' && dialog.nodeId) {
      const location = getNodeLocation(vault, dialog.nodeId);
      if (!location) throw new Error('找不到要重命名的内容。');
      const error = getNameError(name, location.parent?.children ?? vault.nodes, location.node.id);
      if (error) {
        setDialogError(error);
        return;
      }
      const oldName = location.node.name;
      const shouldUpdateLinks = location.node.kind === 'note' && settings.files.updateLinksOnRename && oldName !== name;
      const nodes = updateNode(vault.nodes, location.node.id, (node) => ({ ...node, name, updatedAt: new Date().toISOString() }));
      setWorkspace(replaceVault(workspace, vault.id, nodes));
      setDialog(null);
      if (shouldUpdateLinks) void updateLinksAfterRename(vault, oldName, name);
      return;
    }
    const selected = getNodeLocation(vault, preferences.selectedId ?? '');
    const defaultParent = dialog.type === 'create-note' && settings.files.newNoteLocation === 'root'
      ? null
      : selected?.vault.id === vault.id ? targetParentId(selected) : null;
    const parentId = dialog.nodeId ?? defaultParent;
    const parent = parentId ? getNodeLocation(vault, parentId)?.node : null;
    const siblings = parent?.kind === 'folder' ? parent.children : vault.nodes;
    const error = getNameError(name, siblings);
    if (error) {
      setDialogError(error);
      return;
    }
    if (dialog.type === 'create-note') {
      const note = createNote(name, `# ${name}\n\n开始记录这一刻的想法……\n`);
      setWorkspace(replaceVault(workspace, vault.id, insertNode(vault.nodes, parentId, note)));
      selectNode(vault.id, note.id);
      if (parentId) toggleExpanded(parentId);
    } else {
      const folder = createFolder(name);
      setWorkspace(replaceVault(workspace, vault.id, insertNode(vault.nodes, parentId, folder)));
      setPreferences((current) => ({ ...current, expandedIds: [...new Set([...current.expandedIds, folder.id, ...(parentId ? [parentId] : [])])] }));
    }
    setDialog(null);
  }

  function restoreTrash(entryId: string) {
    const entry = workspace.trash.find((item) => item.id === entryId);
    const vault = workspace.vaults.find((item) => item.id === entry?.vaultId);
    if (!entry || !vault) throw new Error('找不到要恢复的内容。');
    const error = getNameError(entry.node.name, vault.nodes);
    if (error) {
      showNotice('Vault 根目录存在同名内容，请先重命名后再恢复。');
      return;
    }
    setWorkspace({
      ...workspace,
      vaults: workspace.vaults.map((item) => item.id === vault.id ? { ...item, nodes: insertNode(item.nodes, null, entry.node) } : item),
      trash: workspace.trash.filter((item) => item.id !== entryId),
    });
    if (entry.node.kind === 'note') selectNode(vault.id, entry.node.id);
    showNotice(`已恢复「${entry.node.name}」到 Vault 根目录。`);
  }

  function openNewNote() {
    if (!currentVault) {
      openDialog('create-vault');
      return;
    }
    const location = getNodeLocation(currentVault, preferences.selectedId ?? '');
    openDialog('create-note', currentVault.id, location?.node.kind === 'folder' ? location.node.id : undefined);
  }

  function toggleRightPanel() {
    setSettings((current) => ({
      ...current,
      appearance: { ...current.appearance, showRightPanel: !current.appearance.showRightPanel },
    }));
  }

  return (
    <Cursor forceAll={false}>
      <MotionConfig reducedMotion={reducedMotion} transition={{ duration: 0.25, ease: [0.4, 0, 0.2, 1] }}>
        <div className="app-shell">
          <header className="topbar native-titlebar" data-tauri-drag-region="">
            <div className="topbar-brand">
              <Tooltip title={preferences.sidebarVisible ? '收起文件面板' : '展开文件面板'} placement="bottom">
                <Button
                  type="text"
                  className="brand-button"
                  aria-label={preferences.sidebarVisible ? '收起文件面板' : '展开文件面板'}
                  onClick={() => setPreferences((current) => ({ ...current, sidebarVisible: !current.sidebarVisible }))}
                >
                  <span className="brand-content">
                    <motion.span
                      className="brand-mark"
                      initial={{ opacity: 0, scale: 0.9, rotate: -10 }}
                      animate={{ opacity: 1, scale: 1, rotate: 0 }}
                      whileHover={{ scale: 1.05, rotate: 3 }}
                    >
                      <img src="/moni-notes.png" alt="Moni Notes 图标" />
                    </motion.span>
                    <span className="brand-name">moni<span>notes</span></span>
                  </span>
                </Button>
              </Tooltip>
            </div>
            <div className="global-search">
              <Input
                id="global-note-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onClear={() => setQuery('')}
                prefix={<Search size={18} />}
                placeholder="搜索笔记、路径与正文"
                shadow
                allowClear
                aria-label="搜索笔记"
              />
              <AnimatedSelect
                value={searchScope}
                onChange={setSearchScope}
                options={[{ key: 'current', label: '当前仓库' }, { key: 'all', label: '全部仓库' }]}
                aria-label="搜索范围"
              />
            </div>
            <div className="topbar-actions">
              <Tooltip title="设置" placement="bottom"><Button type="text" size="small" icon={<Settings size={20} />} aria-label="设置" onClick={() => setSettingsOpen(true)} /></Tooltip>
              <Tooltip title={settings.appearance.showRightPanel ? '收起笔记信息' : '显示笔记信息'} placement="bottom">
                <Button type="text" size="small" icon={<PanelRight size={20} />} aria-label="切换笔记信息栏" aria-pressed={settings.appearance.showRightPanel} onClick={toggleRightPanel} />
              </Tooltip>
            </div>
            {nativeWindow ? <WindowControls /> : null}
          </header>
          <div className={`workspace-layout${preferences.sidebarVisible ? '' : ' sidebar-hidden'}`}>
            {settings.appearance.showQuickRail ? (
              <QuickRail
                onFiles={() => {
                  setQuery('');
                  setPreferences((current) => ({ ...current, sidebarVisible: true }));
                }}
                onSearch={() => {
                  setPreferences((current) => ({ ...current, sidebarVisible: true }));
                  requestAnimationFrame(() => document.getElementById('global-note-search')?.focus());
                }}
                onTrash={() => openDialog('trash')}
                onSettings={() => setSettingsOpen(true)}
              />
            ) : null}
            <AnimatePresence initial={false}>
              {preferences.sidebarVisible ? (
                <motion.div
                  key="file-panel"
                  className="left-sidebar-frame"
                  initial={{ width: 0, marginRight: 0, opacity: 0 }}
                  animate={{ width: 280, marginRight: 14, opacity: 1 }}
                  exit={{ width: 0, marginRight: 0, opacity: 0 }}
                  transition={{ duration: panelMotionDisabled ? 0 : 0.25 }}
                >
                  <motion.aside
                    className="workspace-sidebar"
                    initial={{ opacity: 0, x: -18 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -12 }}
                  >
                {query.trim() ? (
                  <SearchResults
                    query={query.trim()}
                    results={searchResults}
                    searching={searching}
                    onSelect={(noteId) => {
                      const location = findLocation(workspace, noteId);
                      if (location) selectNode(location.vault.id, noteId);
                    }}
                  />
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
                    onToggleAutoReveal={() => {
                      const enabled = !preferences.autoReveal;
                      setPreferences((current) => ({ ...current, autoReveal: enabled }));
                      if (enabled && selectedLocation) selectNode(selectedLocation.vault.id, selectedLocation.node.id);
                    }}
                    onExpandAll={() => setPreferences((current) => ({ ...current, expandedIds: collectExpandedIds(workspace, true) }))}
                    onCollapseAll={() => setPreferences((current) => ({ ...current, expandedIds: collectExpandedIds(workspace, false) }))}
                    onToggle={toggleExpanded}
                    onSelect={selectNode}
                    onAction={handleTreeAction}
                    onMove={moveNode}
                    onError={showNotice}
                  />
                )}
                <div className="sidebar-footer">
                  <Button type="text" size="small" icon={<FolderPlus size={17} />} onClick={() => openDialog('create-vault')}>添加仓库</Button>
                </div>
                  </motion.aside>
                </motion.div>
              ) : null}
            </AnimatePresence>
            <AnimatePresence mode="wait" initial={false}>
              {selectedNote && selectedLocation ? (
                <motion.div
                  className="document-transition"
                  key={selectedNote.id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4, transition: { duration: 0.12 } }}
                  transition={{ duration: 0.22 }}
                >
                  <WorkspaceDocument
                    note={selectedNote}
                    vault={selectedLocation.vault}
                    path={selectedLocation.path}
                    settings={settings}
                    onWikiLink={openWikiLink}
                    onOpenNote={(noteId) => {
                      const location = findLocation(workspace, noteId);
                      if (location) selectNode(location.vault.id, noteId);
                    }}
                    onToggleRightPanel={toggleRightPanel}
                  />
                </motion.div>
              ) : selectedLocation?.node.kind === 'asset' ? (
                <motion.div className="document-transition workspace-content" key={selectedLocation.node.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4, transition: { duration: 0.12 } }} transition={{ duration: 0.22 }}>
                  <NoData icon={<FileText size={46} />} title={selectedLocation.node.name} description={`${selectedLocation.node.mediaType} · ${selectedLocation.node.size} 字节`} />
                </motion.div>
              ) : (
                <motion.div className="document-transition workspace-content" key={currentVault ? `empty-${currentVault.id}` : 'empty-workspace'} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4, transition: { duration: 0.12 } }} transition={{ duration: 0.22 }}>
                  <NoData
                    icon={<Leaf size={48} />}
                    title={currentVault ? `${currentVault.name}正在等待新想法` : '创建第一座笔记苗圃'}
                    description="新建一篇 Markdown 笔记，直接开始记录。"
                    extra={<Button type="primary" icon={<Plus size={18} />} onClick={openNewNote}>{currentVault ? '新建笔记' : '添加仓库'}</Button>}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          <AppDialog
            open={settingsOpen}
            size="settings"
            title="设置"
            description="管理编辑器、文件、外观与同步选项。"
            footer={null}
            onClose={() => setSettingsOpen(false)}
          >
            <SettingsView settings={settings} onChange={setSettings} vaults={workspace.vaults} />
          </AppDialog>
          <AppDialog
            open={dialog !== null}
            title={dialog ? dialogTitles[dialog.type] : ''}
            onClose={() => setDialog(null)}
            footer={dialog?.type === 'trash' ? <Button onClick={() => setDialog(null)}>关闭</Button> : (
              <>
                <Button onClick={() => setDialog(null)}>取消</Button>
                <Button
                  type="primary"
                  danger={dialog?.type === 'delete'}
                  onClick={() => {
                    if (dialog?.type === 'delete') {
                      const vault = workspace.vaults.find((item) => item.id === dialog.vaultId);
                      const location = vault && dialog.nodeId ? getNodeLocation(vault, dialog.nodeId) : null;
                      if (!vault || !location) throw new Error('找不到要删除的内容。');
                      deleteNode(vault, location.node, location);
                    } else submitDialog();
                  }}
                >
                  {dialog?.type === 'delete' ? '移入回收站' : '确定'}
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
                    <Button size="small" onClick={() => restoreTrash(entry.id)}>恢复</Button>
                  </div>
                ))}
              </div>
            ) : dialog?.type === 'delete' ? (
              <p className="dialog-description">原路径和删除时间会被记录，内容可以从回收站恢复。</p>
            ) : dialog ? (
              <div className="dialog-form">
                <label>{dialog.type === 'create-vault' ? '仓库名称' : dialog.type === 'create-folder' ? '目录名称' : '笔记名称'}</label>
                <Input
                  autoFocus
                  value={dialogName}
                  onChange={(event) => { setDialogName(event.target.value); setDialogError(''); }}
                  onKeyDown={(event) => { if (event.key === 'Enter') submitDialog(); }}
                  placeholder={dialog.type === 'create-folder' ? '例如：旅行计划' : '例如：今日灵感'}
                  status={dialogError ? 'error' : undefined}
                />
                {dialogError ? <div className="dialog-error">{dialogError}</div> : null}
                {dialog.type === 'create-vault' ? (
                  <div className="vault-type-field">
                    <label>仓库类型</label>
                    <AnimatedSelect
                      value={vaultType}
                      onChange={(value) => setVaultType(value as VaultType)}
                      options={[{ key: 'personal', label: '个人仓库' }, { key: 'team', label: '团队仓库' }]}
                      aria-label="仓库类型"
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </AppDialog>
        </div>
      </MotionConfig>
    </Cursor>
  );
}
